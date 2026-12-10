// Shared WGSL building blocks for Waves B, C, and D core shaders:
// - Reverse-Z 3-typed-array shadows (CSM 2d-array, Spot 2d-array, gated Point cube-array)
//   with signed view-space Z cascade selection (`DTL-P0-6`) and GLES 4-tap `textureLoad` compare.
// - Authoritative Heitz 64x64 LTC RectArea lighting (`lighting-rect-area.wgsl`) with hardware
//   filtering and `!float16Filterable` manual bilinear `textureLoad` fallback (`E-P0-5`, `CAP-P0-7`).
// - Inline Stachowiak 2015 glossy Planar Reflection (`planar-reflection.wgsl`, `P1-5`).
// - Infinite Reverse-Z safe depth linearizer, per-pixel solar transmittance, and `surfaceMipBias`.

import {
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  PLANAR_REFLECTION_WGSL,
} from '@forgeax/engine-shader';

/** Bit 13 of `ViewUniform.view_flags.x`: external `addOpaqueFogPasses` owns opaque fog (zero double-fogging). */
export const KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG = 8192;

/** Bit 14 of `ViewUniform.view_flags.x`: apply per-pixel solar transmittance on primary directional sun. */
export const KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE = 16384;

/** Float index of `ViewUniform.view_flags.z` carrying optional `surfaceMipBias` (0.0 when unset). */
export const KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET = 182;

const PLANAR_STRUCT_END = PLANAR_REFLECTION_WGSL.indexOf('const PLANAR_GLOSSY_MAX_TAPS');
if (PLANAR_STRUCT_END < 0) {
  throw new Error('PLANAR_REFLECTION_WGSL missing PLANAR_GLOSSY_MAX_TAPS anchor');
}

/** Canonical 112-byte `PlanarReflectionUniform` WGSL struct from `packages/shader/src/planar-reflection.wgsl`. */
export const KERNEL_PLANAR_REFLECTION_STRUCT_WGSL = PLANAR_REFLECTION_WGSL.slice(
  0,
  PLANAR_STRUCT_END,
).trim();

/**
 * Authoritative `samplePlanarGlossy` + `samplePlanarReflection` WGSL functions from
 * `packages/shader/src/planar-reflection.wgsl` (struct stripped so bindings can declare it once).
 */
export const KERNEL_PLANAR_REFLECTION_FUNCS_WGSL =
  PLANAR_REFLECTION_WGSL.slice(PLANAR_STRUCT_END).trim();

/** Infinite Reverse-Z safe depth linearizer (`DTL-P0-6`): `near / max(d + (1 - d) * (near / far), 1e-7)`. */
export const KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL = /* wgsl */ `
fn kernel_linearize_reverse_z_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}
`;

/** Material 2D texture sampling helper honoring `View.surfaceMipBias` (`DTL-P0-5`). */
export const KERNEL_SAMPLE_MATERIAL_BIASED_WGSL = /* wgsl */ `
fn sample_material_tex_biased(
  tex: texture_2d<f32>,
  samp: sampler,
  uv: vec2<f32>,
  mip_bias: f32,
) -> vec4<f32> {
  return textureSampleBias(tex, samp, uv, clamp(mip_bias, -16.0, 15.99));
}
`;

/**
 * Authoritative Heitz LTC geometric core (`packages/shader/src/lighting-rect-area.wgsl:42-136`).
 * Preserves the kernel RectArea corner winding (`+half_w - half_h`, `-half_w - half_h`,
 * `-half_w + half_h`, `+half_w + half_h`) shared by Three.js (`direct-camera-env.ts`) and ECS
 * (`ecs-extract.ts`), with optional two-sided hemisphere flip.
 */
export const KERNEL_LTC_CORE_WGSL = /* wgsl */ `
struct RectLtcSample {
  form_factor: f32,
  direction: vec3<f32>,
};

fn ltc_uv(n: vec3<f32>, v: vec3<f32>, roughness: f32) -> vec2<f32> {
  let lut_scale = 63.0 / 64.0;
  let lut_bias = 0.5 / 64.0;
  let ndotv = clamp(dot(n, v), 0.0, 1.0);
  return vec2<f32>(clamp(roughness, 0.0, 1.0), sqrt(1.0 - ndotv)) * lut_scale + lut_bias;
}

fn ltc_clipped_sphere_form_factor(f: vec3<f32>) -> f32 {
  let magnitude = length(f);
  return max((magnitude * magnitude + f.z) / (magnitude + 1.0), 0.0);
}

fn ltc_edge_vector_form_factor(v1: vec3<f32>, v2: vec3<f32>) -> vec3<f32> {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  let rational = a / b;
  let theta_over_sin = select(
    0.5 * inverseSqrt(max(1.0 - x * x, 1e-7)) - rational,
    rational,
    x > 0.0,
  );
  return cross(v1, v2) * theta_over_sin;
}

fn ltc_evaluate(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  m_inv: mat3x3<f32>,
  light_pos: vec3<f32>,
  half_w_in: vec3<f32>,
  half_h: vec3<f32>,
  two_sided: bool,
) -> RectLtcSample {
  var half_w = half_w_in;
  var rect0 = light_pos + half_w - half_h;
  var rect1 = light_pos - half_w - half_h;
  var rect2 = light_pos - half_w + half_h;
  var rect3 = light_pos + half_w + half_h;
  var light_normal = cross(rect1 - rect0, rect3 - rect0);
  if (dot(light_normal, world_pos - rect0) <= 0.0) {
    if (!two_sided) {
      return RectLtcSample(0.0, light_normal);
    }
    half_w = -half_w;
    rect0 = light_pos + half_w - half_h;
    rect1 = light_pos - half_w - half_h;
    rect2 = light_pos - half_w + half_h;
    rect3 = light_pos + half_w + half_h;
    light_normal = -light_normal;
  }

  let t_cand = v - n * dot(v, n);
  let t_len2 = dot(t_cand, t_cand);
  var tangent = vec3<f32>(1.0, 0.0, 0.0);
  if (t_len2 > 1e-7) {
    tangent = t_cand * inverseSqrt(t_len2);
  } else {
    let fallback = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.x) < 0.9);
    tangent = normalize(cross(fallback, n));
  }
  let bitangent = -cross(n, tangent);
  let basis = mat3x3<f32>(tangent, bitangent, n);
  let xform = m_inv * transpose(basis);

  let c0 = normalize(xform * (rect0 - world_pos));
  let c1 = normalize(xform * (rect1 - world_pos));
  let c2 = normalize(xform * (rect2 - world_pos));
  let c3 = normalize(xform * (rect3 - world_pos));
  let vec_ff =
    ltc_edge_vector_form_factor(c0, c1) +
    ltc_edge_vector_form_factor(c1, c2) +
    ltc_edge_vector_form_factor(c2, c3) +
    ltc_edge_vector_form_factor(c3, c0);
  let ma = m_inv[0].x;
  let mb = m_inv[0].z;
  let mc = m_inv[2].x;
  let md = m_inv[2].z;
  let adjugate = mat3x3<f32>(
    vec3<f32>(md, 0.0, -mb),
    vec3<f32>(0.0, ma * md - mb * mc, 0.0),
    vec3<f32>(-mc, 0.0, ma),
  );
  let orient = select(-1.0, 1.0, ma * md - mb * mc >= 0.0);
  return RectLtcSample(
    ltc_clipped_sphere_form_factor(vec_ff),
    basis * (adjugate * vec_ff) * orient,
  );
}
`;

export interface KernelLtcRectAreaOptions {
  readonly manualBilinear?: boolean | undefined;
  readonly samplerIdent: string;
  readonly lambertTex?: string | undefined;
  readonly ggxTex?: string | undefined;
}

/**
 * Generates authoritative 64x64 Heitz LTC RectArea evaluation WGSL (`eval_rect_area_ltc_standard`
 * and `eval_rect_area_ltc_diffuse`), supporting both hardware filtering and `!float16Filterable`
 * manual bilinear `textureLoad` sampling (`LTC_MANUAL_BILINEAR`).
 */
export function kernelLtcRectAreaWgsl(options: KernelLtcRectAreaOptions): string {
  const lambertTex = options.lambertTex ?? 't_ltc_lambert';
  const ggxTex = options.ggxTex ?? 't_ltc_ggx';
  const sampleHelper =
    options.manualBilinear === true
      ? /* wgsl */ `
fn sample_ltc_lut_2d(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(tex, 0));
  let max_c = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = clamp(uv * vec2<f32>(dims) - vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(max_c));
  let lo = vec2<i32>(floor(coord));
  let hi = min(lo + vec2<i32>(1), max_c);
  let frac = fract(coord);
  let s00 = textureLoad(tex, lo, 0);
  let s10 = textureLoad(tex, vec2<i32>(hi.x, lo.y), 0);
  let s01 = textureLoad(tex, vec2<i32>(lo.x, hi.y), 0);
  let s11 = textureLoad(tex, hi, 0);
  return mix(mix(s00, s10, frac.x), mix(s01, s11, frac.x), frac.y);
}
`
      : /* wgsl */ `
fn sample_ltc_lut_2d(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(tex, ${options.samplerIdent}, uv, 0.0);
}
`;
  return /* wgsl */ `
${sampleHelper}
fn eval_rect_area_ltc_diffuse(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  base_diff: vec3<f32>,
  metallic: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
  two_sided: bool,
) -> vec3<f32> {
  let identity = mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
  let ltc = ltc_evaluate(n, v, world_pos, identity, light_pos, half_w, half_h, two_sided);
  // The LTC edge fit is already normalized by 1/(2*pi); do not divide by PI again.
  return light_color * (base_diff * (1.0 - metallic)) * ltc.form_factor;
}

fn eval_rect_area_ltc_standard(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  base_diff: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
  two_sided: bool,
) -> vec3<f32> {
  let r_eff = clamp(roughness, 0.04, 1.0);
  let uv = ltc_uv(n, v, r_eff);
  let mat_s = sample_ltc_lut_2d(${lambertTex}, uv);
  let fresnel_s = sample_ltc_lut_2d(${ggxTex}, uv);
  let m_inv = mat3x3<f32>(
    vec3<f32>(mat_s.x, 0.0, mat_s.y),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(mat_s.z, 0.0, mat_s.w),
  );
  let fresnel = f0 * fresnel_s.x + (vec3<f32>(spec_f90) - f0) * fresnel_s.y;
  let spec_ltc = ltc_evaluate(n, v, world_pos, m_inv, light_pos, half_w, half_h, two_sided);
  let diff = eval_rect_area_ltc_diffuse(
    n, v, world_pos, base_diff, metallic, light_pos, half_w, half_h, light_color, two_sided,
  );
  let spec = light_color * fresnel * spec_ltc.form_factor;
  return diff + spec;
}
`;
}

/**
 * Generates per-pixel atmospheric solar transmittance (`kernel_eval_solar_transmittance`)
 * evaluated on the primary directional sun light even when opaque fog is owned externally.
 */
export function kernelSolarTransmittanceWgsl(
  viewUniform: string,
  fnName = 'kernel_eval_solar_transmittance',
): string {
  return /* wgsl */ `
fn ${fnName}_sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}

fn ${fnName}(world_pos: vec3<f32>, to_sun: vec3<f32>) -> vec3<f32> {
  if (${viewUniform}.atmo_aerial[2].z <= 0.0) {
    return vec3<f32>(1.0);
  }
  let bottom_r = max(${viewUniform}.atmo_aerial[2].x, 1.0);
  let top_r = bottom_r + max(${viewUniform}.atmo_aerial[2].y, 0.1);
  var origin = world_pos * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(
      vec3<f32>(0.0, bottom_r + 0.001, 0.0),
      origin * ((bottom_r + 0.001) / orig_len),
      orig_len > 1e-4,
    );
  }
  let g_hit = ${fnName}_sphere_hit(origin, to_sun, bottom_r);
  if (g_hit.x > 0.0 && g_hit.y > 0.0) {
    return vec3<f32>(0.0);
  }
  let t_hit = ${fnName}_sphere_hit(origin, to_sun, top_r);
  if (t_hit.y <= 0.0) {
    return vec3<f32>(1.0);
  }
  let ray_b = ${viewUniform}.atmo_aerial[3].xyz;
  let hr = max(${viewUniform}.atmo_aerial[3].w, 1e-3);
  let mie_ext = ${viewUniform}.atmo_aerial[4].x + ${viewUniform}.atmo_aerial[4].y;
  let hm = max(${viewUniform}.atmo_aerial[4].z, 1e-3);
  let oz_b = ${viewUniform}.atmo_aerial[5].xyz;
  let oz_h = ${viewUniform}.atmo_aerial[5].w;
  let oz_w = max(${viewUniform}.atmo_aerial[6].x, 1e-3);
  let sun_steps = select(6u, u32(${viewUniform}.atmo_aerial[6].w), ${viewUniform}.atmo_aerial[6].w > 0.5);
  let s_start = max(t_hit.x, 0.0);
  let s_len = max(t_hit.y - s_start, 0.0);
  let s_ds = s_len / f32(sun_steps);
  var tau = vec3<f32>(0.0);
  for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
    let tp = origin + to_sun * (s_start + (f32(j) + 0.5) * s_ds);
    let th = max(length(tp) - bottom_r, 0.0);
    let t_ext =
      ray_b * exp(-th / hr) +
      vec3<f32>(mie_ext * exp(-th / hm)) +
      oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
    tau = tau + t_ext * s_ds;
  }
  return exp(-tau);
}
`;
}

/**
 * WebGL2 / GLES-safe 4-tap `textureLoad` bilinear depth compare on `texture_depth_2d_array`,
 * matching `packages/shader/src/shadow-pcf.wgsl:63-83` for Reverse-Z (`depthRef > stored`).
 */
export const KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL = /* wgsl */ `
fn shadow_sample_compare_2d_array_manual(
  shadow_map: texture_depth_2d_array,
  uv: vec2<f32>,
  layer: i32,
  depth_ref: f32,
) -> f32 {
  let dims = vec2<i32>(textureDimensions(shadow_map, 0));
  let max_c = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(coord));
  let lo = clamp(base, vec2<i32>(0), max_c);
  let hi = clamp(base + vec2<i32>(1), vec2<i32>(0), max_c);
  let stored = vec4<f32>(
    textureLoad(shadow_map, lo, layer, 0),
    textureLoad(shadow_map, vec2<i32>(hi.x, lo.y), layer, 0),
    textureLoad(shadow_map, vec2<i32>(lo.x, hi.y), layer, 0),
    textureLoad(shadow_map, hi, layer, 0),
  );
  let lit = select(vec4<f32>(0.0), vec4<f32>(1.0), (vec4<f32>(depth_ref) > stored) | (stored <= vec4<f32>(0.0)));
  let phase = fract(coord);
  return mix(mix(lit.x, lit.y, phase.x), mix(lit.z, lit.w, phase.x), phase.y);
}
`;

export interface KernelReverseZTypedShadowOptions {
  readonly compare: 'textureSampleCompareLevel' | 'textureSampleCompare';
  readonly pointShadow: boolean;
  readonly manualCompare2dArray?: boolean | undefined;
}

/**
 * Authoritative Reverse-Z 3-typed-array shadow receiver WGSL (`t_shadow_csm: texture_depth_2d_array`,
 * `t_shadow_spot: texture_depth_2d_array`, gated `t_shadow_point: texture_depth_cube_array`) with:
 * - Signed view-space Z (`-viewZ`) cascade selection (`pick_cascade_layer`, `DTL-P0-6`)
 * - Positive Reverse-Z receiver bias (`depthRef = proj.z + max(normalBias * (1 - nDotL), depthBias)`)
 * - `CompareFunction::Greater` hardware comparison and Reverse-Z PCSS/Vogel/Soft/Projected PCF.
 */
export function kernelReverseZTypedShadowWgsl(options: KernelReverseZTypedShadowOptions): string {
  const { compare, pointShadow, manualCompare2dArray = false } = options;
  const compare2dArrayExpr = manualCompare2dArray
    ? 'shadow_sample_compare_2d_array_manual(shadow_map, uv, layer, depth_ref)'
    : `${compare}(shadow_map, s_shadow, uv, layer, depth_ref)`;
  const pointShadowWgsl = pointShadow
    ? /* wgsl */ `
fn sample_shadow_cube_vogel(
  light_local: vec3<f32>,
  layer: i32,
  depth_ref: f32,
  radius_texels: f32,
  pixel_xy: vec2<f32>,
) -> f32 {
  if (radius_texels <= 0.0) {
    return ${compare}(t_shadow_point, s_shadow, light_local, layer, depth_ref);
  }
  let dir = normalize(light_local);
  let ref_axis = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(dir.x) > abs(dir.z));
  let tangent = normalize(cross(dir, ref_axis));
  let bitangent = cross(dir, tangent);
  let texel = radius_texels / max(f32(textureDimensions(t_shadow_point).x), 1.0);
  let rot = shadow_vogel_rotation(pixel_xy);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i = i + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    let sample_dir = dir + (tangent * off.x + bitangent * off.y) * texel;
    lit = lit + ${compare}(t_shadow_point, s_shadow, sample_dir, layer, depth_ref);
  }
  return lit * 0.2;
}

fn sample_point_shadow_pcf(
  cube_layer: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
  pixel_xy: vec2<f32>,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  let to_light = light_pos - world_pos;
  let raw_dist = max(length(to_light), 1e-4);
  let l_dir = to_light / raw_dist;
  let facing = select(-n, n, dot(n, to_light) >= 0.0);
  let face_res = max(f32(textureDimensions(t_shadow_point).x), 1.0);
  let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
  var d = (world_pos + facing * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let normal_off = facing * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  let largest = max(ad.x, max(ad.y, ad.z));
  if (!(largest >= near_z && largest <= far_z)) {
    return 1.0;
  }
  let safe_z = max(largest, near_z);
  // Reverse-Z perspective cube depth (near -> 1.0, far -> 0.0), matching kernelMat4Perspective.
  let ndc_z = clamp((near_z * (far_z - safe_z)) / max(safe_z * (far_z - near_z), 1e-5), 0.0, 1.0);
  let depth_ref = clamp(select(ndc_z + max(depth_bias, 0.0), ndc_z + 0.0005, ecs_bias_mode), 0.0, 1.0);
  return sample_shadow_cube_vogel(d, i32(cube_layer), depth_ref, 1.0, pixel_xy);
}
`
    : /* wgsl */ `
fn sample_point_shadow_pcf(
  _cube_layer: u32,
  _light_pos: vec3<f32>,
  _near_z: f32,
  _far_z: f32,
  _world_pos: vec3<f32>,
  _n: vec3<f32>,
  _depth_bias: f32,
  _normal_bias: f32,
  _pixel_xy: vec2<f32>,
) -> f32 {
  return 1.0;
}
`;
  const rawCsmHelpers =
    compare === 'textureSampleCompareLevel'
      ? /* wgsl */ `
fn shadow_dir_point_compare(
  texel_coord: vec2<i32>,
  layer: i32,
  origin_px: vec2<f32>,
  depth: f32,
  grad_px: vec2<f32>,
) -> f32 {
  let center_px = vec2<f32>(texel_coord) + vec2<f32>(0.5);
  let plane_dz = dot(grad_px, center_px - origin_px);
  let ref_d = clamp(depth + max(0.0, plane_dz), 0.0, 1.0);
  let stored = textureLoad(t_shadow_csm, texel_coord, layer, 0);
  return select(0.0, 1.0, ref_d > stored || stored <= 0.0);
}

fn shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  dims_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
) -> f32 {
  let layer = i32(cascade_idx);
  let base_texel = vec2<i32>(floor(origin_px));
  let hash = u32(max(base_texel.x, 0)) * 1664525u + u32(max(base_texel.y, 0)) * 1013904223u + (cascade_idx + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let lo_i = vec2<i32>(1);
  let hi_i = max(lo_i, vec2<i32>(dims_px) - vec2<i32>(2));
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) { return 1.0; }
      let avg_blocker = blocker_depth / f32(blocker_count);
      // Reverse-Z: closer blockers have larger depth than the receiver.
      let world_dist = max(0.0, avg_blocker - biased_depth) * depth_span;
      let tan_radius = select(0.00872665, u_view.shadow_pcss_params.x, u_view.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_view.shadow_pcss_params.y, u_view.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = SHADOW_PCSS_DISK_OFFSETS[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    let tap_i = clamp(base_texel + vec2<i32>(round(off)), lo_i, hi_i);
    let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
    let plane_dz = dot(grad_px, tap_center - origin_px);
    if (is_raw) {
      let raw_d = textureLoad(t_shadow_csm, tap_i, layer, 0);
      let corr_d = raw_d - max(0.0, plane_dz);
      if (raw_d > 0.0 && raw_d <= 1.0 && corr_d > biased_depth) {
        blocker_depth = blocker_depth + corr_d;
        blocker_count = blocker_count + 1u;
      }
    } else {
      let tap_ref = clamp(biased_depth + max(0.0, plane_dz), 0.0, 1.0);
      let stored = textureLoad(t_shadow_csm, tap_i, layer, 0);
      lit_sum = lit_sum + select(0.0, 1.0, tap_ref > stored || stored <= 0.0);
    }
  }
  return lit_sum / f32(compare_taps);
}
`
      : '';
  const dirSampleBody =
    compare === 'textureSampleCompareLevel'
      ? /* wgsl */ `
  if (filter_profile == 4u || filter_profile == 5u) {
    let lit = shadow_dir_pcss(
      origin_px, cascade_idx, base_depth, grad_px, dims_px, world_texel, depth_span, filter_profile,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 1u && !use_plane_grad) {
    let lit = shadow_sample_compare_2d_array(
      t_shadow_csm, (floor(origin_px) + vec2<f32>(0.5)) / dims_px, layer, base_depth,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 7u) {
    let phase = fract(origin_px + vec2<f32>(0.5));
    let base_i = vec2<i32>(floor(origin_px + vec2<f32>(0.5)));
    let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
    let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
    let hi_i = max(vec2<i32>(dims_px) - vec2<i32>(1), vec2<i32>(0));
    var sum_s = 0.0;
    for (var s = 0u; s < 16u; s = s + 1u) {
      let sx = i32(s & 3u);
      let sy = i32(s >> 2u);
      let tc = clamp(base_i + vec2<i32>(sx - 2, sy - 2), vec2<i32>(0), hi_i);
      sum_s = sum_s + shadow_dir_point_compare(tc, layer, origin_px, base_depth, grad_px) * wx[sx] * wy[sy];
    }
    return vec2<f32>(sum_s / 9.0, select(0.0, 1.0, in_bounds));
  }
  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = shadow_vogel_rotation(pixel_xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }
  let max_px = max(dims_px - vec2<f32>(1.0), vec2<f32>(0.0));
  var sum_t = 0.0;
  for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
    var off = vec2<f32>(0.0);
    if (grid_side > 0u) {
      let gx = i32(ti % grid_side) - grid_half;
      let gy = i32(ti / grid_side) - grid_half;
      off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
    } else if (tap_count > 1u) {
      let pt = SHADOW_VOGEL_OFFSETS[ti];
      off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    }
    let tap_uv = clamp(layer_uv + off, tile_min_uv, tile_max_uv);
    if (!use_plane_grad && smooth_scale <= 0.0) {
      sum_t = sum_t + shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, base_depth);
      continue;
    }
    let pos = tap_uv * dims_px - vec2<f32>(0.5);
    let base_p = floor(pos);
    let phase_p = fract(pos);
    let lo_p = clamp(base_p, vec2<f32>(0.0), max_px);
    let hi_p = clamp(base_p + vec2<f32>(1.0), vec2<f32>(0.0), max_px);
    let stored = vec4<f32>(
      textureLoad(t_shadow_csm, vec2<i32>(lo_p), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(hi_p), layer, 0),
    );
    let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
    let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
    let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
    let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
    let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
    let lit_proj = select(
      clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
      vec4<f32>(1.0),
      stored <= vec4<f32>(0.0),
    );
    let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
    let weights = vec4<f32>(
      (1.0 - phase_p.x) * (1.0 - phase_p.y),
      phase_p.x * (1.0 - phase_p.y),
      (1.0 - phase_p.x) * phase_p.y,
      phase_p.x * phase_p.y,
    );
    sum_t = sum_t + dot(lit_v, weights);
  }
  return vec2<f32>(sum_t / f32(tap_count), select(0.0, 1.0, in_bounds));
`
      : /* wgsl */ `
  if (filter_profile == 1u) {
    let lit = shadow_sample_compare_2d_array(t_shadow_csm, layer_uv, layer, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum_v = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(layer_uv + off, tile_min_uv, tile_max_uv);
    let plane_dz = dot(grad, tap_uv - layer_uv);
    let tap_d = clamp(base_depth + max(0.0, plane_dz), 0.0, 1.0);
    sum_v = sum_v + shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, tap_d);
  }
  return vec2<f32>(sum_v * 0.2, select(0.0, 1.0, in_bounds));
`;

  return /* wgsl */ `
fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}

const SHADOW_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0000000000),
  vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982),
  vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);

const SHADOW_PCSS_DISK_OFFSETS = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

${DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL}
${manualCompare2dArray ? KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL : ''}

fn shadow_sample_compare_2d_array(
  shadow_map: texture_depth_2d_array,
  uv: vec2<f32>,
  layer: i32,
  depth_ref: f32,
) -> f32 {
  return ${compare2dArrayExpr};
}

fn shadow_biased_receiver_depth(
  receiver_depth: f32,
  normal_bias: f32,
  depth_bias: f32,
  ndotl: f32,
) -> f32 {
  return receiver_depth + max(normal_bias * (1.0 - clamp(ndotl, 0.0, 1.0)), depth_bias);
}

fn shadow_vogel_rotation(pixel: vec2<f32>) -> vec2<f32> {
  let noise = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715))));
  let angle = noise * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle));
}

// Signed view-space Z depth (-viewZ) for CSM cascade selection (DTL-P0-6),
// falling back to radial distance only when view_mat is zeroed.
fn shadow_view_depth(world_pos: vec3<f32>, fallback_dist: f32) -> f32 {
  let vz_row = vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z);
  if (dot(vz_row, vz_row) < 1e-6) {
    return fallback_dist;
  }
  let view_z = (u_view.view_mat * vec4<f32>(world_pos, 1.0)).z;
  return max(-view_z, 0.0);
}

fn pick_cascade_layer(view_depth: f32, count: u32) -> u32 {
  var layer: u32 = count - 1u;
  if (count > 1u) {
    if (view_depth < u_view.cascade_splits.x) {
      layer = 0u;
    } else if (count > 2u && view_depth < u_view.cascade_splits.y) {
      layer = 1u;
    } else if (count > 3u && view_depth < u_view.cascade_splits.z) {
      layer = 2u;
    }
  }
  return layer;
}

// Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_layer_uv) in Reverse-Z [1, 0].
fn calc_receiver_plane_gradient(cascade_idx: u32, n: vec3<f32>) -> vec2<f32> {
  let m = u_view.cascade_vp[cascade_idx];
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

${rawCsmHelpers}

fn decode_light_shadow_params(extra: vec4<f32>) -> vec3<f32> {
  if (extra.z < -0.5) {
    let packed = u32(round(-extra.z) - 1.0);
    let sh_int = f32(packed & 511u) * (1.0 / 511.0);
    let nbias = f32(packed >> 9u) * 0.0001;
    return vec3<f32>(sh_int, extra.w, nbias);
  }
  return vec3<f32>(clamp(extra.z, 0.0, 1.0), u_view.ground_color_bias.w, u_view.clip_meta.y);
}

fn sample_cascade_pcf(
  cascade_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  pixel_xy: vec2<f32>,
  is_directional: bool,
  depth_bias: f32,
  normal_bias: f32,
) -> vec2<f32> {
  let render_flags = u_view.view_flags.x;
  let raw_profile = render_flags & 0xfu;
  let filter_profile = select(raw_profile, 6u, raw_profile == 0u);
  let projected_receiver = is_directional && (render_flags & 2048u) != 0u && filter_profile == 6u;
  let effective_normal_bias = select(normal_bias, 0.0, projected_receiver);
  let shadow_clip = u_view.cascade_vp[cascade_idx] * vec4<f32>(world_pos + n * effective_normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let layer = i32(cascade_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let tile_min_uv = texel * 0.5;
  let tile_max_uv = vec2<f32>(1.0) - texel * 0.5;
  let layer_uv = clamp(tile_uv, tile_min_uv, tile_max_uv);
  if (!is_directional) {
    let base_d = clamp(shadow_ndc.z + max(depth_bias, 0.0), 0.0, 1.0);
    let c_off_x = vec2<f32>(texel.x, 0.0);
    let c_off_y = vec2<f32>(0.0, texel.y);
    var s_sum = shadow_sample_compare_2d_array(t_shadow_csm, layer_uv, layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv + c_off_x, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv - c_off_x, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv + c_off_y, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv - c_off_y, tile_min_uv, tile_max_uv), layer, base_d);
    return vec2<f32>(s_sum * 0.2, select(0.0, 1.0, in_bounds));
  }
  let use_plane_grad = (render_flags & 16u) == 0u && !projected_receiver;
  let grad = select(vec2<f32>(0.0), calc_receiver_plane_gradient(cascade_idx, n), use_plane_grad);
  let grad_px = grad / dims_px;
  let origin_px = layer_uv * dims_px;
  let m_sh = u_view.cascade_vp[cascade_idx];
  let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sx_sh = max(length(r0_sh), 1e-6);
  let sz_sh = max(length(r2_sh), 1e-6);
  let world_texel = (2.0 / sx_sh) / dims_px.x;
  let depth_span = 1.0 / sz_sh;
  let abs_nz_sh = abs(dot(r2_sh, n)) / sz_sh;
  let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
  let normal_sep = select(
    0.0,
    effective_normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && effective_normal_bias > 0.0,
  );
  let bias_overlap = select(0.0, min(caster_bias, normal_sep), use_plane_grad);
  // Reverse-Z positive receiver bias: adding bias moves receiver closer to light (depth -> 1.0).
  let depth_ref = shadow_biased_receiver_depth(shadow_ndc.z, 0.0, max(depth_bias, 0.0), abs_nz_sh);
  let base_depth = clamp(depth_ref - bias_overlap, 0.0, 1.0);
${dirSampleBody}
}

// Perspective Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_layer_uv) in Reverse-Z [1, 0].
fn calc_spot_receiver_plane_gradient(
  m: mat4x4<f32>,
  shadow_clip: vec4<f32>,
  shadow_ndc: vec3<f32>,
  n: vec3<f32>,
) -> vec3<f32> {
  let inv_w = 1.0 / max(abs(shadow_clip.w), 1e-5);
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let r3 = vec3<f32>(m[0].w, m[1].w, m[2].w);
  let grad_u = (r0 - shadow_ndc.x * r3) * (0.5 * inv_w);
  let grad_v = -(r1 - shadow_ndc.y * r3) * (0.5 * inv_w);
  let grad_z = (r2 - shadow_ndc.z * r3) * inv_w;
  let nz_scale = abs(dot(grad_z, n));
  let uv_cross = cross(grad_u, grad_v);
  let det_n = dot(uv_cross, n);
  let uv_cross_len = length(uv_cross);
  if (!(uv_cross_len > 1e-12)) {
    return vec3<f32>(0.0, 0.0, nz_scale);
  }
  let num = vec2<f32>(
    dot(cross(grad_v, n), grad_z),
    dot(cross(n, grad_u), grad_z),
  );
  let denom = max(abs(det_n), uv_cross_len * 0.0872665);
  let grad_uv = num * select(-1.0, 1.0, det_n >= 0.0) / denom;
  return vec3<f32>(grad_uv, nz_scale);
}

fn sample_spot_shadow_pcf(
  spot_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  l_dir: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
  pixel_xy: vec2<f32>,
) -> vec2<f32> {
  let m_spot = u_view.spot_shadow_vp[spot_idx];
  let shadow_clip = m_spot * vec4<f32>(world_pos + n * normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = shadow_clip.w > 1e-5 &&
    tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let layer = i32(spot_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_spot, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let layer_uv = clamp(tile_uv, min_uv, max_uv);
  let use_plane_grad = (u_view.view_flags.x & 16u) == 0u;
  let grad_info = select(
    vec3<f32>(0.0),
    calc_spot_receiver_plane_gradient(m_spot, shadow_clip, shadow_ndc, n),
    use_plane_grad,
  );
  let grad = grad_info.xy;
  let nz_scale = grad_info.z;
  let texel_dz = max(abs(grad.x) * texel.x, abs(grad.y) * texel.y);
  let nol = abs(dot(l_dir, n));
  let ue_slope = clamp(sqrt(max(1.0 - nol * nol, 0.0)) / max(nol, 1e-4), 0.0, 2.0);
  let slope_sep = max(2.0 * texel_dz, (0.75 + 0.75 * ue_slope) * texel_dz + 0.00015 * (1.0 + ue_slope));
  let normal_sep = select(0.0, normal_bias * nz_scale, normal_bias > 0.0);
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let base_depth = clamp(
    shadow_biased_receiver_depth(shadow_ndc.z, 0.0, max(depth_bias, 0.0), nol) + receiver_slope_bias,
    0.0,
    1.0,
  );
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(layer_uv + off, min_uv, max_uv);
    let tap_d = clamp(base_depth + max(0.0, dot(grad, tap_uv - layer_uv)), 0.0, 1.0);
    sum = sum + shadow_sample_compare_2d_array(t_shadow_spot, tap_uv, layer, tap_d);
  }
  return vec2<f32>(sum * 0.2, select(0.0, 1.0, in_bounds));
}

${pointShadowWgsl}

fn eval_dir_shadow_unified(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  cam_dist: f32,
  pixel_xy: vec2<f32>,
  is_primary: bool,
  fixed_slot: u32,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let view_depth = shadow_view_depth(world_pos, cam_dist);
  var chosen: u32 = fixed_slot;
  var cascade_count: u32 = 1u;
  var want_blend = false;
  var blend_start = 0.0;
  var split_dist = 1.0;
  if (is_primary) {
    cascade_count = max(1u, min(u_view.light_meta.w, 4u));
    chosen = pick_cascade_layer(view_depth, cascade_count);
    let blend_frac = clamp(u_view.cascade_splits.w, 0.0, 0.5);
    var prev_dist = 0.0;
    split_dist = u_view.cascade_splits.x;
    if (chosen == 1u) {
      prev_dist = u_view.cascade_splits.x;
      split_dist = u_view.cascade_splits.y;
    } else if (chosen == 2u) {
      prev_dist = u_view.cascade_splits.y;
      split_dist = u_view.cascade_splits.z;
    }
    let span = max(split_dist - prev_dist, 1e-4);
    blend_start = split_dist - span * blend_frac;
    want_blend = blend_frac > 0.001 && chosen + 1u < cascade_count && view_depth > blend_start && view_depth <= split_dist;
  }
  var s0 = vec2<f32>(1.0, 0.0);
  var s1 = vec2<f32>(1.0, 0.0);
  var need_second = false;
  for (var pass_i: u32 = 0u; pass_i < 2u; pass_i = pass_i + 1u) {
    if (pass_i == 1u && !need_second) {
      break;
    }
    let sp = sample_cascade_pcf(
      chosen + pass_i, world_pos, n, pixel_xy, true, depth_bias, normal_bias,
    );
    if (pass_i == 0u) {
      s0 = sp;
      need_second = is_primary && chosen + 1u < cascade_count && (want_blend || s0.y <= 0.5);
    } else {
      s1 = sp;
    }
  }
  if (s0.y > 0.5) {
    if (want_blend && s1.y > 0.5) {
      let t = smoothstep(blend_start, split_dist, view_depth);
      return mix(s0.x, s1.x, t);
    }
    return s0.x;
  }
  return select(1.0, s1.x, is_primary && s1.y > 0.5);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32, pixel_xy: vec2<f32>) -> f32 {
  return eval_dir_shadow_unified(
    world_pos, n, cam_dist, pixel_xy, true, 0u, u_view.ground_color_bias.w, u_view.clip_meta.y,
  );
}

// Cube shadow of one light: [cube layer 0..3 (or -1), base slot, near, far].
fn point_shadow_for(light_idx: u32) -> vec4<f32> {
  for (var s: u32 = 0u; s < 4u; s = s + 1u) {
    let entry = u_view.point_shadows[s];
    if (entry.x == f32(light_idx)) {
      return vec4<f32>(f32(s), entry.y, entry.z, entry.w);
    }
  }
  return vec4<f32>(-1.0, 0.0, 0.0, 0.0);
}

// Dedicated spot shadow slot [0..7] for one light, or -1 when it casts none.
fn spot_shadow_for(light_idx: u32) -> i32 {
  let want_idx = i32(light_idx);
  let a = u_view.spot_shadow_lights[0];
  if (a.x == want_idx) { return 0; }
  if (a.y == want_idx) { return 1; }
  if (a.z == want_idx) { return 2; }
  if (a.w == want_idx) { return 3; }
  let b = u_view.spot_shadow_lights[1];
  if (b.x == want_idx) { return 4; }
  if (b.y == want_idx) { return 5; }
  if (b.z == want_idx) { return 6; }
  if (b.w == want_idx) { return 7; }
  return -1;
}
`;
}

/**
 * WebGL2 / GLES-safe Reverse-Z 2-typed-array shadow receiver for `uniformPbrShader`
 * (`t_shadow_csm: texture_depth_2d_array` + `t_shadow_spot: texture_depth_2d_array`):
 * - Uses 4-tap `textureLoad` manual depth compare (`shadow-pcf.wgsl:63-83`)
 * - Selects CSM cascades by signed view-space Z (`-viewZ`, `DTL-P0-6`)
 * - Positive Reverse-Z receiver bias + Reverse-Z PCSS blocker search.
 */
export function kernelUniformFallbackReverseZShadowWgsl(): string {
  return /* wgsl */ `
${KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL}

fn fb_calc_receiver_plane_gradient(m: mat4x4<f32>, n: vec3<f32>) -> vec2<f32> {
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

const FB_SHADOW_PCSS_DISK = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

fn fb_shadow_view_depth(world_pos: vec3<f32>) -> f32 {
  let vz_row = vec3<f32>(u_scene.view_mat[0].z, u_scene.view_mat[1].z, u_scene.view_mat[2].z);
  if (dot(vz_row, vz_row) < 1e-6) {
    return length(world_pos - u_scene.camera_pos_exposure.xyz);
  }
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  return max(-view_z, 0.0);
}

fn fb_shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  dims_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
) -> f32 {
  let layer = i32(cascade_idx);
  let base_texel = vec2<i32>(floor(origin_px));
  let hash = u32(max(base_texel.x, 0)) * 1664525u + u32(max(base_texel.y, 0)) * 1013904223u + (cascade_idx + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let lo_i = vec2<i32>(1);
  let hi_i = max(lo_i, vec2<i32>(dims_px) - vec2<i32>(2));
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) {
        return 1.0;
      }
      let avg_blocker = blocker_depth / f32(blocker_count);
      let world_dist = max(0.0, avg_blocker - biased_depth) * depth_span;
      let tan_radius = select(0.00872665, u_scene.shadow_pcss_params.x, u_scene.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_scene.shadow_pcss_params.y, u_scene.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = FB_SHADOW_PCSS_DISK[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    let tap_i = clamp(base_texel + vec2<i32>(round(off)), lo_i, hi_i);
    let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
    let plane_dz = dot(grad_px, tap_center - origin_px);
    let stored_d = textureLoad(t_shadow_csm, tap_i, layer, 0);
    if (is_raw) {
      let corr_d = stored_d - max(0.0, plane_dz);
      if (stored_d > 0.0 && stored_d <= 1.0 && corr_d > biased_depth) {
        blocker_depth = blocker_depth + corr_d;
        blocker_count = blocker_count + 1u;
      }
    } else {
      let tap_ref = clamp(biased_depth + max(0.0, plane_dz), 0.0, 1.0);
      lit_sum = lit_sum + select(0.0, 1.0, tap_ref > stored_d || stored_d <= 0.0);
    }
  }
  return lit_sum / f32(compare_taps);
}

fn fb_sample_dir_cascade(cascade_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> vec2<f32> {
  let m_sh = u_scene.cascade_vp[cascade_idx];
  let normal_bias = u_scene.shadow_meta.w;
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return vec2<f32>(1.0, 0.0);
  }
  let layer = i32(cascade_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let filter_profile = filter_flags & 0xfu;
  let use_plane_grad = (filter_flags & 16u) == 0u;
  let grad = select(vec2<f32>(0.0), fb_calc_receiver_plane_gradient(m_sh, geom_n), use_plane_grad);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = length(r2_sh);
  let abs_nz_sh = abs(dot(r2_sh, geom_n)) / max(sz_sh, 1e-6);
  let slope_sep = 2.0 * max(abs(grad.x) * texel.x, abs(grad.y) * texel.y);
  let normal_sep = select(
    0.0,
    normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && normal_bias > 0.0,
  );
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let ref_d = clamp(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0) + receiver_slope_bias, 0.0, 1.0);
  if (filter_profile == 4u || filter_profile == 5u) {
    let grad_px = grad / dims_px;
    let origin_px = suv * dims_px;
    let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
    let sx_sh = max(length(r0_sh), 1e-6);
    let world_texel = (2.0 / sx_sh) / dims_px.x;
    let depth_span = 1.0 / max(sz_sh, 1e-6);
    let lit_pcss = fb_shadow_dir_pcss(
      origin_px, cascade_idx, ref_d, grad_px, dims_px, world_texel, depth_span, filter_profile,
    );
    return vec2<f32>(lit_pcss, 1.0);
  }
  let tap_count = select(5u, 1u, filter_profile == 1u);
  var lit = 0.0;
  for (var tap = 0u; tap < tap_count; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    let tap_ref = select(
      ref_d,
      clamp(ref_d + max(0.0, dot(grad, tap_uv - suv)), 0.0, 1.0),
      tap > 0u,
    );
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_csm, tap_uv, layer, tap_ref);
  }
  return vec2<f32>(lit * select(0.2, 1.0, filter_profile == 1u), 1.0);
}

fn fb_sample_spot_shadow(slot_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let m_sh = u_scene.cascade_vp[slot_idx];
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * max(u_scene.shadow_meta.w, 0.02), 1.0);
  if (sh_clip.w <= 1e-5) {
    return 1.0;
  }
  let sh_ndc = sh_clip.xyz / sh_clip.w;
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  if (tile_uv.x < 0.002 || tile_uv.x > 0.998 || tile_uv.y < 0.002 || tile_uv.y > 0.998 || sh_ndc.z < 0.0 || sh_ndc.z > 1.0) {
    return 1.0;
  }
  let encoded_layer = u32(max(u_scene.cascade_atlas_rect[slot_idx].w, 0.0) + 0.5);
  let dir_count = u32(max(u_scene.shadow_params.x, 0.0) + 0.5);
  let fallback_layer = select(0u, slot_idx - dir_count, slot_idx >= dir_count);
  let layer = i32(select(fallback_layer, encoded_layer - 1u, encoded_layer > 0u));
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_spot, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let ref_d = clamp(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0005), 0.0, 1.0);
  var lit = 0.0;
  for (var tap = 0u; tap < 5u; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_spot, tap_uv, layer, ref_d);
  }
  return lit * 0.2;
}

fn fb_sample_dir_shadow(world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let cascade_count = max(1u, min(u32(u_scene.shadow_params.x + 0.5), 4u));
  let view_depth = fb_shadow_view_depth(world_pos);
  var chosen: u32 = cascade_count - 1u;
  if (cascade_count > 1u) {
    if (view_depth < u_scene.cascade_splits.x) {
      chosen = 0u;
    } else if (cascade_count > 2u && view_depth < u_scene.cascade_splits.y) {
      chosen = 1u;
    } else if (cascade_count > 3u && view_depth < u_scene.cascade_splits.z) {
      chosen = 2u;
    }
  }
  let max_attempts = min(2u, cascade_count - chosen);
  for (var attempt = 0u; attempt < max_attempts; attempt = attempt + 1u) {
    let s = fb_sample_dir_cascade(chosen + attempt, world_pos, geom_n);
    if (s.y > 0.5) {
      return s.x;
    }
  }
  return 1.0;
}
`;
}

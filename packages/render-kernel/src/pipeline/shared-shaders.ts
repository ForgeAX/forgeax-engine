import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelSurfaceMaterialInput,
} from './types.js';

// Shared shader programs and vertex input layouts for the desktop and Standard pipelines.

// Each pipeline owns its descriptor arrays, including the public Standard layouts.
export function standardVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 48,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
      ],
    },
  ];
}

export function skinnedVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 80,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
        { shaderLocation: 5, offset: 64, format: 'float32x4' },
      ],
    },
  ];
}

export function debugLineVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 28,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x4' },
      ],
    },
  ];
}

export const KERNEL_FULLSCREEN_OUTPUT = /* wgsl */ `struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};`;

export const KERNEL_FULLSCREEN_VERTEX = /* wgsl */ `@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}`;

export const KERNEL_FULLSCREEN_TRIANGLE = /* wgsl */ `${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}`;

const KERNEL_VIEW_FIELDS = /* wgsl */ `  view_proj: mat4x4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_splits: vec4<f32>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_bias: vec4<f32>,
  light_meta: vec4<u32>,
  shadow_atlas_meta: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,`;

export function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  return mode === 'linear' ? 3 : 0;
}

/** CPU writer for the shared prefix of both ViewUniform shader layouts. */
export class KernelViewUniform {
  readonly f32: Float32Array;
  private readonly u32: Uint32Array;
  readonly bytes: Uint8Array;

  constructor(byteLength: number) {
    const buffer = new ArrayBuffer(byteLength);
    this.f32 = new Float32Array(buffer);
    this.u32 = new Uint32Array(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  begin(camera: Pick<KernelStandardCameraInput, 'viewProj' | 'position' | 'exposure'>): void {
    const f = this.f32;
    f.fill(0);
    f.set(camera.viewProj);
    f[100] = camera.position[0];
    f[101] = camera.position[1];
    f[102] = camera.position[2];
    f[103] = camera.exposure ?? 1;
  }

  cascade(index: number, vp: Float32Array | undefined): void {
    const base = 16 + index * 16;
    if (vp) this.f32.set(vp, base);
    else this.f32[base] = this.f32[base + 5] = this.f32[base + 10] = this.f32[base + 15] = 1;
  }

  atlas(tiled: boolean, inverseSize: number, z: number, w: number): void {
    const f = this.f32;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = tiled ? (c & 1) * 0.5 : 0;
      f[base + 1] = tiled ? (c >> 1) * 0.5 : 0;
      f[base + 2] = tiled ? 0.5 : 1;
      f[base + 3] = tiled ? 0.5 : 1;
    }
    f[116] = f[117] = inverseSize;
    f[118] = z;
    f[119] = w;
  }

  atlasGrid(cols: number, rows: number, invW: number, invH: number): void {
    const f = this.f32;
    const cSafe = Math.max(1, cols);
    const rSafe = Math.max(1, rows);
    const wScale = 1 / cSafe;
    const hScale = 1 / rSafe;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = (c % cSafe) * wScale;
      f[base + 1] = Math.floor(c / cSafe) * hScale;
      f[base + 2] = wScale;
      f[base + 3] = hScale;
    }
    f[116] = invW;
    f[117] = invH;
    f[118] = cSafe;
    f[119] = rSafe;
  }

  skylight(
    sky: readonly [number, number, number],
    intensity: number,
    ground: readonly [number, number, number],
    bias: number,
    direction: readonly [number, number, number] = [0, 1, 0],
  ): void {
    const f = this.f32;
    f[104] = sky[0];
    f[105] = sky[1];
    f[106] = sky[2];
    f[107] = intensity;
    f[108] = ground[0];
    f[109] = ground[1];
    f[110] = ground[2];
    f[111] = bias;
    f[129] = direction[0];
    f[130] = direction[1];
    f[131] = direction[2];
  }

  lights(count: number, shadow: boolean, shadowIndex: number, cascadeCount: number): void {
    this.u32[112] = count;
    this.u32[113] = shadow ? 1 : 0;
    this.u32[114] = shadowIndex;
    this.u32[115] = cascadeCount;
  }

  fog(fog?: KernelStandardFogInput): void {
    const f = this.f32;
    f[120] = fog?.color[0] ?? 0;
    f[121] = fog?.color[1] ?? 0;
    f[122] = fog?.color[2] ?? 0;
    f[123] = fogModeToCode(fog?.mode);
    f[124] = fog?.density ?? 0.02;
    f[125] = fog?.heightFalloff ?? 0;
    f[126] = fog?.near ?? 10;
    f[127] = fog?.far ?? 100;
    f[128] = fog?.maxOpacity ?? 1;
  }
}

export const KERNEL_STANDARD_VIEW_UNIFORM = /* wgsl */ `struct ViewUniform {
${KERNEL_VIEW_FIELDS}
  clip_plane: vec4<f32>,
  env_meta: vec4<f32>,
  light_extra: array<vec4<f32>, 48>,
  view_mat: mat4x4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};`;

export const KERNEL_SCENE_OBJECT = /* wgsl */ `struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};`;

function writeKernelPhysicalUniform(out: Float32Array, input: KernelSurfaceMaterialInput): void {
  out[15] = input.sheen ?? 0;
  if (out.length < 32) return;
  out[24] = input.clearcoat ?? 0;
  out[25] = input.clearcoatRoughness ?? 0;
  out[26] = input.sheenRoughness ?? 1;
  out[27] = input.ior ?? 1.5;
  out[28] = input.sheenColor?.[0] ?? 0;
  out[29] = input.sheenColor?.[1] ?? 0;
  out[30] = input.sheenColor?.[2] ?? 0;
  out[31] = input.transmission ?? 0;
  if (out.length < 36) return;
  out[32] = input.anisotropy ?? 0;
  out[33] = input.anisotropyRotation ?? 0;
  out[34] = input.specularIntensity ?? 1;
  out[35] = 0;
}

export function writeKernelMaterialUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
  transparent: boolean,
  hasNormalMap: boolean,
  extraFlags = 0,
): void {
  out[0] = input.baseColor[0];
  out[1] = input.baseColor[1];
  out[2] = input.baseColor[2];
  out[3] = input.baseColor[3];
  out[4] = input.roughness ?? 0.5;
  out[5] = input.metallic ?? 0;
  out[6] = input.alphaCutoff ?? 0.5;
  out[7] =
    (transparent ? 1 : 0) |
    (input.alphaMode === 'mask' ? 2 : 0) |
    (hasNormalMap ? 4 : 0) |
    extraFlags;
  out[8] = input.emissive?.[0] ?? 0;
  out[9] = input.emissive?.[1] ?? 0;
  out[10] = input.emissive?.[2] ?? 0;
  out[11] = input.occlusionStrength ?? 1;
  out[12] = input.normalScale ?? 1;
  out[13] = out[14] = 0;
  writeKernelPhysicalUniform(out, input);
}

export const KERNEL_STANDARD_MATERIAL_UNIFORM = /* wgsl */ `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
};`;

// Bloom parameters are threshold, intensity and inverse texture dimensions.
export const WGSL_KERNEL_BLOOM_EXTRACT_H = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn bright_pass(c: vec3<f32>, thresh: f32) -> vec3<f32> {
  if (thresh < 0.0) { return max(c, vec3<f32>(0.0)); }
  let lum = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let contrib = max(lum - thresh, 0.0) / max(lum, 1e-4);
  return max(c * contrib, vec3<f32>(0.0));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dx = vec2<f32>(u_bloom.params.z * 1.5, 0.0);
  let t = u_bloom.params.x;
  var acc = bright_pass(textureSample(t_src, s_src, in.uv).rgb, t) * 0.227027;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx).rgb, t) * 0.1945946;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx).rgb, t) * 0.1945946;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx * 2.0).rgb, t) * 0.1216216;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx * 2.0).rgb, t) * 0.1216216;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx * 3.0).rgb, t) * 0.0702703;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx * 3.0).rgb, t) * 0.0702703;
  return vec4<f32>(acc, 1.0);
}
`;

const KERNEL_PBR_BINDINGS_BODY = /* wgsl */ `${KERNEL_SCENE_OBJECT}
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow: texture_depth_2d;
@group(2) @binding(3) var s_shadow: sampler_comparison;`;

const KERNEL_SKIN_BINDING = /* wgsl */ `
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;`;

export function kernelPbrBindings(skinned: boolean, extraVec4Count?: number): string {
  const matStruct =
    extraVec4Count !== undefined && extraVec4Count > 0
      ? `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  extra: array<vec4<f32>, ${extraVec4Count}>,
};`
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const base = `${matStruct}\n${KERNEL_PBR_BINDINGS_BODY}`;
  return skinned ? `${base}${KERNEL_SKIN_BINDING}` : base;
}

export const KERNEL_WGSL_PERTURB_NORMAL_ARB = /* wgsl */ `fn perturb_normal_arb(
  q0: vec3<f32>,
  q1: vec3<f32>,
  st0: vec2<f32>,
  st1: vec2<f32>,
  surf_norm: vec3<f32>,
  map_n: vec3<f32>,
) -> vec3<f32> {
  let n = surf_norm;
  let frame_sign = select(-1.0, 1.0, dot(cross(q0, q1), n) >= 0.0);
  let q1perp = cross(q1, n) * frame_sign;
  let q0perp = cross(n, q0) * frame_sign;
  let t_vec = q1perp * st0.x + q0perp * st1.x;
  let b_vec = q1perp * st0.y + q0perp * st1.y;
  let det = max(dot(t_vec, t_vec), dot(b_vec, b_vec));
  if (det <= 1e-12) {
    return n;
  }
  let inv_max = inverseSqrt(det);
  return normalize(t_vec * (map_n.x * inv_max) + b_vec * (map_n.y * inv_max) + n * map_n.z);
}

fn decode_tangent_normal(
  n_sample_raw: vec3<f32>,
  normal_scale: vec2<f32>,
  geom_n: vec3<f32>,
  world_t: vec4<f32>,
  dpos_dx: vec3<f32>,
  dpos_dy: vec3<f32>,
  duv_dx: vec2<f32>,
  duv_dy: vec2<f32>,
) -> vec3<f32> {
  let n_xy_raw = n_sample_raw.xy * 2.0 - vec2<f32>(1.0);
  let n_z_raw = select(
    n_sample_raw.z * 2.0 - 1.0,
    sqrt(max(0.0, 1.0 - dot(n_xy_raw, n_xy_raw))),
    n_sample_raw.z < 0.001,
  );
  let n_ts = vec3<f32>(n_xy_raw * normal_scale, max(n_z_raw, 1e-4));
  if (abs(world_t.w) > 0.5) {
    let raw_t = world_t.xyz - geom_n * dot(world_t.xyz, geom_n);
    let t_len = length(raw_t);
    if (t_len > 1e-5) {
      let t_vec = raw_t / t_len;
      let b_vec = cross(geom_n, t_vec) * world_t.w;
      return normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
    }
    return geom_n;
  }
  return perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts);
}`;

export const KERNEL_WGSL_IBL_ENERGY_COMP = /* wgsl */ `fn env_approximate_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  let uv = clamp(vec2<f32>(roughness, ndotv), vec2<f32>(0.0), vec2<f32>(1.0));
  let r = uv.x * vec4<f32>(-1.0, -0.0275, -0.572, 0.022)
    + vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * uv.y)) * r.x + r.y;
  let energy = 1.0 - 0.55 * uv.x;
  let bias = clamp(1.04 * a004 + r.w, 0.0, energy);
  return vec2<f32>(energy - bias, bias);
}

fn eval_ibl_multiscatter(
  base: vec3<f32>,
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  ao: f32,
  env_rad: vec3<f32>,
  env_irr: vec3<f32>,
  spec_scale: f32,
) -> vec3<f32> {
  let r2 = roughness * roughness;
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
  let multi_d = single_d * favg_d * ems / max(vec3<f32>(1.0) - ems * favg_d, vec3<f32>(1e-6));
  let single_m = base * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
  let multi_m = single_m * favg_m * ems / max(vec3<f32>(1.0) - ems * favg_m, vec3<f32>(1e-6));
  let single = mix(single_d, single_m, metallic);
  let multi = mix(multi_d, multi_m, metallic);
  let spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
  let ibl_spec = (env_rad * single * spec_ao + env_irr * multi * ao) * spec_scale;
  let kd = max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let ibl_diff = base * kd * env_irr * ao;
  return ibl_diff + ibl_spec;
}`;

export const KERNEL_WGSL_PBR_BRDF = /* wgsl */ `fn d_ggx(ndoth: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-4);
  let denom = ndoth * ndoth * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 1e-6);
}

fn g_schlick_ggx(ndotx: f32, k: f32) -> f32 {
  return ndotx / max(ndotx * (1.0 - k) + k, 1e-5);
}

fn f_schlick(cos_theta: f32, f0: vec3<f32>) -> vec3<f32> {
  let f90 = clamp(50.0 * max(f0.r, max(f0.g, f0.b)), 0.0, 1.0);
  return f0 + (vec3<f32>(f90) - f0) * pow(clamp(1.0 - cos_theta, 0.0, 1.0), 5.0);
}

fn d_ggx_aniso(ndoth: f32, tdoth: f32, bdoth: f32, at: f32, ab: f32) -> f32 {
  let a2 = at * ab;
  let v = vec3<f32>(ab * tdoth, at * bdoth, a2 * ndoth);
  let v2 = dot(v, v);
  let w2 = a2 / max(v2, 1e-7);
  return a2 * w2 * w2 * (1.0 / PI);
}

fn v_ggx_smith_aniso(
  ndotv: f32,
  ndotl: f32,
  tdotv: f32,
  bdotv: f32,
  tdotl: f32,
  bdotl: f32,
  at: f32,
  ab: f32,
) -> f32 {
  let gv = ndotl * length(vec3<f32>(at * tdotv, ab * bdotv, ndotv));
  let gl = ndotv * length(vec3<f32>(at * tdotl, ab * bdotl, ndotl));
  return 0.5 / max(gv + gl, 1e-5);
}

fn eval_pbr_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let k_direct = ((roughness + 1.0) * (roughness + 1.0)) * 0.125;
  let d_term = d_ggx(ndoth, alpha_r);
  let g_term = g_schlick_ggx(ndotv, k_direct) * g_schlick_ggx(ndotl, k_direct);
  let f_term = f_schlick(hdotv, f0);
  let spec = (d_term * g_term * f_term) / max(4.0 * ndotv * ndotl, 0.001);
  let kd = (vec3<f32>(1.0) - f_term) * (1.0 - metallic);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}

fn eval_pbr_brdf_aniso(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = max(roughness * roughness, 0.002);
  let at = mix(alpha_r, 1.0, anisotropy * anisotropy);
  let ab = alpha_r;
  let tdoth = dot(aniso_t, h);
  let bdoth = dot(aniso_b, h);
  let tdotv = dot(aniso_t, v);
  let bdotv = dot(aniso_b, v);
  let tdotl = dot(aniso_t, l);
  let bdotl = dot(aniso_b, l);
  let d_term = d_ggx_aniso(ndoth, tdoth, bdoth, at, ab);
  let v_term = v_ggx_smith_aniso(ndotv, ndotl, tdotv, bdotv, tdotl, bdotl, at, ab);
  let f_term = f_schlick(hdotv, f0);
  let spec = d_term * v_term * f_term;
  let kd = (vec3<f32>(1.0) - f_term) * (1.0 - metallic);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}

fn d_charlie(sheen_rough: f32, ndoth: f32) -> f32 {
  let inv_r = 1.0 / max(sheen_rough * sheen_rough, 0.0049);
  let cos2h = ndoth * ndoth;
  let sin2h = max(1.0 - cos2h, 0.0078125);
  return (2.0 + inv_r) * pow(sin2h, inv_r * 0.5) / (2.0 * PI);
}

fn v_neubelt(ndotv: f32, ndotl: f32) -> f32 {
  return 1.0 / max(4.0 * (ndotl + ndotv - ndotl * ndotv), 0.001);
}

fn ltc_edge_form_factor(v1: vec3<f32>, v2: vec3<f32>) -> vec3<f32> {
  let x = dot(v1, v2);
  let y = abs(x);
  let a = (0.0145206 * y + 0.4965155) * y + 0.8543985;
  let b = (y + 4.1616724) * y + 3.4175940;
  let vv = a / b;
  let theta_sintheta = select(inverseSqrt(max(1.0 - x * x, 1e-7)) * 0.5 - vv, vv, x > 0.0);
  return cross(v1, v2) * theta_sintheta;
}

fn ltc_clipped_form_factor(f: vec3<f32>) -> f32 {
  let l = length(f);
  return max((l * l + f.z) / (l + 1.0), 0.0);
}

fn eval_rect_area_light(
  n: vec3<f32>,
  v: vec3<f32>,
  p: vec3<f32>,
  base_diff: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
) -> vec3<f32> {
  let p0 = light_pos + half_w - half_h;
  let p1 = light_pos - half_w - half_h;
  let p2 = light_pos - half_w + half_h;
  let p3 = light_pos + half_w + half_h;
  let light_n = cross(p1 - p0, p3 - p0);
  if (dot(light_n, p - p0) < 0.0) {
    return vec3<f32>(0.0);
  }
  let t1_raw = v - n * dot(v, n);
  let t1_len = length(t1_raw);
  let fallback_axis = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
  let t1 = select(normalize(cross(fallback_axis, n)), t1_raw / t1_len, t1_len > 1e-4);
  let t2 = -cross(n, t1);
  let basis_t = transpose(mat3x3<f32>(t1, t2, n));
  let d0 = basis_t * (p0 - p);
  let d1 = basis_t * (p1 - p);
  let d2 = basis_t * (p2 - p);
  let d3 = basis_t * (p3 - p);
  let c0 = normalize(d0);
  let c1 = normalize(d1);
  let c2 = normalize(d2);
  let c3 = normalize(d3);
  let ff_d =
    ltc_edge_form_factor(c0, c1) +
    ltc_edge_form_factor(c1, c2) +
    ltc_edge_form_factor(c2, c3) +
    ltc_edge_form_factor(c3, c0);
  let diff_val = ltc_clipped_form_factor(ff_d);
  let inv_r = 1.0 / max(roughness, 0.06);
  let s0 = normalize(vec3<f32>(d0.x * inv_r, d0.y * inv_r, d0.z));
  let s1 = normalize(vec3<f32>(d1.x * inv_r, d1.y * inv_r, d1.z));
  let s2 = normalize(vec3<f32>(d2.x * inv_r, d2.y * inv_r, d2.z));
  let s3 = normalize(vec3<f32>(d3.x * inv_r, d3.y * inv_r, d3.z));
  let ff_s =
    ltc_edge_form_factor(s0, s1) +
    ltc_edge_form_factor(s1, s2) +
    ltc_edge_form_factor(s2, s3) +
    ltc_edge_form_factor(s3, s0);
  let spec_val = ltc_clipped_form_factor(ff_s);
  let fr = f0 + (vec3<f32>(spec_f90) - f0) * pow(clamp(1.0 - ndotv, 0.0, 1.0), 5.0);
  return light_color * (base_diff * (1.0 - metallic) * diff_val + fr * spec_val);
}

fn eval_physical_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  clearcoat: f32,
  cc_rough: f32,
  sheen: f32,
  sheen_color: vec3<f32>,
  sheen_rough: f32,
  transmission: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let base_diff = base * (1.0 - transmission);
  var out = select(
    eval_pbr_brdf(n, v, l, base_diff, f0, roughness, metallic, ndotv),
    eval_pbr_brdf_aniso(n, v, l, base_diff, f0, roughness, metallic, ndotv, anisotropy, aniso_t, aniso_b),
    anisotropy > 0.001,
  );
  if (sheen > 0.0 || clearcoat > 0.0) {
    let h_raw = l + v;
    let h_len = length(h_raw);
    let h = select(n, h_raw / h_len, h_len > 1e-5);
    let ndoth = max(dot(n, h), 0.0);
    if (sheen > 0.0) {
      let sheen_brdf = sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, ndotl) * ndotl;
      let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
      let albedo_scale = clamp(1.0 - sheen * sheen_max * 0.35, 0.0, 1.0);
      out = out * albedo_scale + sheen_brdf;
    }
    if (clearcoat > 0.0) {
      let hdotv = max(dot(h, v), 0.0);
      let cc_a = cc_rough * cc_rough;
      let cc_k = ((cc_rough + 1.0) * (cc_rough + 1.0)) * 0.125;
      let cc_d = d_ggx(ndoth, cc_a);
      let cc_g = g_schlick_ggx(ndotv, cc_k) * g_schlick_ggx(ndotl, cc_k);
      let cc_f = 0.04 + 0.96 * pow(clamp(1.0 - hdotv, 0.0, 1.0), 5.0);
      let cc_spec = (cc_d * cc_g * cc_f) / max(4.0 * ndotv * ndotl, 0.001) * ndotl;
      let cc_fv = 0.04 + 0.96 * pow(clamp(1.0 - ndotv, 0.0, 1.0), 5.0);
      out = out * (1.0 - clearcoat * cc_fv) + vec3<f32>(clearcoat * cc_spec);
    }
  }
  return out;
}`;

export function kernelWgslTransformUv(matUniform: string, fnName = 'transform_mat_uv'): string {
  return /* wgsl */ `fn ${fnName}(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    ${matUniform}.uv_xform0.x * uv.x + ${matUniform}.uv_xform0.z * uv.y + ${matUniform}.uv_xform1.x,
    ${matUniform}.uv_xform0.y * uv.x + ${matUniform}.uv_xform0.w * uv.y + ${matUniform}.uv_xform1.y,
  );
}`;
}

export function kernelWgslApplyFog(viewUniform: string, fnName = 'apply_view_fog'): string {
  return /* wgsl */ `fn ${fnName}(hdr_in: vec3<f32>, world_pos: vec3<f32>) -> vec3<f32> {
  let fog_mode = u32(max(${viewUniform}.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  let dist = length(world_pos - ${viewUniform}.camera_pos_exposure.xyz);
  let density = max(${viewUniform}.fog_params1.x, 0.0);
  let falloff = max(${viewUniform}.fog_params1.y, 0.0);
  let f_near = ${viewUniform}.fog_params1.z;
  let f_far = max(${viewUniform}.fog_params1.w, f_near + 0.001);
  let max_op = clamp(${viewUniform}.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let h_scale = exp(-max(world_pos.y, 0.0) * falloff);
    fog_f = 1.0 - exp(-dist * density * h_scale);
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  let fog_hdr = ${viewUniform}.fog_params0.rgb * ${viewUniform}.camera_pos_exposure.w;
  return mix(hdr_in, fog_hdr, fog_f);
}`;
}

const KERNEL_SKIN_INPUTS = /* wgsl */ `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`;

const KERNEL_SKIN_MATRIX = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      var blended_aff = blended;
      blended_aff[0].w = 0.0;
      blended_aff[1].w = 0.0;
      blended_aff[2].w = 0.0;
      blended_aff[3].w = 1.0;
      skin_mat = obj.world * blended_aff;
    } else {
      skin_mat = blended;
    }
  }`;

export function kernelPbrVertex(
  skinned: boolean,
  withVertexColor = false,
  withVertexIndex = false,
): string {
  const transform = skinned ? 'skin_mat' : 'obj.world';
  const tangentBlock = withVertexColor
    ? `  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }`
    : `  let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  out.world_t = vec4<f32>(t_norm, select(1.0, tangent.w, abs(tangent.w) > 0.5));`;
  return /* wgsl */ `struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) tint: vec4<f32>,${withVertexColor ? '\n  @location(5) v_color: vec3<f32>,' : ''}
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}${withVertexIndex ? '\n  @builtin(vertex_index) vertex_idx: u32,' : ''}
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let wp = ${transform} * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let c0 = (${transform})[0].xyz;
  let c1 = (${transform})[1].xyz;
  let c2 = (${transform})[2].xyz;
  let wn = cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
${tangentBlock}
  out.uv = uv;
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  return out;
}`;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
): string {
  return /* wgsl */ `fn sample_cascade_pcf(cascade_idx: u32, world_pos: vec3<f32>, n: vec3<f32>) -> vec2<f32> {
  let bias_scale = 0.04 * (1.0 + f32(cascade_idx) * 0.6);
  let shadow_clip = u_view.cascade_vp[cascade_idx] * vec4<f32>(world_pos + n * bias_scale, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.cascade_atlas_rect[cascade_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel;
  let max_uv = rect.xy + rect.zw - texel;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let cmp_depth = shadow_ndc.z - u_view.ground_color_bias.w * (1.0 + f32(cascade_idx) * 0.45);
  var sum = ${compare}(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return vec2<f32>(sum * 0.2, select(0.0, 1.0, in_bounds));
}

fn sample_point_shadow_pcf(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
) -> f32 {
  let d = (world_pos + n * 0.04) - light_pos;
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) {
      face = 0u;
      z_eye = d.x;
      ndc_xy = vec2<f32>(d.z, d.y) / z_eye;
    } else {
      face = 1u;
      z_eye = -d.x;
      ndc_xy = vec2<f32>(-d.z, d.y) / z_eye;
    }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) {
      face = 2u;
      z_eye = d.y;
      ndc_xy = vec2<f32>(d.x, d.z) / z_eye;
    } else {
      face = 3u;
      z_eye = -d.y;
      ndc_xy = vec2<f32>(d.x, -d.z) / z_eye;
    }
  } else {
    if (d.z >= 0.0) {
      face = 4u;
      z_eye = d.z;
      ndc_xy = vec2<f32>(-d.x, d.y) / z_eye;
    } else {
      face = 5u;
      z_eye = -d.z;
      ndc_xy = vec2<f32>(d.x, d.y) / z_eye;
    }
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (far_z * (safe_z - near_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = ndc_z - u_view.ground_color_bias.w;
  var sum = ${compare}(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return select(1.0, sum * 0.2, in_range);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let cascade_count = max(1u, min(u_view.light_meta.w, 4u));
  var chosen: u32 = cascade_count - 1u;
  if (cascade_count > 1u) {
    if (cam_dist <= u_view.cascade_splits.x) {
      chosen = 0u;
    } else if (cascade_count > 2u && cam_dist <= u_view.cascade_splits.y) {
      chosen = 1u;
    } else if (cascade_count > 3u && cam_dist <= u_view.cascade_splits.z) {
      chosen = 2u;
    }
  }
  let s0 = sample_cascade_pcf(chosen, world_pos, n);
  if (s0.y > 0.5) {
    return s0.x;
  }
  if (chosen + 1u < cascade_count) {
    let s1 = sample_cascade_pcf(chosen + 1u, world_pos, n);
    return select(1.0, s1.x, s1.y > 0.5);
  }
  return 1.0;
}

${KERNEL_WGSL_PBR_BRDF}`;
}

const KERNEL_PUNCTUAL_SHADOW = /* wgsl */ `
      if (in.recv_shadow > 0.5 && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        if (kind == 1u) {
          if (extra.x >= 0.0) {
            let p_slot = u32(floor(extra.x * 0.25));
            let p_sh_int = clamp(extra.x - f32(p_slot) * 4.0, 0.0, 1.0);
            let p_near = max(extra.z, 0.02);
            let p_far = max(extra.w, p_near + 0.5);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, in.world_pos, geom_n);
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (light.flags_meta.z > 0u) {
          let slot = min(light.flags_meta.z - 1u, 3u);
          let sp = sample_cascade_pcf(slot, in.world_pos, geom_n);
          if (sp.y > 0.5) {
            atten = atten * mix(1.0, sp.x, clamp(extra.z, 0.0, 1.0));
          }
        }
      }`;

// The geometry and normal inputs have been sampled by the material fragment.
export function kernelPbrDirectLighting(
  localShadows: boolean,
  extendedLights = false,
  physical = false,
): string {
  const maxLights = extendedLights ? '48u' : '16u';
  const decayBlock = extendedLights
    ? `      let extra = u_view.light_extra[i];
      let decay = extra.y;
      if (decay <= 0.0) {
        atten = 1.0;
      } else if (abs(decay - 2.0) < 0.001) {
        atten = 1.0 / dist_sq;
      } else {
        atten = 1.0 / pow(max(dist, 0.05), decay);
      }`
    : `      atten = 1.0 / dist_sq;`;
  const spotBlock = extendedLights
    ? `        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);`
    : `        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);`;
  const physicalSetup = physical
    ? `  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let f0_dielectric = vec3<f32>(min(ior_r * ior_r, 1.0) * clamp(specular_intensity, 0.0, 2.0));
  let spec_f90 = mix(clamp(specular_intensity, 0.0, 1.0), 1.0, metallic);
  let f0 = mix(f0_dielectric, base, metallic);
  let clearcoat = clamp(u_mat.physical0.x, 0.0, 1.0);
  let cc_rough = clamp(u_mat.physical0.y, 0.045, 1.0);
  let sheen = clamp(u_mat.normal_extra.w, 0.0, 1.0);
  let sheen_rough = clamp(u_mat.physical0.z, 0.07, 1.0);
  let sheen_color = u_mat.physical1.rgb;
  let transmission = clamp(u_mat.physical1.w, 0.0, 1.0);
  let anisotropy = clamp(u_mat.physical2.x, 0.0, 1.0);
  let aniso_rot = u_mat.physical2.y;
  var aniso_t = vec3<f32>(1.0, 0.0, 0.0);
  var aniso_b = vec3<f32>(0.0, 1.0, 0.0);
  if (anisotropy > 0.001) {
    let has_wt = abs(in.world_t.w) > 0.5 && dot(in.world_t.xyz, in.world_t.xyz) > 1e-6;
    let fallback_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
    let raw_t = select(cross(fallback_up, n), in.world_t.xyz - n * dot(in.world_t.xyz, n), has_wt);
    let raw_t_len = length(raw_t);
    let base_t = select(vec3<f32>(1.0, 0.0, 0.0), raw_t / raw_t_len, raw_t_len > 1e-6);
    let base_b = cross(n, base_t) * select(1.0, in.world_t.w, has_wt);
    let ca = cos(aniso_rot);
    let sa = sin(aniso_rot);
    let rot_t = base_t * ca + base_b * sa;
    let rot_t_len = length(rot_t);
    aniso_t = select(base_t, rot_t / rot_t_len, rot_t_len > 1e-6);
    aniso_b = normalize(cross(n, aniso_t));
  }`
    : `  let f0 = mix(vec3<f32>(0.04), base, metallic);`;
  const brdfCall = physical
    ? `eval_physical_brdf(n, v, l, base, f0, roughness, metallic, ndotv, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b)`
    : `eval_pbr_brdf(n, v, l, base, f0, roughness, metallic, ndotv)`;
  return /* wgsl */ `  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let v = to_cam / max(cam_dist, 1e-5);
  let ndotv = max(dot(n, v), 0.001);
${physicalSetup}

  let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist), in.recv_shadow > 0.5);
  let light_count = min(u_view.light_meta.x, ${maxLights});
  let shadow_idx = u_view.light_meta.z;

  var direct = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < light_count; i = i + 1u) {
    let light = s_lights[i];
    let kind = light.flags_meta.x;${
      physical && extendedLights
        ? `
    if (kind == 3u) {
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = u_view.light_extra[i];
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      direct = direct + eval_rect_area_light(
        n, v, in.world_pos, base * (1.0 - transmission), f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      );
      continue;
    }`
        : ''
    }
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var atten = 1.0;
    if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      if (i == shadow_idx && light.flags_meta.y != 0u) {
        let dir_sh_int = clamp(u_view.light_extra[i].z, 0.0, 1.0);
        atten = mix(1.0, dir_shadow, dir_sh_int);
      }
    } else {
      let to_light = light.position_range.xyz - in.world_pos;
      let dist_sq = max(dot(to_light, to_light), 0.0025);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
${decayBlock}
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8) {
        let ratio = dist / rng;
        let win = clamp(1.0 - ratio * ratio * ratio * ratio, 0.0, 1.0);
        atten = atten * win * win;
      }
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
${spotBlock}
        atten = atten * cone;
      }${localShadows ? KERNEL_PUNCTUAL_SHADOW : ''}
    }
    if (atten > 0.0) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten;
      direct = direct + ${brdfCall} * radiance;
    }
  }`;
}

function kernelShadowShader(skinned: boolean): string {
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
};
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? KERNEL_SKIN_BINDING : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> @builtin(position) vec4<f32> {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  return u_view.light_vp * (${skinned ? 'skin_mat' : 'obj.world'} * vec4<f32>(pos, 1.0));
}
`;
}

export const WGSL_KERNEL_SHADOW_DEPTH = kernelShadowShader(false);
export const WGSL_KERNEL_SHADOW_SKINNED = kernelShadowShader(true);

export const WGSL_KERNEL_SHADOW_MASKED = /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
};
${KERNEL_STANDARD_MATERIAL_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

struct ShadowMaskedVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) alpha_mul: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @builtin(instance_index) inst: u32,
) -> ShadowMaskedVsOut {
  let obj = s_objects[s_instance_rows[inst]];
  var out: ShadowMaskedVsOut;
  out.pos = u_view.light_vp * (obj.world * vec4<f32>(pos, 1.0));
  out.uv = uv;
  out.alpha_mul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  return out;
}

@fragment
fn fs_shadow_masked(in: ShadowMaskedVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  if ((mat_flags & 2u) != 0u && tex_a <= u_mat.pbr_params.z) {
    discard;
  }
}
`;

export const WGSL_KERNEL_SKYBOX = /* wgsl */ `
struct SkyUniform {
  inv_view_proj: mat4x4<f32>,
  zenith_intensity: vec4<f32>,
  horizon_pad: vec4<f32>,
  ground_pad: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_sky: SkyUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.ndc = p[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let near_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
  let far_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
  let dir = normalize(far_w.xyz / max(abs(far_w.w), 1e-5) - near_w.xyz / max(abs(near_w.w), 1e-5));
  let y = dir.y;
  var col = u_sky.horizon_pad.rgb;
  if (y >= 0.0) {
    col = mix(u_sky.horizon_pad.rgb, u_sky.zenith_intensity.rgb, pow(clamp(y, 0.0, 1.0), 0.65));
  } else {
    col = mix(u_sky.horizon_pad.rgb, u_sky.ground_pad.rgb, pow(clamp(-y, 0.0, 1.0), 0.5));
  }
  return vec4<f32>(col * u_sky.zenith_intensity.w, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_BLUR_V = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dy = vec2<f32>(0.0, u_bloom.params.w * 1.5);
  var acc = textureSample(t_src, s_src, in.uv).rgb * 0.227027;
  acc = acc + textureSample(t_src, s_src, in.uv + dy).rgb * 0.1945946;
  acc = acc + textureSample(t_src, s_src, in.uv - dy).rgb * 0.1945946;
  acc = acc + textureSample(t_src, s_src, in.uv + dy * 2.0).rgb * 0.1216216;
  acc = acc + textureSample(t_src, s_src, in.uv - dy * 2.0).rgb * 0.1216216;
  acc = acc + textureSample(t_src, s_src, in.uv + dy * 3.0).rgb * 0.0702703;
  acc = acc + textureSample(t_src, s_src, in.uv - dy * 3.0).rgb * 0.0702703;
  return vec4<f32>(acc, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_COMPOSITE = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_bloom: texture_2d<f32>;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let b = textureSample(t_bloom, s_bloom, in.uv).rgb * u_bloom.params.y;
  return vec4<f32>(b, 1.0);
}
`;

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  const sample = (uv: string) =>
    fixedMip
      ? `textureSampleLevel(t_ldr, s_ldr, ${uv}, 0.0)`
      : `textureSample(t_ldr, s_ldr, ${uv})`;
  return /* wgsl */ `
struct FxaaUniform {
  inv_size: vec4<f32>,${fixedMip ? '' : ' // x=1/w, y=1/h'}
};
@group(0) @binding(0) var t_ldr: texture_2d<f32>;
@group(0) @binding(1) var s_ldr: sampler;
@group(0) @binding(2) var<uniform> u_fxaa: FxaaUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let px = u_fxaa.inv_size.xy;
  let center = textureSample(t_ldr, s_ldr, in.uv);
  let rgb_nw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, -px.y)).rgb;
  let rgb_ne = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, -px.y)).rgb;
  let rgb_sw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, px.y)).rgb;
  let rgb_se = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, px.y)).rgb;
  let l_m = luma(center.rgb);
  let l_nw = luma(rgb_nw);
  let l_ne = luma(rgb_ne);
  let l_sw = luma(rgb_sw);
  let l_se = luma(rgb_se);
  let l_min = min(l_m, min(min(l_nw, l_ne), min(l_sw, l_se)));
  let l_max = max(l_m, max(max(l_nw, l_ne), max(l_sw, l_se)));
  if (l_max - l_min < max(0.0312, l_max * 0.125)) {
    return center;
  }
  var dir = vec2<f32>(-((l_nw + l_ne) - (l_sw + l_se)), (l_nw + l_sw) - (l_ne + l_se));
  let dir_reduce = max((l_nw + l_ne + l_sw + l_se) * 0.03125, 0.0078125);
  let rcp_dir_min = 1.0 / (min(abs(dir.x), abs(dir.y)) + dir_reduce);
  dir = clamp(dir * rcp_dir_min, vec2<f32>(-8.0), vec2<f32>(8.0)) * px;
  let rgba_a = 0.5 * (
    ${sample('in.uv + dir * (1.0 / 3.0 - 0.5)')} +
    ${sample('in.uv + dir * (2.0 / 3.0 - 0.5)')}
  );
  let rgba_b = rgba_a * 0.5 + 0.25 * (
    ${sample('in.uv + dir * -0.5')} +
    ${sample('in.uv + dir * 0.5')}
  );
  let l_b = luma(rgba_b.rgb);
  return select(rgba_b, rgba_a, l_b < l_min || l_b > l_max);
}
`;
}

export function kernelDebugLinesShader(): string {
  return /* wgsl */ `
struct DebugViewUniform {
  view_proj: mat4x4<f32>,
  exposure: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: DebugViewUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) color: vec4<f32>) -> VsOut {
  var o: VsOut;
  o.pos = u_view.view_proj * vec4<f32>(pos, 1.0);
  o.color = color;
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color.rgb * u_view.exposure.x, in.color.a);
}
`;
}

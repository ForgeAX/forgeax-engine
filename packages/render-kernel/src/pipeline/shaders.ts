// Cross-backend WGSL shader sources for the built-in KernelStandardPipeline.
// Supports Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn (RhiPhysicalExecutor), and
// Browser WebGL2 WASM closure (uniform-buffer PBR fallback + identical Skybox/Bloom/Tonemap/FXAA).

import {
  debugLineVertexLayout,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_VIEW_UNIFORM,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  skinnedVertexLayout,
  standardVertexLayout,
} from './shared-shaders.js';

export {
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SKYBOX,
} from './shared-shaders.js';

export const KERNEL_VERTEX_LAYOUT_STANDARD = standardVertexLayout();

export const KERNEL_VERTEX_LAYOUT_SKINNED = skinnedVertexLayout();

export const KERNEL_VERTEX_LAYOUT_DEBUG_LINES = debugLineVertexLayout();

const PBR_LIGHTING = kernelPbrLighting('textureSampleCompareLevel');
const DIRECT_LIGHTING = kernelPbrDirectLighting(true, true);

function standardPbrShader(skinned: boolean): string {
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${kernelPbrBindings(skinned)}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${kernelPbrVertex(skinned, true)}

${PBR_LIGHTING}

fn apply_view_fog(hdr_in: vec3<f32>, world_pos: vec3<f32>) -> vec3<f32> {
  let fog_mode = u32(max(u_view.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  let dist = length(world_pos - u_view.camera_pos_exposure.xyz);
  let density = u_view.fog_params1.x;
  let falloff = u_view.fog_params1.y;
  let f_near = u_view.fog_params1.z;
  let f_far = max(u_view.fog_params1.w, f_near + 0.001);
  let max_op = clamp(u_view.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let h_scale = exp(-max(world_pos.y, 0.0) * max(falloff, 0.0));
    fog_f = 1.0 - exp(-dist * density * h_scale);
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    fog_f = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  let fog_hdr = u_view.fog_params0.rgb * u_view.camera_pos_exposure.w;
  return mix(hdr_in, fog_hdr, fog_f);
}

fn transform_mat_uv(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    u_mat.uv_xform0.x * uv.x + u_mat.uv_xform0.z * uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * uv.x + u_mat.uv_xform0.w * uv.y + u_mat.uv_xform1.y,
  );
}

fn perturb_normal_arb(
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

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha < u_mat.pbr_params.z) {
    discard;
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos), unlit_raw, skip_fog);
    return vec4<f32>(unlit_hdr, alpha);
  }

  let raw_n = normalize(in.world_n);
  let geom_n = select(-raw_n, raw_n, is_front);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    let n_sample = n_sample_raw * 2.0 - vec3<f32>(1.0);
    let n_ts = vec3<f32>(n_sample.xy * u_mat.normal_extra.xy, max(n_sample.z, 1e-4));
    if (abs(in.world_t.w) > 0.5) {
      let raw_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let t_len = length(raw_t);
      if (t_len > 1e-5) {
        let t_vec = raw_t / t_len;
        let b_vec = cross(geom_n, t_vec) * in.world_t.w;
        n = normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
      }
    } else {
      n = perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts);
    }
  }

  let roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;

${DIRECT_LIGHTING}

  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
  var ambient = base * (1.0 - metallic) * hemi * u_view.sky_color_intensity.w * ao;
  if (u_view.env_meta.x > 0.0) {
    let f_ibl = f0 + (max(vec3<f32>(1.0 - roughness), f0) - f0) * pow(clamp(1.0 - ndotv, 0.0, 1.0), 5.0);
    let r_dir = reflect(-v, n);
    let mip = clamp(roughness * u_view.env_meta.y, 0.0, u_view.env_meta.y);
    let env_spec = textureSampleLevel(t_env_cube, s_env_cube, r_dir, mip).rgb * u_view.env_meta.x * u_mat.normal_extra.z;
    let env_diff = base * (1.0 - metallic) * (vec3<f32>(1.0) - f_ibl) * hemi * u_view.sky_color_intensity.w;
    ambient = (env_diff + env_spec * f_ibl * (1.0 - roughness * 0.45)) * ao;
  }
  let lit_raw = (ambient + direct + emissive) * u_view.camera_pos_exposure.w;
  let hdr = select(apply_view_fog(lit_raw, in.world_pos), lit_raw, skip_fog);
  return vec4<f32>(hdr, alpha);
}
`;
}

export const WGSL_KERNEL_4BGL_PBR = standardPbrShader(false);
export const WGSL_KERNEL_4BGL_PBR_SKINNED = standardPbrShader(true);

export interface Kernel4BglCustomSurfaceOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
  readonly fsSurfaceWgsl: string;
  readonly unlit?: boolean;
}

/**
 * Composes a custom 4-BGL surface WGSL program sharing the exact View/Scene/Instance bindings,
 * 48-light Cook-Torrance GGX lighting, shadow PCF, HDR IBL, and fog of `WGSL_KERNEL_4BGL_PBR`.
 */
export function buildKernel4BglCustomSurfaceWgsl(options: Kernel4BglCustomSurfaceOptions): string {
  const base = options.skinned ? WGSL_KERNEL_4BGL_PBR_SKINNED : WGSL_KERNEL_4BGL_PBR;
  const extraCount = Math.max(1, options.extraVec4Count);
  let code = base.replace(
    `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
};`,
    `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  extra: array<vec4<f32>, ${extraCount}>,
};`,
  );

  if (options.helperWgsl !== undefined && options.helperWgsl.length > 0) {
    code = code.replace('struct VsOut {', `${options.helperWgsl}\nstruct VsOut {`);
  }

  if (options.vsDeformWgsl !== undefined && options.vsDeformWgsl.length > 0) {
    if (options.skinned) {
      code = code.replace(
        '  let wp = skin_mat * vec4<f32>(pos, 1.0);',
        `  var local_pos = pos;\n${options.vsDeformWgsl}\n  let wp = skin_mat * vec4<f32>(local_pos, 1.0);`,
      );
    } else {
      code = code.replace(
        '  let wp = obj.world * vec4<f32>(pos, 1.0);',
        `  var local_pos = pos;\n${options.vsDeformWgsl}\n  let wp = obj.world * vec4<f32>(local_pos, 1.0);`,
      );
    }
  }

  const fsHeadTarget = `  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha < u_mat.pbr_params.z) {
    discard;
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos), unlit_raw, skip_fog);
    return vec4<f32>(unlit_hdr, alpha);
  }

  let raw_n = normalize(in.world_n);
  let geom_n = select(-raw_n, raw_n, is_front);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    let n_sample = n_sample_raw * 2.0 - vec3<f32>(1.0);
    let n_ts = vec3<f32>(n_sample.xy * u_mat.normal_extra.xy, max(n_sample.z, 1e-4));
    if (abs(in.world_t.w) > 0.5) {
      let raw_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let t_len = length(raw_t);
      if (t_len > 1e-5) {
        let t_vec = raw_t / t_len;
        let b_vec = cross(geom_n, t_vec) * in.world_t.w;
        n = normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
      }
    } else {
      n = perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts);
    }
  }

  let roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;`;

  const fsHeadReplacement = `  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let raw_n = normalize(in.world_n);
  let geom_n = select(-raw_n, raw_n, is_front);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    let n_sample = n_sample_raw * 2.0 - vec3<f32>(1.0);
    let n_ts = vec3<f32>(n_sample.xy * u_mat.normal_extra.xy, max(n_sample.z, 1e-4));
    if (abs(in.world_t.w) > 0.5) {
      let raw_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let t_len = length(raw_t);
      if (t_len > 1e-5) {
        let t_vec = raw_t / t_len;
        let b_vec = cross(geom_n, t_vec) * in.world_t.w;
        n = normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
      }
    } else {
      n = perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts);
    }
  }
  var roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
${options.fsSurfaceWgsl}
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  if ((mat_flags & 2u) != 0u && alpha < alpha_cutoff) {
    discard;
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  if (${options.unlit === true ? 'true' : '(mat_flags & 8u) != 0u'}) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos), unlit_raw, skip_fog);
    return vec4<f32>(unlit_hdr, alpha);
  }`;

  return code.replace(fsHeadTarget, fsHeadReplacement);
}

/** Uniform-buffer 3D PBR shader requiring zero storage buffers (runs identically on WebGL2 WASM). */
export const WGSL_KERNEL_UNIFORM_PBR = /* wgsl */ `
const PI: f32 = 3.14159265359;
struct DrawUniform {
  view_proj: mat4x4<f32>,
  world: mat4x4<f32>,
  base_color: vec4<f32>,
  emissive_rough_metal: vec4<f32>,
  light_dir_exposure: vec4<f32>,
  light_color_intensity: vec4<f32>,
  ambient_color_intensity: vec4<f32>,
  camera_pos_metallic: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) _tangent: vec4<f32>,
) -> VsOut {
  let wp = u_draw.world * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_draw.view_proj * wp;
  o.world_pos = wp.xyz;
  let wn = (u_draw.world * vec4<f32>(normal, 0.0)).xyz;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 1.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let tex = textureSample(t_albedo, s_albedo, in.uv);
  let base = tex.rgb * u_draw.base_color.rgb;
  let alpha = clamp(tex.a * u_draw.base_color.a, 0.0, 1.0);
  var hdr = vec3<f32>(0.0);
  if (u_draw.camera_pos_metallic.w < -0.5) {
    hdr = base * u_draw.light_dir_exposure.w;
  } else {
    let n = normalize(in.world_n);
    let v = normalize(u_draw.camera_pos_metallic.xyz - in.world_pos);
    let l_raw = u_draw.light_dir_exposure.xyz;
    let l_len = length(l_raw);
    let l = select(vec3<f32>(0.0, 1.0, 0.0), -l_raw / l_len, l_len > 1e-5);
    let ndotl = max(dot(n, l), 0.0);
    let roughness = clamp(u_draw.emissive_rough_metal.w, 0.045, 1.0);
    let metallic = clamp(u_draw.camera_pos_metallic.w, 0.0, 1.0);
    let h = normalize(l + v);
    let ndoth = max(dot(n, h), 0.0);
    let spec_pow = mix(96.0, 8.0, roughness);
    let f0 = mix(vec3<f32>(0.04), base, metallic);
    let spec = f0 * pow(ndoth, spec_pow) * (0.25 + 0.75 * (1.0 - roughness));
    let diff = base * (1.0 - metallic) * (1.0 / PI);
    let radiance = u_draw.light_color_intensity.rgb * u_draw.light_color_intensity.w;
    let direct = (diff + spec) * radiance * ndotl;
    let ambient = base * u_draw.ambient_color_intensity.rgb * u_draw.ambient_color_intensity.w;
    hdr = (ambient + direct + u_draw.emissive_rough_metal.rgb) * u_draw.light_dir_exposure.w;
  }
  let fog_mode = u32(max(u_draw.fog_params0.w, 0.0) + 0.5);
  if (fog_mode > 0u) {
    let dist = length(in.world_pos - u_draw.camera_pos_metallic.xyz);
    let f_near = u_draw.fog_params1.z;
    let f_far = max(u_draw.fog_params1.w, f_near + 0.001);
    let fog_f = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    hdr = mix(hdr, u_draw.fog_params0.rgb * u_draw.light_dir_exposure.w, fog_f);
  }
  return vec4<f32>(hdr, alpha);
}
`;

export const WGSL_KERNEL_BLOOM_EXTRACT_H = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let texel = max(textureSampleLevel(t_src, s_src, in.uv, 0.0).rgb, vec3<f32>(0.0));
  let thresh = u_bloom.params.x;
  if (thresh < 0.0) { return vec4<f32>(texel, 1.0); }
  let lum = dot(texel, vec3<f32>(0.2126, 0.7152, 0.0722));
  let alpha = smoothstep(thresh, thresh + 0.01, lum);
  return vec4<f32>(texel * alpha, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_BLUR_V = /* wgsl */ `
struct BloomBlurUniform {
  // xy = direction * invSize, z = centerWeight, w = pairCount (<= 12)
  step_meta: vec4<f32>,
  // each vec4 packs (offsetA, weightA, offsetB, weightB)
  pairs: array<vec4<f32>, 6>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_blur: BloomBlurUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step = u_blur.step_meta.xy;
  let pair_count = u32(u_blur.step_meta.w + 0.5);
  var acc = textureSampleLevel(t_src, s_src, in.uv, 0.0).rgb * u_blur.step_meta.z;
  for (var i: u32 = 0u; i < 6u; i = i + 1u) {
    let idx = i * 2u;
    if (idx >= pair_count) { break; }
    let p = u_blur.pairs[i];
    let d0 = step * p.x;
    acc = acc + (textureSampleLevel(t_src, s_src, in.uv + d0, 0.0).rgb + textureSampleLevel(t_src, s_src, in.uv - d0, 0.0).rgb) * p.y;
    if (idx + 1u < pair_count) {
      let d1 = step * p.z;
      acc = acc + (textureSampleLevel(t_src, s_src, in.uv + d1, 0.0).rgb + textureSampleLevel(t_src, s_src, in.uv - d1, 0.0).rgb) * p.w;
    }
  }
  return vec4<f32>(acc, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_COMPOSITE = /* wgsl */ `
struct BloomUniform {
  // x = threshold, y = strengthScale (3 * UnrealBloom.strength), z = radius, w = unused
  params: vec4<f32>,
};
@group(0) @binding(0) var t_mip0: texture_2d<f32>;
@group(0) @binding(1) var t_mip1: texture_2d<f32>;
@group(0) @binding(2) var t_mip2: texture_2d<f32>;
@group(0) @binding(3) var t_mip3: texture_2d<f32>;
@group(0) @binding(4) var t_mip4: texture_2d<f32>;
@group(0) @binding(5) var s_bloom: sampler;
@group(0) @binding(6) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn lerp_bloom_factor(factor: f32, radius: f32) -> f32 {
  return mix(factor, 1.2 - factor, radius);
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let strength = u_bloom.params.y;
  let r = u_bloom.params.z;
  let sum =
    lerp_bloom_factor(1.0, r) * textureSampleLevel(t_mip0, s_bloom, in.uv, 0.0).rgb +
    lerp_bloom_factor(0.8, r) * textureSampleLevel(t_mip1, s_bloom, in.uv, 0.0).rgb +
    lerp_bloom_factor(0.6, r) * textureSampleLevel(t_mip2, s_bloom, in.uv, 0.0).rgb +
    lerp_bloom_factor(0.4, r) * textureSampleLevel(t_mip3, s_bloom, in.uv, 0.0).rgb +
    lerp_bloom_factor(0.2, r) * textureSampleLevel(t_mip4, s_bloom, in.uv, 0.0).rgb;
  return vec4<f32>(sum * strength, 1.0);
}
`;
/** Multi-curve Output Transform supporting ACES, AgX, Reinhard, Neutral, and None + optional Vignette. */
export const WGSL_KERNEL_TONEMAP_OUTPUT = /* wgsl */ `
struct OutputUniform {
  // x=mode (0=aces, 1=agx, 2=reinhard, 3=neutral, 4=none), y=vignette_intensity, z=vignette_softness, w=post_exposure
  params: vec4<f32>,
  // xyz=whiteBalance row 0, w=vignette_radius
  wb_r: vec4<f32>,
  // xyz=whiteBalance row 1, w=saturation (default 1.0)
  wb_g: vec4<f32>,
  // xyz=whiteBalance row 2, w=contrast (default 0.0)
  wb_b: vec4<f32>,
  // rgb=vignette_color, w=grain_intensity
  vignette_color: vec4<f32>,
  // x=grain_size, y=elapsed_seconds, zw=reserved
  grain_meta: vec4<f32>,
  // rgb=shadow_tint offset, w=reserved
  shadow_tint: vec4<f32>,
};
@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var s_hdr: sampler;
@group(0) @binding(2) var<uniform> u_out: OutputUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn rrt_and_odt_fit(v: vec3<f32>) -> vec3<f32> {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
fn tm_aces(x: vec3<f32>) -> vec3<f32> {
  // Exact Three.js r187 ACESFilmicToneMapping (Stephen Hill AP1 RRT+ODT with 1/0.6 viewing scale)
  let aces_in = mat3x3<f32>(
    vec3<f32>(0.59719, 0.07600, 0.02840),
    vec3<f32>(0.35458, 0.90834, 0.13383),
    vec3<f32>(0.04823, 0.01566, 0.83777),
  );
  let aces_out = mat3x3<f32>(
    vec3<f32>( 1.60475, -0.10208, -0.00327),
    vec3<f32>(-0.53108,  1.10813, -0.07276),
    vec3<f32>(-0.07367, -0.00605,  1.07602),
  );
  let c = aces_out * rrt_and_odt_fit(aces_in * (x / 0.6));
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}
fn linear_to_srgb_ch(c: f32) -> f32 {
  let v = clamp(c, 0.0, 1.0);
  return select(1.055 * pow(v, 1.0 / 2.4) - 0.055, v * 12.92, v <= 0.0031308);
}
fn linear_to_srgb(c: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(linear_to_srgb_ch(c.r), linear_to_srgb_ch(c.g), linear_to_srgb_ch(c.b));
}
fn tm_agx(x: vec3<f32>) -> vec3<f32> {
  let m_in = mat3x3<f32>(
    vec3<f32>(0.84247906, 0.04232824, 0.04237565),
    vec3<f32>(0.07843360, 0.87846864, 0.07843360),
    vec3<f32>(0.07922375, 0.07916613, 0.87914297),
  );
  let m_out = mat3x3<f32>(
    vec3<f32>( 1.19687900, -0.05289685, -0.05297163),
    vec3<f32>(-0.09802088,  1.15190313, -0.09804345),
    vec3<f32>(-0.09902974, -0.09896118,  1.15107367),
  );
  var v = max(m_in * x, vec3<f32>(1e-10));
  v = clamp((log2(v) + 12.47393) / 16.5, vec3<f32>(0.0), vec3<f32>(1.0));
  let v2 = v * v;
  let v4 = v2 * v2;
  let poly = 15.5 * v4 * v2 - 40.14 * v4 * v + 31.96 * v4 - 6.868 * v2 * v + 0.4298 * v2 + 0.1191 * v - 0.00232;
  return clamp(m_out * poly, vec3<f32>(0.0), vec3<f32>(1.0));
}
fn tm_reinhard(x: vec3<f32>) -> vec3<f32> {
  return x / (vec3<f32>(1.0) + x);
}
fn tm_neutral(x: vec3<f32>) -> vec3<f32> {
  let start_c = 0.8 - 0.04;
  let peak = max(x.r, max(x.g, x.b));
  if (peak < start_c) { return x; }
  let d = 1.0 - start_c;
  let new_peak = 1.0 - d * d / (peak + d - start_c);
  var c = x * (new_peak / max(peak, 1e-5));
  let g = 1.0 - 1.0 / (0.15 * (peak - new_peak) + 1.0);
  return mix(c, vec3<f32>(new_peak), g);
}
fn out_hash12(p_in: vec2<f32>) -> f32 {
  var p = fract(vec3<f32>(p_in.x, p_in.y, p_in.x) * 0.1031);
  p = p + vec3<f32>(dot(p, p.yzx + vec3<f32>(33.33)));
  return fract((p.x + p.y) * p.z);
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let exposed = max(textureSample(t_hdr, s_hdr, in.uv).rgb, vec3<f32>(0.0)) * u_out.params.w;
  let raw = max(vec3<f32>(
    dot(u_out.wb_r.xyz, exposed),
    dot(u_out.wb_g.xyz, exposed),
    dot(u_out.wb_b.xyz, exposed),
  ), vec3<f32>(0.0));
  let mode = u32(u_out.params.x + 0.5);
  var ldr = raw;
  if (mode == 0u) {
    ldr = tm_aces(raw);
  } else if (mode == 1u) {
    ldr = tm_agx(raw);
  } else if (mode == 2u) {
    ldr = tm_reinhard(raw);
  } else if (mode == 3u) {
    ldr = tm_neutral(raw);
  } else {
    ldr = clamp(raw, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (u_out.params.y > 0.001) {
    let centered = in.uv * 2.0 - vec2<f32>(1.0);
    let dist = length(centered);
    let radius = u_out.wb_r.w;
    let softness = max(u_out.params.z, 0.001);
    let vig_t = smoothstep(radius, radius + softness, dist) * clamp(u_out.params.y, 0.0, 1.0);
    ldr = mix(ldr, u_out.vignette_color.rgb, vig_t);
  }
  var encoded = select(linear_to_srgb(ldr), clamp(ldr, vec3<f32>(0.0), vec3<f32>(1.0)), mode == 1u);
  let has_grade =
    any(u_out.shadow_tint.rgb != vec3<f32>(0.0)) ||
    abs(u_out.wb_g.w - 1.0) > 0.001 ||
    u_out.wb_b.w > 0.001;
  if (has_grade) {
    let l = dot(encoded, vec3<f32>(0.2126, 0.7152, 0.0722));
    encoded = encoded + u_out.shadow_tint.rgb * clamp(1.0 - l * 3.0, 0.0, 1.0);
    encoded = mix(vec3<f32>(l), encoded, u_out.wb_g.w);
    if (u_out.wb_b.w > 0.001) {
      let c = clamp(encoded, vec3<f32>(0.0), vec3<f32>(1.0));
      encoded = mix(c, c * c * (vec3<f32>(3.0) - 2.0 * c), u_out.wb_b.w);
    }
    encoded = clamp(encoded, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let grain_i = u_out.vignette_color.w;
  if (grain_i > 0.0001) {
    let px = floor((in.pos.xy - vec2<f32>(0.5)) / max(u_out.grain_meta.x, 1.0)) + vec2<f32>(0.5);
    let seed = px + fract(u_out.grain_meta.y * vec2<f32>(7.31, 3.17)) * vec2<f32>(311.7, 173.3);
    let grain = out_hash12(seed) + out_hash12(seed + vec2<f32>(57.3, 57.3)) - 1.0;
    let luma = dot(encoded, vec3<f32>(0.299, 0.587, 0.114));
    let weight = mix(1.0, 0.30, smoothstep(0.25, 0.9, luma)) * (0.35 + 0.65 * smoothstep(0.0, 0.08, luma));
    encoded = clamp(encoded + vec3<f32>(grain * grain_i * weight), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return vec4<f32>(encoded, 1.0);
}
`;

export const WGSL_KERNEL_FXAA = kernelFxaaShader(true);

export const WGSL_KERNEL_DEBUG_LINES = kernelDebugLinesShader();

export const WGSL_KERNEL_UI_OVERLAY = /* wgsl */ `
@group(0) @binding(0) var t_ui: texture_2d<f32>;
@group(0) @binding(1) var s_ui: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(t_ui, s_ui, in.uv);
  let rgb = select(vec3<f32>(0.0), c.rgb / c.a, c.a > 0.0001);
  return vec4<f32>(rgb, c.a);
}
`;

export const WGSL_KERNEL_UI_OVERLAY_STRAIGHT = /* wgsl */ `
@group(0) @binding(0) var t_ui: texture_2d<f32>;
@group(0) @binding(1) var s_ui: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(t_ui, s_ui, in.uv);
}
`;

export const WGSL_KERNEL_UI_LAYER_OVERLAY = /* wgsl */ `
struct UiLayerUniform {
  // (x0, y0, width, height) in normalized [0..1] viewport coordinates (top-left origin).
  rect_norm: vec4<f32>,
  // (rect_width_px, rect_height_px, border_radius_px, opacity)
  params: vec4<f32>,
};
@group(0) @binding(0) var t_layer: texture_2d<f32>;
@group(0) @binding(1) var s_layer: sampler;
@group(0) @binding(2) var<uniform> u_layer: UiLayerUniform;
${KERNEL_FULLSCREEN_OUTPUT}
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let r = u_layer.rect_norm;
  var uvs = array<vec2<f32>, 3>(vec2(0.0, 0.0), vec2(2.0, 0.0), vec2(0.0, 2.0));
  let uv = uvs[idx];
  let px = r.x + uv.x * r.z;
  let py = r.y + uv.y * r.w;
  var o: VsOut;
  o.pos = vec4<f32>(px * 2.0 - 1.0, 1.0 - py * 2.0, 0.0, 1.0);
  o.uv = uv;
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (in.uv.x < 0.0 || in.uv.x > 1.0 || in.uv.y < 0.0 || in.uv.y > 1.0) {
    discard;
  }
  let c = textureSample(t_layer, s_layer, in.uv);
  var alpha = c.a * u_layer.params.w;
  let radius = u_layer.params.z;
  if (radius > 0.0) {
    let half_size = u_layer.params.xy * 0.5;
    let p = (in.uv - vec2<f32>(0.5)) * u_layer.params.xy;
    let r = min(radius, min(half_size.x, half_size.y));
    let q = abs(p) - (half_size - vec2<f32>(r));
    let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
    let mask = clamp(0.5 - dist, 0.0, 1.0);
    alpha = alpha * mask;
  }
  if (alpha <= 0.0001) {
    discard;
  }
  let rgb = select(vec3<f32>(0.0), c.rgb / c.a, c.a > 0.0001);
  return vec4<f32>(rgb, alpha);
}
`;

export const WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_STANDARD_MATERIAL_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) uv: vec2<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal_or_color: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let has_vcolor = tangent.w < -0.5;
  let vcol = select(vec3<f32>(1.0, 1.0, 1.0), normal_or_color, has_vcolor);
  let has_tint = obj.params0.w > 0.0;
  let tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  out.color = vec4<f32>(vcol * tint.rgb, tint.a);
  out.uv = uv;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let tex = textureSample(t_albedo, s_albedo, mat_uv);
  let rgb = tex.rgb * u_mat.albedo.rgb * in.color.rgb * u_view.camera_pos_exposure.w;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.color.a, 0.0, 1.0);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  if ((mat_flags & 2u) != 0u && alpha < u_mat.pbr_params.z) {
    discard;
  }
  return vec4<f32>(rgb, alpha);
}
`;

export const WGSL_KERNEL_4BGL_NORMAL = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let wn = (obj.world * vec4<f32>(normal, 0.0)).xyz;
  let vn = (u_view.view_mat * vec4<f32>(wn, 0.0)).xyz;
  let n_len = length(vn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 1.0), vn / n_len, n_len > 1e-6);
  return out;
}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  let face_sign = select(-1.0, 1.0, is_front);
  let n = normalize(in.world_n) * face_sign * 0.5 + vec3<f32>(0.5);
  return vec4<f32>(n, 1.0);
}
`;

export const WGSL_KERNEL_4BGL_DEPTH = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0) {
    discard;
  }
  let d = clamp(1.0 - in.pos.z, 0.0, 1.0);
  return vec4<f32>(d, d, d, 1.0);
}
`;

export const WGSL_KERNEL_ENV_BACKGROUND = /* wgsl */ `
@group(0) @binding(0) var t_bg: texture_2d<f32>;
@group(0) @binding(1) var s_bg: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(textureSample(t_bg, s_bg, in.uv).rgb, 1.0);
}
`;

export const WGSL_KERNEL_SSAO = /* wgsl */ `
struct AoUniform {
  inv_proj: mat4x4<f32>,
  params: vec4<f32>, // [radius, intensity, inv_w, inv_h]
  extra: vec4<f32>,  // [samples, bias, width, height]
};
@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var s_post: sampler;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> u_ao: AoUniform;

${KERNEL_FULLSCREEN_OUTPUT}

${KERNEL_FULLSCREEN_VERTEX}

fn load_depth_px(px: vec2<i32>, dims: vec2<i32>) -> f32 {
  let c = clamp(px, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(t_depth, c, 0);
}

fn view_pos_from_depth(uv: vec2<f32>, d: f32) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let vp = u_ao.inv_proj * ndc;
  return vp.xyz / select(vp.w, 1e-5, abs(vp.w) < 1e-5);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let hdr = textureSample(t_hdr, s_post, in.uv);
  let dims = vec2<i32>(max(1, i32(u_ao.extra.z)), max(1, i32(u_ao.extra.w)));
  let px = vec2<i32>(in.pos.xy);
  let d0 = load_depth_px(px, dims);
  if (d0 >= 0.99999) {
    return hdr;
  }
  let p0 = view_pos_from_depth(in.uv, d0);
  let du = u_ao.params.z;
  let dv = u_ao.params.w;
  let p_r = view_pos_from_depth(in.uv + vec2<f32>(du, 0.0), load_depth_px(px + vec2<i32>(1, 0), dims));
  let p_l = view_pos_from_depth(in.uv - vec2<f32>(du, 0.0), load_depth_px(px - vec2<i32>(1, 0), dims));
  let p_d = view_pos_from_depth(in.uv + vec2<f32>(0.0, dv), load_depth_px(px + vec2<i32>(0, 1), dims));
  let p_u = view_pos_from_depth(in.uv - vec2<f32>(0.0, dv), load_depth_px(px - vec2<i32>(0, 1), dims));
  let dx = select(p0 - p_l, p_r - p0, abs(p_r.z - p0.z) < abs(p_l.z - p0.z));
  let dy = select(p0 - p_u, p_d - p0, abs(p_d.z - p0.z) < abs(p_u.z - p0.z));
  let raw_n = cross(dy, dx);
  let n_len = length(raw_n);
  if (n_len < 1e-6) {
    return hdr;
  }
  let n = raw_n / n_len;

  let radius = max(0.05, u_ao.params.x);
  let intensity = clamp(u_ao.params.y, 0.0, 2.0);
  let bias = max(0.005, u_ao.extra.y);
  let sample_count = clamp(i32(u_ao.extra.x + 0.5), 4, 16);
  let inv_dist = 1.0 / max(abs(p0.z), 0.2);
  let screen_rad = clamp(radius * inv_dist * 0.45, 0.004, 0.08);
  let noise = fract(52.9829189 * fract(dot(in.pos.xy, vec2<f32>(0.06711056, 0.00583715))));
  let angle0 = noise * 6.2831853;

  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let ang = angle0 + f32(i) * 2.3999632;
    let r = sqrt(fi) * screen_rad;
    let suv = in.uv + vec2<f32>(cos(ang), sin(ang)) * r;
    let spx = vec2<i32>(suv * vec2<f32>(dims));
    let sd = load_depth_px(spx, dims);
    let sp = view_pos_from_depth(suv, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius) {
      let dir = diff / dist;
      let ndotd = max(dot(n, dir) - bias, 0.0);
      let falloff = 1.0 - (dist / radius);
      occ = occ + ndotd * falloff * falloff;
    }
  }
  let ao = clamp(1.0 - (occ / f32(sample_count)) * intensity * 2.4, 0.15, 1.0);
  return vec4<f32>(hdr.rgb * ao, hdr.a);
}
`;

export const WGSL_KERNEL_SSAO_MSAA = WGSL_KERNEL_SSAO.replace(
  'var t_depth: texture_depth_2d;',
  'var t_depth: texture_depth_multisampled_2d;',
);

export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA = /* wgsl */ `
@group(0) @binding(0) var t_depth_msaa: texture_depth_multisampled_2d;

struct DepthResolveVsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> DepthResolveVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: DepthResolveVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  return o;
}

@fragment
fn fs_main(in: DepthResolveVsOut) -> @builtin(frag_depth) f32 {
  let dims = vec2<i32>(textureDimensions(t_depth_msaa));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  return textureLoad(t_depth_msaa, px, 0);
}
`;

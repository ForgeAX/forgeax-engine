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
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelWgslApplyFog,
  kernelWgslTransformUv,
  skinnedVertexLayout,
  standardVertexLayout,
} from './shared-shaders.js';

export {
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SKYBOX,
} from './shared-shaders.js';

export const KERNEL_VERTEX_LAYOUT_STANDARD = standardVertexLayout();

export const KERNEL_VERTEX_LAYOUT_SKINNED = skinnedVertexLayout();

export const KERNEL_VERTEX_LAYOUT_DEBUG_LINES = debugLineVertexLayout();

const PBR_LIGHTING = kernelPbrLighting('textureSampleCompareLevel');
const DIRECT_LIGHTING = kernelPbrDirectLighting(true, true, true);

export interface Kernel4BglCustomVarying {
  readonly name: string;
  readonly type: string;
  readonly interpolate?: string;
}

export interface Kernel4BglCustomSurfaceOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  /**
   * Optional custom `@group(1)` WGSL resource declarations (`@binding(1..N)`) replacing the
   * fixed 5-texture PBR slots (`t_albedo`, `s_albedo`, `t_normal`, `t_metallic_roughness`,
   * `t_emissive`, `t_occlusion`). `@group(1) @binding(0) var<uniform> u_mat` is always preserved.
   */
  readonly customGroup1BindingsWgsl?: string;
  /**
   * Optional extra `@group(1)` WGSL resource declarations (`@binding(7..N)`) appended after the
   * standard 5-texture PBR slots (e.g. extra textures, vertex textures, or read-only storage buffers).
   */
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
  readonly extraVaryings?: readonly Kernel4BglCustomVarying[];
  readonly vsExtraVaryingsWgsl?: string;
  readonly fsSurfaceWgsl: string;
  readonly unlit?: boolean;
  readonly passLocalPos?: boolean;
  readonly passVertexIndex?: boolean;
  /** When true, binds a per-material cubemap at `@group(1) @binding(7)` (`t_mat_env_cube`) with metadata in `u_mat.extra[0]` (`[intensity, maxMip, isPmrem, 0]`). */
  readonly useMaterialEnvCube?: boolean;
}

function applyCustomGroup1Wgsl(
  bindingsWgsl: string,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  if (custom?.customGroup1BindingsWgsl !== undefined) {
    return bindingsWgsl.replace(
      `@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;`,
      custom.customGroup1BindingsWgsl,
    );
  }
  if (custom?.extraGroup1BindingsWgsl !== undefined && custom.extraGroup1BindingsWgsl.length > 0) {
    return bindingsWgsl.replace(
      '@group(1) @binding(6) var t_occlusion: texture_2d<f32>;',
      `@group(1) @binding(6) var t_occlusion: texture_2d<f32>;\n${custom.extraGroup1BindingsWgsl}`,
    );
  }
  return bindingsWgsl;
}

function buildStandardVertexWgsl(
  skinned: boolean,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  let vs = kernelPbrVertex(skinned, true, custom?.passVertexIndex === true);
  if (custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0) {
    const matExpr = skinned ? 'skin_mat' : 'obj.world';
    vs = vs
      .replace(
        `  let wp = ${matExpr} * vec4<f32>(pos, 1.0);`,
        `  var local_pos = pos;\n  var local_n = normal;\n${custom.vsDeformWgsl}\n  let wp = ${matExpr} * vec4<f32>(local_pos, 1.0);`,
      )
      .replace(
        '  let wn = cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z;',
        '  let wn = cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z;',
      );
  }
  const localExpr =
    custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0 ? 'local_pos' : 'pos';
  const extraOutFields: string[] = [
    '  @location(6) local_pos: vec3<f32>,',
    '  @location(7) @interpolate(flat) recv_shadow: f32,',
  ];
  const extraOutAssigns: string[] = [
    `  out.local_pos = ${localExpr};`,
    '  out.recv_shadow = select(0.0, 1.0, obj.params1.z > -0.5 && obj.params1.z < 1.5);',
  ];
  let nextLoc = 8;
  if (custom?.extraVaryings !== undefined && custom.extraVaryings.length > 0) {
    for (let i = 0; i < custom.extraVaryings.length; i++) {
      const v = custom.extraVaryings[i] as Kernel4BglCustomVarying;
      const interp = v.interpolate !== undefined ? ` @interpolate(${v.interpolate})` : '';
      extraOutFields.push(`  @location(${nextLoc++})${interp} ${v.name}: ${v.type},`);
    }
    if (custom.vsExtraVaryingsWgsl !== undefined && custom.vsExtraVaryingsWgsl.length > 0) {
      extraOutAssigns.push(custom.vsExtraVaryingsWgsl);
    }
  }
  vs = vs
    .replace(
      '  @location(5) v_color: vec3<f32>,\n};',
      `  @location(5) v_color: vec3<f32>,\n${extraOutFields.join('\n')}\n};`,
    )
    .replace('  return out;\n}', `${extraOutAssigns.join('\n')}\n  return out;\n}`);
  return vs;
}

const KERNEL_WGSL_ALPHA_HASH = /* wgsl */ `fn kernel_hash2d(v: vec2<f32>) -> f32 {
  return fract(1.0e4 * sin(17.0 * v.x + 0.1 * v.y) * (0.1 + abs(sin(13.0 * v.y + v.x))));
}
fn kernel_hash3d(v: vec3<f32>) -> f32 {
  return kernel_hash2d(vec2<f32>(kernel_hash2d(v.xy), v.z));
}
fn kernel_alpha_hash_threshold(pos: vec3<f32>) -> f32 {
  let max_deriv = max(length(dpdx(pos)), length(dpdy(pos)));
  let pix_scale = 1.0 / max(0.05 * max_deriv, 1e-6);
  let log_scale = log2(pix_scale);
  let scale0 = exp2(floor(log_scale));
  let scale1 = exp2(ceil(log_scale));
  let a0 = kernel_hash3d(floor(scale0 * pos));
  let a1 = kernel_hash3d(floor(scale1 * pos));
  let lerp_f = fract(log_scale);
  let x = (1.0 - lerp_f) * a0 + lerp_f * a1;
  let a = min(lerp_f, 1.0 - lerp_f);
  let denom = max(2.0 * a * (1.0 - a), 1e-6);
  let c0 = (x * x) / denom;
  let c1 = (x - 0.5 * a) / max(1.0 - a, 1e-6);
  let c2 = 1.0 - ((1.0 - x) * (1.0 - x)) / denom;
  let t = select(c2, select(c1, c0, x < a), x < (1.0 - a));
  return clamp(t, 1.0e-6, 1.0);
}`;

function standardPbrShader(skinned: boolean, custom?: Kernel4BglCustomSurfaceOptions): string {
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, custom?.extraVec4Count),
    custom,
  );
  const helpers =
    custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0
      ? `${custom.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, custom);
  const surfaceHook = custom !== undefined ? `\n${custom.fsSurfaceWgsl}\n` : '';
  const unlitCond = custom?.unlit === true ? 'true' : '(mat_flags & 8u) != 0u';
  const useMatEnv = custom?.useMaterialEnvCube === true;
  const envTexIdent = useMatEnv ? 't_mat_env_cube' : 't_env_cube';
  const envMetaExpr = useMatEnv ? 'u_mat.extra[0]' : 'u_view.env_meta';
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${vsWgsl}

${PBR_LIGHTING}

${kernelWgslApplyFog('u_view', 'apply_view_fog')}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}

${KERNEL_WGSL_IBL_ENERGY_COMP}

${KERNEL_WGSL_ALPHA_HASH}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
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
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let raw_n = select(normalize(in.world_n), flat_n, use_flat);
  let geom_n = select(select(-raw_n, raw_n, is_front), raw_n, use_flat);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy);
  }
  var roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;${surfaceHook}
  let alpha_fw = fwidth(alpha);
  let alpha_hash_t = kernel_alpha_hash_threshold(in.local_pos);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let is_a2c = (mat_flags & 512u) != 0u;
  if ((mat_flags & 2u) != 0u) {
    if (is_a2c) {
      alpha = smoothstep(alpha_cutoff, alpha_cutoff + max(alpha_fw, 1e-4), alpha);
      if (alpha <= 0.0) {
        discard;
      }
    } else if (alpha <= alpha_cutoff) {
      discard;
    }
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_a2c && !is_no_blending) {
    alpha = 1.0;
  }
  let is_premul = (mat_flags & 1024u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  if (${unlitCond}) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos), unlit_raw, skip_fog);
    let unlit_out = select(unlit_hdr, unlit_hdr * alpha, is_premul);
    return vec4<f32>(unlit_out, alpha);
  }

${DIRECT_LIGHTING}

  let base_diff = base * (1.0 - transmission);
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  var ambient = base_diff * (1.0 - metallic) * hemi * u_view.sky_color_intensity.w * ao;
  let has_env = ${envMetaExpr}.x > 0.0;
  var env_irr_out = hemi * u_view.sky_color_intensity.w;
  if (has_env) {
    let ibl_scale = ${envMetaExpr}.x * max(u_mat.normal_extra.z, 0.0);
    let r2 = roughness * roughness;
    var ibl_n = n;
    if (anisotropy > 0.001) {
      let aniso_tangent = cross(aniso_b, v);
      let bent_raw = cross(aniso_tangent, aniso_b);
      let bent_len = length(bent_raw);
      let bent_n = select(n, bent_raw / bent_len, bent_len > 1e-5);
      let bend_factor = anisotropy * clamp(1.0 - pow(1.0 - roughness, 4.0), 0.0, 1.0);
      ibl_n = normalize(mix(n, bent_n, bend_factor));
    }
    let r_dir = normalize(mix(reflect(-v, ibl_n), ibl_n, r2 * r2));
    let is_pmrem = ${envMetaExpr}.z > 0.5;
    let spec_max_mip = select(${envMetaExpr}.y, max(${envMetaExpr}.y - 1.0, 0.0), is_pmrem);
    let spec_mip = clamp(roughness * spec_max_mip, 0.0, spec_max_mip);
    let env_rad = textureSampleLevel(${envTexIdent}, s_env_cube, r_dir, spec_mip).rgb * ibl_scale;
    let env_irr = textureSampleLevel(${envTexIdent}, s_env_cube, n, ${envMetaExpr}.y).rgb * ibl_scale;
    env_irr_out = env_irr;
    ambient = ambient + eval_ibl_multiscatter(base_diff, f0_dielectric, spec_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);
    if (clearcoat > 0.0) {
      let f_cc_v = 0.04 + 0.96 * pow(clamp(1.0 - ndotv, 0.0, 1.0), 5.0);
      let cc_mip = clamp(cc_rough * spec_max_mip, 0.0, spec_max_mip);
      let env_cc = textureSampleLevel(${envTexIdent}, s_env_cube, reflect(-v, n), cc_mip).rgb * ibl_scale;
      ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * ao;
    }
  } else if (clearcoat > 0.0) {
    let f_cc_v = 0.04 + 0.96 * pow(clamp(1.0 - ndotv, 0.0, 1.0), 5.0);
    ambient = ambient * (1.0 - clearcoat * f_cc_v);
  }
  if (sheen > 0.0) {
    let sheen_graz = pow(clamp(1.0 - ndotv, 0.0, 1.0), 1.0 / max(sheen_rough, 0.25)) * 0.5 + 0.15;
    ambient = ambient + sheen_color * sheen * sheen_graz * env_irr_out * ao;
  }
  var lit_raw = (ambient + direct + emissive) * u_view.camera_pos_exposure.w;
  if (transmission > 0.0) {
    let bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop)), vec2<f32>(1.0, 1.0));
    let bg_uv = clamp(in.pos.xy / bg_dim, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    let bg_sample = textureSampleLevel(t_scene_backdrop, s_env_cube, bg_uv, 0.0);
    let trans_dfg = env_approximate_dfg(roughness, ndotv);
    let f_trans = f0 * trans_dfg.x + vec3<f32>(spec_f90) * trans_dfg.y;
    let transmitted = (vec3<f32>(1.0) - f_trans) * base * bg_sample.rgb;
    lit_raw = lit_raw + transmitted * transmission;
    let trans_factor = (base.r + base.g + base.b) / 3.0;
    let backdrop_a = 1.0 - (1.0 - bg_sample.a) * trans_factor;
    alpha = clamp(alpha * mix(1.0, backdrop_a, transmission), 0.0, 1.0);
  }
  let hdr = select(apply_view_fog(lit_raw, in.world_pos), lit_raw, skip_fog);
  let lit_out = select(hdr, hdr * alpha, is_premul);
  return vec4<f32>(lit_out, alpha);
}
`;
}

export const WGSL_KERNEL_4BGL_PBR = standardPbrShader(false);
export const WGSL_KERNEL_4BGL_PBR_SKINNED = standardPbrShader(true);

function gbufferShader(skinned: boolean): string {
  return /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${kernelPbrBindings(skinned)}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${kernelPbrVertex(skinned, true)}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}

struct GBufferOut {
  @location(0) normal_out: vec4<f32>,
  @location(1) diffuse_out: vec4<f32>,
  @location(2) metal_rough_out: vec4<f32>,
  @location(3) roughness_out: vec4<f32>,
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> GBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if ((mat_flags & 2u) != 0u && alpha < u_mat.pbr_params.z) {
    discard;
  }
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let raw_n = select(normalize(in.world_n), flat_n, use_flat);
  let geom_n = select(select(-raw_n, raw_n, is_front), raw_n, use_flat);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy);
  }
  let roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let vn_raw = (u_view.view_mat * vec4<f32>(n, 0.0)).xyz;
  let vn_len = length(vn_raw);
  let vn = select(vec3<f32>(0.0, 0.0, 1.0), vn_raw / vn_len, vn_len > 1e-6);
  let n_mode = u32(max(u_view.env_meta.w, 0.0) + 0.5);
  var n_encoded = vn;
  if (n_mode == 1u) {
    n_encoded = vn * 0.5 + vec3<f32>(0.5);
  } else if (n_mode == 2u) {
    n_encoded = n;
  }
  var out: GBufferOut;
  out.normal_out = vec4<f32>(n_encoded, 1.0);
  out.diffuse_out = vec4<f32>(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)), alpha);
  out.metal_rough_out = vec4<f32>(metallic, roughness, ao, 1.0);
  out.roughness_out = vec4<f32>(roughness, roughness, roughness, 1.0);
  return out;
}
`;
}

export const WGSL_KERNEL_4BGL_GBUFFER = gbufferShader(false);
export const WGSL_KERNEL_4BGL_GBUFFER_SKINNED = gbufferShader(true);

/**
 * Composes a custom 4-BGL surface WGSL program sharing the exact View/Scene/Instance bindings,
 * 48-light Cook-Torrance GGX lighting, shadow PCF, HDR IBL, and fog of `WGSL_KERNEL_4BGL_PBR`.
 */
export function buildKernel4BglCustomSurfaceWgsl(options: Kernel4BglCustomSurfaceOptions): string {
  return standardPbrShader(options.skinned, options);
}

/**
 * Composes a 4-BGL depth-only shadow shader reusing the exact `@group(1)` material uniform,
 * custom textures/storage buffers, vertex deformation (`positionNode`), and optional fragment
 * alpha-test (`alphaTestNode` / `alphaTest`) of a custom 4-BGL surface shader.
 */
export function buildKernel4BglCustomShadowWgsl(
  options: Kernel4BglCustomSurfaceOptions & {
    readonly alphaTest?: boolean;
    readonly fsShadowWgsl?: string;
  },
): string {
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(options.skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(options.skinned, options)
    .replace('fn vs_main(', 'fn vs_shadow(')
    .replace('out.pos = u_view.view_proj * wp;', 'out.pos = u_view.cascade_vp[0] * wp;');
  const shadowBody = options.fsShadowWgsl ?? options.fsSurfaceWgsl;
  const fsBlock =
    options.alphaTest === true
      ? /* wgsl */ `
@fragment
fn fs_shadow(in: VsOut, @builtin(front_facing) is_front: bool) {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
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
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let raw_n = select(normalize(in.world_n), flat_n, use_flat);
  let geom_n = select(select(-raw_n, raw_n, is_front), raw_n, use_flat);
  var n = geom_n;
  var roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
  let _unused_shadow_refs = vec4<f32>(n.x + roughness + metallic + specular_intensity + ao + emissive.x + n_sample_raw.x + dpos_dx.x + dpos_dy.x + duv_dx.x + duv_dy.x, 0.0, 0.0, 0.0);
  if (_unused_shadow_refs.w > 1e30) { discard; }
${shadowBody}
  if (alpha < alpha_cutoff) {
    discard;
  }
}`
      : '';
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${vsWgsl}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${fsBlock}
`;
}

/** Uniform-buffer 3D PBR shader requiring zero storage buffers (runs identically on WebGL2 WASM & GLES 3.2 without vertex SSBOs). */
function uniformPbrShader(skinned: boolean): string {
  const skinBinding = skinned
    ? `
@group(0) @binding(8) var t_bones: texture_2d<f32>;

fn fb_load_bone(idx: u32) -> mat4x4<f32> {
  let tx = i32((idx & 63u) * 4u);
  let ty = i32(idx >> 6u);
  return mat4x4<f32>(
    textureLoad(t_bones, vec2<i32>(tx, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 1, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 2, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 3, ty), 0),
  );
}`
    : '';
  const skinInputs = skinned
    ? `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`
    : '';
  const skinTransform = skinned
    ? `  var model_mat = u_draw.world;
  let slot_raw = u32(max(u_draw.uv_xform1.z, 0.0) + 0.5);
  if (slot_raw > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let base_j = slot_raw - 1u;
      let blended =
        fb_load_bone(base_j + u32(max(joints.x, 0.0) + 0.5)) * weights.x +
        fb_load_bone(base_j + u32(max(joints.y, 0.0) + 0.5)) * weights.y +
        fb_load_bone(base_j + u32(max(joints.z, 0.0) + 0.5)) * weights.z +
        fb_load_bone(base_j + u32(max(joints.w, 0.0) + 0.5)) * weights.w;
      if (u_draw.uv_xform1.w > 0.5) {
        model_mat = u_draw.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`
    : `  let model_mat = u_draw.world;`;
  return /* wgsl */ `
const PI: f32 = 3.14159265359;
struct DrawUniform {
  world: mat4x4<f32>,
  albedo: vec4<f32>,
  emissive_occ: vec4<f32>,
  pbr_params: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
};
struct FallbackLight {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  meta_inner_decay: vec4<f32>,
};
struct FallbackSceneUniform {
  view_proj: mat4x4<f32>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_light_count: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,
  clip_plane: vec4<f32>,
  lights: array<FallbackLight, 32>,
};
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metallic_roughness: texture_2d<f32>;
@group(0) @binding(6) var t_emissive: texture_2d<f32>;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;${skinBinding}

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) v_color: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinInputs}
) -> VsOut {
${skinTransform}
  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let wn = cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  o.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    o.world_t = vec4<f32>(t_norm, tangent.w);
  } else {
    o.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  return o;
}

${kernelWgslTransformUv('u_draw', 'fb_transform_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}

${kernelWgslApplyFog('u_scene', 'fb_apply_fog')}

${KERNEL_WGSL_PBR_BRDF}

${KERNEL_WGSL_IBL_ENERGY_COMP}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = fb_transform_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  let mat_flags = u32(max(u_draw.pbr_params.w, 0.0) + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col;
  let alpha = clamp(tex.a * u_draw.albedo.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha < u_draw.pbr_params.z) {
    discard;
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_scene.camera_pos_exposure.w;
    let unlit_hdr = select(fb_apply_fog(unlit_raw, in.world_pos), unlit_raw, skip_fog);
    return vec4<f32>(unlit_hdr, alpha);
  }

  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let raw_n = select(normalize(in.world_n), flat_n, use_flat);
  let geom_n = select(select(-raw_n, raw_n, is_front), raw_n, use_flat);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_draw.normal_extra.xy, geom_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy);
  }

  let roughness = clamp(u_draw.pbr_params.x * mr_tex.g, 0.045, 1.0);
  let metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let ao = mix(1.0, occ_tex, clamp(u_draw.emissive_occ.w, 0.0, 1.0));
  let emissive = u_draw.emissive_occ.rgb * emissive_tex;

  let v_raw = u_scene.camera_pos_exposure.xyz - in.world_pos;
  let v_len = length(v_raw);
  let v = select(vec3<f32>(0.0, 0.0, 1.0), v_raw / v_len, v_len > 1e-5);
  let ndotv = max(dot(n, v), 1e-4);
  let f0 = mix(vec3<f32>(0.04), base, metallic);

  var direct = vec3<f32>(0.0);
  let light_count = min(u32(max(u_scene.ground_color_light_count.w, 0.0) + 0.5), 32u);
  for (var li = 0u; li < light_count; li = li + 1u) {
    let lt = u_scene.lights[li];
    let kind = u32(max(lt.meta_inner_decay.x, 0.0) + 0.5);
    var l_dir = vec3<f32>(0.0, 1.0, 0.0);
    var atten = 1.0;
    if (kind == 0u) {
      let ld_len = length(lt.direction_intensity.xyz);
      l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -lt.direction_intensity.xyz / ld_len, ld_len > 1e-5);
    } else {
      let to_l = lt.position_range.xyz - in.world_pos;
      let dist_sq = max(dot(to_l, to_l), 0.0025);
      let dist = sqrt(dist_sq);
      l_dir = to_l / dist;
      let decay = lt.meta_inner_decay.z;
      if (decay <= 0.0) {
        atten = 1.0;
      } else if (abs(decay - 2.0) < 0.001) {
        atten = 1.0 / dist_sq;
      } else {
        atten = 1.0 / pow(max(dist, 0.05), decay);
      }
      let rng = lt.position_range.w;
      if (rng > 0.0 && rng < 1e8) {
        let ratio = dist / rng;
        let win = clamp(1.0 - ratio * ratio * ratio * ratio, 0.0, 1.0);
        atten = atten * win * win;
      }
      if (kind == 2u) {
        let sd_len = length(lt.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), lt.direction_intensity.xyz / sd_len, sd_len > 1e-5);
        let cos_a = dot(-l_dir, spot_dir);
        let outer_c = lt.color_outer_cos.w;
        let inner_c = max(lt.meta_inner_decay.y, outer_c + 0.001);
        atten = atten * smoothstep(outer_c, inner_c, cos_a);
      }
    }
    let radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten;
    direct = direct + eval_pbr_brdf(n, v, l_dir, base, f0, roughness, metallic, ndotv) * radiance;
  }

  let hemi = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
  let r2 = roughness * roughness;
  let r_dir = normalize(mix(reflect(-v, n), n, r2 * r2));
  let hemi_refl = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, r_dir.y * 0.5 + 0.5);
  let sky_i = u_scene.sky_color_intensity.w;
  let ambient = eval_ibl_multiscatter(base, vec3<f32>(0.04), 1.0, roughness, metallic, ndotv, ao, hemi_refl * sky_i, hemi * sky_i, max(u_draw.normal_extra.z, 0.0));

  let lit_raw = (ambient + direct + emissive) * u_scene.camera_pos_exposure.w;
  let hdr = select(fb_apply_fog(lit_raw, in.world_pos), lit_raw, skip_fog);
  return vec4<f32>(hdr, alpha);
}
`;
}

export const WGSL_KERNEL_UNIFORM_PBR = uniformPbrShader(false);
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED = uniformPbrShader(true);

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
  let hdr = textureSample(t_hdr, s_hdr, in.uv);
  let alpha = clamp(hdr.a, 0.0, 1.0);
  let rgb = hdr.rgb / max(alpha, 1e-6);
  let exposed = max(rgb, vec3<f32>(0.0)) * u_out.params.w;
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
  return vec4<f32>(encoded * alpha, alpha);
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
  @location(3) v_color: vec4<f32>,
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
  out.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(normal_or_color, tangent.x), has_vcolor);
  let has_tint = obj.params0.w > 0.0;
  let tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  out.color = tint;
  out.uv = uv;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let tex = textureSample(t_albedo, s_albedo, mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let rgb = tex.rgb * u_mat.albedo.rgb * in.color.rgb * v_col.rgb * u_view.camera_pos_exposure.w;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.color.a * v_col.a, 0.0, 1.0);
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
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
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
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let d = clamp(1.0 - in.pos.z, 0.0, 1.0);
  return vec4<f32>(d, d, d, 1.0);
}
`;

export const WGSL_KERNEL_ENV_BACKGROUND = /* wgsl */ `
@group(0) @binding(0) var t_bg: texture_2d<f32>;
@group(0) @binding(1) var s_bg: sampler;
@group(0) @binding(2) var<uniform> u_bg: vec4<f32>;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(textureSample(t_bg, s_bg, in.uv).rgb * u_bg.x, 1.0);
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

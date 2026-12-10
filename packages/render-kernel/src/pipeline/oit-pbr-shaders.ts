// Real ECS PBR & Unlit Weighted Blended OIT shaders (#5418, E-P0-12):
// - 4-BGL WebGPU/Native PBR OIT (`WGSL_KERNEL_4BGL_PBR_OIT`, `WGSL_KERNEL_4BGL_SKINNED_OIT`,
//   `_NO_EXTRAS`, `_NO_POINT_SHADOW`, `_LTC_MANUAL`)
// - WebGL2 Uniform PBR & Unlit OIT (`WGSL_KERNEL_UNIFORM_PBR_OIT`, `WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT`,
//   `WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT`, `WGSL_KERNEL_UNIFORM_UNLIT_OIT`)
// Full PBR lighting (5-slot textures with `flipY` + `surfaceMipBias`, skinning, Gram-Schmidt TBN,
// Reverse-Z typed shadow arrays, Heitz 64x64 LTC RectArea, inline Planar Reflection, IBL + probes,
// translucent aerial + view fog) terminating in `OitOutput { @location(0) accum, @location(1) weight }`.

import { ALPHA_HASH_WGSL, SPECULAR_AA_WGSL } from '@forgeax/engine-shader';
import { OIT_ACCUMULATE_WGSL_HELPER } from './features/oit-composite-feature.js';
import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelLtcRectAreaWgsl,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslTransformUv,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_OIT_ALL,
} from './shared-shaders.js';

const OIT_SPECULAR_AA_WGSL = SPECULAR_AA_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');

const OIT_LOD_COVERAGE_WGSL = /* wgsl */ `
fn applyLodCoverage(position: vec2<f32>, fade: f32) {
  if (fade != 0.0 && abs(fade) < 1.0) {
    let lod_noise = fract(52.9829189 * fract(dot(floor(position), vec2<f32>(0.06711056, 0.00583715))));
    if (fade > 0.0 && lod_noise < fade) { discard; }
    if (fade < 0.0 && lod_noise >= -fade) { discard; }
  }
}
`;

const OIT_DISPATCH_HELPER_WGSL = /* wgsl */ `
fn oit_emit_straight(lit_color: vec3<f32>, alpha: f32, frag_depth: f32, proj_meta: vec4<f32>) -> OitOutput {
  if (proj_meta.x > 0.0) {
    return oitAccumulateProjected(lit_color * min(alpha, 1.0), alpha, frag_depth, proj_meta);
  }
  return oitAccumulate(lit_color, alpha, frag_depth);
}

fn oit_emit_premultiplied(premul_color: vec3<f32>, alpha: f32, frag_depth: f32, proj_meta: vec4<f32>) -> OitOutput {
  if (proj_meta.x > 0.0) {
    return oitAccumulateProjected(premul_color, alpha, frag_depth, proj_meta);
  }
  let z = clamp(frag_depth, 0.0, 1.0);
  let rev_depth = (1.0 - z) / max(z, 1e-4);
  return oitAccumulateViewDepth(premul_color, alpha, rev_depth);
}
`;

export interface Kernel4BglPbrOitOptions {
  readonly skinned?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
}

function buildOit4BglVertexWgsl(skinned: boolean, vertexEntryPoint: string): string {
  const base = kernelPbrVertex(skinned, true, false)
    .replace(
      '  @location(6) world_b: vec3<f32>,\n};',
      `  @location(6) world_b: vec3<f32>,
  @location(7) local_pos: vec3<f32>,
  @location(8) @interpolate(flat) obj_meta: vec4<u32>,
  @location(9) v_alpha: f32,
};`,
    )
    .replace(
      '  return out;\n}',
      `  out.local_pos = pos;
  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ~bitcast<u32>(obj.params1.y), bitcast<u32>(obj.params1.x), s_instance_rows[inst]);
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}`,
    );
  return vertexEntryPoint === 'vs_main'
    ? base
    : base.replace('fn vs_main(', `fn ${vertexEntryPoint}(`);
}

/**
 * Builds a real ECS 4-BGL PBR WBOIT shader publishing BOTH `@fragment fn fs_oit` (straight over)
 * and `@fragment fn fs_oit_premultiplied` (premultiplied over) returning `OitOutput`.
 */
export function buildKernel4BglPbrOitWgsl(options: Kernel4BglPbrOitOptions = {}): string {
  const skinned = options.skinned === true;
  const forwardExtras = options.forwardExtras !== false;
  const pointShadow = options.pointShadow !== false;
  const ltcManualBilinear = options.ltcManualBilinear === true;
  const vsName = options.vertexEntryPoint ?? (skinned ? 'vs_main' : 'vs_scene_index');

  const bindings = kernelPbrBindings(skinned, 0, pointShadow);
  const vsWgsl = buildOit4BglVertexWgsl(skinned, vsName);
  const pbrLighting = kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
  });
  const directLighting = kernelPbrDirectLighting(true, true, true, true, {
    typedShadowArrays: true,
    ltcLuts: true,
    forwardScreenMode: 'none',
    solarTransmittance: true,
  });
  const reflectionProbesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;

  return /* wgsl */ `
const PI: f32 = 3.1415927;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${vsWgsl}

${KERNEL_WGSL_IBL_ENERGY_COMP}
${pbrLighting}
${KERNEL_PLANAR_REFLECTION_FUNCS_WGSL}
${KERNEL_CLUSTER_LOOKUP_WGSL}
${reflectionProbesWgsl}
${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}
${kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_SAMPLE_MATERIAL_BIASED_WGSL}
${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_HDR_GUARD}
${ALPHA_HASH_WGSL}
${OIT_SPECULAR_AA_WGSL}
${KERNEL_MATERIAL_CLIP_HELPER}
${OIT_LOD_COVERAGE_WGSL}
${KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES}
${OIT_ACCUMULATE_WGSL_HELPER}
${OIT_DISPATCH_HELPER_WGSL}

fn shade_4bgl_pbr_oit(in: VsOut, is_front: bool) -> vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);
  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);
  let mip_bias = clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, mip_bias).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let specular_intensity = max(u_mat.physical2.z, 0.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;

  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618034);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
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
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }

  let is_transparent = true;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
  var lit_raw = base * u_view.camera_pos_exposure.w;
  if (!is_unlit) {
${directLighting}
    let base_diff = base * (1.0 - transmission);
    let hemi_dir = u_view.fog_params2.yzw;
    let hemi_len = length(hemi_dir);
    let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
    let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
    let has_env = u_view.env_meta.x > 0.0;
    let sky_i = max(u_view.sky_color_intensity.w, 0.0);
    let _probe_eval = eval_view_light_probes(in.world_pos, n);
    let probe_blend = _probe_eval.w;
    let probe_irr = _probe_eval.rgb;
    let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
    let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);
    var ambient = base_diff * hemi_kd * base_hemi_irr * ao;
    var env_irr_out = base_hemi_irr;
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    let r2 = roughness * roughness;
    let off_s = clamp(1.0 - r2, 0.0, 1.0);
    let r_dir = normalize(mix(n, reflect(-v, n), off_s * (sqrt(off_s) + r2)));
    let _rp_base = eval_scene_reflection_probes(in.world_pos, r_dir, roughness);
    let planar_refl = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
    );
    if (has_env) {
      let ibl_scale = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
      let is_pmrem = u_view.env_meta.z > 0.5;
      let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
      let r_clamped = clamp(roughness, 0.0, 1.0);
      let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
      let _er = u_view.env_rotation;
      let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
      let _rt = 2.0 * cross(_eqi, r_dir);
      let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
      let _nt = 2.0 * cross(_eqi, n);
      let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
      var env_rad = textureSampleLevel(t_env_cube, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
      if (_rp_base.a > 0.0) {
        env_rad = mix(env_rad, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
      }
      env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
      let env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_scale;
      let env_irr = mix(env_irr_raw, probe_irr, probe_blend);
      env_irr_out = env_irr;
      ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);
    } else if ((sky_i > 0.0 || probe_blend > 0.0 || _rp_base.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var solid_rad = mix(u_view.sky_color_intensity.rgb * sky_i, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
      solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, solid_rad, base_hemi_irr, 1.0);
    }
    var sheen_indirect = vec3<f32>(0.0);
    if (sheen > 0.0) {
      let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
      let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
      ambient = ambient * clamp(1.0 - sheen * sheen_max * sheen_albedo, 0.0, 1.0);
      let sheen_irr = select(base_hemi_irr, env_irr_out, has_env);
      sheen_indirect = sheen_irr * sheen_color * sheen * sheen_albedo * ao;
    }
    lit_raw = (ambient + sheen_indirect + direct + emissive) * u_view.camera_pos_exposure.w;
  }
  let lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr = select(apply_view_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  return vec4<f32>(lit_safe, alpha);
}

@fragment
fn fs_oit(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_4bgl_pbr_oit(in, is_front);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_view.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_4bgl_pbr_oit(in, is_front);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_view.ssr_proj_meta);
}
`;
}

export interface KernelUniformPbrOitOptions {
  readonly skinned?: boolean | undefined;
  readonly instanced?: boolean | undefined;
  readonly unlitOnly?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  /** Demand-driven WebGL2 OIT variant mask (`inlineSsr` bit 0 is always masked off in OIT). */
  readonly featureFlags?: number | undefined;
}

function buildUniformOitOptionalSections(flags: number, ltcManualBilinear: boolean) {
  const hasPlanar = (flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0;
  const hasLtc = (flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0;
  return {
    ltcBindings: hasLtc
      ? '\n@group(0) @binding(24) var t_ltc_lambert: texture_2d<f32>;\n@group(0) @binding(25) var t_ltc_ggx: texture_2d<f32>;'
      : '',
    planarBindings: hasPlanar
      ? '\n@group(0) @binding(26) var t_planar_reflection: texture_2d<f32>;\n@group(0) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;'
      : '',
    ltcHelper: hasLtc
      ? kernelLtcRectAreaWgsl({ manualBilinear: ltcManualBilinear, samplerIdent: 's_albedo' })
      : '',
    planarHelper: hasPlanar ? KERNEL_PLANAR_REFLECTION_FUNCS_WGSL : '',
    ltcEval: hasLtc
      ? `        let half_w = lt.direction_intensity.xyz;
        let half_h = lt.meta_inner_decay.yzw;
        let lcol = lt.color_outer_cos.rgb * lt.direction_intensity.w;
        direct = direct + eval_rect_area_ltc_standard(
          n, v, in.world_pos, base, f0, spec_f90, roughness, metallic,
          lt.position_range.xyz, half_w, half_h, lcol, (lt_meta.z & 1u) != 0u,
        );`
      : '',
    planarEval: hasPlanar
      ? `    let planar_refl = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_albedo, in.world_pos, n, v, roughness,
    );
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);\n`
      : '',
  };
}

function buildUniformOitSkinHeader(
  skinned: boolean,
  instanced: boolean,
): {
  readonly binding: string;
  readonly inputs: string;
  readonly transform: string;
} {
  if (skinned) {
    return {
      binding: `
struct SkinUniformTask {
  joints: array<mat4x4<f32>, 255>,
  state: vec4<u32>,
};
@group(0) @binding(11) var<uniform> u_skin: SkinUniformTask;

fn fb_load_bone(idx: u32) -> mat4x4<f32> {
  return u_skin.joints[min(idx, 254u)];
}`,
      inputs: `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`,
      transform: `  var model_mat = u_draw.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let max_j = joint_count - 1u;
      let blended =
        fb_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j)) * weights.x +
        fb_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j)) * weights.y +
        fb_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j)) * weights.z +
        fb_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j)) * weights.w;
      if (u_draw.uv_xform1.w > 0.5 || u_skin.state.y != 0u) {
        model_mat = u_draw.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`,
    };
  }
  if (instanced) {
    return {
      binding: `
struct FallbackInstancePage {
  worlds: array<mat4x4<f32>, 128>,
};
@group(0) @binding(11) var<uniform> u_page: FallbackInstancePage;`,
      inputs: `
  @builtin(instance_index) inst: u32,`,
      transform: '  let model_mat = u_page.worlds[min(inst, 127u)];',
    };
  }
  return { binding: '', inputs: '', transform: '  let model_mat = u_draw.world;' };
}

const UNIFORM_OIT_SHARED_STRUCTS_WGSL = /* wgsl */ `
struct DrawUniform {
  world: mat4x4<f32>,
  albedo: vec4<f32>,
  emissive_occ: vec4<f32>,
  pbr_params: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  light_meta: vec4<u32>,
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
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  cascade_splits: vec4<f32>,
  shadow_meta: vec4<f32>,
  shadow_params: vec4<f32>,
  lights: array<FallbackLight, 32>,
  light_channels: array<vec4<u32>, 32>,
  atmo_aerial: array<vec4<f32>, 7>,
  view_mat: mat4x4<f32>,
  cluster_grid: vec4<u32>,
  cluster_near_far_log_vp: vec4<f32>,
  cluster_tex_meta: vec4<u32>,
  direct_output_params: vec4<f32>,
  ssr_prev_view_proj: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
  shadow_pcss_params: vec4<f32>,
};
${KERNEL_PLANAR_REFLECTION_STRUCT_WGSL}
`;

function buildUniformUnlitOitWgsl(): string {
  return /* wgsl */ `
const PI: f32 = 3.1415927;
${UNIFORM_OIT_SHARED_STRUCTS_WGSL}
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) v_color: vec4<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) _normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
) -> VsOut {
  let wp = u_draw.world * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  let v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  o.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(tangent.xyz, v_alpha), has_vcolor);
  return o;
}

${kernelWgslTransformUv('u_draw', 'fb_transform_uv')}
${KERNEL_SAMPLE_MATERIAL_BIASED_WGSL}
${KERNEL_WGSL_HDR_GUARD}
${kernelWgslApplyFog('u_scene', 'fb_apply_fog')}
${kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')}
${OIT_ACCUMULATE_WGSL_HELPER}
${OIT_DISPATCH_HELPER_WGSL}

fn shade_uniform_unlit_oit(in: VsOut) -> vec4<f32> {
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  let mat_uv = fb_transform_uv(in.uv);
  let mat_flags = u32(max(u_draw.pbr_params.w, 0.0) + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let mip_bias = clamp(u_scene.shadow_pcss_params.w, -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col.rgb;
  let alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let lit_raw = base * u_scene.camera_pos_exposure.w;
  let lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr = select(fb_apply_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  return vec4<f32>(kernel_sanitize_signed_hdr(hdr), alpha);
}

@fragment
fn fs_oit(in: VsOut) -> OitOutput {
  let shaded = shade_uniform_unlit_oit(in);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut) -> OitOutput {
  let shaded = shade_uniform_unlit_oit(in);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}
`;
}

/**
 * Builds a WebGL2 Uniform-Buffer PBR or Unlit WBOIT shader publishing BOTH `fs_oit` and
 * `fs_oit_premultiplied` returning `OitOutput`.
 */
export function buildKernelUniformPbrOitWgsl(options: KernelUniformPbrOitOptions = {}): string {
  if (options.unlitOnly === true) {
    return buildUniformUnlitOitWgsl();
  }
  const skinned = options.skinned === true;
  const instanced = options.instanced === true;
  const flags = (options.featureFlags ?? UNIFORM_PBR_FLAGS_OIT_ALL) & UNIFORM_PBR_FLAGS_OIT_ALL;
  const opt = buildUniformOitOptionalSections(flags, options.ltcManualBilinear === true);
  const skin = buildUniformOitSkinHeader(skinned, instanced);
  return /* wgsl */ `
const PI: f32 = 3.1415927;
${UNIFORM_OIT_SHARED_STRUCTS_WGSL}
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metallic_roughness: texture_2d<f32>;
@group(0) @binding(6) var t_emissive: texture_2d<f32>;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;
@group(0) @binding(8) var t_shadow_csm: texture_depth_2d_array;
@group(0) @binding(9) var s_shadow: sampler_comparison;
@group(0) @binding(10) var t_contact_mask: texture_2d<f32>;${skin.binding}
@group(0) @binding(12) var t_env_cube: texture_cube<f32>;
@group(0) @binding(13) var t_cluster_data: texture_2d<u32>;
@group(0) @binding(15) var t_ssao_mask: texture_2d<f32>;
@group(0) @binding(22) var t_shadow_spot: texture_depth_2d_array;${opt.ltcBindings}${opt.planarBindings}

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) v_color: vec4<f32>,
  @location(5) world_b: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skin.inputs}
) -> VsOut {
${skin.transform}
  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  let v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  o.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(tangent.xyz, v_alpha), has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    o.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    o.world_b = cross(o.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    o.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    o.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
  return o;
}

${kernelWgslTransformUv('u_draw', 'fb_transform_uv')}
${KERNEL_SAMPLE_MATERIAL_BIASED_WGSL}
${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_HDR_GUARD}
${kernelWgslApplyFog('u_scene', 'fb_apply_fog')}
${kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')}
${kernelSolarTransmittanceWgsl('u_scene', 'fb_eval_solar_transmittance')}
${KERNEL_WGSL_IBL_ENERGY_COMP}
${KERNEL_WGSL_PBR_BRDF}
${opt.ltcHelper}
${opt.planarHelper}
${kernelUniformFallbackReverseZShadowWgsl()}
${OIT_ACCUMULATE_WGSL_HELPER}
${OIT_DISPATCH_HELPER_WGSL}

fn fb_load_cluster_texel(texel: u32) -> vec4<u32> {
  let width = max(textureDimensions(t_cluster_data).x, 1u);
  return textureLoad(t_cluster_data, vec2<i32>(i32(texel % width), i32(texel / width)), 0);
}

fn fb_load_cluster_word(word: u32) -> u32 {
  return fb_load_cluster_texel(word >> 2u)[word & 3u];
}

fn fb_load_cluster_light(index: u32) -> FallbackLight {
  let first = index * 5u;
  return FallbackLight(
    bitcast<vec4<f32>>(fb_load_cluster_texel(first)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 1u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 2u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 3u)),
  );
}

fn fb_load_cluster_light_meta(index: u32) -> vec4<u32> {
  return fb_load_cluster_texel(index * 5u + 4u);
}

fn fb_cluster_cell_range(world_pos: vec3<f32>) -> vec2<u32> {
  let gx = u_scene.cluster_grid.x;
  let gy = u_scene.cluster_grid.y;
  let gz = u_scene.cluster_grid.z;
  let near_z = u_scene.cluster_near_far_log_vp.x;
  let log_far = u_scene.cluster_near_far_log_vp.z;
  let clip = u_scene.view_proj * vec4<f32>(world_pos, 1.0);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc_x = clamp(clip.x * inv_w, -1.0, 1.0);
  let ndc_y = clamp(clip.y * inv_w, -1.0, 1.0);
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  let cx = clamp(u32(max(floor((ndc_x * 0.5 + 0.5) * f32(gx)), 0.0)), 0u, gx - 1u);
  let cy = clamp(u32(max(floor((ndc_y * 0.5 + 0.5) * f32(gy)), 0.0)), 0u, gy - 1u);
  var cz: u32 = 0u;
  if (view_z < -near_z && log_far > 0.0) {
    let raw_slice = floor(log(-view_z / near_z) / log_far * f32(gz));
    cz = min(u32(max(raw_slice, 0.0)), gz - 1u);
  }
  let cell = cz * gy * gx + cy * gx + cx;
  let grid_base = u_scene.cluster_tex_meta.x + cell * 2u;
  return vec2<u32>(fb_load_cluster_word(grid_base), fb_load_cluster_word(grid_base + 1u));
}

fn shade_uniform_pbr_oit(in: VsOut, is_front: bool) -> vec4<f32> {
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
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);
  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);
  let mip_bias = clamp(u_scene.shadow_pcss_params.w, -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, mip_bias);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, mip_bias).rgb;
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col.rgb;
  let alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
  var lit_raw = base * u_scene.camera_pos_exposure.w;
  if (!is_unlit) {
    let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
    let flat_cross = cross(dpos_dy, dpos_dx);
    let flat_len = length(flat_cross);
    let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
    let in_n_len2 = dot(in.world_n, in.world_n);
    let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
    let raw_n = select(safe_in_n, flat_n, use_flat);
    let eff_front = is_front != ((mat_flags & 4096u) != 0u);
    let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
    var n = geom_n;
    if ((mat_flags & 4u) != 0u) {
      n = decode_tangent_normal(n_sample_raw, u_draw.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);
    }
    let roughness = clamp(u_draw.pbr_params.x * mr_tex.g, 0.045, 1.0);
    let metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);
    let ao = mix(1.0, occ_tex, clamp(u_draw.emissive_occ.w, 0.0, 1.0));
    let emissive = u_draw.emissive_occ.rgb * emissive_tex;

    let v_raw = u_scene.camera_pos_exposure.xyz - in.world_pos;
    let v_len = length(v_raw);
    let v_persp = select(vec3<f32>(0.0, 0.0, 1.0), v_raw / v_len, v_len > 1e-5);
    let vp_row3 = vec3<f32>(u_scene.view_proj[0].w, u_scene.view_proj[1].w, u_scene.view_proj[2].w);
    let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
    let ortho_raw = vec3<f32>(u_scene.view_proj[0].z, u_scene.view_proj[1].z, u_scene.view_proj[2].z);
    let ortho_len = length(ortho_raw);
    let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
    let v = select(v_persp, v_ortho, is_ortho);
    let ndotv = max(dot(n, v), 1e-4);
    let spec_int = f32(u_draw.light_meta.y) * 0.001;
    let f0_dielectric = vec3<f32>(0.04) * spec_int;
    let dielectric_f90 = clamp(spec_int, 0.0, 1.0);
    let spec_f90 = mix(dielectric_f90, 1.0, metallic);
    let f0 = mix(f0_dielectric, base, metallic);

    let recv_shadow = u_draw.normal_extra.w > 0.5;
    var fb_dir_shadow = 1.0;
    if (recv_shadow && u_scene.shadow_params.x > 0.5) {
      fb_dir_shadow = fb_sample_dir_shadow(in.world_pos, geom_n);
    }

    var direct = vec3<f32>(0.0);
    var primary_dir_done = false;
    let fb_cl_active = u_scene.cluster_grid.x > 0u;
    var fb_cl_dir_count: u32 = 0u;
    var fb_cl_range = vec2<u32>(0u, 0u);
    if (fb_cl_active) {
      fb_cl_dir_count = u_scene.cluster_grid.w;
      fb_cl_range = fb_cluster_cell_range(in.world_pos);
    }
    let light_count = min(u32(max(u_scene.ground_color_light_count.w, 0.0) + 0.5), 32u);
    let fb_total_iters = select(light_count, fb_cl_dir_count + fb_cl_range.y, fb_cl_active);
    let fb_filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
    let fb_extra_flags = u32(max(u_scene.shadow_pcss_params.z, 0.0) + 0.5);
    let want_solar_trans = ((fb_filter_flags & 16384u) != 0u) || ((fb_extra_flags & 2u) != 0u);
    for (var li = 0u; li < fb_total_iters; li = li + 1u) {
      var lt: FallbackLight;
      var lt_meta = vec4<u32>(0xffffffffu, 0u, 0u, 0u);
      if (fb_cl_active) {
        var cl_idx: u32 = 0u;
        if (li < fb_cl_dir_count) {
          cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.z + li);
        } else {
          cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.y + fb_cl_range.x + (li - fb_cl_dir_count));
        }
        lt_meta = fb_load_cluster_light_meta(cl_idx);
        if ((lt_meta.x & u_draw.light_meta.x) == 0u) {
          continue;
        }
        lt = fb_load_cluster_light(cl_idx);
      } else {
        lt_meta = u_scene.light_channels[li];
        if ((lt_meta.x & u_draw.light_meta.x) == 0u) {
          continue;
        }
        lt = u_scene.lights[li];
      }
      let kind = u32(max(lt.meta_inner_decay.x, 0.0) + 0.5);
      if (kind == 3u) {
${opt.ltcEval}
        continue;
      }
      var l_dir = vec3<f32>(0.0, 1.0, 0.0);
      var atten = 1.0;
      var dir_solar = vec3<f32>(1.0);
      if (kind == 0u) {
        let ld_len = length(lt.direction_intensity.xyz);
        l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -lt.direction_intensity.xyz / ld_len, ld_len > 1e-5);
        if (!primary_dir_done) {
          primary_dir_done = true;
          if (u_scene.shadow_params.x > 0.5 && recv_shadow) {
            atten = atten * mix(1.0, fb_dir_shadow, clamp(u_scene.shadow_params.y, 0.0, 1.0));
          }
          if (want_solar_trans) {
            dir_solar = fb_eval_solar_transmittance(in.world_pos, l_dir);
          }
        }
      } else {
        let to_l = lt.position_range.xyz - in.world_pos;
        let raw_dist_sq = dot(to_l, to_l);
        let dist_sq = max(raw_dist_sq, 1e-4);
        l_dir = to_l / sqrt(dist_sq);
        let decay = lt.meta_inner_decay.z;
        let rng = lt.position_range.w;
        let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
        atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
        if (kind == 2u) {
          let sd_len = length(lt.direction_intensity.xyz);
          let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), lt.direction_intensity.xyz / sd_len, sd_len > 1e-5);
          let cos_a = dot(-l_dir, spot_dir);
          let outer_c = lt.color_outer_cos.w;
          let inner_c = max(lt.meta_inner_decay.y, outer_c + 0.001);
          atten = atten * smoothstep(outer_c, inner_c, cos_a);
          if (lt_meta.y > 0u && recv_shadow) {
            let sp_vis = fb_sample_spot_shadow(lt_meta.y - 1u, in.world_pos, geom_n);
            atten = atten * mix(1.0, sp_vis, clamp(lt.meta_inner_decay.w, 0.0, 1.0));
          }
        }
      }
      let radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten * dir_solar;
      direct = direct + eval_pbr_brdf(n, v, l_dir, base, f0, 1.0, roughness, metallic, ndotv) * radiance;
    }

    let hemi = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
    let r2 = roughness * roughness;
    let off_smooth = clamp(1.0 - r2, 0.0, 1.0);
    let r_dir = normalize(mix(n, reflect(-v, n), off_smooth * (sqrt(off_smooth) + r2)));
    let sky_i = u_scene.sky_color_intensity.w;
    var env_rad = u_scene.sky_color_intensity.rgb * sky_i;
    var env_irr = hemi * sky_i;
    if (u_scene.fog_params2.y > 0.5) {
      let max_mip = max(u_scene.fog_params2.z, 0.0);
      let is_pmrem = u_scene.fog_params2.y > 1.5;
      let spec_max_mip = select(max_mip, max(max_mip - 1.0, 0.0), is_pmrem);
      let r_clamped = clamp(roughness, 0.0, 1.0);
      let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
      let ibl_scale = max(u_scene.fog_params2.w, 0.0) * max(u_draw.normal_extra.z, 0.0);
      env_rad = textureSampleLevel(t_env_cube, s_albedo, r_dir, spec_mip).rgb * ibl_scale;
      env_irr = textureSampleLevel(t_env_cube, s_albedo, n, max_mip).rgb * ibl_scale;
    }
${opt.planarEval}    let ambient = eval_ibl_multiscatter(base, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);
    lit_raw = (ambient + direct + emissive) * u_scene.camera_pos_exposure.w;
  }

  let lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr = select(fb_apply_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  return vec4<f32>(lit_safe, alpha);
}

@fragment
fn fs_oit(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_uniform_pbr_oit(in, is_front);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_uniform_pbr_oit(in, is_front);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}
`;
}

export const WGSL_KERNEL_4BGL_PBR_OIT = buildKernel4BglPbrOitWgsl({ skinned: false });
export const WGSL_KERNEL_4BGL_SKINNED_OIT = buildKernel4BglPbrOitWgsl({ skinned: true });
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS = buildKernel4BglPbrOitWgsl({
  skinned: false,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS = buildKernel4BglPbrOitWgsl({
  skinned: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW = buildKernel4BglPbrOitWgsl({
  skinned: false,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW = buildKernel4BglPbrOitWgsl({
  skinned: true,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL = buildKernel4BglPbrOitWgsl({
  skinned: false,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL = buildKernel4BglPbrOitWgsl({
  skinned: true,
  ltcManualBilinear: true,
});

export const WGSL_KERNEL_UNIFORM_PBR_OIT = buildKernelUniformPbrOitWgsl({ skinned: false });
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT = buildKernelUniformPbrOitWgsl({ skinned: true });
export const WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT = buildKernelUniformPbrOitWgsl({
  skinned: false,
  instanced: true,
});
export const WGSL_KERNEL_UNIFORM_UNLIT_OIT = buildKernelUniformPbrOitWgsl({ unlitOnly: true });

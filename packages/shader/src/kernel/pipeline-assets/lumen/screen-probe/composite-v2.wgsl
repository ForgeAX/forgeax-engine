// UE 5.9.0 DiffuseIndirectComposite.usf:
// - Evaluates diffuse indirect + rough/mirror specular indirect with Karis/Lazarov DFG + multi-scatter.
// - Applies UE 5.9.0 directional cone-cone bent-normal SpecularOcclusion ONLY to RoughSpecularLighting
//   (never double-occluding dedicated ray-traced reflections).
// - Caps AO multi-bounce albedo at UE MaxMultibounceAlbedo = 0.5.
// - Applies UE 5.9.0 ClearCoat metallic absorption remap (ClearCoatCommon.ush:22-45) and bottom-layer
//   specular combine (ClearCoatLayerCombine).
// - Consumes dedicated BackfaceDiffuseIndirect buffer evaluated at -WorldNormal for Two-Sided Foliage
//   (`t_backface_gi` already carries E(-N)/PI in the same units as `t_gi`, so `SubsurfaceColor * BackfaceDiffuseIndirect`
//   with no duplicate 1/PI division), plus Deferred Burley SubsurfaceProfile routing (`fs_main_sss`).

__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var t_gi: texture_2d<f32>;
@group(0) @binding(7) var t_refl: texture_2d<f32>;
@group(0) @binding(8) var t_rough_spec: texture_2d<f32>;
@group(0) @binding(9) var t_shading_aux: texture_2d<f32>;
@group(0) @binding(10) var t_short_ao: texture_2d<f32>;
@group(0) @binding(11) var t_backface_gi: texture_2d<f32>;

// UE 5.9.0 `LumenScreenSpaceBentNormal.cpp:51-53`: `LumenFoliageOcclusionStrength = 0.7`.
const LUMEN_FOLIAGE_OCCLUSION_STRENGTH: f32 = 0.7;

// Karis/Lazarov analytic GGX split-sum DFG LUT matching StandardKernelRenderer & Direct-RHI.
fn lumen_env_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = saturate(roughness) * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * ndotv)) * r.x + r.y;
  return max(vec2<f32>(-1.04, 1.04) * a004 + r.zw, vec2<f32>(0.0));
}

struct ClearCoatRemap {
  base_color: vec3<f32>,
  f0: vec3<f32>,
};

// UE 5.9.0 ClearCoatCommon.ush:22-45 RemapClearCoatDiffuseAndSpecularColor.
fn lumen_remap_clearcoat(
  albedo: vec3<f32>,
  metallic: f32,
  roughness: f32,
  diel_f0: f32,
  ndv: f32,
  cc_factor: f32,
) -> ClearCoatRemap {
  let refraction_scale = ((ndv * 0.5 + 0.5) * ndv - 1.0) * saturate(1.25 - 1.25 * roughness) + 1.0;
  let metal_spec = 0.9;
  let abs_col = albedo * (1.0 / metal_spec);
  let absorption = abs_col * ((ndv - 1.0) * 0.85 * (vec3<f32>(1.0) - mix(abs_col, abs_col * abs_col, -0.78)) + vec3<f32>(1.0));
  let om = 1.0 - ndv;
  let fc = om * om * om * om * om;
  let f = fc + (1.0 - fc) * 0.04;
  let layer_atten = mix(1.0, 1.0 - f, cc_factor);
  let remapped_base = max(mix(albedo * layer_atten, metal_spec * absorption * refraction_scale, metallic * cc_factor), vec3<f32>(0.0));
  let ue_spec = mix(diel_f0 * 12.5, refraction_scale, cc_factor);
  let f0 = mix(vec3<f32>(0.08 * ue_spec), remapped_base, metallic);
  return ClearCoatRemap(remapped_base, f0);
}

fn lumen_eval_composite_specular(
  uv: vec2<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  bent_normal_occ: vec3<f32>,
  raw_short_ao: f32,
  mat_ao: f32,
  combined_ao: f32,
  roughness: f32,
  is_clearcoat: bool,
  cc_factor: f32,
  cc_rough: f32,
  cc_f_env: f32,
  cc_base_atten: f32,
  refl_alpha: f32,
  refl_on: bool,
  f0: vec3<f32>,
  dfg: vec2<f32>,
  brdf_spec: vec3<f32>,
  brdf_multi: vec3<f32>,
  gi_rgb: vec3<f32>,
) -> vec3<f32> {
  let rs_dims = vec2<i32>(textureDimensions(t_rough_spec, 0));
  let has_rough_spec = rs_dims.x > 1 || rs_dims.y > 1;
  let rs_p = clamp(vec2<i32>(uv * vec2<f32>(rs_dims)), vec2<i32>(0), rs_dims - vec2<i32>(1));
  let rough_spec_val = select(gi_rgb, textureLoad(t_rough_spec, rs_p, 0).rgb, has_rough_spec);
  // UE 5.9.0 DiffuseIndirectComposite.usf:205,649: directional cone-cone bent-normal SpecularOcclusion
  // is applied ONLY to RoughSpecularLighting, NEVER to dedicated ray-traced reflections (no double occlusion).
  let spec_ao = lumen_calc_specular_occlusion(wn, roughness, raw_short_ao, view_dir, bent_normal_occ) * mat_ao;
  let rough_spec_rad = mix(rough_spec_val, gi_rgb, smoothstep(0.75, 0.90, roughness));
  let rough_spec_occ = rough_spec_rad * spec_ao;

  var has_traced_refl = false;
  var traced_refl_rgb = rough_spec_occ;
  if (refl_on && refl_alpha > 0.001) {
    let refl_dims = vec2<i32>(textureDimensions(t_refl, 0));
    let rp = clamp(vec2<i32>(uv * vec2<f32>(refl_dims)), vec2<i32>(0), refl_dims - vec2<i32>(1));
    let refl_tap = textureLoad(t_refl, rp, 0);
    if (refl_tap.a >= 0.0) {
      traced_refl_rgb = refl_tap.rgb;
      has_traced_refl = true;
    }
  }

  let gi_rad = gi_rgb * u_lumen.gi_params.x;
  let eff_alpha = select(0.0, refl_alpha, refl_on && has_traced_refl);
  // When dedicated reflections are disabled (GI=ON / Reflections=OFF), 100% of indirect specular comes
  // smoothly from Screen Probe / RC rough specular scaled by GI intensity so metals are never pure black.
  let spec_scale = select(u_lumen.gi_params.x, u_lumen.refl_params.x, refl_on);
  let multi_scale = select(1.0, u_lumen.refl_params.x, refl_on);
  if (is_clearcoat) {
    // UE 5.9.0 ClearCoatCommon.ush:60-75 ClearCoatLayerCombine + DiffuseIndirectComposite.usf:261-264:
    // Bottom layer consumes occluded rough specular attenuated by (1 - F_cc); top layer consumes
    // ray-traced reflections unoccluded by spec_ao (falling back to occluded rough spec when untraced).
    let cc_spec_ao = lumen_calc_specular_occlusion(wn, cc_rough, raw_short_ao, view_dir, bent_normal_occ) * mat_ao;
    let top_rad = mix(rough_spec_val * cc_spec_ao, traced_refl_rgb, eff_alpha);
    let bottom_spec = f0 * dfg.x + vec3<f32>(dfg.y * saturate(50.0 * f0.g) * (1.0 - cc_factor));
    let bottom_lobe =
      rough_spec_occ * bottom_spec * spec_scale + gi_rad * brdf_multi * combined_ao * multi_scale;
    let top_lobe = top_rad * cc_f_env * spec_scale;
    return bottom_lobe * cc_base_atten + top_lobe;
  }
  let spec_rad = mix(rough_spec_occ, traced_refl_rgb, eff_alpha);
  return spec_rad * brdf_spec * spec_scale + gi_rad * brdf_multi * combined_ao * multi_scale;
}

struct CompositeEval {
  color: vec4<f32>,
  sss_diffuse: vec4<f32>,
};

fn lumen_eval_composite(in: VsOut, separate_sss: bool) -> CompositeEval {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  if (mode_code == 0u && !refl_on) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  let raw_n = raw_n4.xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(in.uv, depth, u_lumen.inv_view_proj);
  let view_dir = lumen_safe_normalize(u_lumen.cam_pos_maxdist.xyz - wp, wn);
  let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);

  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(in.uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, mrp, 0);
  let metallic = saturate(mr.r);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let mat_ao = saturate(mr.b);
  let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
  let has_aux = aux_dims.x > 1 || aux_dims.y > 1;
  let aux_p = clamp(vec2<i32>(in.uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
  let aux = select(vec4<f32>(0.0), textureLoad(t_shading_aux, aux_p, 0), has_aux);
  let sss_color = aux.rgb * aux.rgb;
  let sss_opacity = aux.a;
  let diel_f0 = select(0.04, mr.a * 0.16, has_aux && mr.a > 1e-4);

  let gi_dims = vec2<i32>(textureDimensions(t_gi, 0));
  let gi_p = clamp(vec2<i32>(in.uv * vec2<f32>(gi_dims)), vec2<i32>(0), gi_dims - vec2<i32>(1));
  let gi_val = textureLoad(t_gi, gi_p, 0);

  let sao_dims = vec2<i32>(textureDimensions(t_short_ao, 0));
  let has_sao = sao_dims.x > 1 || sao_dims.y > 1;
  let sao_p = clamp(vec2<i32>(in.uv * vec2<f32>(sao_dims)), vec2<i32>(0), sao_dims - vec2<i32>(1));
  let sao_tex = select(vec4<f32>(0.0, 0.0, gi_val.a, 0.0), textureLoad(t_short_ao, sao_p, 0), has_sao);
  let raw_short_ao = clamp(select(gi_val.a, sao_tex.z, has_sao), 0.03, 1.0);
  let bent_n_unit = select(wn, oct_decode(sao_tex.xy), has_sao && u_lumen.ao_scalability.z >= 0.5);
  let bent_normal_occ = bent_n_unit * raw_short_ao;

  let is_clearcoat = shading_model == LUMEN_SM_CLEAR_COAT && aux.x > 0.001;
  let cc_factor = select(0.0, saturate(aux.x), is_clearcoat);
  let cc_rough = clamp(aux.y, 0.04, 1.0);
  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let trace_rough = select(roughness, cc_rough, is_clearcoat);
  let refl_alpha = select(0.0, saturate((max_rough - trace_rough) / 0.12), refl_on);

  let ndv = max(dot(wn, view_dir), 0.0);
  var eff_albedo = albedo;
  var f0 = mix(vec3<f32>(diel_f0), albedo, metallic);
  if (is_clearcoat) {
    let cc_remap = lumen_remap_clearcoat(albedo, metallic, roughness, diel_f0, ndv, cc_factor);
    eff_albedo = cc_remap.base_color;
    f0 = cc_remap.f0;
  }

  let is_foliage_or_sss = lumen_has_spherical_visibility(shading_model);
  let short_ao = select(
    raw_short_ao,
    mix(1.0, raw_short_ao, LUMEN_FOLIAGE_OCCLUSION_STRENGTH),
    is_foliage_or_sss,
  );
  let combined_ao = mat_ao * short_ao;
  // UE 5.9.0 MaxMultibounceAlbedo = 0.5 (LumenScreenSpaceBentNormal.cpp:58, DiffuseIndirectComposite.usf:206).
  let capped_albedo = min(albedo, vec3<f32>(LUMEN_MAX_AO_MULTIBOUNCE_ALBEDO));
  let diff_ao_mb = lumen_ao_multi_bounce(capped_albedo, short_ao) * lumen_ao_multi_bounce(capped_albedo, mat_ao);

  let dfg = lumen_env_dfg(roughness, ndv);
  let brdf_spec = f0 * dfg.x + vec3<f32>(dfg.y);
  let ems = saturate(1.0 - dfg.x - dfg.y);
  let f_avg = f0 + (vec3<f32>(1.0) - f0) * (1.0 / 21.0);
  let brdf_multi = brdf_spec * f_avg * ems / max(vec3<f32>(1.0) - ems * f_avg, vec3<f32>(1e-5));
  let cc_dfg = select(vec2<f32>(0.0), lumen_env_dfg(cc_rough, ndv), is_clearcoat);
  let cc_f_env = select(0.0, (0.04 * cc_dfg.x + cc_dfg.y) * cc_factor, is_clearcoat);
  let cc_base_atten = 1.0 - cc_f_env;

  var out_rgb = base_col.rgb;
  var out_sss_diff = vec3<f32>(0.0);

  if (mode_code > 0u) {
    let kd = max(vec3<f32>(1.0) - brdf_spec - brdf_multi, vec3<f32>(0.0)) * (1.0 - metallic);
    let gi_irr = gi_val.rgb * kd * u_lumen.gi_params.x * diff_ao_mb;
    let route_to_sss = separate_sss && shading_model == LUMEN_SM_SUBSURFACE_PROFILE;
    if (route_to_sss) {
      out_sss_diff = gi_irr;
    } else if (shading_model == LUMEN_SM_TWO_SIDED_FOLIAGE) {
      // UE 5.9.0 DiffuseIndirectComposite.usf:600-606: BackfaceDiffuseIndirect already carries
      // pre-divided E(-WorldNormal) / PI from t_sp_irr / RC irradiance (same units as gi_val.rgb),
      // so multiply directly by SubsurfaceColor * opacity without a duplicate 1/PI division.
      let bf_dims = vec2<i32>(textureDimensions(t_backface_gi, 0));
      let has_bf = bf_dims.x > 1 || bf_dims.y > 1;
      let bf_p = clamp(vec2<i32>(in.uv * vec2<f32>(bf_dims)), vec2<i32>(0), bf_dims - vec2<i32>(1));
      let bf_rad = select(gi_val.rgb, textureLoad(t_backface_gi, bf_p, 0).rgb, has_bf);
      let bf_irr = bf_rad * kd * u_lumen.gi_params.x * diff_ao_mb;
      out_rgb += gi_irr * eff_albedo + bf_irr * (sss_color * sss_opacity);
    } else {
      var diff_col = eff_albedo;
      if (
        shading_model == LUMEN_SM_SUBSURFACE ||
        shading_model == LUMEN_SM_PREINTEGRATED_SKIN
      ) {
        diff_col = eff_albedo + sss_color * sss_opacity;
      }
      out_rgb += gi_irr * diff_col;
    }
  }
  // UE 5.9.0 DiffuseIndirectComposite.usf:257-269: whenever GI is active (mode_code > 0u),
  // ALWAYS evaluate and composite Rough Specular; gate only dedicated ray-traced reflections behind refl_on.
  if (mode_code > 0u) {
    out_rgb += lumen_eval_composite_specular(
      in.uv, wn, view_dir, bent_normal_occ, raw_short_ao, mat_ao, combined_ao,
      roughness, is_clearcoat, cc_factor, cc_rough, cc_f_env, cc_base_atten, refl_alpha,
      refl_on, f0, dfg, brdf_spec, brdf_multi, gi_val.rgb,
    );
  }
  return CompositeEval(vec4<f32>(out_rgb, base_col.a), vec4<f32>(out_sss_diff, 0.0));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return lumen_eval_composite(in, false).color;
}

struct CompositeSssOut {
  @location(0) color: vec4<f32>,
  @location(1) sss_diffuse: vec4<f32>,
};

@fragment
fn fs_main_sss(in: VsOut) -> CompositeSssOut {
  let ev = lumen_eval_composite(in, true);
  return CompositeSssOut(ev.color, ev.sss_diffuse);
}

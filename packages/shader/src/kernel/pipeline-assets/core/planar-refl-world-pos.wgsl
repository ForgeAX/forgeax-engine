
#ifdef DEFAULT_OPAQUE
  let direct_exposure = u_view.camera_pos_exposure.w;
  var lit_raw: vec3<f32>;
  {
#else
  let is_unlit = (mat_flags & 8u) != 0u;
  let direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let skip_direct_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (direct_flags & 8u) != 0u;
  let direct_exposure = select(u_view.camera_pos_exposure.w, 1.0, skip_direct_tm);
  var lit_raw = base * direct_exposure;
  if (!is_unlit) {
#endif
FORWARD_SCREEN_SETUP_BLOCK

FORWARD_DIRECT_LIGHTING_BLOCK

FORWARD_EXTRAS_BLOCK
  let base_diff = IBL_BASE_DIFF_EXPR;
HEMI_DIR_SETUP
  let hemi = mix(GROUND_COLOR_EXPR, SKY_COLOR_INTENSITY_EXPR.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = ENV_META_EXPR.x > 0.0;
  let sky_i = SKY_INTENSITY_EXPR;
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let probe_blend = _probe_eval.w;
  let probe_irr = _probe_eval.rgb;
  let surface_dfg = SURFACE_DFG_EXPR;
  let _raw_hemi_irr = sky_diffuse_input(hemi * sky_i, probe_irr, probe_blend, has_env);
  let _dynamic_gi_op_gi = !is_transparent && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 4u) != 0u;
  let _dynamic_gi_op_refl = !is_transparent && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 8u) != 0u;
  let _base_hemi_raw = select(_raw_hemi_irr, mix(_raw_hemi_irr, _dynamic_gi_tr_gi.rgb, _dynamic_gi_tr_gi.a), !has_env);
  let base_hemi_irr = select(_base_hemi_raw, vec3<f32>(0.0), _dynamic_gi_op_gi);
  var sky_light: KernelIblLighting;
IBL_ENV_IRR_DECL
  let sky_irradiance_only = SKY_IRRADIANCE_ONLY_EXPR;
  let r2 = roughness * roughness;
REFLECTION_SETUP_BLOCK
#ifdef KERNEL_SM_PLANAR_REFLECTION
  let planar_refl = shadingModelSamplePlanarReflection(&sm, in.world_pos, n, v, cam_dist, roughness, is_front);
#else
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
  );
#endif
IBL_ENV_CC_DECL
  if (has_env) {
    let ibl_scale = ENV_META_EXPR.x * u_mat.normal_extra.z;
    let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
    let is_pmrem = ENV_META_EXPR.z > 0.5;
    let spec_max_mip = select(ENV_META_EXPR.y, max(ENV_META_EXPR.y - 1.0, 0.0), is_pmrem);
    let r_clamped = saturate(roughness);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = select(u_view.env_rotation, vec4<f32>(0.0, 0.0, 0.0, 1.0), __FX_SIMPLE_VIEW__);
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    var env_irr_raw: vec3<f32>;
    if (u_view.env_sky_sh[6].w > 0.5) {
      env_irr_raw = forward_sky_irradiance(n_rot, u_view.env_sky_sh) * ibl_scale * _env_tint;
    } else {
      env_irr_raw = textureSampleLevel(ENV_CUBE_TEX, s_env_cube, n_rot, ENV_META_EXPR.y).rgb * ibl_scale * _env_tint;
    }
    let env_irr_base = mix(env_irr_raw, probe_irr, probe_blend);
    let env_irr = select(mix(env_irr_base, _dynamic_gi_tr_gi.rgb, _dynamic_gi_tr_gi.a), vec3<f32>(0.0), _dynamic_gi_op_gi);
IBL_ENV_IRR_ASSIGN
#ifdef KERNEL_SM_ENV_REFLECTION_DIR
    let _sm_env_r = shadingModelAdjustEnvReflectionDir(r_dir_rot, n);
    var env_rad = textureSampleLevel(ENV_CUBE_TEX, s_env_cube, _sm_env_r, spec_mip).rgb * ibl_scale * _env_tint;
#else
    var env_rad = textureSampleLevel(ENV_CUBE_TEX, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale * _env_tint;
#endif
    if (_dynamic_gi_tr_gi.a > 0.0) {
      env_rad = mix(env_rad, env_irr, _dynamic_gi_tr_gi.a);
    }
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
    }
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    if (_dynamic_gi_op_refl) {
      env_rad = planar_refl.rgb;
    }
    var _spec_irr = env_irr;
#ifndef KERNEL_NON_METAL
    let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _dynamic_gi_tr_gi.a);
    if (_rp_base.a > 0.0 && metallic > 0.0 && !_dynamic_gi_op_gi && _rp_no_gi > 1e-4) {
      let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
      _spec_irr = mix(_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
    }
#endif
    let _horizon_ao = standardHorizonSpecularOcclusion(r_dir, geom_n);
    sky_light = eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad * _horizon_ao, _spec_irr, env_irr + base_hemi_irr, surface_dfg);
IBL_ENV_CC_SAMPLE
  } else {
    let solid_scale = sky_i;
    let solid_irr = base_hemi_irr;
    var solid_rad = SKY_COLOR_INTENSITY_EXPR.rgb * solid_scale;
    if (_dynamic_gi_tr_gi.a > 0.0) {
      solid_rad = mix(solid_rad, solid_irr, _dynamic_gi_tr_gi.a);
    }
    if (_rp_base.a > 0.0) {
      solid_rad = mix(solid_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
    }
    solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
    if (_dynamic_gi_op_refl) {
      solid_rad = planar_refl.rgb;
    }
    if ((solid_scale > 0.0 || probe_blend > 0.0 || _dynamic_gi_tr_gi.a > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var _solid_spec_irr = solid_irr;
#ifndef KERNEL_NON_METAL
      let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _dynamic_gi_tr_gi.a);
      if (_rp_base.a > 0.0 && metallic > 0.0 && !_dynamic_gi_op_gi && _rp_no_gi > 1e-4) {
        let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
        _solid_spec_irr = mix(_solid_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
      }
#endif
      let _solid_horizon_ao = standardHorizonSpecularOcclusion(r_dir, geom_n);
      sky_light = eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, solid_rad * _solid_horizon_ao, _solid_spec_irr, solid_irr, surface_dfg);
    } else {
      sky_light.diffuse = base_diff * eval_dielectric_diffuse_kd_dfg(f0_dielectric, dielectric_f90, metallic, surface_dfg) * solid_irr * ao;
    }
IBL_SOLID_CC_ASSIGN
  }
#ifdef KERNEL_SM_INDIRECT
  sky_light = shadingModelResolveIndirect(
    &sm,
    KernelShadingIndirectInput(
      in.world_pos, n, v, ndotv, roughness, ao, is_front, has_env, _dynamic_gi_op_gi,
      base_diff, f0_dielectric, dielectric_f90, surface_dfg,
      _base_hemi_raw, base_hemi_irr, env_irr_out, probe_irr, probe_blend,
      _dynamic_gi_tr_gi, planar_refl,
    ),
    sky_light,
  );
#else
CUSTOM_INDIRECT_HOOK
#endif
  var ambient = sum_ibl(sky_light);
#ifdef KERNEL_SM_FINISH
  let outgoing_lit = shadingModelFinishLighting(
    &sm, in, n, v, f0_dielectric, dielectric_f90, surface_dfg, ambient + direct,
  );
  lit_raw = (outgoing_lit + emissive) * direct_exposure;
#else
PHYSICAL_FINISH_BLOCK
#endif
  }
#ifdef SKIP_TRANSPARENT_AERIAL
  let lit_air = lit_raw;
#elif FORCE_INLINE_FOG_AND_AERIAL
  var lit_air = lit_raw;
  if (!skip_fog) {
    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }
#else
  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }
#endif
#ifdef UNFOGGED_OPAQUE
  let external_opaque_fog = true;
#elif FORCE_INLINE_FOG_AND_AERIAL
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || false;
#else
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || ((u_view.view_flags.x & EXTERNAL_OPAQUE_FOG_FLAG) != 0u);
#endif
  var hdr = lit_air;
#ifdef DEFAULT_OPAQUE
  if (!external_opaque_fog) {
    hdr = apply_view_fog(lit_air, in.world_pos, false);
  }
  let direct_out = kernel_encode_direct_output_rgba(kernel_sanitize_hdr(hdr), 1.0, u_view.direct_output_params, in.pos.xy);
  let lit_out = direct_out.rgb;
#else
FORWARD_MATERIAL_OUTPUT_BLOCK
#endif
#ifdef KERNEL_SM_CUSTOM_OUTPUT
  return shadingModelPackOutput(&sm, in, n, roughness, lit_out, direct_out.a);
#else
  return vec4<f32>(lit_out, direct_out.a);
#endif
}

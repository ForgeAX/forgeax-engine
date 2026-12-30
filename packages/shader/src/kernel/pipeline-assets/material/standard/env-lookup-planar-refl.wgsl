
  let _sky_spec = select(sky_col * sky_i, vec3<f32>(0.0), (u_view.view_flags.x & 256u) != 0u);
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let _probe_blend = _probe_eval.w;
  let _probe_irr = _probe_eval.rgb;
  let _rp_base = eval_scene_reflection_probes(in.world_pos, r_dir, roughness);
  var _rp_cc = vec4<f32>(0.0);
  if (clearcoat_factor > 0.0) {
    _rp_cc = eval_scene_reflection_probes(in.world_pos, cc_r_dir, clearcoat_rough);
  }
  let planar_refl = samplePlanarReflection(u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness);
  var planar_refl_cc = planar_refl;
  if (clearcoat_factor > 0.0) {
    planar_refl_cc = samplePlanarReflection(u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, clearcoat_n, v, clearcoat_rough);
  }
  var env_rad = mix(_sky_spec, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
  var env_irr = mix(hemi_irr, _probe_irr, _probe_blend);
  var env_cc = mix(_sky_spec, _rp_cc.rgb * u_mat.normal_extra.z, _rp_cc.a);
  if (u_view.env_meta.x > 0.0) {
    let ibl_s = u_view.env_meta.x * u_mat.normal_extra.z;
    let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
    let is_pmrem = u_view.env_meta.z > 0.5;
    let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
    let r_c = saturate(roughness);
    let spec_mip = clamp(r_c * (1.7 - 0.7 * r_c) * spec_max_mip, 0.0, spec_max_mip);
    let _er = select(u_view.env_rotation, vec4<f32>(0.0, 0.0, 0.0, 1.0), __FX_SIMPLE_VIEW__);
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    env_rad = textureSampleLevel(t_env_cube, s_env_cube, r_rot, spec_mip).rgb * ibl_s * _env_tint;
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
    }
    // GetSkySHDiffuse: replace fallback hemisphere ambient with SH sky irradiance + light probes (never double-count + hemi_irr).
    var _env_irr_raw: vec3<f32>;
    if (u_view.env_sky_sh[6].w > 0.5) {
      _env_irr_raw = forward_sky_irradiance(n_rot, u_view.env_sky_sh) * ibl_s * _env_tint;
    } else {
      _env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_s * _env_tint;
    }
    env_irr = mix(_env_irr_raw, _probe_irr, _probe_blend);
    if (clearcoat_factor > 0.0) {
      let cc_c = saturate(clearcoat_rough);
      let cc_mip = clamp(cc_c * (1.7 - 0.7 * cc_c) * spec_max_mip, 0.0, spec_max_mip);
      let _cct = 2.0 * cross(_eqi, cc_r_dir);
      let cc_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);
      env_cc = textureSampleLevel(t_env_cube, s_env_cube, cc_rot, cc_mip).rgb * ibl_s * _env_tint;
      if (_rp_cc.a > 0.0) {
        env_cc = mix(env_cc, _rp_cc.rgb * u_mat.normal_extra.z, _rp_cc.a);
      }
    }
  }
  if (_dynamic_gi_tr_gi.a > 0.0) {
    let _sky_irr_lum = max(dot(env_irr, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4);
    let _gi_irr_lum = max(dot(_dynamic_gi_tr_gi.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
    let _sky_vis = mix(1.0, saturate(_gi_irr_lum / _sky_irr_lum), _dynamic_gi_tr_gi.a);
    env_irr = mix(env_irr, _dynamic_gi_tr_gi.rgb, _dynamic_gi_tr_gi.a);
    env_rad = mix(env_rad * _sky_vis, env_irr, _dynamic_gi_tr_gi.a * roughness * roughness);
    env_cc = mix(env_cc * _sky_vis, env_irr, _dynamic_gi_tr_gi.a * clearcoat_rough * clearcoat_rough);
  }
  if (ssr_hit.a > 0.0) {
#ifdef STD_HAS_ANISO
    env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a * (1.0 - saturate(abs(aniso_strength))));
#else
    env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
#endif
    env_cc = mix(env_cc, ssr_hit.rgb, ssr_hit.a);
  }
  env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
  env_cc = planar_refl_cc.rgb + env_cc * (1.0 - planar_refl_cc.a);
  let _is_tr_dynamic_gi = (mat_flags & 1u) != 0u;
  let _dynamic_gi_op_gi = !_is_tr_dynamic_gi && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 4u) != 0u;
  if (_dynamic_gi_op_gi) {
    env_irr = vec3<f32>(0.0);
  }
  var _spec_irr = env_irr;
  let _rp_no_gi = (1.0 - _probe_blend) * (1.0 - _dynamic_gi_tr_gi.a);
  if (_rp_base.a > 0.0 && metallic > 0.0 && !_dynamic_gi_op_gi && _rp_no_gi > 1e-4) {
    let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
    _spec_irr = mix(_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
  }
  if (!_is_tr_dynamic_gi && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 8u) != 0u) {
    env_rad = planar_refl.rgb;
    env_cc = planar_refl_cc.rgb;
  }

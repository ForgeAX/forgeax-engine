
__FX_LIGHT_BEGIN____FX_TPL_1__

__FX_TPL_2__

__FX_TPL_3__
  let base_diff = __FX_TPL_28__;
__FX_TPL_4__
  let hemi = mix(__FX_TPL_5__, __FX_TPL_6__.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = __FX_TPL_7__.x > 0.0;
  let sky_i = __FX_TPL_8__;
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let probe_blend = _probe_eval.w;
  let probe_irr = _probe_eval.rgb;
  let surface_dfg = __FX_SURFACE_DFG__;
  let _raw_hemi_irr = sky_diffuse_input(hemi * sky_i, probe_irr, probe_blend, has_env);
  let _lumen_op_gi = !is_transparent && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 4u) != 0u;
  let _lumen_op_refl = !is_transparent && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 8u) != 0u;
  let _base_hemi_raw = select(_raw_hemi_irr, mix(_raw_hemi_irr, _lumen_tr_gi.rgb, _lumen_tr_gi.a), !has_env);
  let base_hemi_irr = select(_base_hemi_raw, vec3<f32>(0.0), _lumen_op_gi);
  var sky_light: KernelIblLighting;__FX_TPL_29__
  let sky_irradiance_only = __FX_TPL_10__;
  let r2 = roughness * roughness;__FX_TPL_11__
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
  );__FX_TPL_30__
  if (has_env) {
    let ibl_scale = __FX_TPL_12__.x * u_mat.normal_extra.z;
    let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
    let is_pmrem = __FX_TPL_13__.z > 0.5;
    let spec_max_mip = select(__FX_TPL_14__.y, max(__FX_TPL_15__.y - 1.0, 0.0), is_pmrem);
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
      env_irr_raw = textureSampleLevel(__FX_TPL_17__, s_env_cube, n_rot, __FX_TPL_18__.y).rgb * ibl_scale * _env_tint;
    }
    let env_irr_base = mix(env_irr_raw, probe_irr, probe_blend);
    let env_irr = select(mix(env_irr_base, _lumen_tr_gi.rgb, _lumen_tr_gi.a), vec3<f32>(0.0), _lumen_op_gi);__FX_TPL_31__
    var env_rad = textureSampleLevel(__FX_TPL_16__, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale * _env_tint;
    if (_lumen_tr_gi.a > 0.0) {
      env_rad = mix(env_rad, env_irr, _lumen_tr_gi.a);
    }
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
    }
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    if (_lumen_op_refl) {
      env_rad = planar_refl.rgb;
    }
    var _spec_irr = env_irr;
    let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _lumen_tr_gi.a);
    if (_rp_base.a > 0.0 && metallic > 0.0 && !_lumen_op_gi && _rp_no_gi > 1e-4) {
      let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
      _spec_irr = mix(_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
    }
    let _horizon_ao = standardHorizonSpecularOcclusion(r_dir, geom_n);
    sky_light = eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad * _horizon_ao, _spec_irr, env_irr + base_hemi_irr, surface_dfg);
__FX_TPL_20__
  } else {
    let solid_scale = sky_i;
    let solid_irr = base_hemi_irr;
    var solid_rad = __FX_TPL_21__.rgb * solid_scale;
    if (_lumen_tr_gi.a > 0.0) {
      solid_rad = mix(solid_rad, solid_irr, _lumen_tr_gi.a);
    }
    if (_rp_base.a > 0.0) {
      solid_rad = mix(solid_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
    }
    solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
    if (_lumen_op_refl) {
      solid_rad = planar_refl.rgb;
    }
    if ((solid_scale > 0.0 || probe_blend > 0.0 || _lumen_tr_gi.a > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var _solid_spec_irr = solid_irr;
      let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _lumen_tr_gi.a);
      if (_rp_base.a > 0.0 && metallic > 0.0 && !_lumen_op_gi && _rp_no_gi > 1e-4) {
        let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
        _solid_spec_irr = mix(_solid_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
      }
      let _solid_horizon_ao = standardHorizonSpecularOcclusion(r_dir, geom_n);
      sky_light = eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, solid_rad * _solid_horizon_ao, _solid_spec_irr, solid_irr, surface_dfg);
    } else {
      sky_light.diffuse = base_diff * eval_dielectric_diffuse_kd_dfg(f0_dielectric, dielectric_f90, metallic, surface_dfg) * solid_irr * ao;
    }
__FX_TPL_23__
  }
__FX_TPL_9__
  var ambient = sum_ibl(sky_light);
__FX_TPL_25__
  }
__FX_TPL_26__
  let external_opaque_fog = __FX_OPAQUE_FOG__;
  var hdr = lit_air;
__FX_OUTPUT__
__FX_TPL_32__
}

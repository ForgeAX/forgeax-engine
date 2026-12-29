
  if (diff_trans_factor > 0.0) {
    // UE 5.9 SkyLightingDiffuseShared.ush:95-102: evaluate sky irradiance at -N
    // (L2 Sky SH -> cubemap fallback -> hemisphere fallback), blended with light probes.
    let _back_probe = eval_view_light_probes(in.world_pos, -n);
    var _back_irr = mix(
      mix(u_view.ground_color_bias.rgb, sky_col, dot(-n, hemi_up) * 0.5 + 0.5) * sky_i,
      _back_probe.rgb,
      _back_probe.w,
    );
    if (u_view.env_meta.x > 0.0) {
      let _back_ibl_s = u_view.env_meta.x * u_mat.normal_extra.z;
      let _back_er = select(u_view.env_rotation, vec4<f32>(0.0, 0.0, 0.0, 1.0), /*__FX_SIMPLE_VIEW__*/false);
      let _back_eqi = vec3<f32>(-_back_er.x, -_back_er.y, -_back_er.z);
      let _back_nt = 2.0 * cross(_back_eqi, -n);
      let _back_n_rot = -n + _back_er.w * _back_nt + cross(_back_eqi, _back_nt);
      let _back_env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
      var _back_env_raw: vec3<f32>;
      if (u_view.env_sky_sh[6].w > 0.5) {
        _back_env_raw = forward_sky_irradiance(_back_n_rot, u_view.env_sky_sh) * _back_ibl_s * _back_env_tint;
      } else {
        _back_env_raw = textureSampleLevel(t_env_cube, s_env_cube, _back_n_rot, u_view.env_meta.y).rgb * _back_ibl_s * _back_env_tint;
      }
      _back_irr = mix(_back_env_raw, _back_probe.rgb, _back_probe.w);
    }
    if (_lumen_tr_gi.a > 0.0) {
      let _lumen_back_gi = kernel_sample_lumen_translucency_gi(in.world_pos, -n, u_view.camera_pos_exposure.xyz);
      _back_irr = mix(_back_irr, _lumen_back_gi.rgb, _lumen_back_gi.a);
    }
    if (!_is_tr_lumen && !(/*__FX_SIMPLE_VIEW__*/false) && (u_view.subsurface_profile_meta.w & 4u) != 0u) {
      _back_irr = vec3<f32>(0.0);
    }
    indirect_diffuse = indirect_diffuse + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _back_irr * ao;
  }
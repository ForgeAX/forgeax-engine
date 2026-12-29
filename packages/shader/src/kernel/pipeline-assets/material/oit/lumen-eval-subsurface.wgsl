    var _lumen_tr_gi = vec4<f32>(0.0);
    if ((u_view.subsurface_profile_meta.w & 1u) != 0u) {
      _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz);
    }
    var ssr_hit = vec4<f32>(0.0);
    if ((u_view.subsurface_profile_meta.w & 8u) != 0u && kernel_lumen_refl_enabled()) {
      // UE 5.9.0 ForwardLightingCommon.ush:469-495: OIT translucent surfaces evaluate parallax-corrected
      // World-Space Radiance Cache glossy reflections instead of dropping to unoccluded outdoor SkyLight IBL.
      let _rc_refl = kernel_sample_lumen_translucency_rc_refl(
        in.world_pos,
        u_view.camera_pos_exposure.xyz,
        normalize(reflect(-v, n)),
        roughness,
      );
      if (_rc_refl.a > 0.0) {
        ssr_hit = _rc_refl;
      }
    }
    if ((u_view.subsurface_profile_meta.w & 2u) != 0u && roughness < max(u_view.ssr_params.w, 0.5)) {
      let _ssr_p = vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5));
      let _raw_ssr = kernel_trace_inline_ssr(
        in.world_pos, n, normalize(reflect(-v, n)), roughness,
        u_view.view_proj, u_view.view_proj, _ssr_p, u_view.ssr_proj_meta,
      );
      let _rc_base = ssr_hit;
      let _ssr_unexp = _raw_ssr.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0);
      let _ssr_mix = select(_ssr_unexp, mix(_rc_base.rgb, _ssr_unexp, _raw_ssr.a), _rc_base.a > 0.0);
      ssr_hit = vec4<f32>(_raw_ssr.rgb * 0.0 + _ssr_mix, max(_rc_base.a, _raw_ssr.a));
    }
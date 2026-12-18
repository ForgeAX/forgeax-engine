    var _lumen_tr_gi = vec4<f32>(0.0);
    if ((u_view.subsurface_profile_meta.w & 1u) != 0u) {
      _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, u_view.camera_pos_exposure.xyz);
    }
    var ssr_hit = vec4<f32>(0.0);
    if ((u_view.subsurface_profile_meta.w & 2u) != 0u && roughness < max(u_view.ssr_params.w, 0.5)) {
      let _ssr_p = vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5));
      let _raw_ssr = kernel_trace_inline_ssr(
        in.world_pos, n, normalize(reflect(-v, n)), roughness,
        u_view.view_proj, u_view.view_proj, _ssr_p, u_view.ssr_proj_meta,
      );
      ssr_hit = vec4<f32>(_raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), _raw_ssr.a);
    }
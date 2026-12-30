FORWARD_SCREEN_AO_STMT
FORWARD_SSR_SETUP
    let raw_ssr = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      _ssr_rough,
      u_view.view_proj,
      _ssr_vp,
      _ssr_p,
      u_view.ssr_proj_meta,
    );
    ssr_hit = vec4<f32>(raw_ssr.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), raw_ssr.a);
  }
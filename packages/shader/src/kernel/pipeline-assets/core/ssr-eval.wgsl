  if (u_scene.ssr_params.x > 0.5 && !is_transparent && roughness < u_scene.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let ssr_hit = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      roughness,
      u_scene.view_proj,
      u_scene.ssr_prev_view_proj,
      u_scene.ssr_params,
      u_scene.ssr_proj_meta,
    );
    if (ssr_hit.a > 0.0) {
      let ssr_rad = ssr_hit.rgb / select(1.0, u_scene.camera_pos_exposure.w, u_scene.camera_pos_exposure.w > 0.0);
      env_rad = mix(env_rad, ssr_rad, ssr_hit.a);
    }
  }

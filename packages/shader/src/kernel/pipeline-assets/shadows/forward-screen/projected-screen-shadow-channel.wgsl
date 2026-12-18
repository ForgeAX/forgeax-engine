    if (kind != 0u && atten > 0.0 && in.obj_meta.x != 0u) {
      let _proj_ch = screen_shadow_channel(i);
      if (_proj_ch > 0u) {
        let _p_vis = select(
          select(screen_vis.r, screen_vis.g, _proj_ch == 2u),
          select(screen_vis.b, screen_vis.a, _proj_ch == 4u),
          _proj_ch >= 3u,
        );
        atten = atten * _p_vis;
      }
    }
    if (atten > 0.0) {
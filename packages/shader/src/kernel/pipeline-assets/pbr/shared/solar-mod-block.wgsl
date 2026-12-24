
      if ((u_view.view_flags.x & __FX_TPL_0__u) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
        dir_solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }
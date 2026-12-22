      let dir_recv_n = select(geom_n, -geom_n, transmits && dot(geom_n, l) < 0.0);
      if (recv_shadow && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        let is_primary_dir = i == shadow_idx;
        if (is_primary_dir || light.flags_meta.z > 0u) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let shadow_n = select(
            dir_recv_n,
            select(n, -n, transmits && dot(n, l) < 0.0),
            (u_view.view_flags.x & 2048u) != 0u,
          );
          var d_vis = 1.0;
          var used_screen_dir_shadow = false;
          if (is_primary_dir && u_view.shadow_pcss_params.z > 0.5) {
            let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
            let c_px = clamp(px, vec2<i32>(0), c_dims - vec2<i32>(1));
            d_vis = textureLoad(t_scene_backdrop, c_px, 0).r;
            used_screen_dir_shadow = true;
            contact_applied = true;
          }
          if (!used_screen_dir_shadow) {
            d_vis = eval_dir_shadow_unified(
              world_pos,
              shadow_n,
              cam_dist,
              in.pos.xy,
              is_primary_dir,
              dir_slot,
              d_bias,
              n_bias,
            );
          }
          atten = mix(1.0, d_vis, dir_sh.x);
          if (colored_sss_active && !colored_sss_preintegrated) {
            let sss_vis = eval_dir_subsurface_transmission(
              world_pos,
              cam_dist,
              colored_sss_opacity,
              is_primary_dir,
              dir_slot,
            );
            sss_trans_vis = mix(1.0, sss_vis, dir_sh.x);
          }
        }
      }
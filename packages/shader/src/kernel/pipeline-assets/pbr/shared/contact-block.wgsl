      if (in.obj_meta.x != 0u && (light.flags_meta.y & 1u) != 0u) {
        let is_primary_dir = i == shadow_idx;
        if (u_view.light_meta.y != 0u) {
__FX_TPL_0__
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let d_vis = eval_dir_shadow_unified(
            in.world_pos,
            geom_n,
            cam_dist,
            in.pos.xy,
            is_primary_dir,
            dir_slot,
            d_bias,
            n_bias,
          );
          atten = mix(1.0, d_vis, dir_sh.x);
        }
        }__FX_TPL_2__
      }__FX_TPL_1__
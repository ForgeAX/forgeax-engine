    if (lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) {
      let kind = 0u;
      var atten = 1.0;
      var sss_trans_vis = 1.0;
      let spec_energy = 1.0;
      var solar_trans = vec3<f32>(1.0);
      let l = -light.direction_intensity.xyz;
      let to_l = vec3<f32>(0.0);
      let spec_l = l;
#ifdef STD_HAIR_MODEL
      let _needs_dir_sh = dot(n, l) > 0.0;
#else
      let _needs_dir_sh = true;
#endif
      if (_needs_dir_sh && recv_shadow && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        let is_primary = i == shadow_idx;
        if (is_primary || light.flags_meta.z > 0u) {
          let d_sh = decode_light_shadow_params(light.extra);
          let d_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary);
          var d_vis = 1.0;
          if (!__FX_SIMPLE_VIEW__ && is_primary && !is_transparent_mat && u_view.shadow_pcss_params.z > 0.5) {
            let cs_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
            let cs_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cs_dims - vec2<i32>(1));
            d_vis = textureLoad(t_scene_backdrop, cs_px, 0).r;
            contact_applied = true;
          } else {
            let d_bias = select(d_sh.y, u_view.ground_color_bias.w, is_primary);
            let n_bias = select(d_sh.z, u_view.clip_meta.y, is_primary);
#ifdef STD_FOLIAGE_SHADOW_NORMAL
            let _sh_n = select(geom_n, -geom_n, diff_trans_factor > 0.0 && dot(geom_n, l) < 0.0);
#else
            let _sh_n = geom_n;
#endif
            d_vis = eval_dir_shadow_unified(in.world_pos, _sh_n, cam_dist, in.pos.xy, is_primary, d_slot, d_bias, n_bias);
          }
          let _d_sh_vis = mix(1.0, d_vis, d_sh.x);
#ifdef STD_SHADOW_CATCHER
          min_shadow_vis = min(min_shadow_vis, _d_sh_vis);
#endif
#ifdef STD_SUBSURFACE_MODEL
          sss_trans_vis = mix(1.0, eval_dir_subsurface_transmission(in.world_pos, cam_dist, sss_opacity, is_primary, d_slot), d_sh.x);
#endif
          atten = _d_sh_vis;
        }
      }
      if (!__FX_SIMPLE_VIEW__ && !contact_applied && (u_view.view_flags.x & 64u) != 0u && !is_transparent_mat && recv_shadow) {
        contact_applied = true;
        let cs_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let cs_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cs_dims - vec2<i32>(1));
        atten = atten * textureLoad(t_scene_backdrop, cs_px, 0).r;
      }
      let _cloud_sh = kernel_cloud_shadow(l, in.world_pos);
      atten = atten * _cloud_sh;
      sss_trans_vis = sss_trans_vis * _cloud_sh;
      if ((u_view.view_flags.x & STD_VIEW_FLAG_SOLAR_TRANSMITTANCE) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
        solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }
STD_FORWARD_RADIANCE_STMT
    }

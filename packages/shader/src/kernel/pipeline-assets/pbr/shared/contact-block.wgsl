      if (in.obj_meta.x != 0u && (light.flags_meta.y & 1u) != 0u) {
        let is_primary_dir = i == shadow_idx;
        if (u_view.light_meta.y != 0u) {
#ifdef KERNEL_FSD_ROUTE_A
        if (is_primary_dir && !is_transparent) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_sun_shadow, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {
#elif KERNEL_FSD_ROUTE_B
        if (is_primary_dir && !is_transparent && u_view.shadow_pcss_params.z > 0.5) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_contact, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {
#elif KERNEL_EXTENDED_PHYSICAL
        if (!KERNEL_SIMPLE_VIEW_FLAG && is_primary_dir && !is_transparent && u_view.shadow_pcss_params.z > 0.5) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
          atten = mix(1.0, textureLoad(t_scene_backdrop, px, 0).r, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {
#else
        if (is_primary_dir || light.flags_meta.z > 0u) {
#endif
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
#ifdef KERNEL_VSM_PROJECTED_FALLBACK
        } else if (!KERNEL_SIMPLE_VIEW_FLAG && is_primary_dir && !is_transparent && (u_view.subsurface_profile_meta.w & KERNEL_VSM_PROJECTED_SHADOW_BIT) != 0u) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let _vsm_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let _vsm_proj = textureLoad(t_scene_backdrop, clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _vsm_dims - vec2<i32>(1)), 0);
          let _vsm_vis = dot(round(_vsm_proj.gb * 255.0), vec2<f32>(256.0, 1.0)) * (1.0 / 65535.0);
          atten = mix(1.0, _vsm_vis, dir_sh.x);
        }
#else
        }
#endif
      }
#ifdef KERNEL_FSD_ROUTE_B
      if (!contact_applied && u_view.shadow_pcss_params.z <= 0.5) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u) {
          atten = atten * _fsd_contact;
        }
      }
#elif KERNEL_FSD_ROUTE_A
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u && shadow_idx == 0xffffffffu) {
          atten = atten * _fsd_sun_shadow;
        }
      }
#elif KERNEL_EXTENDED_PHYSICAL
KERNEL_LEGACY_CONTACT_STMT
#endif

      if (atten > 0.0 && in.obj_meta.x != 0u && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        // Reconstruct pixel-center world position from clip depth to match depth-projected
        // screen shadow passes and avoid 4-bit subpixel vertex-snapping drift on software rasterizers.
        let _sh_vp = vec2<f32>(f32(u_view.view_flags.y & 0xffffu), f32((u_view.view_flags.y >> 16u) & 0xffffu));
        let _sh_uv = in.pos.xy / max(_sh_vp, vec2<f32>(1.0));
        let _sh_ndc = vec4<f32>(_sh_uv.x * 2.0 - 1.0, (1.0 - _sh_uv.y) * 2.0 - 1.0, in.pos.z, 1.0);
        let _sh_wh = u_view.inv_view_proj * _sh_ndc;
        let _sh_wp = _sh_wh.xyz / max(abs(_sh_wh.w), 1e-6) * select(-1.0, 1.0, _sh_wh.w >= 0.0);
        let _sh_px_scale = max(length(dpos_dx), length(dpos_dy));
        let _sh_use_px = _sh_vp.x > 0.5 && _sh_vp.y > 0.5 && abs(_sh_wh.w) > 1e-6 && length(_sh_wp - in.world_pos) <= max(_sh_px_scale * 0.25, 1e-4);
        let _sh_world_pos = select(in.world_pos, _sh_wp, _sh_use_px);
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_sh_int = saturate(extra.z);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
#ifdef KERNEL_TYPED_SHADOW_ARRAYS
            let p_layer = u32(p_cast.x);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias, in.pos.xy);
#else
            let p_slot = u32(p_cast.y);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias);
#endif
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
#ifdef KERNEL_TYPED_SHADOW_ARRAYS
            let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
#else
            let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z);
#endif
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }
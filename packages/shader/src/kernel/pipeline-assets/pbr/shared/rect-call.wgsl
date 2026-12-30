    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
#ifdef KERNEL_RECT_STANDARD_PBR_ONLY
      let rect_base = base;
#else
      let rect_base = base * (1.0 - transmission);
#endif
#ifdef KERNEL_RECT_LTC_LUTS
      rect_color = eval_rect_area_ltc_standard(
        n, v, in.world_pos, rect_base, f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, (light.flags_meta.z & 1u) != 0u,
      );
#else
      rect_color = eval_rect_area_light(
        n, v, in.world_pos, rect_base, f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      );
#endif
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
#ifdef KERNEL_RECT_LOCAL_SHADOWS
      if (in.obj_meta.x != 0u && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        let r_slot = spot_shadow_for(i);
        if (r_slot >= 0) {
          let r_to = light.position_range.xyz - in.world_pos;
          let r_dir = r_to * inverseSqrt(max(dot(r_to, r_to), 1e-8));
#ifdef KERNEL_TYPED_SHADOW_ARRAYS
          let rp = sample_spot_shadow_pcf(u32(r_slot), in.world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04, in.pos.xy);
#else
          let rp = sample_spot_shadow_pcf(u32(r_slot), in.world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04);
#endif
          if (rp.y > 0.5) {
            rect_color = rect_color * rp.x;
          }
        }
      }
#endif
    } else {
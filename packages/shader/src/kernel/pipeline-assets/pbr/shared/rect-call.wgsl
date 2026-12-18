
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      rect_color = __FX_TPL_0__;
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {
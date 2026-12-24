    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod * solar_trans;
__FX_TPL_0__
      }
    }
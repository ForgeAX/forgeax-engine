    if (atten > 0.0 && any(light_mod > vec3<f32>(0.0))) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
__FX_DIRECT_EVAL____FX_DIRECT_DELTA__
    }
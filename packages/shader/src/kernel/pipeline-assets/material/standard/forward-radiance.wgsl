#ifdef STD_HAS_SUBSURFACE_RADIANCE
    if (light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let _unshadowed_rad = light.color_outer_cos.rgb * light.direction_intensity.w * l_mod * solar_trans;
        if (atten > 0.0) {
          let radiance = _unshadowed_rad * atten;
STD_PER_LIGHT_DIRECT_STMT
        }
        if (sss_trans_vis > atten) {
          let _sss_nl = dot(n, l);
          let _sss_vl = dot(v, l);
          let _sss_delta = subsurfaceTransmission(_sss_nl, _sss_vl, sss_trans_vis) * sss_trans_vis
            - subsurfaceTransmission(_sss_nl, _sss_vl, 1.0) * atten;
          direct_diffuse = direct_diffuse + max(_sss_delta, vec3<f32>(0.0)) * _unshadowed_rad;
        }
      }
    }
#else
    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod * solar_trans;
STD_PER_LIGHT_DIRECT_STMT
      }
    }
#endif

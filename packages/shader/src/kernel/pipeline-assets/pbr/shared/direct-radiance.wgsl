    if (atten > 0.0 && any(light_mod > vec3<f32>(0.0))) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
KERNEL_DIRECT_EVAL_STMT
#ifdef KERNEL_HAS_DIRECT_DELTA
KERNEL_DIRECT_DELTA_STMT
#endif
#ifdef KERNEL_SM_DIR_LIGHT
      shadingModelOnDirectionalLight(&sm, l, radiance);
#endif
#ifdef KERNEL_SM_LOCAL_LIGHT
      shadingModelOnLocalLight(&sm, l, radiance, kind);
#endif
    }
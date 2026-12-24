__FX_DIRECTION_KIND__    let l = -light.direction_intensity.xyz;
    if (__FX_TPL_5____FX_DIRECTION_FACING__) {
      let spec_l = l;
      let spec_energy = 1.0;
      let cc_to_light = vec3<f32>(0.0);
      let cc_source_ext = vec4<f32>(0.0);
      var atten = 1.0;
      var dir_solar_trans = vec3<f32>(1.0);
__FX_TPL_7____FX_TPL_8__
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
      let light_mod = kernel_light_modulation(i, light, in.world_pos);
__FX_TPL_16__
    }
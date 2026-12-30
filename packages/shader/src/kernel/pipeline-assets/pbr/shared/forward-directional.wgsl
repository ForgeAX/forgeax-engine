#ifdef KERNEL_DIRECTION_KIND
    const kind = 0u;
#endif
    let l = -light.direction_intensity.xyz;
#ifdef KERNEL_EXTENDED_LIGHTS
#ifdef KERNEL_ALLOW_BACKLIT_DIRECT
    if (lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y) && true) {
#else
    if (lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y) && dot(n, l) > 0.0) {
#endif
#else
#ifdef KERNEL_ALLOW_BACKLIT_DIRECT
    if (true) {
#else
    if (dot(n, l) > 0.0) {
#endif
#endif
      let spec_l = l;
      let spec_energy = 1.0;
      let cc_to_light = vec3<f32>(0.0);
      let cc_source_ext = vec4<f32>(0.0);
      var atten = 1.0;
      var dir_solar_trans = vec3<f32>(1.0);
KERNEL_DIR_SHADOW_BRANCH_STMT
#ifdef KERNEL_SOLAR_TRANSMITTANCE
      if ((u_view.view_flags.x & KERNEL_SOLAR_TRANSMITTANCE_BIT) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
        dir_solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }
#endif
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
      let light_mod = kernel_light_modulation(i, light, in.world_pos);
KERNEL_DIRECT_RADIANCE_STMT
    }
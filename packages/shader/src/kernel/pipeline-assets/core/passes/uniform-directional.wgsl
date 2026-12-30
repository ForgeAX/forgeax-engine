    var lt: FallbackLight;
    var lt_channels: u32;
    if (fb_cl_active) {
      let row = fb_load_cluster_word(u_scene.cluster_tex_meta.z + li);
      lt = fb_load_cluster_light(row);
      lt_channels = fb_load_cluster_light_meta(row).x;
    } else {
      lt = u_scene.lights[li];
      lt_channels = u_scene.light_channels[li].x;
    }
    if ((lt_channels & u_draw.light_meta.x) != 0u) {
      var atten = 1.0;
      var l_dir = -lt.direction_intensity.xyz;
      if (fb_cl_active) {
        let ld_len = length(l_dir);
        l_dir = select(vec3<f32>(0.0, 1.0, 0.0), l_dir / ld_len, ld_len > 1e-5);
      }
      if (li == 0u) {
        if (u_scene.shadow_params.x > 0.5 && recv_shadow) {
          atten = atten * mix(1.0, fb_dir_shadow, saturate(u_scene.shadow_params.y));
        }
#ifdef KERNEL_UNIFORM_CONTACT
        atten = atten * fb_contact_vis;
#endif
      }
      var radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten;
#ifdef KERNEL_UNIFORM_SOLAR
KERNEL_UNIFORM_SOLAR_MOD_STMT
#endif
      direct = direct + KERNEL_UNIFORM_BRDF_EXPR * radiance;
    }
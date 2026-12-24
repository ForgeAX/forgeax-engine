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
      let ld_len = length(lt.direction_intensity.xyz);
      let l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -lt.direction_intensity.xyz / ld_len, ld_len > 1e-5);
      if (li == 0u) {
        if (u_scene.shadow_params.x > 0.5 && recv_shadow) {
          atten = atten * mix(1.0, fb_dir_shadow, saturate(u_scene.shadow_params.y));
        }
__FX_TPL_0__
      }
      var radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten;
__FX_SOLAR__
      direct = direct + __FX_TPL_2__ * radiance;
    }
__FX_TPL_5__    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var cc_to_light = vec3<f32>(0.0);
    var cc_source_ext = vec4<f32>(0.0);
    var atten = 1.0;
    let dir_solar_trans = vec3<f32>(1.0);__FX_TPL_6__
      let to_light = light.position_range.xyz - in.world_pos;
      cc_to_light = to_light;
      cc_source_ext = light.source_ext;
      let raw_dist_sq = dot(to_light, to_light);
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8 && raw_dist_sq >= rng * rng) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;__FX_FRONT_GUARD__
      var spot_cos = 1.0;
      let outer_cos = light.color_outer_cos.w;
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        spot_cos = dot(-l, spot_dir);
        if (spot_cos <= outer_cos) {
          continue;
        }
      }
      spec_l = l;
__FX_TPL_9____FX_TPL_10__
      if (kind == 2u) {
        let cos_theta = spot_cos;
__FX_TPL_11__
        atten = atten * cone;
      }
      if (atten <= 0.0) {
        continue;
      }__FX_TPL_12__
    }
    let light_mod = kernel_light_modulation(i, light, in.world_pos);
__FX_TPL_13__
__FX_TPL_16__
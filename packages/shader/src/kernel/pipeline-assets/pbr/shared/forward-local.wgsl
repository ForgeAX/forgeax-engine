#ifdef KERNEL_EXTENDED_LIGHTS
    if (!lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) {
      continue;
    }
#endif
    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var cc_to_light = vec3<f32>(0.0);
    var cc_source_ext = vec4<f32>(0.0);
    var atten = 1.0;
    let dir_solar_trans = vec3<f32>(1.0);
#ifdef KERNEL_PHYSICAL_EXTENDED_LIGHTS
KERNEL_RECT_AREA_BRANCH_STMT
#else
    {
#endif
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
      l = to_light / dist;
#ifndef KERNEL_ALLOW_BACKLIT_DIRECT
      if (dot(n, l) <= 0.0) {
        continue;
      }
#endif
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
#ifdef KERNEL_PHYSICAL_EXTENDED_LIGHTS
      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
#endif
#ifdef KERNEL_EXTENDED_LIGHTS
      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
#else
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, 2.0, 1e-4);
#endif
      if (kind == 2u) {
        let cos_theta = spot_cos;
#ifdef KERNEL_EXTENDED_LIGHTS
        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);
#else
        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);
#endif
        atten = atten * cone;
      }
      if (atten <= 0.0) {
        continue;
      }
#ifdef KERNEL_LOCAL_SHADOWS
KERNEL_PUNCTUAL_SHADOW_STMT
#endif
    }
    let light_mod = kernel_light_modulation(i, light, in.world_pos);
#ifdef KERNEL_PHYSICAL_EXTENDED_LIGHTS
    if (kind == 3u) {
      direct = direct + rect_color * light_mod;
      continue;
    }
#endif
KERNEL_LOCAL_RADIANCE_STMT
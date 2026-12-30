    if (!lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) { continue; }
    let kind = light.flags_meta.x;
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let half_h = light.extra.xyz * light.extra.w;
      let lcol_raw = light.color_outer_cos.rgb * light.direction_intensity.w * kernel_light_modulation(i, light, in.world_pos);
      var rect_vis = 1.0;
      if (recv_shadow && (light.flags_meta.y & 1u) != 0u) {
        let r_slot = spot_shadow_for(i);
        if (r_slot >= 0) {
          let r_to = light.position_range.xyz - in.world_pos;
          let r_dir = r_to * inverseSqrt(max(dot(r_to, r_to), 1e-8));
          let rp = sample_spot_shadow_pcf(u32(r_slot), in.world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04, in.pos.xy);
          if (rp.y > 0.5) {
            rect_vis = rp.x;
          }
        }
      }
      let lcol = lcol_raw * rect_vis;
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      let r_diff = eval_rect_area_ltc_diffuse(n, v, in.world_pos, base_diff, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_diffuse = direct_diffuse + r_diff;
#ifndef STD_NO_SPECULAR
      let r_tot = eval_rect_area_ltc_standard(n, v, in.world_pos, base_diff, f0, spec_f90, roughness, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_specular = direct_specular + max(r_tot - r_diff, vec3<f32>(0.0));
#endif
      continue;
    }
    let solar_trans = vec3<f32>(1.0);
    if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
    let to_l = light.position_range.xyz - in.world_pos;
    let dist_sq = dot(to_l, to_l);
    let dist = sqrt(max(dist_sq, 1e-8));
    let l = to_l / dist;
    let rng = light.position_range.w;
    let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
    var atten = evalDistanceAttenuation(dist_sq, inv_rng_sq, light.extra.y, 1e-4);
    if (kind == 2u) {
      let ld_len = max(length(light.direction_intensity.xyz), 1e-6);
      let cos_t = dot(-l, light.direction_intensity.xyz / ld_len);
      let outer_c = light.color_outer_cos.w;
      atten = atten * smoothstep(outer_c, max(light.extra.x, outer_c + 0.001), cos_t);
    }
    let p_src = punctual_specular_source(l, to_l, light.source_ext, n, v, roughness * roughness);
    let spec_l = p_src.l;
    let spec_energy = p_src.energy;
    if (atten > 0.0 && recv_shadow && (light.flags_meta.y & 1u) != 0u) {
      if (kind == 1u) {
        let p_cast = point_shadow_for(i);
        if (p_cast.x >= 0.0) {
          let p_has_b = light.direction_intensity.z > 0.5;
          let p_b = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_b);
          let p_nb = select(0.04, max(light.direction_intensity.y, 0.0), p_has_b);
          let p_vis = sample_point_shadow_pcf(u32(p_cast.y), light.position_range.xyz, max(p_cast.z, 0.02), max(p_cast.w, 0.52), in.world_pos, geom_n, p_b, p_nb, in.pos.xy);
          let _p_sh_vis = mix(1.0, p_vis, saturate(light.extra.z));
#ifdef STD_SHADOW_CATCHER
          min_shadow_vis = min(min_shadow_vis, _p_sh_vis);
#endif
          atten = atten * _p_sh_vis;
        }
      } else if (kind == 2u) {
        let sp_slot = spot_shadow_for(i);
        if (sp_slot >= 0) {
          let sp_sh = decode_light_shadow_params(light.extra);
          let sp = sample_spot_shadow_pcf(u32(sp_slot), in.world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
          if (sp.y > 0.5) {
            let _sp_sh_vis = mix(1.0, sp.x, sp_sh.x);
#ifdef STD_SHADOW_CATCHER
            min_shadow_vis = min(min_shadow_vis, _sp_sh_vis);
#endif
            atten = atten * _sp_sh_vis;
          }
        }
      }
    }
    let sss_trans_vis = atten;
STD_FORWARD_RADIANCE_STMT

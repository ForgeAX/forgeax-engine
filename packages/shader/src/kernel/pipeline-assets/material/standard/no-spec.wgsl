
  let recv_shadow = in.obj_meta.x != 0u;
  let shadow_idx = u_view.light_meta.z;
  let is_transparent_mat = (mat_flags & 1u) != 0u;
  var contact_applied = false;
  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, in.world_pos);
  }
  let _cl_total = _cl_dir_count + _cl_range.y;
  var i_at: u32 = 0u;
  loop {
    var i: u32 = 0u;
    if (_cl_active) {
      if (i_at >= _cl_total) { break; }
      if (i_at < _cl_dir_count) {
        i = s_cluster_data[_cl_dir_offset + i_at];
      } else {
        i = s_cluster_data[_cl_idx_offset + _cl_range.x + (i_at - _cl_dir_count)];
      }
      i_at = i_at + 1u;
    } else {
      if (i_at == 0xffffffffu) { break; }
      let i_node = s_light_tree[i_at];
      let i_node_in = all(in.world_pos >= i_node.box_min) && all(in.world_pos <= i_node.box_max);
      var i_next = select(i_node.skip, i_at + 1u, i_node_in && i_node.light == 0xffffffffu);
      if (i_next <= i_at) { i_next = 0xffffffffu; }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) { continue; }
      i = i_node.light;
    }
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) { continue; }
    let kind = light.flags_meta.x;
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let half_h = light.extra.xyz * light.extra.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w * kernel_light_modulation(i, light, in.world_pos);
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      let r_diff = eval_rect_area_ltc_diffuse(n, v, in.world_pos, base_diff, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_diffuse = direct_diffuse + r_diff;__FX_TPL_0__
      continue;
    }
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var solar_trans = vec3<f32>(1.0);
    if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
      let _needs_dir_sh = __FX_TPL_1__;
      if (_needs_dir_sh && recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary = i == shadow_idx;
        if (is_primary || light.flags_meta.z > 0u) {
          let d_sh = decode_light_shadow_params(light.extra);
          var d_vis = 1.0;
          if (is_primary && !is_transparent_mat && u_view.shadow_pcss_params.z > 0.5) {
            let cs_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
            let cs_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cs_dims - vec2<i32>(1));
            d_vis = textureLoad(t_scene_backdrop, cs_px, 0).r;
            contact_applied = true;
          } else {
            let d_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary);
            let d_bias = select(d_sh.y, u_view.ground_color_bias.w, is_primary);
            let n_bias = select(d_sh.z, u_view.clip_meta.y, is_primary);
            let _sh_n = __FX_TPL_2__;
            d_vis = eval_dir_shadow_unified(in.world_pos, _sh_n, cam_dist, in.pos.xy, is_primary, d_slot, d_bias, n_bias);
          }
          let _d_sh_vis = mix(1.0, d_vis, d_sh.x);__FX_TPL_5__
          atten = _d_sh_vis;
        }
      }
      if (!contact_applied && (u_view.view_flags.x & 64u) != 0u && !is_transparent_mat && recv_shadow) {
        contact_applied = true;
        let cs_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let cs_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cs_dims - vec2<i32>(1));
        atten = atten * textureLoad(t_scene_backdrop, cs_px, 0).r;
      }
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
      if ((u_view.view_flags.x & __FX_TPL_3__u) != 0u) {
        solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }
    } else {
      if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
      let to_l = light.position_range.xyz - in.world_pos;
      let dist_sq = dot(to_l, to_l);
      let dist = sqrt(max(dist_sq, 1e-8));
      l = to_l / dist;
      let rng = light.position_range.w;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(dist_sq, inv_rng_sq, light.extra.y, 1e-4);
      if (kind == 2u) {
        let ld_len = max(length(light.direction_intensity.xyz), 1e-6);
        let cos_t = dot(-l, light.direction_intensity.xyz / ld_len);
        let outer_c = light.color_outer_cos.w;
        atten = atten * smoothstep(outer_c, max(light.extra.x, outer_c + 0.001), cos_t);
      }
      let p_src = punctual_specular_source(l, to_l, light.source_ext, n, v, roughness * roughness);
      spec_l = p_src.l;
      spec_energy = p_src.energy;
      if (atten > 0.0 && recv_shadow && light.flags_meta.y != 0u) {
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_has_b = light.direction_intensity.z > 0.5;
            let p_b = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_b);
            let p_nb = select(0.04, max(light.direction_intensity.y, 0.0), p_has_b);
            let p_vis = sample_point_shadow_pcf(u32(p_cast.y), light.position_range.xyz, max(p_cast.z, 0.02), max(p_cast.w, 0.52), in.world_pos, geom_n, p_b, p_nb, in.pos.xy);
            let _p_sh_vis = mix(1.0, p_vis, clamp(light.extra.z, 0.0, 1.0));__FX_TPL_6__
            atten = atten * _p_sh_vis;
          }
        } else if (kind == 2u) {
          let sp_slot = spot_shadow_for(i);
          if (sp_slot >= 0) {
            let sp_sh = decode_light_shadow_params(light.extra);
            let sp = sample_spot_shadow_pcf(u32(sp_slot), in.world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
            if (sp.y > 0.5) {
              let _sp_sh_vis = mix(1.0, sp.x, sp_sh.x);__FX_TPL_7__
              atten = atten * _sp_sh_vis;
            }
          }
        }
      }
    }
    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod * solar_trans;
__FX_TPL_4__
      }
    }
  }
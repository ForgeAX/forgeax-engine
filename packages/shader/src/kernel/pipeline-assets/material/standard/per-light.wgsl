
  let _ss_dims = vec2<i32>(textureDimensions(forwardScreenSurface, 0));
  let _ss_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ss_dims - vec2<i32>(1));
  let screen_vis = textureLoad(forwardScreenSurface, _ss_px, 0);
  if (u_view_skylight.flags.y > 0.5 && (mat_flags & 1u) == 0u) {
    ao = min(ao, screen_vis.a);
  }
  let recv_shadow = in.obj_meta.x != 0u;
  var i_next: u32 = 0u;
  for (var i_at: u32 = 0u; i_at != 0xffffffffu; i_at = i_next) {
    let i_node = s_light_tree[i_at];
    let i_in = all(in.world_pos >= i_node.box_min) && all(in.world_pos <= i_node.box_max);
    i_next = select(i_node.skip, i_at + 1u, i_in && i_node.light == 0xffffffffu);
    if (i_next <= i_at) { i_next = 0xffffffffu; }
    if (!i_in || i_node.light == 0xffffffffu) { continue; }
    let i = i_node.light;
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) { continue; }
    let kind = light.flags_meta.x;
    if (kind == 3u) { continue; }
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var to_l = vec3<f32>(0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    if (kind == 0u) {
      l = -light.direction_intensity.xyz;
      spec_l = l;
#ifdef STD_HAIR_MODEL
      if (dot(n, l) > 0.0 && recv_shadow && u_view_skylight.flags.x > 0.5) {
#else
      if (recv_shadow && u_view_skylight.flags.x > 0.5) {
#endif
#ifdef STD_SHADOW_CATCHER
        min_shadow_vis = min(min_shadow_vis, screen_vis.r);
#endif
        atten = screen_vis.r;
      }
    } else {
      to_l = light.position_range.xyz - in.world_pos;
      let dist_sq = dot(to_l, to_l);
      let rng = light.position_range.w;
      if (rng > 0.0 && dist_sq >= rng * rng) { continue; }
      let dist = sqrt(max(dist_sq, 1e-8));
      l = to_l / dist;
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
      if (recv_shadow && atten > 0.0 && i < 64u) {
        let ch = (u_view_skylight.channels[i >> 4u][(i >> 2u) & 3u] >> ((i & 3u) * 8u)) & 0xffu;
        if (ch > 0u) {
          let p_vis = select(select(screen_vis.r, screen_vis.g, ch == 2u), select(screen_vis.b, screen_vis.a, ch == 4u), ch >= 3u);
#ifdef STD_SHADOW_CATCHER
          min_shadow_vis = min(min_shadow_vis, p_vis);
#endif
          atten = atten * p_vis;
        }
      }
    }
    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = screen_light_modulation(i, light, in.world_pos);
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod;
STD_PER_LIGHT_DIRECT_STMT
    }
  }


  {
    let _tr_eff = select(clamp(transmission_factor * u_mat.transmission0.z, 0.0, 1.0), clamp(1.0 - alpha, 0.15, 0.95), __FX_TPL_0__);
    if (_tr_eff > 0.0) {
      let _bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0));
      let _s_uv = clamp(in.pos.xy / _bg_dim, vec2<f32>(0.0), vec2<f32>(1.0));
      let _tr_n = select(-n, n, eff_front);
      let _ray = standardRefraction(_tr_n, v, dot(_tr_n, v), ior, clamp(ior_r * ior_r, 0.0, 1.0), roughness, _tr_eff, metallic);
      let _w_thick = standardTransmissionThickness(obj_to_world, _ray.direction, max(thickness_val, 0.0), max(u_mat.transmission0.w, 1.0));
      let _max_lod = max(f32(textureNumLevels(t_scene_backdrop)) - 1.0, 0.0);
      let _bg_rgb = sampleStandardTransmissionBackdrop(t_scene_backdrop, s_env_cube, _s_uv, in.world_pos, u_view.view_proj, _ray, _w_thick, roughness, _max_lod);
      let _beer = standardBeerAttenuation(clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(u_mat.transmission0.y, 0.0), _w_thick);
      lit_sum = lit_sum + max(_bg_rgb, vec3<f32>(0.0)) * _ray.energy * select(base, vec3<f32>(1.0), thickness_val > 0.0) * _beer;
    }
  }

  {
    let _tr_eff = saturate(transmission_factor * u_mat.transmission0.z);
    if (_tr_eff > 0.0) {
      let _tr_n = n;
      let _ray = standardRefraction(_tr_n, v, ior, f0_dielectric_ibl, spec_f90, roughness, _tr_eff, metallic);
      let _tr_thick = max(thickness_val, 0.0);
      let _w_thick = standardTransmissionThickness(obj_to_world, _ray.direction, _tr_thick, 1.0);
      let _tr_disp = max(u_mat.transmission0.w, 0.0);
      let _atten_col = saturate(u_mat.transmission1.rgb);
      let _atten_dist = max(u_mat.transmission0.y, 0.0);
      var _bg_unexposed = vec3<f32>(0.0);
      if ((u_view.subsurface_profile_meta.w & 128u) != 0u) {
        let _bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0));
        let _s_uv = saturate(in.pos.xy / _bg_dim);
        let _max_lod = max(f32(textureNumLevels(t_scene_backdrop)) - 1.0, 0.0);
        let _bg_rgb = sampleStandardTransmissionDispersiveAttenuated(
          t_scene_backdrop, s_env_cube, _s_uv, in.world_pos, u_view.view_proj,
          obj_to_world, _tr_n, v, _ray, _tr_thick, 1.0, _w_thick, authored_roughness, ior, _tr_disp, _max_lod,
          _atten_col, _atten_dist,
        );
        // t_scene_backdrop captures composedColor which is already pre-multiplied by view exposure.
        // Divide back to unexposed scene-linear before adding into lit_sum so the final multiply
        // by exposure applies 1x exposure instead of exposure^2.
        _bg_unexposed = max(_bg_rgb, vec3<f32>(0.0)) / max(u_view.camera_pos_exposure.w, 1e-4);
      }
#ifdef STD_HAS_CLEARCOAT
      lit_sum = lit_sum + _bg_unexposed * _ray.energy * base * _cc_base_atten;
#else
      lit_sum = lit_sum + _bg_unexposed * _ray.energy * base;
#endif
    }
  }


  var _fsd_contact = 1.0;
  var _fsd_ao = 1.0;
  if (!is_transparent) {
    let _fsd_atlas_dims = textureDimensions(t_scene_backdrop, 0);
    if (_fsd_atlas_dims.x >= 2u && _fsd_atlas_dims.y >= 2u) {
      let _fsd_screen_size = max(_fsd_atlas_dims / vec2<u32>(2u, 2u), vec2<u32>(1u, 1u));
      let _fsd_dcol = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 1u, t_scene_backdrop);
      let _fsd_dnrm = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 2u, t_scene_backdrop);
      let _fsd_drgh = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 3u, t_scene_backdrop);
      let _fsd_dec = applyStandardScreenDecals(base, n, roughness, _fsd_dcol, _fsd_dnrm, _fsd_drgh);
      base = _fsd_dec.baseColor;
      n = _fsd_dec.normalWS;
      roughness = clamp(_fsd_dec.roughness, 0.045, 1.0);
      _fsd_contact = sampleStandardContactShadow(in.world_pos, u_view.view_proj, _fsd_screen_size, t_scene_backdrop);
      _fsd_ao = sampleStandardScreenAo(in.world_pos, u_view.view_proj, _fsd_screen_size, t_scene_backdrop);
    }
  }
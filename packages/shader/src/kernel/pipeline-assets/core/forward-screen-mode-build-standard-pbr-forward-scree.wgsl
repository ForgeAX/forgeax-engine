
  var _fsd_sun_shadow = 1.0;
  var _fsd_ao = 1.0;
  if (!is_transparent) {
    let _fsd_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
    let _fsd_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fsd_dims - vec2<i32>(1));
    let _fsd_sample = textureLoad(t_scene_backdrop, _fsd_px, 0);
    _fsd_sun_shadow = _fsd_sample.r;
    _fsd_ao = _fsd_sample.a;
  }
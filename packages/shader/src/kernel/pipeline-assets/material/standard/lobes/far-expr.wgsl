
#ifdef STD_TIER1
  var _ds_ref = u_mat.extra[7].xyz;
  var _ds_near = u_mat.extra[8].x;
  var _ds_far = u_mat.extra[8].y;
  if (!(u_mat.extra[7].w > 0.5)) {
#else
  var _ds_ref = u_view.camera_pos_exposure.xyz;
  var _ds_near = 0.1;
  var _ds_far = 100.0;
  if (!(false)) {
#endif
    _ds_ref = u_view.camera_pos_exposure.xyz;
    for (var _li: u32 = 0u; _li < min(u_view.light_meta.x, 32u); _li = _li + 1u) {
      let _lt = s_lights[_li];
      if (_lt.flags_meta.x == 1u) {
        _ds_ref = _lt.position_range.xyz;
        _ds_near = 0.0;
        _ds_far = select(_ds_far, _lt.position_range.w, _lt.position_range.w > 0.0);
        break;
      }
    }
  }
  let _dist_t = saturate((length(in.world_pos - _ds_ref) - _ds_near) / max(_ds_far - _ds_near, 1e-5));
  return vec4<f32>(vec3<f32>(1.0 - _dist_t), alpha);


  var _ds_ref = __FX_TPL_0__;
  var _ds_near = __FX_TPL_1__;
  var _ds_far = __FX_TPL_2__;
  if (!(__FX_TPL_3__)) {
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
  let _dist_t = clamp((length(in.world_pos - _ds_ref) - _ds_near) / max(_ds_far - _ds_near, 1e-5), 0.0, 1.0);
  return vec4<f32>(vec3<f32>(1.0 - _dist_t), alpha);
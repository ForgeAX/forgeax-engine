fn forward_clip_planes_guard(world_pos: vec3<f32>) {
  var _vc_any = false;
  var _vc_all = true;
  var _vc_cnt = 0u;
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0) {
    let _o = dot(world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  if (dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0) {
    let _o = dot(world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  for (var _fsci: u32 = 0u; _fsci < 4u; _fsci = _fsci + 1u) {
    let _fscp = u_view.clip_planes_ext[_fsci];
    if (dot(_fscp.xyz, _fscp.xyz) > 0.0) {
      let _o = dot(world_pos, _fscp.xyz) + _fscp.w < 0.0;
      _vc_any = _vc_any || _o;
      _vc_all = _vc_all && _o;
      _vc_cnt = _vc_cnt + 1u;
    }
  }
  if (_vc_cnt > 0u && select(_vc_any, _vc_all, u_view.clip_meta.x > 0.5)) { discard; }
  if (clippedByMaterialPlanes(world_pos, false)) { discard; }
}
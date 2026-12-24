  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  for (var _fci: u32 = 0u; _fci < 5u; _fci = _fci + 1u) {
    let _fcp = u_scene.clip_planes_ext[_fci];
    if (dot(_fcp.xyz, _fcp.xyz) > 0.0 && dot(in.world_pos, _fcp.xyz) + _fcp.w < 0.0) {
      discard;
    }
  }
  if (dot(u_draw.mat_clip_plane.xyz, u_draw.mat_clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_draw.mat_clip_plane.xyz) + u_draw.mat_clip_plane.w < 0.0) {
    discard;
  }
fn clippedByMaterialPlanes(world_pos: vec3<f32>, for_shadow: bool) -> bool {
  let cnt = u32(u_mat.clip_control.x + 0.5);
  if (cnt == 0u) {
    return false;
  }
  if (for_shadow && u_mat.clip_control.z < 0.5) {
    return false;
  }
  let n = min(cnt, 6u);
  if (u_mat.clip_control.y > 0.5) {
    var all_clipped = true;
    for (var i: u32 = 0u; i < n; i = i + 1u) {
      let p = u_mat.clip_planes[i];
      if (dot(world_pos, p.xyz) + p.w >= 0.0) {
        all_clipped = false;
      }
    }
    return all_clipped;
  }
  for (var i: u32 = 0u; i < n; i = i + 1u) {
    let p = u_mat.clip_planes[i];
    if (dot(world_pos, p.xyz) + p.w < 0.0) {
      return true;
    }
  }
  return false;
}
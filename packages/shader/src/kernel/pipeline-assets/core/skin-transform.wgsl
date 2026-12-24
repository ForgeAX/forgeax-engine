  var model_mat = u_draw.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let max_j = joint_count - 1u;
      var blended =
        fb_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j)) * weights.x +
        fb_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j)) * weights.y +
        fb_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j)) * weights.z +
        fb_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j)) * weights.w;
__FX_TPL_0__
      if (u_draw.uv_xform1.w > 0.5 || u_skin.state.y != 0u) {
        model_mat = u_draw.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }
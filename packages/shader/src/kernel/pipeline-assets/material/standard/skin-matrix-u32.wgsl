
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    var blended =
      s_skin_joints[base_j + joints.x] * weights.x +
      s_skin_joints[base_j + joints.y] * weights.y +
      s_skin_joints[base_j + joints.z] * weights.z +
      s_skin_joints[base_j + joints.w] * weights.w;
STD_SKIN_DUAL_QUAT_STMT
    let w_sum = weights.x + weights.y + weights.z + weights.w;
    if (w_sum > 1e-5) {
      skin_mat = obj.world * blended;
    }
  }

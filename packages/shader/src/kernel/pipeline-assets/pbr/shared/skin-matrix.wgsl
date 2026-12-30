
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    var blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
KERNEL_SKIN_DUAL_QUAT_STMT
    if (obj.params1.z > 0.5) {
      let blended_aff = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0), vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0), vec4<f32>(blended[3].xyz, 1.0));
      skin_mat = obj.world * blended_aff;
    } else {
      // Three restores position.w to 1 in mesh space. Correct for that change
      // when applying the world-space joints.
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }
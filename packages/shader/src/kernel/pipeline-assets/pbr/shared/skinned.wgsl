
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      var blended_aff = blended;
      blended_aff[0].w = 0.0; blended_aff[1].w = 0.0; blended_aff[2].w = 0.0; blended_aff[3].w = 1.0;
      skin_mat = obj.world * blended_aff;
    } else {
      let tr = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - tr * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - tr * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - tr * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + tr * (1.0 - blended[3].w), 1.0));
    }
  }
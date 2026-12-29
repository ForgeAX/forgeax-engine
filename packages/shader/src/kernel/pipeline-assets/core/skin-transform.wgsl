  var model_mat = u_draw.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u__FX_WEIGHT_GUARD__) {
    let max_j = joint_count - 1u;
__FX_BONE_MATRIX__
    if (u_draw.uv_xform1.w > 0.5 || u_skin.state.y != 0u) {
      model_mat = u_draw.world * blended;
    } else {
      model_mat = blended;
    }
  }

fn kernel_eval_compressed_skin_matrix(
  joint_base: u32,
  joints_u16: vec4<u32>,
  weights_raw: vec4<f32>,
) -> mat4x4<f32> {
  let w_sum = weights_raw.x + weights_raw.y + weights_raw.z + weights_raw.w;
  let w = select(vec4<f32>(1.0, 0.0, 0.0, 0.0), weights_raw / w_sum, w_sum > 1e-6);
  return KERNEL_COMPRESSED_SKIN_JOINTS[joint_base + joints_u16.x] * w.x
       + KERNEL_COMPRESSED_SKIN_JOINTS[joint_base + joints_u16.y] * w.y
       + KERNEL_COMPRESSED_SKIN_JOINTS[joint_base + joints_u16.z] * w.z
       + KERNEL_COMPRESSED_SKIN_JOINTS[joint_base + joints_u16.w] * w.w;
}
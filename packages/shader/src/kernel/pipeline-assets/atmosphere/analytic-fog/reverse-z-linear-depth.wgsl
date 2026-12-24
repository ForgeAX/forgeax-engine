
fn kernel_linearize_reverse_z_depth(
  d: f32,
  near_z: f32,
  inv_far: f32,
  far_z: f32,
  is_ortho: f32,
) -> f32 {
  if is_ortho > 0.5 {
    return far_z - d * (far_z - near_z);
  }
  return near_z / max(d + (1.0 - d) * near_z * inv_far, 1e-7);
}

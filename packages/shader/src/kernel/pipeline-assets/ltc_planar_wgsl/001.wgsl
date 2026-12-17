
fn kernel_linearize_reverse_z_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}

fn kernel_reverse_z_linear_depth(d: f32, near: f32, inv_far: f32, is_ortho: bool, far_val: f32) -> f32 {
  if (is_ortho) {
    let ortho_far = select(max(near + 1000.0, 1000.0), far_val, far_val > near);
    return ortho_far - d * (ortho_far - near);
  }
  let safe_inv_far = select(0.0, inv_far, inv_far > 0.0 && inv_far * near < 1.0);
  return near / max(d + (1.0 - d) * near * safe_inv_far, 1e-7);
}

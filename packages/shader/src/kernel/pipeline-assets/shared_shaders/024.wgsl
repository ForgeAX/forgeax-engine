
fn kernel_cluster_view_z_to_slice(
  view_z: f32,
  grid_z: u32,
  near_z: f32,
  log_far_over_near: f32,
) -> u32 {
  if (view_z >= -near_z || log_far_over_near <= 0.0) {
    return 0u;
  }
  let slice = floor(log(-view_z / near_z) / log_far_over_near * f32(grid_z));
  let u_slice = u32(max(slice, 0.0));
  if (u_slice >= grid_z) {
    return grid_z - 1u;
  }
  return u_slice;
}

fn kernel_cluster_cell_range(pixel: vec2<f32>, world_pos: vec3<f32>) -> vec2<u32> {
  let _unused_pixel = pixel;
  let gx = s_cluster_data[0u];
  let gy = s_cluster_data[1u];
  let gz = s_cluster_data[2u];
  let near_z = bitcast<f32>(s_cluster_data[4u]);
  let log_far = bitcast<f32>(s_cluster_data[6u]);
  let grid_word_offset = s_cluster_data[7u];
  let clip = u_view.view_proj * vec4<f32>(world_pos, 1.0);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc_x = clamp(clip.x * inv_w, -1.0, 1.0);
  let ndc_y = clamp(clip.y * inv_w, -1.0, 1.0);
  let view_z = (u_view.view_mat * vec4<f32>(world_pos, 1.0)).z;
  let cx = clamp(u32(max(floor((ndc_x * 0.5 + 0.5) * f32(gx)), 0.0)), 0u, gx - 1u);
  let cy = clamp(u32(max(floor((ndc_y * 0.5 + 0.5) * f32(gy)), 0.0)), 0u, gy - 1u);
  let cz = kernel_cluster_view_z_to_slice(view_z, gz, near_z, log_far);
  let cell = cz * gy * gx + cy * gx + cx;
  let base = grid_word_offset + cell * 2u;
  return vec2<u32>(s_cluster_data[base], s_cluster_data[base + 1u]);
}

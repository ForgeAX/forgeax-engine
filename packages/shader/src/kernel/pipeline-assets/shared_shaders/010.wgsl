
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let x = f32(i32(idx & 1u) * 4 - 1);
  let y = f32(i32(idx >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}

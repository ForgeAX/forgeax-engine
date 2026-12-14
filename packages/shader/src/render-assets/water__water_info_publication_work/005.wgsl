
@group(0) @binding(0) var source: texture_2d_array<f32>;
@compute @workgroup_size(1, 1, 1)
fn retain(@builtin(global_invocation_id) id: vec3<u32>) {
  let value = textureLoad(source, vec2<i32>(0), 0, 0);
  if (id.x == 0xffffffffu) { _ = value; }
}

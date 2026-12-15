
@group(0) @binding(0) var output: texture_storage_2d_array<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn clear(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  textureStore(output, vec2<i32>(id.xy), i32(id.z), vec4<f32>(0.0));
}
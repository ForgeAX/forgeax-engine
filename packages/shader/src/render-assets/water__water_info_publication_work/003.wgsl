
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> zones: array<Zone>;
@group(0) @binding(2) var output: texture_storage_2d_array<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn finalize(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let resolution = zones[0].values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  textureStore(output, vec2<i32>(id.xy), i32(zones[0].values[0].w), textureLoad(source, vec2<i32>(id.xy), 0));
}
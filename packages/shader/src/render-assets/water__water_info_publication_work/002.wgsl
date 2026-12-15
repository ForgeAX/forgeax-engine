
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> zones: array<Zone>;
@group(0) @binding(2) var output: texture_storage_2d<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn blur(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let zone = zones[0]; let resolution = zone.values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let ranges = bitcast<vec4<f32>>(zone.values[2]); let radius = min(zone.values[0].z, 16u);
  let center = textureLoad(source, vec2<i32>(id.xy), 0);
  var sum = vec2<f32>(0.0); var count = 0.0;
  for (var y = -i32(radius); y <= i32(radius); y += 1) {
    for (var x = -i32(radius); x <= i32(radius); x += 1) {
      let q = clamp(vec2<i32>(id.xy) + vec2<i32>(x, y), vec2<i32>(0), vec2<i32>(resolution) - vec2<i32>(1));
      let sample = textureLoad(source, q, 0);
      let groundY = sample.a * (ranges.y - ranges.z) + ranges.z;
      let waterY = sample.b * (ranges.y - ranges.x) + ranges.x;
      if (waterY > groundY) { sum += sample.rg; count += 1.0; }
    }
  }
  textureStore(output, vec2<i32>(id.xy), vec4<f32>(select(center.rg, sum / max(count, 1.0), count > 0.0), center.ba));
}
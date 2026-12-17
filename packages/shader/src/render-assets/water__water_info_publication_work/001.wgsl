
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var waterSource: texture_2d<f32>;
@group(0) @binding(1) var groundSource: texture_2d<f32>;
@group(0) @binding(2) var dilationSource: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> zones: array<Zone>;
@group(0) @binding(4) var output: texture_storage_2d<OUTPUT_FORMAT, write>;
fn normalizeRange(value: f32, minimum: f32, maximum: f32) -> f32 {
  return select(clamp((value - minimum) / max(maximum - minimum, 1e-6), 0.0, 1.0), 1.0, abs(maximum - minimum) <= 1e-6);
}
@compute @workgroup_size(8, 8, 1)
fn merge(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let zone = zones[0]; let resolution = zone.values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let ranges = bitcast<vec4<f32>>(zone.values[2]); let geometry = zone.values[3];
  let pixel = vec2<i32>(id.xy);
  let water = textureLoad(waterSource, pixel, 0);
  let groundDepth = textureLoad(groundSource, pixel, 0).r;
  let dilationDepth = textureLoad(dilationSource, pixel, 0).r;
  let captureZ = ranges.w;
  let groundY = select(ranges.z, max(captureZ - groundDepth, ranges.z), groundDepth > 0.0);
  let waterY = captureZ - water.b; let dilationY = captureZ - dilationDepth;
  let hasDilation = dilationY >= ranges.x && dilationY <= ranges.y;
  let hasWater = water.b > 0.0 && waterY >= ranges.x && waterY <= ranges.y && !(hasDilation && waterY + 1.28 < groundY);
  let groundNormalized = normalizeRange(groundY, ranges.z, ranges.y);
  if (hasWater) {
    let waterNormalized = normalizeRange(waterY, ranges.x, ranges.y);
    let maxVelocity = max(bitcast<f32>(geometry.w), 1e-6);
    let velocity = clamp(vec2<f32>(0.5) + water.rg / (2.0 * maxVelocity), vec2<f32>(0.0), vec2<f32>(1.0));
    textureStore(output, vec2<i32>(id.xy), vec4<f32>(velocity, waterNormalized, groundNormalized));
  } else if (hasDilation) {
    let mergedDilationY = select(dilationY, groundY - max(bitcast<f32>(geometry.z), 0.0), dilationY > groundY);
    textureStore(output, vec2<i32>(id.xy), vec4<f32>(0.0, 0.0, normalizeRange(mergedDilationY, ranges.x, ranges.y), groundNormalized));
  } else { textureStore(output, vec2<i32>(id.xy), vec4<f32>(0.0, 0.0, 0.0, groundNormalized)); }
}
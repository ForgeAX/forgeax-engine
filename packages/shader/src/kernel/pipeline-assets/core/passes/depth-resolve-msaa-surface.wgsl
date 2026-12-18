
@group(0) @binding(0) var sourceDepth: texture_depth_multisampled_2d;
@group(0) @binding(1) var sourceTemporal: texture_multisampled_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn nearestSample(pixel: vec2<i32>) -> vec2<u32> {
  let dims = vec2<i32>(textureDimensions(sourceDepth));
  let px = clamp(pixel, vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  var nearest = 0.0;
  var selected = 0u;
  for (var sample = 0u; sample < textureNumSamples(sourceDepth); sample = sample + 1u) {
    let depth = textureLoad(sourceDepth, px, i32(sample));
    if (depth > nearest) {
      nearest = depth;
      selected = sample;
    }
  }
  return vec2<u32>(bitcast<u32>(nearest), selected);
}

struct Surface {
  @builtin(frag_depth) depth: f32,
  @location(0) temporal: vec4<f32>,
};

@fragment
fn fs_resolve_surface(@builtin(position) position: vec4<f32>) -> Surface {
  let dims = vec2<i32>(textureDimensions(sourceDepth));
  let pixel = clamp(vec2<i32>(position.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let hit = nearestSample(pixel);
  return Surface(bitcast<f32>(hit.x), textureLoad(sourceTemporal, pixel, i32(hit.y)));
}

// SMAA 1x Medium blending weight calculation pass, adapted from Three.js r184 SMAANode and SMAA v2.8.
// See the Three.js and SMAA licenses in packages/shader/NOTICE.

struct SmaaVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return SmaaVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var smaa_edges: texture_2d<f32>;
@group(0) @binding(1) var smaa_sampler: sampler;
@group(0) @binding(2) var areaTexture: texture_2d<f32>;
@group(0) @binding(3) var searchTexture: texture_2d<f32>;

fn smaa_edge(uv: vec2<f32>) -> vec2<f32> {
  return textureSampleLevel(smaa_edges, smaa_sampler, uv, 0.0).rg;
}

fn smaa_search_length(e: vec2<f32>, positive: bool) -> f32 {
  let uv = vec2<f32>(select(0.0, 0.5, positive) + 0.5 * e.x, e.y);
  let size = vec2<i32>(textureDimensions(searchTexture));
  let p = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - 1);
  return 255.0 * textureLoad(searchTexture, p, 0).r;
}

fn smaa_search(start: vec2<f32>, vertical: bool, positive: bool, pixel: vec2<f32>) -> f32 {
  let axis = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vertical);
  let direction = select(-1.0, 1.0, positive);
  var uv = start;
  var e = vec2<f32>(0.0, 1.0);
  for (var i = 0; i < 8; i++) {
    let sampled = smaa_edge(uv);
    e = select(sampled, sampled.gr, vertical);
    uv += 2.0 * direction * axis * pixel;
    if (e.y <= 0.8281 || e.x != 0.0) { break; }
  }
  let coordinate = select(uv.x, uv.y, vertical);
  let step_size = select(pixel.x, pixel.y, vertical);
  return coordinate + direction * step_size * (smaa_search_length(e, positive) - 3.25);
}

fn smaa_area_lookup(distance: vec2<f32>, crossing: vec2<f32>) -> vec2<f32> {
  let p = 16.0 * floor(4.0 * crossing + 0.5) + sqrt(abs(distance));
  return textureSampleLevel(areaTexture, smaa_sampler, (p + 0.5) / 80.0, 0.0).rg;
}

@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let pixel = 1.0 / vec2<f32>(textureDimensions(smaa_edges));
  let uv = in.uv;
  let e = textureLoad(smaa_edges, vec2<i32>(in.position.xy), 0).rg;
  var result = vec4<f32>(0.0);
  if (e.g > 0.0) {
    let left = smaa_search(uv + pixel * vec2<f32>(-0.25, -0.125), false, false, pixel);
    let right = smaa_search(uv + pixel * vec2<f32>(1.25, -0.125), false, true, pixel);
    let y = uv.y - 0.25 * pixel.y;
    let crossing = vec2<f32>(smaa_edge(vec2<f32>(left, y)).r, smaa_edge(vec2<f32>(right + pixel.x, y)).r);
    let a = smaa_area_lookup((vec2<f32>(left, right) - uv.x) / pixel.x, crossing);
    result.r = a.x;
    result.g = a.y;
  }
  if (e.r > 0.0) {
    let top = smaa_search(uv + pixel * vec2<f32>(-0.125, -0.25), true, false, pixel);
    let bottom = smaa_search(uv + pixel * vec2<f32>(-0.125, 1.25), true, true, pixel);
    let x = uv.x - 0.25 * pixel.x;
    let crossing = vec2<f32>(smaa_edge(vec2<f32>(x, top)).g, smaa_edge(vec2<f32>(x, bottom + pixel.y)).g);
    let a = smaa_area_lookup((vec2<f32>(top, bottom) - uv.y) / pixel.y, crossing);
    result.b = a.x;
    result.a = a.y;
  }
  return result;
}

// SMAA 1x Medium edge detection pass, adapted from Three.js r184 SMAANode and SMAA v2.8.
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

@group(0) @binding(0) var smaa_source: texture_2d<f32>;

fn smaa_color(uv: vec2<f32>, size: vec2<i32>) -> vec3<f32> {
  let p = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - 1);
  return textureLoad(smaa_source, p, 0).rgb;
}

fn delta(a: vec3<f32>, b: vec3<f32>) -> f32 {
  let d = abs(a - b);
  return max(max(d.r, d.g), d.b);
}

@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(smaa_source));
  let dx = vec2<f32>(dpdx(in.uv.x), 0.0);
  let dy = vec2<f32>(0.0, dpdy(in.uv.y));
  let uv = in.uv;
  let c = smaa_color(uv, size);
  let d = vec2<f32>(delta(c, smaa_color(uv - dx, size)), delta(c, smaa_color(uv - dy, size)));
  var edge = step(vec2<f32>(0.1), d);
  if (dot(edge, vec2<f32>(1.0)) == 0.0) { discard; }
  let opposite = vec2<f32>(delta(c, smaa_color(uv + dx, size)), delta(c, smaa_color(uv + dy, size)));
  let distant = vec2<f32>(delta(c, smaa_color(uv - 2.0 * dx, size)), delta(c, smaa_color(uv - 2.0 * dy, size)));
  let contrast = max(max(d, opposite), distant);
  edge *= step(vec2<f32>(0.5 * max(contrast.x, contrast.y)), d);
  if (dot(edge, vec2<f32>(1.0)) == 0.0) { discard; }
  return vec4<f32>(edge, 0.0, 0.0);
}

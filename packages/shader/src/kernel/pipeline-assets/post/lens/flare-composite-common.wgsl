#ifndef LENS_FLARE_CONSTANTS
const GUARD_BAND: f32 = 1.25;
const LENS_FLARE_GHOST_COUNT: u32 = 8u;
#endif
struct Params {
  control: vec4<f32>,
  tint: vec4<f32>,
  ghosts: array<vec4<f32>, LENS_FLARE_GHOST_COUNT>,
};
@group(1) @binding(2) var<uniform> params: Params;
fn disc_mask(x: vec2<f32>) -> f32 {
  let r = saturate(1.0 - dot(x, x));
  return r * r;
}
fn sample_bokeh(uv: vec2<f32>) -> vec3<f32> {
  let size = vec2<i32>(textureDimensions(source));
  let p = uv * vec2<f32>(size) - 0.5;
  let base = vec2<i32>(floor(p));
  let f = fract(p);
  let a = textureLoad(source, clamp(base, vec2<i32>(0), size - 1), 0).rgb;
  let b = textureLoad(source, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), size - 1), 0).rgb;
  let c = textureLoad(source, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), size - 1), 0).rgb;
  let d = textureLoad(source, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), size - 1), 0).rgb;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
fn ghost_radiance(uv: vec2<f32>) -> vec3<f32> {
  let p = uv * 2.0 - 1.0;
  let border = disc_mask(p) * disc_mask(p * 0.8);
  if (border <= 0.0) {
    return vec3<f32>(0.0);
  }
  var flare = vec3<f32>(0.0);
  for (var i = 0u; i < LENS_FLARE_GHOST_COUNT; i += 1u) {
    let ghost = params.ghosts[i];
    if (abs(ghost.w) < 1e-4) {
      continue;
    }
    let g = p / (ghost.w * 2.0 * GUARD_BAND) + 0.5;
    if (any(g < vec2<f32>(0.0)) || any(g > vec2<f32>(1.0))) {
      continue;
    }
    flare += ghost.rgb * sample_bokeh(g);
  }
  return flare * params.tint.rgb * border;
}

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

__FX_TPL_0__
const GUARD_BAND: f32 = __FX_TPL_1__;
struct Params {
  control: vec4<f32>,
  tint: vec4<f32>,
  ghosts: array<vec4<f32>, __FX_TPL_2__>,
};
@group(1) @binding(2) var<uniform> params: Params;
fn disc_mask(x: vec2<f32>) -> f32 {
  let r = saturate(1.0 - dot(x, x));
  return r * r;
}

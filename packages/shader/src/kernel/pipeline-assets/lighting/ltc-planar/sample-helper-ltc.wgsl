
fn sample_ltc_lut_2d(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(tex, __FX_TPL_0__, uv, 0.0);
}

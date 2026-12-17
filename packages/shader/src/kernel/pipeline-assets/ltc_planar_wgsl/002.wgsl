
fn sample_material_tex_biased(
  tex: texture_2d<f32>,
  samp: sampler,
  uv: vec2<f32>,
  mip_bias: f32,
) -> vec4<f32> {
  return textureSampleBias(tex, samp, uv, clamp(mip_bias, -16.0, 15.99));
}

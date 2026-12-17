// Standard output 3D LUT sampling. The sampler is fixed to clamp and linear.
// Matches UE PostProcessCombineLUTs.usf: encode linear LDR to sRGB, apply
// half-texel inset `(N - 1) / N + 0.5 / N`, sample, and decode back to linear.

struct ColorLutParams {
  strength: f32,
};

fn colorLutEncodeSrgb(color: vec3<f32>) -> vec3<f32> {
  let low = color * 12.92;
  let high = 1.055 * pow(max(color, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(high, low, color <= vec3<f32>(0.0031308));
}

fn colorLutDecodeSrgb(color: vec3<f32>) -> vec3<f32> {
  return select(
    pow((color + 0.055) / 1.055, vec3<f32>(2.4)),
    color / 12.92,
    color <= vec3<f32>(0.04045),
  );
}

fn sampleColorLut(
  source: texture_3d<f32>,
  lutSampler: sampler,
  color: vec3<f32>,
  params: ColorLutParams,
) -> vec4<f32> {
  let size = f32(textureDimensions(source).x);
  let encoded = colorLutEncodeSrgb(clamp(color, vec3<f32>(0.0), vec3<f32>(1.0)));
  let uvw = encoded * ((size - 1.0) / size) + vec3<f32>(0.5 / size);
  let sampled = textureSampleLevel(source, lutSampler, uvw, 0.0);
  let mapped = colorLutDecodeSrgb(sampled.rgb);
  let amount = clamp(params.strength, 0.0, 1.0);
  return vec4<f32>(mix(color, mapped, amount), sampled.a);
}

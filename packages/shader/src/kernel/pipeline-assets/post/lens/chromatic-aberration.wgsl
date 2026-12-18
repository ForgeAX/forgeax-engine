
struct Params {
  redScale: f32,
  greenScale: f32,
  startOffset: f32,
  _pad: f32,
};
__FX_TPL_0__
@group(1) @binding(2) var<uniform> params: Params;
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let center = textureLoad(source, vec2<i32>(input.position.xy), 0);
  let lens = input.uv * 2.0 - 1.0;
  let pull = sign(lens) * saturate(abs(lens) - params.startOffset);
  let redUv = (lens - pull * params.redScale) * 0.5 + 0.5;
  let greenUv = (lens - pull * params.greenScale) * 0.5 + 0.5;
  return vec4<f32>(
    textureSampleLevel(source, linearSampler, redUv, 0.0).r,
    textureSampleLevel(source, linearSampler, greenUv, 0.0).g,
    center.b,
    center.a,
  );
}

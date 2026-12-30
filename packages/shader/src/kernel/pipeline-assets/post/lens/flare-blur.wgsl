@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let dimensions = vec2<f32>(textureDimensions(source));
  let radius = params.control.y * dimensions.x / GUARD_BAND;
  var sum = vec3<f32>(0.0);
  for (var i = 0u; i < LENS_FLARE_BOKEH_TAPS; i += 1u) {
    let r = sqrt((f32(i) + 0.5) / f32(LENS_FLARE_BOKEH_TAPS)) * radius;
    let theta = f32(i) * 2.39996323;
    let uv = input.uv + vec2<f32>(cos(theta), sin(theta)) * r / dimensions;
    sum += textureSampleLevel(source, linearSampler, uv, 0.0).rgb;
  }
  return vec4<f32>(sum / f32(LENS_FLARE_BOKEH_TAPS), 1.0);
}

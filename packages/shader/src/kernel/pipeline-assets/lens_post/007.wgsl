__FX_TPL_0__
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let x = (input.uv * 2.0 - 1.0) * GUARD_BAND;
  let sceneUv = x * 0.5 + 0.5;
  if (any(sceneUv < vec2<f32>(0.0)) || any(sceneUv > vec2<f32>(1.0))) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let texel = 1.0 / vec2<f32>(textureDimensions(source));
  var sum = vec3<f32>(0.0);
  for (var j = 0u; j < 2u; j += 1u) {
    for (var i = 0u; i < 2u; i += 1u) {
      let offset = (vec2<f32>(f32(i), f32(j)) * 2.0 - 1.0) * texel;
      let uv = clamp(sceneUv + offset, texel * 0.5, 1.0 - texel * 0.5);
      let color = min(textureSampleLevel(source, linearSampler, uv, 0.0).rgb, vec3<f32>(65504.0));
      let luminance = color.r + color.g + color.b;
      sum += color * (max(luminance - params.control.x, 0.0) / max(luminance, 1e-4));
    }
  }
  return vec4<f32>(sum * (disc_mask(x * 0.5) * 0.25), 1.0);
}

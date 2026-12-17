__FX_TPL_0__
__FX_TPL_1__
@fragment fn ssr_reflection_mip_fragment(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = max(textureDimensions(currentTrace, 0) / vec2<u32>(2u), vec2<u32>(1u));
  return evaluateSsrReflectionMip(vec3<u32>(vec2<u32>(position.xy), 0u), size);
}

__FX_TPL_0__
__FX_TPL_1__
@fragment fn ssr_temporal_fragment(@builtin(position) position : vec4<f32>) -> SsrTemporalOutput {
  return evaluateSsrTemporal(vec3<u32>(vec2<u32>(position.xy), 0u));
}

@fragment fn ssr_trace_fragment_compact(@builtin(position) position : vec4<f32>) -> SsrTraceOutput {
  return evaluateSsrTrace(vec3<u32>(vec2<u32>(position.xy), 0u), defaultGBufferB, true);
}
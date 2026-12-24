__FX_TPL_0__
@fragment fn fs_ssr_compose_fragment_compact(in : ComposeVertex) -> @location(0) vec4<f32> {
  return evaluateSsrCompose(in, defaultGBufferB, true);
}

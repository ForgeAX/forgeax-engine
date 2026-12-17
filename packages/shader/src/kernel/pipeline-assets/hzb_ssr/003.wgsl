__FX_TPL_0__
@compute @workgroup_size(8, 8, 1)
fn ssr_trace_compact(@builtin(global_invocation_id) globalId : vec3<u32>) {
  storeOpaqueSsrTrace(globalId, defaultGBufferB, true);
}

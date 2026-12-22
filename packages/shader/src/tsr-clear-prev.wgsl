@group(0) @binding(0) var<uniform> params: TsrParams;
@group(0) @binding(1) var<storage, read_write> prevAtomics: array<u32>;

@compute @workgroup_size(8, 8)
fn tsr_clear_prev(@builtin(global_invocation_id) id: vec3<u32>) {
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let inputExtent = tsrAtomicInputExtent(params);
  if (any(id.xy >= viewportMax) || !tsrIsPrevAtomicBufferPixel(id.xy, inputExtent)) {
    return;
  }
  let cap = arrayLength(&prevAtomics);
  let idx0 = tsrPrevAtomicBufferIndex(id.xy, 0u, inputExtent);
  let idx1 = tsrPrevAtomicBufferIndex(id.xy, 1u, inputExtent);
  if (idx0 < cap) { prevAtomics[idx0] = 0u; }
  if (idx1 < cap) { prevAtomics[idx1] = 0u; }
}

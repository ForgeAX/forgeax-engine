@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var dilated: texture_2d<f32>;
@group(0) @binding(2) var previousGuide: texture_2d<f32>;
@group(0) @binding(3) var previousMoire: texture_2d<f32>;
@group(0) @binding(4) var previousTemporal: texture_2d<f32>;
@group(0) @binding(5) var coverage: texture_2d<f32>;
@group(0) @binding(6) var dilatedEdgeTex: texture_2d<f32>;
@group(0) @binding(7) var linearSampler: sampler;
@group(0) @binding(8) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(9) var inputOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var historyOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var moireOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var decimateOutput: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(19) var<storage, read> prevAtomics: array<u32>;
@group(0) @binding(20) var<storage, read_write> reprojectionField: array<vec4<u32>>;

var<workgroup> analyzeDilatedMotionTile: array<vec2<f32>, 100>;

fn temporalUpscalerAnalyzeDilatedMotion(p: vec2<i32>, origin: vec2<i32>) -> vec2<f32> {
  let local = p - origin;
  return analyzeDilatedMotionTile[u32(local.y * 10 + local.x)];
}

fn temporalUpscalerAnalyzeHasAtomics() -> bool {
  let vp = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  return arrayLength(&prevAtomics) >= 128u && arrayLength(&reprojectionField) >= vp.x * vp.y;
}

fn temporalUpscalerAnalyzeLoadPrevAtomic(pixelPos: vec2<u32>, slice: u32, inputExtent: vec2<u32>) -> u32 {
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  if (any(pixelPos >= viewportMax) || !temporalUpscalerIsPrevAtomicBufferPixel(pixelPos, inputExtent)) { return 0u; }
  let idx = temporalUpscalerPrevAtomicBufferIndex(pixelPos, slice, inputExtent);
  let cap = arrayLength(&prevAtomics);
  if (idx >= cap) { return 0u; }
  return prevAtomics[idx];
}

fn temporalUpscalerAnalyzeLoadRf(idx: u32) -> vec4<u32> {
  if (idx >= arrayLength(&reprojectionField)) { return vec4<u32>(0u); }
  return reprojectionField[idx];
}

fn temporalUpscalerAnalyzeStoreRf(idx: u32, word: vec4<u32>) {
  if (idx < arrayLength(&reprojectionField)) {
    reprojectionField[idx] = word;
  }
}

@compute @workgroup_size(8, 8)
fn temporal_upscaler_analyze(@builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let inputExtent = vec2<i32>(params.inputSize);
  let maxIn = inputExtent - vec2<i32>(1);

  let dilatedOrigin = vec2<i32>(group.xy * 8u) - vec2<i32>(1);
  let dy0 = (lane * 6554u) >> 16u;
  let dx0 = lane - dy0 * 10u;
  analyzeDilatedMotionTile[lane] = textureLoad(
    dilated, clamp(dilatedOrigin + vec2<i32>(i32(dx0), i32(dy0)), vec2<i32>(0), maxIn), 0).xy;
  if (lane < 36u) {
    let dn1 = lane + 64u;
    let dy1 = (dn1 * 6554u) >> 16u;
    let dx1 = dn1 - dy1 * 10u;
    analyzeDilatedMotionTile[dn1] = textureLoad(
      dilated, clamp(dilatedOrigin + vec2<i32>(i32(dx1), i32(dy1)), vec2<i32>(0), maxIn), 0).xy;
  }
  workgroupBarrier();
  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let pixel = vec2<i32>(id.xy);
  let result = temporalUpscalerAnalyze(pixel, dilatedOrigin);
  textureStore(inputOutput, pixel, result.input);
  textureStore(historyOutput, pixel, result.history);
  textureStore(moireOutput, pixel, result.moire);
  textureStore(decimateOutput, pixel, result.decimate);
}

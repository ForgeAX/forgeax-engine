@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var dilated: texture_2d<f32>;
@group(0) @binding(2) var previousGuide: texture_2d<f32>;
@group(0) @binding(3) var previousMoire: texture_2d<f32>;
@group(0) @binding(4) var previousTemporal: texture_2d<f32>;
@group(0) @binding(5) var coverage: texture_2d<f32>;
@group(0) @binding(6) var dilatedEdgeTex: texture_2d<f32>;
@group(0) @binding(7) var linearSampler: sampler;
@group(0) @binding(8) var<uniform> params: TsrParams;
@group(0) @binding(9) var inputOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var historyOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var moireOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var decimateOutput: texture_storage_2d<rgba8unorm, write>;

// 800 bytes of workgroup memory: 10x10 dilated motion tile for velocity-edge walk.
var<workgroup> analyzeDilatedMotionTile: array<vec2<f32>, 100>;

fn tsrAnalyzeDilatedMotion(p: vec2<i32>, origin: vec2<i32>) -> vec2<f32> {
  let local = p - origin;
  return analyzeDilatedMotionTile[u32(local.y * 10 + local.x)];
}

@compute @workgroup_size(8, 8)
fn tsr_analyze(@builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let inputExtent = vec2<i32>(params.inputSize);
  let maxIn = inputExtent - vec2<i32>(1);

  // Unrolled 10x10 = 100 dilated motion tile load (2 slots max, zero integer division).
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
  let result = tsrAnalyze(pixel, dilatedOrigin);
  textureStore(inputOutput, pixel, result.input);
  textureStore(historyOutput, pixel, result.history);
  textureStore(moireOutput, pixel, result.moire);
  textureStore(decimateOutput, pixel, result.decimate);
}

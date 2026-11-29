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

// 1,952 bytes of workgroup memory: packed FP16 GCS tile (1,152 B) + dilated motion tile (800 B).
var<workgroup> analyzeGcsTile: array<vec2<u32>, 144>;
var<workgroup> analyzeDilatedMotionTile: array<vec2<f32>, 100>;

fn tsrAnalyzeGcs(p: vec2<i32>, origin: vec2<i32>) -> vec3<f32> {
  let local = p - origin;
  let packed = analyzeGcsTile[u32(local.y * 12 + local.x)];
  return vec3<f32>(unpack2x16float(packed.x), unpack2x16float(packed.y).x);
}

fn tsrAnalyzeDilatedMotion(p: vec2<i32>, origin: vec2<i32>) -> vec2<f32> {
  let local = p - origin;
  return analyzeDilatedMotionTile[u32(local.y * 10 + local.x)];
}

fn tsrPackGcs(g: vec3<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(g.xy), pack2x16float(vec2<f32>(g.z, 0.0)));
}

@compute @workgroup_size(8, 8)
fn tsr_analyze(@builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let inputExtent = vec2<i32>(params.inputSize);
  let maxIn = inputExtent - vec2<i32>(1);
  let exposure = tsrExposure(params.flicker.z);
  let groupUv = (vec2<f32>(group.xy * 8u) + 0.5) / params.inputSize + params.jitter;
  let tileOrigin = vec2<i32>(floor(groupUv * params.inputSize - 1.5));

  // Unrolled 12x12 = 144 GCS tile load (3 slots max, zero integer division).
  let y0 = (lane * 5462u) >> 16u;
  let x0 = lane - y0 * 12u;
  analyzeGcsTile[lane] = tsrPackGcs(tsrLinearToGcs(
    textureLoad(scene, clamp(tileOrigin + vec2<i32>(i32(x0), i32(y0)), vec2<i32>(0), maxIn), 0).rgb * exposure));
  let n1 = lane + 64u;
  let y1 = (n1 * 5462u) >> 16u;
  let x1 = n1 - y1 * 12u;
  analyzeGcsTile[n1] = tsrPackGcs(tsrLinearToGcs(
    textureLoad(scene, clamp(tileOrigin + vec2<i32>(i32(x1), i32(y1)), vec2<i32>(0), maxIn), 0).rgb * exposure));
  let n2 = lane + 128u;
  if (n2 < 144u) {
    let y2 = (n2 * 5462u) >> 16u;
    let x2 = n2 - y2 * 12u;
    analyzeGcsTile[n2] = tsrPackGcs(tsrLinearToGcs(
      textureLoad(scene, clamp(tileOrigin + vec2<i32>(i32(x2), i32(y2)), vec2<i32>(0), maxIn), 0).rgb * exposure));
  }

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
  let result = tsrAnalyze(pixel, tileOrigin, dilatedOrigin);
  textureStore(inputOutput, pixel, result.input);
  textureStore(historyOutput, pixel, result.history);
  textureStore(moireOutput, pixel, result.moire);
  textureStore(decimateOutput, pixel, result.decimate);
}

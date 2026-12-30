// Ultra-lean 20x20 LDS compute ComputeMoireError measure stage (Blur+TV -> MeasureRejection).
// 16x16 output core inside 20x20 tile (2-pixel apron, 4,800 B LDS, 2 barriers, zero spills).
@group(0) @binding(0) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(3) var moireRawOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> mmTileC: array<u32, 400>; // (inputC2, |own - inputC2|)
var<workgroup> mmTileHM: array<u32, 400>; // (historyC2, modification)
var<workgroup> mmTileBT: array<u32, 400>; // (blur, tv)

fn mmDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}
fn mmRing18(lane: u32) -> vec2<i32> {
  if (lane < 18u) { return vec2<i32>(i32(lane) + 1, 1); }
  if (lane < 36u) { return vec2<i32>(i32(lane) - 17, 18); }
  if (lane < 52u) { return vec2<i32>(1, i32(lane) - 34); }
  return vec2<i32>(18, i32(lane) - 50);
}
fn mmStep1(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = unpack2x16float(mmTileC[u32(y0 + x0)]);
  var cornerC = v.x; var sumC = v.x; var sumD = v.y;
  v = unpack2x16float(mmTileC[u32(y0 + x2)]); cornerC += v.x; sumC += v.x; sumD += v.y;
  v = unpack2x16float(mmTileC[u32(y2 + x0)]); cornerC += v.x; sumC += v.x; sumD += v.y;
  v = unpack2x16float(mmTileC[u32(y2 + x2)]); cornerC += v.x; sumC += v.x; sumD += v.y;

  v = unpack2x16float(mmTileC[u32(y0 + x1)]); var edgeC = v.x; sumC += v.x; sumD += v.y;
  v = unpack2x16float(mmTileC[u32(y1 + x0)]); edgeC += v.x; sumC += v.x; sumD += v.y;
  v = unpack2x16float(mmTileC[u32(y1 + x2)]); edgeC += v.x; sumC += v.x; sumD += v.y;
  v = unpack2x16float(mmTileC[u32(y2 + x1)]); edgeC += v.x; sumC += v.x; sumD += v.y;

  let c11 = unpack2x16float(mmTileC[u32(y1 + x1)]);
  sumC += c11.x; sumD += c11.y;
  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11.x * 0.25;
  let tv = min(abs(1.125 * c11.y - 0.125 * sumD), abs(1.125 * c11.x - 0.125 * sumC));
  return pack2x16float(vec2<f32>(blur, tv));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire_measure(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  let f0 = temporalUpscalerLoadIn(moireFieldTex, tileOrigin + mmDivMod20(lane));
  mmTileC[lane] = pack2x16float(vec2<f32>(f0.x, abs(f0.w - f0.x)));
  mmTileHM[lane] = pack2x16float(vec2<f32>(f0.y, f0.z));
  if (lane < 144u) {
    let n1 = lane + 256u;
    let f1 = temporalUpscalerLoadIn(moireFieldTex, tileOrigin + mmDivMod20(n1));
    mmTileC[n1] = pack2x16float(vec2<f32>(f1.x, abs(f1.w - f1.x)));
    mmTileHM[n1] = pack2x16float(vec2<f32>(f1.y, f1.z));
  }
  workgroupBarrier();

  // Pass 1 (18x18 -> [1..18]): blur & total variation.
  let cx = i32(local.x) + 2;
  let cy = i32(local.y) + 2;
  mmTileBT[u32(cy * 20 + cx)] = mmStep1(cx, cy, minL, maxL);
  if (lane < 68u) {
    let r = mmRing18(lane);
    mmTileBT[u32(r.y * 20 + r.x)] = mmStep1(r.x, r.y, minL, maxL);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  // Pass 2 (16x16 core -> [2..17], 1 pixel per thread).
  let y0 = clamp(cy - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(cy, minL.y, maxL.y) * 20;
  let y2 = clamp(cy + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(cx - 1, minL.x, maxL.x);
  let x1 = clamp(cx, minL.x, maxL.x);
  let x2 = clamp(cx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var bt = unpack2x16float(mmTileBT[j]); var hm = unpack2x16float(mmTileHM[j]); var c2 = unpack2x16float(mmTileC[j]).x;
  var boxLow = bt.x; var boxHigh = bt.x; var c2Low = c2; var c2High = c2;
  var cornerV = bt.y; var cornerHM = hm;
  j = u32(y0 + x2); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); cornerV += bt.y; cornerHM += hm;
  j = u32(y2 + x0); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); cornerV += bt.y; cornerHM += hm;
  j = u32(y2 + x2); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); cornerV += bt.y; cornerHM += hm;

  // Edges
  j = u32(y0 + x1); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2);
  var edgeV = bt.y; var edgeHM = hm;
  j = u32(y1 + x0); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); edgeV += bt.y; edgeHM += hm;
  j = u32(y1 + x2); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); edgeV += bt.y; edgeHM += hm;
  j = u32(y2 + x1); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2); edgeV += bt.y; edgeHM += hm;

  // Center
  j = u32(y1 + x1); bt = unpack2x16float(mmTileBT[j]); hm = unpack2x16float(mmTileHM[j]); c2 = unpack2x16float(mmTileC[j]).x;
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, c2); c2High = max(c2High, c2);
  let variation = cornerV * 0.0625 + edgeV * 0.125 + bt.y * 0.25;
  let filtHM = cornerHM * 0.0625 + edgeHM * 0.125 + hm * 0.25;
  let filteredInput = bt.x;
  let filteredHistory = filtHM.x;
  let filteredModification = filtHM.y;

  let inputBoxSize = c2High - c2Low;
  var clampError = max(TEMPORAL_UPSCALER_QUANTIZATION_ERROR, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + TEMPORAL_UPSCALER_QUANTIZATION_ERROR;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let boxSize = inputBoxSize * TEMPORAL_UPSCALER_FILTERING_WEIGHT + TEMPORAL_UPSCALER_QUANTIZATION_ERROR * (2.0 * TEMPORAL_UPSCALER_FILTERING_WEIGHT);
  let clampedHistory = min(max(filteredHistory, boxLow), boxHigh);
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let energy = abs(clampedHistory - filteredHistory);
  textureStore(moireRawOutput, vec2<i32>(id.xy),
    vec4<f32>(energy, saturate(1.0 - max(energy, 0.0) / delta), delta, filteredModification));
}

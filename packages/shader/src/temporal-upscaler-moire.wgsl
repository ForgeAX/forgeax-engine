// Fused single-pass compute ComputeMoireError.
// Replaces four separate passes (clamp, measure, update, history) and three rgba16float transients.
// 16x16 output core inside a 32x32 LDS tile (8-pixel apron); 12,288 bytes < 16 KiB portable limit.
// Uses streaming tap accumulation, separable 5+5 dilation, and zero dynamic arrays to avoid spills.
@group(0) @binding(0) var moireOpaqueTex: texture_2d<f32>;
@group(0) @binding(1) var moirePreviousTex: texture_2d<f32>;
@group(0) @binding(2) var moireSceneTex: texture_2d<f32>;
@group(0) @binding(3) var moireGuideTex: texture_2d<f32>;
@group(0) @binding(4) var moireEdgeTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(7) var moireHistoryOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var moireErrorOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> moireA: array<u32, 1024>;
var<workgroup> moireB: array<u32, 1024>;
var<workgroup> moireC: array<u32, 1024>;

fn temporalUpscalerMoirePack(a: f32, b: f32) -> u32 { return pack2x16float(vec2<f32>(a, b)); }
fn temporalUpscalerMoireUnpack(v: u32) -> vec2<f32> { return unpack2x16float(v); }
fn temporalUpscalerMoireMedian3(a: vec2<f32>, b: vec2<f32>, c: vec2<f32>) -> vec2<f32> {
  return max(min(a, b), min(max(a, b), c));
}
fn temporalUpscalerMoireDivMod(n: u32, width: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * width), i32(y));
}

fn temporalUpscalerMoireStep1Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = temporalUpscalerMoireUnpack(moireA[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = temporalUpscalerMoireUnpack(moireA[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireA[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireA[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  let c = temporalUpscalerMoireUnpack(moireA[u32(y1 + x1)]); lo = min(lo, c); hi = max(hi, c);
  v = temporalUpscalerMoireUnpack(moireA[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireA[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireA[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireA[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);
  return temporalUpscalerMoirePack(min(max(c.y, lo.x), hi.x), min(max(c.x, lo.y), hi.y));
}

fn temporalUpscalerMoireStep2Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = temporalUpscalerMoireUnpack(moireB[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = temporalUpscalerMoireUnpack(moireB[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y1 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = temporalUpscalerMoireUnpack(moireB[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);
  let center = temporalUpscalerMoireUnpack(moireA[u32(y1 + x1)]);
  return temporalUpscalerMoirePack(min(max(center.x, lo.x), hi.x), min(max(center.y, lo.y), hi.y));
}

fn temporalUpscalerMoireStep3Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corner taps
  var j = u32(y0 + x0); var c = temporalUpscalerMoireUnpack(moireC[j]).x;
  var cornerC = c; var sumC = c; var sumD = abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y0 + x2); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x0); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x2); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);

  // Edge taps
  j = u32(y0 + x1); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  var edgeC = c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y1 + x0); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y1 + x2); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x1); c = temporalUpscalerMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(temporalUpscalerMoireUnpack(moireA[j]).x - c);

  // Center tap
  j = u32(y1 + x1);
  let c11 = temporalUpscalerMoireUnpack(moireC[j]).x;
  let d11 = abs(temporalUpscalerMoireUnpack(moireA[j]).x - c11);
  sumC += c11; sumD += d11;

  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return temporalUpscalerMoirePack(blur, tv);
}

struct TemporalUpscalerMoireStep4Out {
  raw: u32,
  dm: u32,
};

fn temporalUpscalerMoireStep4Pixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
  exposure: f32,
) -> TemporalUpscalerMoireStep4Out {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var bt = temporalUpscalerMoireUnpack(moireB[j]); var ch = temporalUpscalerMoireUnpack(moireC[j]);
  var boxLow = bt.x; var boxHigh = bt.x; var c2Low = ch.x; var c2High = ch.x;
  var cornerV = bt.y; var cornerH = ch.y;
  j = u32(y0 + x2); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;
  j = u32(y2 + x0); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;
  j = u32(y2 + x2); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;

  // Edges
  j = u32(y0 + x1); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  var edgeV = bt.y; var edgeH = ch.y;
  j = u32(y1 + x0); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;
  j = u32(y1 + x2); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;
  j = u32(y2 + x1); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;

  // Center
  j = u32(y1 + x1); bt = temporalUpscalerMoireUnpack(moireB[j]); ch = temporalUpscalerMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  let variation = cornerV * 0.0625 + edgeV * 0.125 + bt.y * 0.25;
  let filteredHistory = cornerH * 0.0625 + edgeH * 0.125 + ch.y * 0.25;

  let filteredInput = bt.x;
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
  var modification = 0.0;
  if (lx >= 5 && lx <= 26 && ly >= 5 && ly <= 26) {
    let own = temporalUpscalerMoireUnpack(moireA[j]).x;
    let sceneGcs = temporalUpscalerLinearToGcs(temporalUpscalerLoadIn(moireSceneTex, tileOrigin + vec2<i32>(lx, ly)).rgb * exposure);
    let sceneLuma = dot(sceneGcs * sceneGcs, vec3<f32>(1.0 / 3.0));
    modification = max(abs(own - sceneLuma) - TEMPORAL_UPSCALER_MOIRE_LUMA_ENCODING_ERROR, 0.0);
  }
  return TemporalUpscalerMoireStep4Out(
    temporalUpscalerMoirePack(energy, saturate(1.0 - max(energy, 0.0) / delta)),
    temporalUpscalerMoirePack(delta, modification),
  );
}

fn temporalUpscalerMoireStep5aPixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = temporalUpscalerMoireUnpack(moireC[u32(y0 + x0)]);
  var b = temporalUpscalerMoireUnpack(moireC[u32(y1 + x0)]);
  var c = temporalUpscalerMoireUnpack(moireC[u32(y2 + x0)]);
  var lows = min(a, min(b, c));
  var highs = max(a, max(b, c));
  let mid0 = temporalUpscalerMoireMedian3(a, b, c);

  a = temporalUpscalerMoireUnpack(moireC[u32(y0 + x1)]);
  b = temporalUpscalerMoireUnpack(moireC[u32(y1 + x1)]);
  c = temporalUpscalerMoireUnpack(moireC[u32(y2 + x1)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid1 = temporalUpscalerMoireMedian3(a, b, c);

  a = temporalUpscalerMoireUnpack(moireC[u32(y0 + x2)]);
  b = temporalUpscalerMoireUnpack(moireC[u32(y1 + x2)]);
  c = temporalUpscalerMoireUnpack(moireC[u32(y2 + x2)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid2 = temporalUpscalerMoireMedian3(a, b, c);
  let med = temporalUpscalerMoireMedian3(lows, temporalUpscalerMoireMedian3(mid0, mid1, mid2), highs);
  return temporalUpscalerMoirePack(med.x, med.y);
}

struct TemporalUpscalerMoireStep5bOut {
  upd: u32,
  own: u32,
};

fn temporalUpscalerMoireStep5bPixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
) -> TemporalUpscalerMoireStep5bOut {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var m = temporalUpscalerMoireUnpack(moireC[j]);
  var energy = m.x; var clampBlend = m.y; var cornerM = temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y0 + x2); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y2 + x0); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y2 + x2); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += temporalUpscalerMoireUnpack(moireB[j]).y;

  // Edges
  j = u32(y0 + x1); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); var edgeM = temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y1 + x0); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y1 + x2); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += temporalUpscalerMoireUnpack(moireB[j]).y;
  j = u32(y2 + x1); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += temporalUpscalerMoireUnpack(moireB[j]).y;

  // Center
  j = u32(y1 + x1); m = temporalUpscalerMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  let centerB = temporalUpscalerMoireUnpack(moireB[j]);
  let filteredModification = cornerM * 0.0625 + edgeM * 0.125 + centerB.y * 0.25;

  let delta = centerB.x;
  let blendFinal = saturate(1.0 - max(energy, 0.0) / delta);
  let input = temporalUpscalerMoireUnpack(moireA[j]).x;
  let l = temporalUpscalerMoireUnpack(moireA[u32(y1 + x0)]).x;
  let r = temporalUpscalerMoireUnpack(moireA[u32(y1 + x2)]).x;
  let t = temporalUpscalerMoireUnpack(moireA[u32(y0 + x1)]).x;
  let d = temporalUpscalerMoireUnpack(moireA[u32(y2 + x1)]).x;
  let low = min(input, min(min(l, r), min(t, d)));
  let high = max(input, max(max(l, r), max(t, d)));
  let previous = temporalUpscalerLoadIn(moirePreviousTex, tileOrigin + vec2<i32>(lx, ly));
  let previousLuma = previous.x * previous.x;
  let finalPrevious = mix(min(max(previousLuma, low), high), previousLuma, clampBlend);
  let finalBlend = max(1.0 - blendFinal, TEMPORAL_UPSCALER_MOIRE_MIN_BLEND);
  let finalHistory = input * finalBlend - finalPrevious * (finalBlend - 1.0);
  let ghosting = input * TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - previousLuma * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0);
  let rawGradient = finalHistory - ghosting;
  let gradient = sign(rawGradient) * max(abs(rawGradient) - filteredModification, 0.0);
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  let withinError = abs(gradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR || abs(previousGradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR;
  let isFlicker = select(1.0, 0.0,
    gradient * previousGradient > 0.0 || withinError || params.historyValid == 0u);
  return TemporalUpscalerMoireStep5bOut(
    temporalUpscalerMoirePack(min(abs(previousGradient), abs(gradient)) * isFlicker, isFlicker),
    temporalUpscalerMoirePack(gradient, sqrt(max(finalHistory, 0.0))),
  );
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(8);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(31), vec2<i32>(params.inputSize) - 1 - tileOrigin);
  let exposure = temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x);

  let p0 = tileOrigin + vec2<i32>(i32(lane & 31u), i32(lane >> 5u));
  let a0 = temporalUpscalerLoadIn(moireOpaqueTex, p0).x;
  let b0 = temporalUpscalerLoadIn(moirePreviousTex, p0).x;
  moireA[lane] = temporalUpscalerMoirePack(a0 * a0, b0 * b0);
  let n0_1 = lane + 256u;
  let p1 = tileOrigin + vec2<i32>(i32(n0_1 & 31u), i32(n0_1 >> 5u));
  let a1 = temporalUpscalerLoadIn(moireOpaqueTex, p1).x;
  let b1 = temporalUpscalerLoadIn(moirePreviousTex, p1).x;
  moireA[n0_1] = temporalUpscalerMoirePack(a1 * a1, b1 * b1);
  let n0_2 = lane + 512u;
  let p2 = tileOrigin + vec2<i32>(i32(n0_2 & 31u), i32(n0_2 >> 5u));
  let a2 = temporalUpscalerLoadIn(moireOpaqueTex, p2).x;
  let b2 = temporalUpscalerLoadIn(moirePreviousTex, p2).x;
  moireA[n0_2] = temporalUpscalerMoirePack(a2 * a2, b2 * b2);
  let n0_3 = lane + 768u;
  let p3 = tileOrigin + vec2<i32>(i32(n0_3 & 31u), i32(n0_3 >> 5u));
  let a3 = temporalUpscalerLoadIn(moireOpaqueTex, p3).x;
  let b3 = temporalUpscalerLoadIn(moirePreviousTex, p3).x;
  moireA[n0_3] = temporalUpscalerMoirePack(a3 * a3, b3 * b3);
  workgroupBarrier();

  let c1_0 = temporalUpscalerMoireDivMod(lane, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_0.y * 32 + c1_0.x)] = temporalUpscalerMoireStep1Pixel(c1_0.x, c1_0.y, minL, maxL);
  let c1_1 = temporalUpscalerMoireDivMod(lane + 256u, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_1.y * 32 + c1_1.x)] = temporalUpscalerMoireStep1Pixel(c1_1.x, c1_1.y, minL, maxL);
  let c1_2 = temporalUpscalerMoireDivMod(lane + 512u, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_2.y * 32 + c1_2.x)] = temporalUpscalerMoireStep1Pixel(c1_2.x, c1_2.y, minL, maxL);
  let n1_3 = lane + 768u;
  if (n1_3 < 900u) {
    let c1_3 = temporalUpscalerMoireDivMod(n1_3, 30u, 2185u) + vec2<i32>(1);
    moireB[u32(c1_3.y * 32 + c1_3.x)] = temporalUpscalerMoireStep1Pixel(c1_3.x, c1_3.y, minL, maxL);
  }
  workgroupBarrier();

  let c2_0 = temporalUpscalerMoireDivMod(lane, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_0.y * 32 + c2_0.x)] = temporalUpscalerMoireStep2Pixel(c2_0.x, c2_0.y, minL, maxL);
  let c2_1 = temporalUpscalerMoireDivMod(lane + 256u, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_1.y * 32 + c2_1.x)] = temporalUpscalerMoireStep2Pixel(c2_1.x, c2_1.y, minL, maxL);
  let c2_2 = temporalUpscalerMoireDivMod(lane + 512u, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_2.y * 32 + c2_2.x)] = temporalUpscalerMoireStep2Pixel(c2_2.x, c2_2.y, minL, maxL);
  let n2_3 = lane + 768u;
  if (n2_3 < 784u) {
    let c2_3 = temporalUpscalerMoireDivMod(n2_3, 28u, 2341u) + vec2<i32>(2);
    moireC[u32(c2_3.y * 32 + c2_3.x)] = temporalUpscalerMoireStep2Pixel(c2_3.x, c2_3.y, minL, maxL);
  }
  workgroupBarrier();

  let c3_0 = temporalUpscalerMoireDivMod(lane, 26u, 2521u) + vec2<i32>(3);
  moireB[u32(c3_0.y * 32 + c3_0.x)] = temporalUpscalerMoireStep3Pixel(c3_0.x, c3_0.y, minL, maxL);
  let c3_1 = temporalUpscalerMoireDivMod(lane + 256u, 26u, 2521u) + vec2<i32>(3);
  moireB[u32(c3_1.y * 32 + c3_1.x)] = temporalUpscalerMoireStep3Pixel(c3_1.x, c3_1.y, minL, maxL);
  let n3_2 = lane + 512u;
  if (n3_2 < 676u) {
    let c3_2 = temporalUpscalerMoireDivMod(n3_2, 26u, 2521u) + vec2<i32>(3);
    moireB[u32(c3_2.y * 32 + c3_2.x)] = temporalUpscalerMoireStep3Pixel(c3_2.x, c3_2.y, minL, maxL);
  }
  var thinWeight = 0.0;
  var thinHole = 0.0;
  var thinCurrCov = 0.0;
  if (temporalUpscalerDecodeFeatureFlags(params.resurrection.z).thinGeometry && all(id.xy < vec2<u32>(params.inputSize))) {
    let tp = vec2<i32>(id.xy);
    let edgeSample = temporalUpscalerLoadIn(moireEdgeTex, tp);
    let decThin = temporalUpscalerDecodeThinGeometryNorm(edgeSample.r);
    thinWeight = decThin.weight;
    thinHole = select(0.0, 1.0, decThin.isClusterHole);
    thinCurrCov = edgeSample.g;
  }
  workgroupBarrier();

  let c4_0 = temporalUpscalerMoireDivMod(lane, 24u, 2731u) + vec2<i32>(4);
  let r4_0 = temporalUpscalerMoireStep4Pixel(c4_0.x, c4_0.y, tileOrigin, minL, maxL, exposure);
  let c4_1 = temporalUpscalerMoireDivMod(lane + 256u, 24u, 2731u) + vec2<i32>(4);
  let r4_1 = temporalUpscalerMoireStep4Pixel(c4_1.x, c4_1.y, tileOrigin, minL, maxL, exposure);
  let n4_2 = lane + 512u;
  var c4_2 = vec2<i32>(0);
  var r4_2 = TemporalUpscalerMoireStep4Out(0u, 0u);
  if (n4_2 < 576u) {
    c4_2 = temporalUpscalerMoireDivMod(n4_2, 24u, 2731u) + vec2<i32>(4);
    r4_2 = temporalUpscalerMoireStep4Pixel(c4_2.x, c4_2.y, tileOrigin, minL, maxL, exposure);
  }
  workgroupBarrier();
  let i4_0 = u32(c4_0.y * 32 + c4_0.x);
  moireC[i4_0] = r4_0.raw; moireB[i4_0] = r4_0.dm;
  let i4_1 = u32(c4_1.y * 32 + c4_1.x);
  moireC[i4_1] = r4_1.raw; moireB[i4_1] = r4_1.dm;
  if (n4_2 < 576u) {
    let i4_2 = u32(c4_2.y * 32 + c4_2.x);
    moireC[i4_2] = r4_2.raw; moireB[i4_2] = r4_2.dm;
  }
  workgroupBarrier();

  let c5a_0 = temporalUpscalerMoireDivMod(lane, 22u, 2979u) + vec2<i32>(5);
  let r5a_0 = temporalUpscalerMoireStep5aPixel(c5a_0.x, c5a_0.y, minL, maxL);
  let n5a_1 = lane + 256u;
  var c5a_1 = vec2<i32>(0);
  var r5a_1 = 0u;
  if (n5a_1 < 484u) {
    c5a_1 = temporalUpscalerMoireDivMod(n5a_1, 22u, 2979u) + vec2<i32>(5);
    r5a_1 = temporalUpscalerMoireStep5aPixel(c5a_1.x, c5a_1.y, minL, maxL);
  }
  workgroupBarrier();
  moireC[u32(c5a_0.y * 32 + c5a_0.x)] = r5a_0;
  if (n5a_1 < 484u) { moireC[u32(c5a_1.y * 32 + c5a_1.x)] = r5a_1; }
  workgroupBarrier();

  let c5b_0 = temporalUpscalerMoireDivMod(lane, 20u, 3277u) + vec2<i32>(6);
  let r5b_0 = temporalUpscalerMoireStep5bPixel(c5b_0.x, c5b_0.y, tileOrigin, minL, maxL);
  let n5b_1 = lane + 256u;
  var c5b_1 = vec2<i32>(0);
  var r5b_1 = TemporalUpscalerMoireStep5bOut(0u, 0u);
  if (n5b_1 < 400u) {
    c5b_1 = temporalUpscalerMoireDivMod(n5b_1, 20u, 3277u) + vec2<i32>(6);
    r5b_1 = temporalUpscalerMoireStep5bPixel(c5b_1.x, c5b_1.y, tileOrigin, minL, maxL);
  }
  workgroupBarrier();
  let i5b_0 = u32(c5b_0.y * 32 + c5b_0.x);
  moireA[i5b_0] = r5b_0.upd; moireC[i5b_0] = r5b_0.own;
  if (n5b_1 < 400u) {
    let i5b_1 = u32(c5b_1.y * 32 + c5b_1.x);
    moireA[i5b_1] = r5b_1.upd; moireC[i5b_1] = r5b_1.own;
  }
  workgroupBarrier();

  let lx = i32(local.x) + 8;
  let ly = i32(local.y) + 8;
  let coreIdx = u32(ly * 32 + lx);
  let ownUpd = temporalUpscalerMoireUnpack(moireA[coreIdx]);
  let ownVal = temporalUpscalerMoireUnpack(moireC[coreIdx]);
  let modification = temporalUpscalerMoireUnpack(moireB[coreIdx]).y;
  workgroupBarrier();

  let hx0 = i32(lane & 15u) + 8;
  let hy0 = i32(lane >> 4u) + 6;
  let hRow0 = clamp(hy0, minL.y, maxL.y) * 32;
  var hm0 = temporalUpscalerMoireUnpack(moireA[u32(hRow0 + clamp(hx0 - 2, minL.x, maxL.x))]);
  hm0 = max(hm0, temporalUpscalerMoireUnpack(moireA[u32(hRow0 + clamp(hx0 - 1, minL.x, maxL.x))]));
  hm0 = max(hm0, temporalUpscalerMoireUnpack(moireA[u32(hRow0 + clamp(hx0, minL.x, maxL.x))]));
  hm0 = max(hm0, temporalUpscalerMoireUnpack(moireA[u32(hRow0 + clamp(hx0 + 1, minL.x, maxL.x))]));
  hm0 = max(hm0, temporalUpscalerMoireUnpack(moireA[u32(hRow0 + clamp(hx0 + 2, minL.x, maxL.x))]));
  moireB[lane] = temporalUpscalerMoirePack(hm0.x, hm0.y);
  if (lane < 64u) {
    let n6 = lane + 256u;
    let hx1 = i32(n6 & 15u) + 8;
    let hy1 = i32(n6 >> 4u) + 6;
    let hRow1 = clamp(hy1, minL.y, maxL.y) * 32;
    var hm1 = temporalUpscalerMoireUnpack(moireA[u32(hRow1 + clamp(hx1 - 2, minL.x, maxL.x))]);
    hm1 = max(hm1, temporalUpscalerMoireUnpack(moireA[u32(hRow1 + clamp(hx1 - 1, minL.x, maxL.x))]));
    hm1 = max(hm1, temporalUpscalerMoireUnpack(moireA[u32(hRow1 + clamp(hx1, minL.x, maxL.x))]));
    hm1 = max(hm1, temporalUpscalerMoireUnpack(moireA[u32(hRow1 + clamp(hx1 + 1, minL.x, maxL.x))]));
    hm1 = max(hm1, temporalUpscalerMoireUnpack(moireA[u32(hRow1 + clamp(hx1 + 2, minL.x, maxL.x))]));
    moireB[n6] = temporalUpscalerMoirePack(hm1.x, hm1.y);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let pixel = vec2<i32>(id.xy);
  let vx = i32(local.x);
  let vy = i32(local.y) + 2;
  var max5 = temporalUpscalerMoireUnpack(moireB[u32((vy - 2) * 16 + vx)]);
  max5 = max(max5, temporalUpscalerMoireUnpack(moireB[u32((vy - 1) * 16 + vx)]));
  max5 = max(max5, temporalUpscalerMoireUnpack(moireB[u32(vy * 16 + vx)]));
  max5 = max(max5, temporalUpscalerMoireUnpack(moireB[u32((vy + 1) * 16 + vx)]));
  max5 = max(max5, temporalUpscalerMoireUnpack(moireB[u32((vy + 2) * 16 + vx)]));

  let previous = temporalUpscalerLoadIn(moirePreviousTex, pixel);
  let isStatic = 1.0 - temporalUpscalerLoadIn(moireEdgeTex, pixel).a;
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  let previousVariation = previous.z * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  let previousCount = previous.w * TEMPORAL_UPSCALER_MOIRE_MAX_COUNT * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  var gradient = previousGradient * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0) * (ownUpd.y - 1.0) + ownVal.x;
  var variation = previousVariation + max5.x;
  var count = previousCount + max5.y;
  if (temporalUpscalerLoadIn(moireGuideTex, pixel).a < 0.5) {
    gradient = 0.0;
    variation = 0.0;
    count = 0.0;
  }
  let quantized = floor(count * (255.0 / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT)) * (TEMPORAL_UPSCALER_MOIRE_MAX_COUNT / 255.0);
  let inverseCount = select(0.0, 1.0 / count, count > 0.0);
  variation = variation * quantized * inverseCount;
  let fadeIn = saturate(count * params.flicker.x - 0.5);
  let error = (abs(variation * inverseCount) + count * TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR) * fadeIn;
  textureStore(moireHistoryOutput, pixel,
    vec4<f32>(ownVal.y, gradient * (127.0 / 255.0) + 127.0 / 255.0, variation, quantized / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT));
  var moireOut = vec4<f32>(saturate(error * isStatic - modification), 0.0, 0.0, 0.0);
  if (temporalUpscalerDecodeFeatureFlags(params.resurrection.z).thinGeometry) {
    moireOut = vec4<f32>(moireOut.x, thinWeight, thinHole, thinCurrCov);
  }
  textureStore(moireErrorOutput, pixel, moireOut);
}

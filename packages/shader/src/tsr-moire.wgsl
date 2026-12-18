// Fused single-pass compute UE 5.8.1 ComputeMoireError (TSRShadingAnalysis.ush:215-491).
// Replaces four separate passes (clamp, measure, update, history) and three rgba16float transients.
// 16x16 output core inside a 32x32 LDS tile (8-pixel apron); 12,288 bytes < 16 KiB portable limit.
// Uses streaming tap accumulation, separable 5+5 dilation, and zero dynamic arrays to avoid spills.
@group(0) @binding(0) var moireOpaqueTex: texture_2d<f32>;
@group(0) @binding(1) var moirePreviousTex: texture_2d<f32>;
@group(0) @binding(2) var moireSceneTex: texture_2d<f32>;
@group(0) @binding(3) var moireGuideTex: texture_2d<f32>;
@group(0) @binding(4) var moireEdgeTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var<uniform> params: TsrParams;
@group(0) @binding(7) var moireHistoryOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var moireErrorOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> moireA: array<u32, 1024>;
var<workgroup> moireB: array<u32, 1024>;
var<workgroup> moireC: array<u32, 1024>;

fn tsrMoirePack(a: f32, b: f32) -> u32 { return pack2x16float(vec2<f32>(a, b)); }
fn tsrMoireUnpack(v: u32) -> vec2<f32> { return unpack2x16float(v); }
fn tsrMoireMedian3(a: vec2<f32>, b: vec2<f32>, c: vec2<f32>) -> vec2<f32> {
  return max(min(a, b), min(max(a, b), c));
}
fn tsrMoireDivMod(n: u32, width: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * width), i32(y));
}

fn tsrMoireStep1Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = tsrMoireUnpack(moireA[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = tsrMoireUnpack(moireA[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireA[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireA[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  let c = tsrMoireUnpack(moireA[u32(y1 + x1)]); lo = min(lo, c); hi = max(hi, c);
  v = tsrMoireUnpack(moireA[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireA[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireA[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireA[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);
  return tsrMoirePack(min(max(c.y, lo.x), hi.x), min(max(c.x, lo.y), hi.y));
}

fn tsrMoireStep2Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = tsrMoireUnpack(moireB[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = tsrMoireUnpack(moireB[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y1 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = tsrMoireUnpack(moireB[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);
  let center = tsrMoireUnpack(moireA[u32(y1 + x1)]);
  return tsrMoirePack(min(max(center.x, lo.x), hi.x), min(max(center.y, lo.y), hi.y));
}

fn tsrMoireStep3Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corner taps
  var j = u32(y0 + x0); var c = tsrMoireUnpack(moireC[j]).x;
  var cornerC = c; var sumC = c; var sumD = abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y0 + x2); c = tsrMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x0); c = tsrMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x2); c = tsrMoireUnpack(moireC[j]).x;
  cornerC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);

  // Edge taps
  j = u32(y0 + x1); c = tsrMoireUnpack(moireC[j]).x;
  var edgeC = c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y1 + x0); c = tsrMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y1 + x2); c = tsrMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);
  j = u32(y2 + x1); c = tsrMoireUnpack(moireC[j]).x;
  edgeC += c; sumC += c; sumD += abs(tsrMoireUnpack(moireA[j]).x - c);

  // Center tap
  j = u32(y1 + x1);
  let c11 = tsrMoireUnpack(moireC[j]).x;
  let d11 = abs(tsrMoireUnpack(moireA[j]).x - c11);
  sumC += c11; sumD += d11;

  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return tsrMoirePack(blur, tv);
}

struct TsrMoireStep4Out {
  raw: u32,
  dm: u32,
};

fn tsrMoireStep4Pixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
  exposure: f32,
) -> TsrMoireStep4Out {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var bt = tsrMoireUnpack(moireB[j]); var ch = tsrMoireUnpack(moireC[j]);
  var boxLow = bt.x; var boxHigh = bt.x; var c2Low = ch.x; var c2High = ch.x;
  var cornerV = bt.y; var cornerH = ch.y;
  j = u32(y0 + x2); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;
  j = u32(y2 + x0); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;
  j = u32(y2 + x2); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  cornerV += bt.y; cornerH += ch.y;

  // Edges
  j = u32(y0 + x1); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  var edgeV = bt.y; var edgeH = ch.y;
  j = u32(y1 + x0); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;
  j = u32(y1 + x2); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;
  j = u32(y2 + x1); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  edgeV += bt.y; edgeH += ch.y;

  // Center
  j = u32(y1 + x1); bt = tsrMoireUnpack(moireB[j]); ch = tsrMoireUnpack(moireC[j]);
  boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x); c2Low = min(c2Low, ch.x); c2High = max(c2High, ch.x);
  let variation = cornerV * 0.0625 + edgeV * 0.125 + bt.y * 0.25;
  let filteredHistory = cornerH * 0.0625 + edgeH * 0.125 + ch.y * 0.25;

  let filteredInput = bt.x;
  let inputBoxSize = c2High - c2Low;
  var clampError = max(TSR_QUANTIZATION_ERROR, variation);
  clampError = max(clampError, inputBoxSize * (TSR_FILTERING_WEIGHT * 0.25));
  clampError = clampError + TSR_QUANTIZATION_ERROR;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let boxSize = inputBoxSize * TSR_FILTERING_WEIGHT + TSR_QUANTIZATION_ERROR * (2.0 * TSR_FILTERING_WEIGHT);
  let clampedHistory = min(max(filteredHistory, boxLow), boxHigh);
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let energy = abs(clampedHistory - filteredHistory);
  var modification = 0.0;
  if (lx >= 5 && lx <= 26 && ly >= 5 && ly <= 26) {
    let own = tsrMoireUnpack(moireA[j]).x;
    let sceneGcs = tsrLinearToGcs(tsrLoadIn(moireSceneTex, tileOrigin + vec2<i32>(lx, ly)).rgb * exposure);
    let sceneLuma = dot(sceneGcs * sceneGcs, vec3<f32>(1.0 / 3.0));
    modification = max(abs(own - sceneLuma) - TSR_MOIRE_LUMA_ENCODING_ERROR, 0.0);
  }
  return TsrMoireStep4Out(
    tsrMoirePack(energy, saturate(1.0 - max(energy, 0.0) / delta)),
    tsrMoirePack(delta, modification),
  );
}

fn tsrMoireStep5aPixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = tsrMoireUnpack(moireC[u32(y0 + x0)]);
  var b = tsrMoireUnpack(moireC[u32(y1 + x0)]);
  var c = tsrMoireUnpack(moireC[u32(y2 + x0)]);
  var lows = min(a, min(b, c));
  var highs = max(a, max(b, c));
  let mid0 = tsrMoireMedian3(a, b, c);

  a = tsrMoireUnpack(moireC[u32(y0 + x1)]);
  b = tsrMoireUnpack(moireC[u32(y1 + x1)]);
  c = tsrMoireUnpack(moireC[u32(y2 + x1)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid1 = tsrMoireMedian3(a, b, c);

  a = tsrMoireUnpack(moireC[u32(y0 + x2)]);
  b = tsrMoireUnpack(moireC[u32(y1 + x2)]);
  c = tsrMoireUnpack(moireC[u32(y2 + x2)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid2 = tsrMoireMedian3(a, b, c);
  let med = tsrMoireMedian3(lows, tsrMoireMedian3(mid0, mid1, mid2), highs);
  return tsrMoirePack(med.x, med.y);
}

struct TsrMoireStep5bOut {
  upd: u32,
  own: u32,
};

fn tsrMoireStep5bPixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
) -> TsrMoireStep5bOut {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 32;
  let y1 = clamp(ly, minL.y, maxL.y) * 32;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 32;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var m = tsrMoireUnpack(moireC[j]);
  var energy = m.x; var clampBlend = m.y; var cornerM = tsrMoireUnpack(moireB[j]).y;
  j = u32(y0 + x2); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += tsrMoireUnpack(moireB[j]).y;
  j = u32(y2 + x0); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += tsrMoireUnpack(moireB[j]).y;
  j = u32(y2 + x2); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); cornerM += tsrMoireUnpack(moireB[j]).y;

  // Edges
  j = u32(y0 + x1); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); var edgeM = tsrMoireUnpack(moireB[j]).y;
  j = u32(y1 + x0); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += tsrMoireUnpack(moireB[j]).y;
  j = u32(y1 + x2); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += tsrMoireUnpack(moireB[j]).y;
  j = u32(y2 + x1); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y); edgeM += tsrMoireUnpack(moireB[j]).y;

  // Center
  j = u32(y1 + x1); m = tsrMoireUnpack(moireC[j]);
  energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  let centerB = tsrMoireUnpack(moireB[j]);
  let filteredModification = cornerM * 0.0625 + edgeM * 0.125 + centerB.y * 0.25;

  let delta = centerB.x;
  let blendFinal = saturate(1.0 - max(energy, 0.0) / delta);
  let input = tsrMoireUnpack(moireA[j]).x;
  let l = tsrMoireUnpack(moireA[u32(y1 + x0)]).x;
  let r = tsrMoireUnpack(moireA[u32(y1 + x2)]).x;
  let t = tsrMoireUnpack(moireA[u32(y0 + x1)]).x;
  let d = tsrMoireUnpack(moireA[u32(y2 + x1)]).x;
  let low = min(input, min(min(l, r), min(t, d)));
  let high = max(input, max(max(l, r), max(t, d)));
  let previous = tsrLoadIn(moirePreviousTex, tileOrigin + vec2<i32>(lx, ly));
  let previousLuma = previous.x * previous.x;
  let finalPrevious = mix(min(max(previousLuma, low), high), previousLuma, clampBlend);
  let finalBlend = max(1.0 - blendFinal, TSR_MOIRE_MIN_BLEND);
  let finalHistory = input * finalBlend - finalPrevious * (finalBlend - 1.0);
  let ghosting = input * TSR_MOIRE_MIN_BLEND - previousLuma * (TSR_MOIRE_MIN_BLEND - 1.0);
  let rawGradient = finalHistory - ghosting;
  let gradient = sign(rawGradient) * max(abs(rawGradient) - filteredModification, 0.0);
  let previousGradient = tsrMoireGradient(previous.y);
  let withinError = abs(gradient) < TSR_MOIRE_ENCODING_ERROR || abs(previousGradient) < TSR_MOIRE_ENCODING_ERROR;
  let isFlicker = select(1.0, 0.0,
    gradient * previousGradient > 0.0 || withinError || params.historyValid == 0u);
  return TsrMoireStep5bOut(
    tsrMoirePack(min(abs(previousGradient), abs(gradient)) * isFlicker, isFlicker),
    tsrMoirePack(gradient, sqrt(max(finalHistory, 0.0))),
  );
}

fn tsrMoireFusedThinSignal(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>, hw: f32) -> f32 {
  let cx = clamp(lx, minL.x, maxL.x);
  let cy = clamp(ly, minL.y, maxL.y);
  let idx = u32(cy * 32 + cx);
  let own = tsrMoireUnpack(moireA[idx]).x;
  let histC2 = tsrMoireUnpack(moireC[idx]).y;
  return max(own, histC2 * hw);
}

fn tsrMoireFusedThinRidge(
  lx: i32,
  ly: i32,
  minL: vec2<i32>,
  maxL: vec2<i32>,
  guideAlpha: f32,
  depthEdge: bool,
  isStatic: f32,
) -> f32 {
  if ((params.resurrection.z & 4u) == 0u || guideAlpha < 0.5) {
    return 0.0;
  }
  let hw = saturate(isStatic * 2.0 - 1.0);
  let c = tsrMoireFusedThinSignal(lx, ly, minL, maxL, hw);
  let w = tsrMoireFusedThinSignal(lx - 1, ly, minL, maxL, hw);
  let e = tsrMoireFusedThinSignal(lx + 1, ly, minL, maxL, hw);
  let n = tsrMoireFusedThinSignal(lx, ly - 1, minL, maxL, hw);
  let s = tsrMoireFusedThinSignal(lx, ly + 1, minL, maxL, hw);
  let nw = tsrMoireFusedThinSignal(lx - 1, ly - 1, minL, maxL, hw);
  let ne = tsrMoireFusedThinSignal(lx + 1, ly - 1, minL, maxL, hw);
  let sw = tsrMoireFusedThinSignal(lx - 1, ly + 1, minL, maxL, hw);
  let se = tsrMoireFusedThinSignal(lx + 1, ly + 1, minL, maxL, hw);
  let sH = tsrRidgeAxisScore(c, n, s, w, e);
  let sV = tsrRidgeAxisScore(c, w, e, n, s);
  let sD1 = tsrRidgeAxisScore(c, nw, se, ne, sw);
  let sD2 = tsrRidgeAxisScore(c, ne, sw, nw, se);
  let peak = max(max(sH, sV), max(sD1, sD2));
  return saturate((peak - 0.03) * 6.0) * select(0.65, 1.0, depthEdge);
}

@compute @workgroup_size(16, 16)
fn tsr_moire(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(8);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(31), vec2<i32>(params.inputSize) - 1 - tileOrigin);
  let exposure = tsrSceneToExposed(params.flicker.z, params.preExposure.x);

  let p0 = tileOrigin + vec2<i32>(i32(lane & 31u), i32(lane >> 5u));
  let a0 = tsrLoadIn(moireOpaqueTex, p0).x;
  let b0 = tsrLoadIn(moirePreviousTex, p0).x;
  moireA[lane] = tsrMoirePack(a0 * a0, b0 * b0);
  let n0_1 = lane + 256u;
  let p1 = tileOrigin + vec2<i32>(i32(n0_1 & 31u), i32(n0_1 >> 5u));
  let a1 = tsrLoadIn(moireOpaqueTex, p1).x;
  let b1 = tsrLoadIn(moirePreviousTex, p1).x;
  moireA[n0_1] = tsrMoirePack(a1 * a1, b1 * b1);
  let n0_2 = lane + 512u;
  let p2 = tileOrigin + vec2<i32>(i32(n0_2 & 31u), i32(n0_2 >> 5u));
  let a2 = tsrLoadIn(moireOpaqueTex, p2).x;
  let b2 = tsrLoadIn(moirePreviousTex, p2).x;
  moireA[n0_2] = tsrMoirePack(a2 * a2, b2 * b2);
  let n0_3 = lane + 768u;
  let p3 = tileOrigin + vec2<i32>(i32(n0_3 & 31u), i32(n0_3 >> 5u));
  let a3 = tsrLoadIn(moireOpaqueTex, p3).x;
  let b3 = tsrLoadIn(moirePreviousTex, p3).x;
  moireA[n0_3] = tsrMoirePack(a3 * a3, b3 * b3);
  workgroupBarrier();

  let c1_0 = tsrMoireDivMod(lane, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_0.y * 32 + c1_0.x)] = tsrMoireStep1Pixel(c1_0.x, c1_0.y, minL, maxL);
  let c1_1 = tsrMoireDivMod(lane + 256u, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_1.y * 32 + c1_1.x)] = tsrMoireStep1Pixel(c1_1.x, c1_1.y, minL, maxL);
  let c1_2 = tsrMoireDivMod(lane + 512u, 30u, 2185u) + vec2<i32>(1);
  moireB[u32(c1_2.y * 32 + c1_2.x)] = tsrMoireStep1Pixel(c1_2.x, c1_2.y, minL, maxL);
  let n1_3 = lane + 768u;
  if (n1_3 < 900u) {
    let c1_3 = tsrMoireDivMod(n1_3, 30u, 2185u) + vec2<i32>(1);
    moireB[u32(c1_3.y * 32 + c1_3.x)] = tsrMoireStep1Pixel(c1_3.x, c1_3.y, minL, maxL);
  }
  workgroupBarrier();

  let c2_0 = tsrMoireDivMod(lane, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_0.y * 32 + c2_0.x)] = tsrMoireStep2Pixel(c2_0.x, c2_0.y, minL, maxL);
  let c2_1 = tsrMoireDivMod(lane + 256u, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_1.y * 32 + c2_1.x)] = tsrMoireStep2Pixel(c2_1.x, c2_1.y, minL, maxL);
  let c2_2 = tsrMoireDivMod(lane + 512u, 28u, 2341u) + vec2<i32>(2);
  moireC[u32(c2_2.y * 32 + c2_2.x)] = tsrMoireStep2Pixel(c2_2.x, c2_2.y, minL, maxL);
  let n2_3 = lane + 768u;
  if (n2_3 < 784u) {
    let c2_3 = tsrMoireDivMod(n2_3, 28u, 2341u) + vec2<i32>(2);
    moireC[u32(c2_3.y * 32 + c2_3.x)] = tsrMoireStep2Pixel(c2_3.x, c2_3.y, minL, maxL);
  }
  workgroupBarrier();

  let c3_0 = tsrMoireDivMod(lane, 26u, 2521u) + vec2<i32>(3);
  moireB[u32(c3_0.y * 32 + c3_0.x)] = tsrMoireStep3Pixel(c3_0.x, c3_0.y, minL, maxL);
  let c3_1 = tsrMoireDivMod(lane + 256u, 26u, 2521u) + vec2<i32>(3);
  moireB[u32(c3_1.y * 32 + c3_1.x)] = tsrMoireStep3Pixel(c3_1.x, c3_1.y, minL, maxL);
  let n3_2 = lane + 512u;
  if (n3_2 < 676u) {
    let c3_2 = tsrMoireDivMod(n3_2, 26u, 2521u) + vec2<i32>(3);
    moireB[u32(c3_2.y * 32 + c3_2.x)] = tsrMoireStep3Pixel(c3_2.x, c3_2.y, minL, maxL);
  }
  var thinWeight = 0.0;
  if ((params.resurrection.z & 4u) != 0u && all(id.xy < vec2<u32>(params.inputSize))) {
    let tp = vec2<i32>(id.xy);
    let edgeSample = tsrLoadIn(moireEdgeTex, tp);
    thinWeight = tsrMoireFusedThinRidge(
      i32(local.x) + 8,
      i32(local.y) + 8,
      minL,
      maxL,
      tsrLoadIn(moireGuideTex, tp).a,
      edgeSample.b > 0.5,
      1.0 - edgeSample.a,
    );
  }
  workgroupBarrier();

  let c4_0 = tsrMoireDivMod(lane, 24u, 2731u) + vec2<i32>(4);
  let r4_0 = tsrMoireStep4Pixel(c4_0.x, c4_0.y, tileOrigin, minL, maxL, exposure);
  let c4_1 = tsrMoireDivMod(lane + 256u, 24u, 2731u) + vec2<i32>(4);
  let r4_1 = tsrMoireStep4Pixel(c4_1.x, c4_1.y, tileOrigin, minL, maxL, exposure);
  let n4_2 = lane + 512u;
  var c4_2 = vec2<i32>(0);
  var r4_2 = TsrMoireStep4Out(0u, 0u);
  if (n4_2 < 576u) {
    c4_2 = tsrMoireDivMod(n4_2, 24u, 2731u) + vec2<i32>(4);
    r4_2 = tsrMoireStep4Pixel(c4_2.x, c4_2.y, tileOrigin, minL, maxL, exposure);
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

  let c5a_0 = tsrMoireDivMod(lane, 22u, 2979u) + vec2<i32>(5);
  let r5a_0 = tsrMoireStep5aPixel(c5a_0.x, c5a_0.y, minL, maxL);
  let n5a_1 = lane + 256u;
  var c5a_1 = vec2<i32>(0);
  var r5a_1 = 0u;
  if (n5a_1 < 484u) {
    c5a_1 = tsrMoireDivMod(n5a_1, 22u, 2979u) + vec2<i32>(5);
    r5a_1 = tsrMoireStep5aPixel(c5a_1.x, c5a_1.y, minL, maxL);
  }
  workgroupBarrier();
  moireC[u32(c5a_0.y * 32 + c5a_0.x)] = r5a_0;
  if (n5a_1 < 484u) { moireC[u32(c5a_1.y * 32 + c5a_1.x)] = r5a_1; }
  workgroupBarrier();

  let c5b_0 = tsrMoireDivMod(lane, 20u, 3277u) + vec2<i32>(6);
  let r5b_0 = tsrMoireStep5bPixel(c5b_0.x, c5b_0.y, tileOrigin, minL, maxL);
  let n5b_1 = lane + 256u;
  var c5b_1 = vec2<i32>(0);
  var r5b_1 = TsrMoireStep5bOut(0u, 0u);
  if (n5b_1 < 400u) {
    c5b_1 = tsrMoireDivMod(n5b_1, 20u, 3277u) + vec2<i32>(6);
    r5b_1 = tsrMoireStep5bPixel(c5b_1.x, c5b_1.y, tileOrigin, minL, maxL);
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
  let ownUpd = tsrMoireUnpack(moireA[coreIdx]);
  let ownVal = tsrMoireUnpack(moireC[coreIdx]);
  let modification = tsrMoireUnpack(moireB[coreIdx]).y;
  workgroupBarrier();

  let hx0 = i32(lane & 15u) + 8;
  let hy0 = i32(lane >> 4u) + 6;
  let hRow0 = clamp(hy0, minL.y, maxL.y) * 32;
  var hm0 = tsrMoireUnpack(moireA[u32(hRow0 + clamp(hx0 - 2, minL.x, maxL.x))]);
  hm0 = max(hm0, tsrMoireUnpack(moireA[u32(hRow0 + clamp(hx0 - 1, minL.x, maxL.x))]));
  hm0 = max(hm0, tsrMoireUnpack(moireA[u32(hRow0 + clamp(hx0, minL.x, maxL.x))]));
  hm0 = max(hm0, tsrMoireUnpack(moireA[u32(hRow0 + clamp(hx0 + 1, minL.x, maxL.x))]));
  hm0 = max(hm0, tsrMoireUnpack(moireA[u32(hRow0 + clamp(hx0 + 2, minL.x, maxL.x))]));
  moireB[lane] = tsrMoirePack(hm0.x, hm0.y);
  if (lane < 64u) {
    let n6 = lane + 256u;
    let hx1 = i32(n6 & 15u) + 8;
    let hy1 = i32(n6 >> 4u) + 6;
    let hRow1 = clamp(hy1, minL.y, maxL.y) * 32;
    var hm1 = tsrMoireUnpack(moireA[u32(hRow1 + clamp(hx1 - 2, minL.x, maxL.x))]);
    hm1 = max(hm1, tsrMoireUnpack(moireA[u32(hRow1 + clamp(hx1 - 1, minL.x, maxL.x))]));
    hm1 = max(hm1, tsrMoireUnpack(moireA[u32(hRow1 + clamp(hx1, minL.x, maxL.x))]));
    hm1 = max(hm1, tsrMoireUnpack(moireA[u32(hRow1 + clamp(hx1 + 1, minL.x, maxL.x))]));
    hm1 = max(hm1, tsrMoireUnpack(moireA[u32(hRow1 + clamp(hx1 + 2, minL.x, maxL.x))]));
    moireB[n6] = tsrMoirePack(hm1.x, hm1.y);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let pixel = vec2<i32>(id.xy);
  let vx = i32(local.x);
  let vy = i32(local.y) + 2;
  var max5 = tsrMoireUnpack(moireB[u32((vy - 2) * 16 + vx)]);
  max5 = max(max5, tsrMoireUnpack(moireB[u32((vy - 1) * 16 + vx)]));
  max5 = max(max5, tsrMoireUnpack(moireB[u32(vy * 16 + vx)]));
  max5 = max(max5, tsrMoireUnpack(moireB[u32((vy + 1) * 16 + vx)]));
  max5 = max(max5, tsrMoireUnpack(moireB[u32((vy + 2) * 16 + vx)]));

  let previous = tsrLoadIn(moirePreviousTex, pixel);
  let isStatic = 1.0 - tsrLoadIn(moireEdgeTex, pixel).a;
  let previousGradient = tsrMoireGradient(previous.y);
  let previousVariation = previous.z * (1.0 - TSR_MOIRE_MIN_BLEND) * isStatic;
  let previousCount = previous.w * TSR_MOIRE_MAX_COUNT * (1.0 - TSR_MOIRE_MIN_BLEND) * isStatic;
  var gradient = previousGradient * (TSR_MOIRE_MIN_BLEND - 1.0) * (ownUpd.y - 1.0) + ownVal.x;
  var variation = previousVariation + max5.x;
  var count = previousCount + max5.y;
  if (tsrLoadIn(moireGuideTex, pixel).a < 0.5) {
    gradient = 0.0;
    variation = 0.0;
    count = 0.0;
  }
  let quantized = floor(count * (255.0 / TSR_MOIRE_MAX_COUNT)) * (TSR_MOIRE_MAX_COUNT / 255.0);
  let inverseCount = select(0.0, 1.0 / count, count > 0.0);
  variation = variation * quantized * inverseCount;
  let fadeIn = saturate(count * params.flicker.x - 0.5);
  let error = (abs(variation * inverseCount) + count * TSR_MOIRE_ENCODING_ERROR) * fadeIn;
  textureStore(moireHistoryOutput, pixel,
    vec4<f32>(ownVal.y, gradient * (127.0 / 255.0) + 127.0 / 255.0, variation, quantized / TSR_MOIRE_MAX_COUNT));
  textureStore(moireErrorOutput, pixel, vec4<f32>(saturate(error * isStatic - modification), thinWeight, 0.0, 0.0));
}

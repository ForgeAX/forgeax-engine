// Ultra-lean 20x20 LDS compute UE 5.8.1 MeasureRejection stage (Blur+TV -> MeasureRejection).
// 16x16 output core inside 20x20 tile (2-pixel apron, 8,000 B LDS, 2 barriers, zero spills).
@group(0) @binding(0) var tsrInput: texture_2d<f32>;
@group(0) @binding(1) var tsrClampedInput: texture_2d<f32>;
@group(0) @binding(2) var tsrClampedHistory: texture_2d<f32>;
@group(0) @binding(3) var tsrMoireError: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<uniform> params: TsrParams;
@group(0) @binding(6) var rawEnergy: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var rawDelta: texture_storage_2d<rgba16float, write>;

var<workgroup> rmTileA: array<vec2<u32>, 400>;
var<workgroup> rmTileB: array<vec2<u32>, 400>;
var<workgroup> rmTileD: array<u32, 400>;

fn rmPack3(v: vec3<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(vec2<f32>(v.z, 0.0)));
}
fn rmUnpack3(p: vec2<u32>) -> vec3<f32> {
  return vec3<f32>(unpack2x16float(p.x), unpack2x16float(p.y).x);
}
fn rmPack111110(v: vec3<f32>) -> u32 {
  let c = clamp(v, vec3<f32>(0.0), vec3<f32>(1.0));
  return u32(round(c.x * 2047.0)) | (u32(round(c.y * 2047.0)) << 11u) | (u32(round(c.z * 1023.0)) << 22u);
}
fn rmUnpack111110(p: u32) -> vec3<f32> {
  return vec3<f32>(
    f32(p & 2047u) * (1.0 / 2047.0),
    f32((p >> 11u) & 2047u) * (1.0 / 2047.0),
    f32(p >> 22u) * (1.0 / 1023.0),
  );
}
fn rmDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}
fn rmRing18(lane: u32) -> vec2<i32> {
  if (lane < 18u) { return vec2<i32>(i32(lane) + 1, 1); }
  if (lane < 36u) { return vec2<i32>(i32(lane) - 17, 18); }
  if (lane < 52u) { return vec2<i32>(1, i32(lane) - 34); }
  return vec2<i32>(18, i32(lane) - 50);
}

fn rmUnpack4(p: vec2<u32>) -> vec4<f32> {
  return vec4<f32>(unpack2x16float(p.x), unpack2x16float(p.y));
}

struct RmStep1Core {
  blur: vec2<u32>,
  tv: vec2<u32>,
  filtHist: vec3<f32>,
  boxSize: vec3<f32>,
  smcsSum: f32,
};
struct RmPair {
  blur: vec2<u32>,
  tv: vec2<u32>,
};

fn rmStep1Core(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> RmStep1Core {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var c = rmUnpack3(rmTileA[j]); var hb = rmUnpack4(rmTileB[j]);
  var cLo = c; var cHi = c; var sumC = c; var cornerC = c;
  var cornerH = hb.xyz; var smcsSum = hb.w; var sumD = rmUnpack111110(rmTileD[j]);
  j = u32(y0 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x0); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);

  // Edges
  j = u32(y0 + x1); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; var edgeC = c;
  var edgeH = hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y1 + x0); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y1 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x1); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += hb.xyz; smcsSum += hb.w; sumD += rmUnpack111110(rmTileD[j]);

  // Center
  j = u32(y1 + x1);
  let c11 = rmUnpack3(rmTileA[j]);
  let h11 = rmUnpack4(rmTileB[j]);
  let d11 = rmUnpack111110(rmTileD[j]);
  cLo = min(cLo, c11); cHi = max(cHi, c11); sumC += c11; sumD += d11; smcsSum += h11.w;

  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let filtHist = cornerH * 0.0625 + edgeH * 0.125 + h11.xyz * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return RmStep1Core(rmPack3(blur), rmPack3(tv), filtHist, cHi - cLo, smcsSum);
}

fn rmStep1Border(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> RmPair {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var j = u32(y0 + x0); var c = rmUnpack3(rmTileA[j]);
  var sumC = c; var cornerC = c; var sumD = rmUnpack111110(rmTileD[j]);
  j = u32(y0 + x2); c = rmUnpack3(rmTileA[j]); sumC += c; cornerC += c; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x0); c = rmUnpack3(rmTileA[j]); sumC += c; cornerC += c; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x2); c = rmUnpack3(rmTileA[j]); sumC += c; cornerC += c; sumD += rmUnpack111110(rmTileD[j]);

  j = u32(y0 + x1); c = rmUnpack3(rmTileA[j]); sumC += c; var edgeC = c; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y1 + x0); c = rmUnpack3(rmTileA[j]); sumC += c; edgeC += c; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y1 + x2); c = rmUnpack3(rmTileA[j]); sumC += c; edgeC += c; sumD += rmUnpack111110(rmTileD[j]);
  j = u32(y2 + x1); c = rmUnpack3(rmTileA[j]); sumC += c; edgeC += c; sumD += rmUnpack111110(rmTileD[j]);

  j = u32(y1 + x1);
  let c11 = rmUnpack3(rmTileA[j]); let d11 = rmUnpack111110(rmTileD[j]);
  sumC += c11; sumD += d11;
  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return RmPair(rmPack3(blur), rmPack3(tv));
}

@compute @workgroup_size(16, 16)
fn tsr_measure(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  let p0 = tileOrigin + rmDivMod20(lane);
  let c0 = tsrLoadIn(tsrClampedInput, p0).rgb;
  let h0 = tsrLoadIn(tsrClampedHistory, p0);
  let own0 = tsrSmcs(tsrLoadIn(tsrInput, p0).rgb);
  rmTileA[lane] = rmPack3(c0);
  rmTileB[lane] = vec2<u32>(pack2x16float(h0.xy), pack2x16float(h0.zw));
  rmTileD[lane] = rmPack111110(abs(own0 - c0));
  if (lane < 144u) {
    let n1 = lane + 256u;
    let p1 = tileOrigin + rmDivMod20(n1);
    let c1 = tsrLoadIn(tsrClampedInput, p1).rgb;
    let h1 = tsrLoadIn(tsrClampedHistory, p1);
    let own1 = tsrSmcs(tsrLoadIn(tsrInput, p1).rgb);
    rmTileA[n1] = rmPack3(c1);
    rmTileB[n1] = vec2<u32>(pack2x16float(h1.xy), pack2x16float(h1.zw));
    rmTileD[n1] = rmPack111110(abs(own1 - c1));
  }
  workgroupBarrier();

  let cx = i32(local.x) + 2;
  let cy = i32(local.y) + 2;
  let cIdx = u32(cy * 20 + cx);
  let core = rmStep1Core(cx, cy, minL, maxL);
  var border = RmPair(vec2<u32>(0u), vec2<u32>(0u));
  var bPos = vec2<i32>(0);
  if (lane < 68u) {
    bPos = rmRing18(lane);
    border = rmStep1Border(bPos.x, bPos.y, minL, maxL);
  }
  workgroupBarrier();
  rmTileA[cIdx] = core.blur; rmTileB[cIdx] = core.tv;
  if (lane < 68u) {
    let bi = u32(bPos.y * 20 + bPos.x);
    rmTileA[bi] = border.blur; rmTileB[bi] = border.tv;
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let error = vec3<f32>(TSR_QUANTIZATION_ERROR);
  let y0 = clamp(cy - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(cy, minL.y, maxL.y) * 20;
  let y2 = clamp(cy + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(cx - 1, minL.x, maxL.x);
  let x1 = clamp(cx, minL.x, maxL.x);
  let x2 = clamp(cx + 1, minL.x, maxL.x);

  // Corners
  var j = u32(y0 + x0); var b = rmUnpack3(rmTileA[j]);
  var boxLow = b; var boxHigh = b; var cornerT = rmUnpack3(rmTileB[j]);
  j = u32(y0 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x0); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);

  // Edges
  j = u32(y0 + x1); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); var edgeT = rmUnpack3(rmTileB[j]);
  j = u32(y1 + x0); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);
  j = u32(y1 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x1); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);

  // Center
  j = u32(y1 + x1);
  let filteredInput = rmUnpack3(rmTileA[j]);
  boxLow = min(boxLow, filteredInput); boxHigh = max(boxHigh, filteredInput);
  let variation = cornerT * 0.0625 + edgeT * 0.125 + rmUnpack3(rmTileB[j]) * 0.25;

  let pixel = vec2<i32>(id.xy);
  let moireTexel = tsrLoadIn(tsrMoireError, pixel);
  let moireError = moireTexel.r;
  let thinWeight = select(0.0, moireTexel.g, (params.resurrection.z & 4u) != 0u);
  let inputBoxSize = core.boxSize;
  var clampError = max(error, variation);
  clampError = max(clampError, inputBoxSize * (TSR_FILTERING_WEIGHT * 0.25));
  clampError = clampError + error + inputBoxSize * (0.35 * thinWeight);
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let moireSize = vec3<f32>(TSR_MOIRE_LUMA_TO_CHANNEL * moireError);
  let filteredHistory = core.filtHist;
  let tightPixelAnim = (params.resurrection.z & 8u) != 0u;
  let rangeLow = filteredInput - inputBoxSize - clampError;
  let rangeHigh = filteredInput + inputBoxSize + clampError;
  let moireLow = select(boxHigh - moireSize, max(rangeLow, boxHigh - moireSize), tightPixelAnim);
  let moireHigh = select(boxLow + moireSize, min(rangeHigh, boxLow + moireSize), tightPixelAnim);
  let clampedFiltered = tsrFastClamp(
    filteredHistory,
    min(boxLow, moireLow),
    max(boxHigh, moireHigh),
  );
  let clampedEnergy = abs(clampedFiltered - filteredHistory);
  let energySum = clampedEnergy.x + clampedEnergy.y + clampedEnergy.z;
  let energyAmount = select(vec3<f32>(0.0), clampedEnergy / energySum, energySum > 0.0);
  var boxSize = inputBoxSize * TSR_FILTERING_WEIGHT + error * (2.0 * TSR_FILTERING_WEIGHT);
  boxSize = max(boxSize, energyAmount * (TSR_FILTERING_WEIGHT * 3.0 * moireError));
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let factor = saturate(vec3<f32>(1.0) - clampedEnergy / delta);
  let minFactor = tsrMin3(factor);
  textureStore(rawEnergy, pixel, vec4<f32>(clampedEnergy, minFactor));
  // Sign-encode minFactor < 0.5 alongside 3x3 SMCS diff so resurrection ballots require
  // both shading rejection AND closer-candidate feasibility (zero false negatives).
  let resBallot = select(core.smcsSum, -(core.smcsSum + 0.001), minFactor < 0.5);
  textureStore(rawDelta, pixel, vec4<f32>(delta, resBallot));
}

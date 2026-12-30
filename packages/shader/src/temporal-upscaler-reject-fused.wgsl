// Fused single-pass compute TemporalUpscalerRejectShading.
// Replaces five passes (clamp, measure, resurrect-clamp, resurrect-measure, reject) and eight
// rgba16float transient textures; resurrection is workgroup-ballot gated as in.
// 16x16 output core inside a 28x28 LDS tile (6-pixel apron); 14,888 bytes < 16 KiB portable limit.
// Uses streaming tap accumulation and FP16-packed cross-barrier registers to eliminate DXIL/HLSL spills.
@group(0) @binding(0) var temporalUpscalerInput: texture_2d<f32>;
@group(0) @binding(1) var temporalUpscalerHistory: texture_2d<f32>;
@group(0) @binding(2) var temporalUpscalerMoireError: texture_2d<f32>;
@group(0) @binding(3) var temporalUpscalerDecimate: texture_2d<f32>;
@group(0) @binding(4) var temporalUpscalerResurrected: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(7) var guideOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var decisionOutput: texture_storage_2d<rgba8unorm, write>;

@group(0) @binding(20) var<storage, read_write> reprojectionField: array<vec4<u32>>;

fn temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel: vec2<i32>, resurrectActive: bool) {
  if (!resurrectActive) { return; }
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let idx = u32(pixel.y) * viewportMax.x + u32(pixel.x);
  if (idx >= arrayLength(&reprojectionField)) { return; }
  let rf = reprojectionField[idx];
  if ((rf.z & 0x03fffff0u) == 0u) { return; }
  let currDeviceZ = temporalUpscalerUnpackRfCurrDeviceZ(rf.w, params.depthModel.z > 0.0);
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize - params.jitter;
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let resClip = params.clipToResurrectionClip * vec4<f32>(ndc, currDeviceZ, 1.0);
  if (resClip.w <= 1e-6) { return; }
  let invW = 1.0 / resClip.w;
  let resMotionUv = uv - temporalUpscalerScreenToUv(resClip.xy * invW);
  let inW = max(params.inputSize.x, 1.0);
  let inH = max(params.inputSize.y, 1.0);
  let j0 = vec2<f32>(
    1.0 - params.clipToResurrectionClip[0].x * invW,
    params.clipToResurrectionClip[0].y * (inH / inW) * invW,
  );
  let j1 = vec2<f32>(
    params.clipToResurrectionClip[1].x * (inW / inH) * invW,
    1.0 - params.clipToResurrectionClip[1].y * invW,
  );
  reprojectionField[idx] = vec4<u32>(
    encodeSceneVelocity(resMotionUv),
    temporalUpscalerEncodeReprojectionJacobian(j0, j1),
    rf.z | TEMPORAL_UPSCALER_RF_FLAG_RESURRECTED,
    rf.w,
  );
}


var<workgroup> rejectTileA: array<vec2<u32>, 784>;
var<workgroup> rejectTileB: array<vec2<u32>, 784>;
var<workgroup> rejectTileD: array<u32, 576>;
var<workgroup> rejectAlias: array<atomic<u32>, 8>;
var<workgroup> rejectAnyResurrect: atomic<u32>;
var<workgroup> rejectDoResurrect: u32;

fn temporalUpscalerRejectPack(v: vec4<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(v.zw));
}
fn temporalUpscalerRejectPack3(v: vec3<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(vec2<f32>(v.z, 0.0)));
}
fn temporalUpscalerRejectUnpack(p: vec2<u32>) -> vec4<f32> {
  return vec4<f32>(unpack2x16float(p.x), unpack2x16float(p.y));
}
fn temporalUpscalerRejectUnpack3(p: vec2<u32>) -> vec3<f32> {
  return vec3<f32>(unpack2x16float(p.x), unpack2x16float(p.y).x);
}
fn temporalUpscalerPack111110(v: vec3<f32>) -> u32 {
  let c = saturate(v);
  return u32(round(c.x * 2047.0)) | (u32(round(c.y * 2047.0)) << 11u) | (u32(round(c.z * 1023.0)) << 22u);
}
fn temporalUpscalerUnpack111110(p: u32) -> vec3<f32> {
  return vec3<f32>(
    f32(p & 2047u) * (1.0 / 2047.0),
    f32((p >> 11u) & 2047u) * (1.0 / 2047.0),
    f32(p >> 22u) * (1.0 / 1023.0),
  );
}
fn temporalUpscalerDivMod(n: u32, width: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * width), i32(y));
}
fn temporalUpscalerLoadCandidate(p: vec2<i32>, useResurrect: bool) -> vec3<f32> {
  if (useResurrect) { return temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerResurrected, p).rgb); }
  return temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerHistory, p).rgb);
}

struct TemporalUpscalerPackedPair {
  a: vec2<u32>,
  b: vec2<u32>,
};
struct TemporalUpscalerStep2Packed {
  a: vec2<u32>,
  b: vec2<u32>,
  d: u32,
};
// Compact FP16-packed Step 3 output kept live across Step 3->4 barriers (7 u32s vs 12 f32s; tv written immediately).
struct TemporalUpscalerStep3Packed {
  blur: vec2<u32>,
  tv: vec2<u32>,
  filtHist: vec2<u32>,
  boxSize: vec2<u32>,
};

fn temporalUpscalerStep1Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>, recordAlias: bool) -> TemporalUpscalerPackedPair {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 28;
  let y1 = clamp(ly, minL.y, maxL.y) * 28;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 28;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x0)]);
  var b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x0)]);
  var inLo = a; var inHi = a; var hiLo = b; var hiHi = b;

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x1)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x1)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x0)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x0)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  let cA = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x1)]); let cB = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x1)]);
  inLo = min(inLo, cA); inHi = max(inHi, cA); hiLo = min(hiLo, cB); hiHi = max(hiHi, cB);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x0)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x0)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x1)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x1)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  if (recordAlias && lx >= 6 && lx <= 21 && ly >= 6 && ly <= 21) {
    if (dot(inHi - inLo, vec3<f32>(0.299, 0.587, 0.114)) > 0.05) {
      let ci = u32((ly - 6) * 16 + (lx - 6));
      atomicOr(&rejectAlias[ci >> 5u], 1u << (ci & 31u));
    }
  }
  return TemporalUpscalerPackedPair(temporalUpscalerRejectPack3(temporalUpscalerFastClamp(cB, inLo, inHi)), temporalUpscalerRejectPack3(temporalUpscalerFastClamp(cA, hiLo, hiHi)));
}

fn temporalUpscalerStep2Pixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
  useResurrect: bool,
) -> TemporalUpscalerStep2Packed {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 28;
  let y1 = clamp(ly, minL.y, maxL.y) * 28;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 28;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x0)]);
  var b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x0)]);
  var inLo = a; var inHi = a; var hiLo = b; var hiHi = b;

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x1)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x1)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x0)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x0)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x1)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x1)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x0)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x0)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x1)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x1)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);
  a = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x2)]); b = temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x2)]);
  inLo = min(inLo, a); inHi = max(inHi, a); hiLo = min(hiLo, b); hiHi = max(hiHi, b);

  let p = tileOrigin + vec2<i32>(lx, ly);
  let ownA = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p).rgb);
  let ownB = temporalUpscalerLoadCandidate(p, useResurrect);
  let s2A = temporalUpscalerFastClamp(ownA, inLo, inHi);
  let s2B = temporalUpscalerFastClamp(ownB, hiLo, hiHi);
  return TemporalUpscalerStep2Packed(temporalUpscalerRejectPack3(s2A), temporalUpscalerRejectPack3(s2B), temporalUpscalerPack111110(abs(ownA - s2A)));
}

fn temporalUpscalerStep3Pixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> TemporalUpscalerStep3Packed {
  let cy0 = clamp(ly - 1, minL.y, maxL.y);
  let cy1 = clamp(ly, minL.y, maxL.y);
  let cy2 = clamp(ly + 1, minL.y, maxL.y);
  let cx0 = clamp(lx - 1, minL.x, maxL.x);
  let cx1 = clamp(lx, minL.x, maxL.x);
  let cx2 = clamp(lx + 1, minL.x, maxL.x);

  let y0 = cy0 * 28; let y1 = cy1 * 28; let y2 = cy2 * 28;
  let dy0 = clamp(cy0 - 2, 0, 23) * 24;
  let dy1 = clamp(cy1 - 2, 0, 23) * 24;
  let dy2 = clamp(cy2 - 2, 0, 23) * 24;
  let dx0 = clamp(cx0 - 2, 0, 23);
  let dx1 = clamp(cx1 - 2, 0, 23);
  let dx2 = clamp(cx2 - 2, 0, 23);

  // Corner taps (weight 0.0625)
  var c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + cx0)]);
  var cLo = c; var cHi = c; var sumC = c; var cornerC = c;
  var cornerH = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + cx0)]);
  var sumD = temporalUpscalerUnpack111110(rejectTileD[u32(dy0 + dx0)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + cx2)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + cx2)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy0 + dx2)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + cx0)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + cx0)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy2 + dx0)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + cx2)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; cornerC += c;
  cornerH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + cx2)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy2 + dx2)]);

  // Edge taps (weight 0.125)
  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + cx1)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; var edgeC = c;
  var edgeH = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + cx1)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy0 + dx1)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + cx0)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + cx0)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy1 + dx0)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + cx2)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + cx2)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy1 + dx2)]);

  c = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + cx1)]);
  cLo = min(cLo, c); cHi = max(cHi, c); sumC += c; edgeC += c;
  edgeH += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + cx1)]);
  sumD += temporalUpscalerUnpack111110(rejectTileD[u32(dy2 + dx1)]);

  // Center tap (weight 0.25)
  let c11 = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + cx1)]);
  let h11 = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + cx1)]);
  let d11 = temporalUpscalerUnpack111110(rejectTileD[u32(dy1 + dx1)]);
  cLo = min(cLo, c11); cHi = max(cHi, c11); sumC += c11; sumD += d11;

  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let filtHist = cornerH * 0.0625 + edgeH * 0.125 + h11 * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return TemporalUpscalerStep3Packed(temporalUpscalerRejectPack3(blur), temporalUpscalerRejectPack3(tv), temporalUpscalerRejectPack3(filtHist), temporalUpscalerRejectPack3(cHi - cLo));
}

fn temporalUpscalerStep4Pixel(
  lx: i32,
  ly: i32,
  tileOrigin: vec2<i32>,
  minL: vec2<i32>,
  maxL: vec2<i32>,
  s3Blur: vec2<u32>,
  s3FiltHist: vec2<u32>,
  s3BoxSize: vec2<u32>,
  useMoire: bool,
) -> TemporalUpscalerPackedPair {
  let error = vec3<f32>(TEMPORAL_UPSCALER_QUANTIZATION_ERROR);
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 28;
  let y1 = clamp(ly, minL.y, maxL.y) * 28;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 28;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  // Corner taps
  var b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x0)]);
  var boxLow = b; var boxHigh = b;
  var cornerT = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x0)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x2)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  cornerT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x2)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x0)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  cornerT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x0)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x2)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  cornerT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x2)]);

  // Edge taps
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y0 + x1)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  var edgeT = temporalUpscalerRejectUnpack3(rejectTileB[u32(y0 + x1)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x0)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  edgeT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x0)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x2)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  edgeT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x2)]);
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y2 + x1)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  edgeT += temporalUpscalerRejectUnpack3(rejectTileB[u32(y2 + x1)]);

  // Center tap
  b = temporalUpscalerRejectUnpack3(rejectTileA[u32(y1 + x1)]);
  boxLow = min(boxLow, b); boxHigh = max(boxHigh, b);
  let variation = cornerT * 0.0625 + edgeT * 0.125 + temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x1)]) * 0.25;

  let moireTexel = temporalUpscalerLoadIn(temporalUpscalerMoireError, tileOrigin + vec2<i32>(lx, ly));
  let moireError = select(0.0, moireTexel.r, useMoire);
  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  let thinWeight = select(0.0, moireTexel.g, useMoire && flags.thinGeometry && moireTexel.g > (1.0 / 127.0));
  if (thinWeight > 0.0) {
    let dLo = max(vec2<i32>(3), minL) - vec2<i32>(3);
    let dHi = min(vec2<i32>(24), maxL) - vec2<i32>(3);
    var lcLo = vec3<f32>(1e30);
    var lcHi = vec3<f32>(-1e30);
    for (var dy = -1; dy <= 1; dy++) {
      let dry = clamp(ly - 3 + dy, dLo.y, dHi.y) * 22;
      for (var dx = -1; dx <= 1; dx++) {
        let drx = clamp(lx - 3 + dx, dLo.x, dHi.x);
        let lc = temporalUpscalerUnpack111110(rejectTileD[u32(dry + drx)]);
        lcLo = min(lcLo, lc);
        lcHi = max(lcHi, lc);
      }
    }
    boxLow = lcLo;
    boxHigh = lcHi;
  }
  let inputBoxSize = temporalUpscalerRejectUnpack3(s3BoxSize);
  var clampError = max(error, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + error;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let moireSize = vec3<f32>(TEMPORAL_UPSCALER_MOIRE_LUMA_TO_CHANNEL * moireError);
  let filteredHistory = temporalUpscalerRejectUnpack3(s3FiltHist);
  let filteredInput = temporalUpscalerRejectUnpack3(s3Blur);
  let clampedFiltered = temporalUpscalerFastClamp(
    filteredHistory,
    min(boxLow, boxHigh - moireSize),
    max(boxHigh, boxLow + moireSize),
  );
  let clampedEnergy = abs(clampedFiltered - filteredHistory);
  let energySum = clampedEnergy.x + clampedEnergy.y + clampedEnergy.z;
  let energyAmount = select(vec3<f32>(0.0), clampedEnergy / energySum, energySum > 0.0);
  var boxSize = inputBoxSize * TEMPORAL_UPSCALER_FILTERING_WEIGHT + error * (2.0 * TEMPORAL_UPSCALER_FILTERING_WEIGHT);
  boxSize = max(boxSize, energyAmount * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 3.0 * moireError));
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let factor = saturate(vec3<f32>(1.0) - clampedEnergy / delta);
  return TemporalUpscalerPackedPair(temporalUpscalerRejectPack(vec4<f32>(clampedEnergy, temporalUpscalerMin3(factor))), temporalUpscalerRejectPack3(delta));
}

fn temporalUpscalerStep5aPixel(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> vec2<u32> {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 28;
  let y1 = clamp(ly, minL.y, maxL.y) * 28;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 28;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x0)]);
  var b = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x0)]);
  var c = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x0)]);
  var lows = min(a, min(b, c));
  var highs = max(a, max(b, c));
  let mid0 = temporalUpscalerMedian3(a, b, c);

  a = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x1)]);
  b = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x1)]);
  c = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x1)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid1 = temporalUpscalerMedian3(a, b, c);

  a = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x2)]);
  b = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x2)]);
  c = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x2)]);
  lows = max(lows, min(a, min(b, c)));
  highs = min(highs, max(a, max(b, c)));
  let mid2 = temporalUpscalerMedian3(a, b, c);
  return temporalUpscalerRejectPack(temporalUpscalerMedian3(lows, temporalUpscalerMedian3(mid0, mid1, mid2), highs));
}

fn temporalUpscalerStep5bPixel(clx: i32, cly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> TemporalUpscalerBlend {
  let y0 = clamp(cly - 1, minL.y, maxL.y) * 28;
  let y1 = clamp(cly, minL.y, maxL.y) * 28;
  let y2 = clamp(cly + 1, minL.y, maxL.y) * 28;
  let x0 = clamp(clx - 1, minL.x, maxL.x);
  let x1 = clamp(clx, minL.x, maxL.x);
  let x2 = clamp(clx + 1, minL.x, maxL.x);

  var m = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x0)]);
  var energy = m.rgb; var clampBlend = m.a;
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y0 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x0)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y1 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x0)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = temporalUpscalerRejectUnpack(rejectTileA[u32(y2 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  let delta = temporalUpscalerRejectUnpack3(rejectTileB[u32(y1 + x1)]);
  return TemporalUpscalerBlend(temporalUpscalerMin3(saturate(vec3<f32>(1.0) - energy / delta)), clampBlend);
}

fn temporalUpscalerCooperativeCloser(groupOrigin: vec2<i32>, local: vec2<i32>, lane: u32, checkSelf: bool) -> bool {
  let diffOrigin = groupOrigin - vec2<i32>(2);
  let d0 = temporalUpscalerDivMod(lane, 20u, 3277u);
  let p0 = diffOrigin + d0;
  let in0 = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0).rgb);
  let diff0 = abs(in0 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerHistory, p0).rgb)) - abs(in0 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerResurrected, p0).rgb));
  rejectTileD[lane] = bitcast<u32>(diff0.x + diff0.y + diff0.z);
  let n1 = lane + 256u;
  if (n1 < 400u) {
    let d1 = temporalUpscalerDivMod(n1, 20u, 3277u);
    let p1 = diffOrigin + d1;
    let in1 = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p1).rgb);
    let diff1 = abs(in1 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerHistory, p1).rgb)) - abs(in1 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerResurrected, p1).rgb));
    rejectTileD[n1] = bitcast<u32>(diff1.x + diff1.y + diff1.z);
  }
  workgroupBarrier();

  let s0c = temporalUpscalerDivMod(lane, 18u, 3641u) + vec2<i32>(1);
  let ry0 = (s0c.y - 1) * 20;
  let ry1 = s0c.y * 20;
  let ry2 = (s0c.y + 1) * 20;
  let sum0 =
    bitcast<f32>(rejectTileD[u32(ry0 + s0c.x - 1)]) + bitcast<f32>(rejectTileD[u32(ry0 + s0c.x)]) + bitcast<f32>(rejectTileD[u32(ry0 + s0c.x + 1)]) +
    bitcast<f32>(rejectTileD[u32(ry1 + s0c.x - 1)]) + bitcast<f32>(rejectTileD[u32(ry1 + s0c.x)]) + bitcast<f32>(rejectTileD[u32(ry1 + s0c.x + 1)]) +
    bitcast<f32>(rejectTileD[u32(ry2 + s0c.x - 1)]) + bitcast<f32>(rejectTileD[u32(ry2 + s0c.x)]) + bitcast<f32>(rejectTileD[u32(ry2 + s0c.x + 1)]);
  rejectTileA[lane].x = select(0u, 1u, sum0 > 1.35);
  let m1 = lane + 256u;
  if (m1 < 324u) {
    let s1c = temporalUpscalerDivMod(m1, 18u, 3641u) + vec2<i32>(1);
    let qy0 = (s1c.y - 1) * 20;
    let qy1 = s1c.y * 20;
    let qy2 = (s1c.y + 1) * 20;
    let sum1 =
      bitcast<f32>(rejectTileD[u32(qy0 + s1c.x - 1)]) + bitcast<f32>(rejectTileD[u32(qy0 + s1c.x)]) + bitcast<f32>(rejectTileD[u32(qy0 + s1c.x + 1)]) +
      bitcast<f32>(rejectTileD[u32(qy1 + s1c.x - 1)]) + bitcast<f32>(rejectTileD[u32(qy1 + s1c.x)]) + bitcast<f32>(rejectTileD[u32(qy1 + s1c.x + 1)]) +
      bitcast<f32>(rejectTileD[u32(qy2 + s1c.x - 1)]) + bitcast<f32>(rejectTileD[u32(qy2 + s1c.x)]) + bitcast<f32>(rejectTileD[u32(qy2 + s1c.x + 1)]);
    rejectTileA[m1].x = select(0u, 1u, sum1 > 1.35);
  }
  workgroupBarrier();
  if (!checkSelf) { return false; }
  let cx = local.x + 1;
  let cy = local.y + 1;
  let cy0 = (cy - 1) * 18;
  let cy1 = cy * 18;
  let cy2 = (cy + 1) * 18;
  let count =
    rejectTileA[u32(cy0 + cx - 1)].x + rejectTileA[u32(cy0 + cx)].x + rejectTileA[u32(cy0 + cx + 1)].x +
    rejectTileA[u32(cy1 + cx - 1)].x + rejectTileA[u32(cy1 + cx)].x + rejectTileA[u32(cy1 + cx + 1)].x +
    rejectTileA[u32(cy2 + cx - 1)].x + rejectTileA[u32(cy2 + cx)].x + rejectTileA[u32(cy2 + cx + 1)].x;
  return count > 4u;
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_reject_fused(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let groupOrigin = vec2<i32>(group.xy * 16u);
  let tileOrigin = groupOrigin - vec2<i32>(6);
  let coreLocal = vec2<i32>(local.xy);
  let inside = all(id.xy < vec2<u32>(params.inputSize));
  let pixel = vec2<i32>(id.xy);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(27), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  if (lane < 8u) { atomicStore(&rejectAlias[lane], 0u); }
  if (lane == 0u) {
    atomicStore(&rejectAnyResurrect, 0u);
    rejectDoResurrect = 0u;
  }

  var blend = TemporalUpscalerBlend(0.0, 1.0);
  var resurrection = vec4<f32>(0.0, 0.0, 0.0, -1.0);
  var closer = false;
  var resurrect = false;

  for (var passIdx = 0u; passIdx < 2u; passIdx++) {
    let useResurrect = passIdx == 1u;
    let useMoire = passIdx == 0u;

    // Step 0: load 28x28 SMCS input and candidate history into LDS.
    let p0_0 = tileOrigin + temporalUpscalerDivMod(lane, 28u, 2341u);
    rejectTileA[lane] = temporalUpscalerRejectPack3(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0_0).rgb));
    rejectTileB[lane] = temporalUpscalerRejectPack3(temporalUpscalerLoadCandidate(p0_0, useResurrect));
    let n0_1 = lane + 256u;
    let p0_1 = tileOrigin + temporalUpscalerDivMod(n0_1, 28u, 2341u);
    rejectTileA[n0_1] = temporalUpscalerRejectPack3(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0_1).rgb));
    rejectTileB[n0_1] = temporalUpscalerRejectPack3(temporalUpscalerLoadCandidate(p0_1, useResurrect));
    let n0_2 = lane + 512u;
    let p0_2 = tileOrigin + temporalUpscalerDivMod(n0_2, 28u, 2341u);
    rejectTileA[n0_2] = temporalUpscalerRejectPack3(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0_2).rgb));
    rejectTileB[n0_2] = temporalUpscalerRejectPack3(temporalUpscalerLoadCandidate(p0_2, useResurrect));
    let n0_3 = lane + 768u;
    if (n0_3 < 784u) {
      let p0_3 = tileOrigin + temporalUpscalerDivMod(n0_3, 28u, 2341u);
      rejectTileA[n0_3] = temporalUpscalerRejectPack3(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0_3).rgb));
      rejectTileB[n0_3] = temporalUpscalerRejectPack3(temporalUpscalerLoadCandidate(p0_3, useResurrect));
    }
    workgroupBarrier();

    // Step 1: AnnihilateMutually3x3 first pass (26x26 -> [1..26]).
    let c1_0 = temporalUpscalerDivMod(lane, 26u, 2521u) + vec2<i32>(1);
    let r1_0 = temporalUpscalerStep1Pixel(c1_0.x, c1_0.y, minL, maxL, useMoire);
    let c1_1 = temporalUpscalerDivMod(lane + 256u, 26u, 2521u) + vec2<i32>(1);
    let r1_1 = temporalUpscalerStep1Pixel(c1_1.x, c1_1.y, minL, maxL, useMoire);
    let n1_2 = lane + 512u;
    var c1_2 = vec2<i32>(0);
    var r1_2 = TemporalUpscalerPackedPair(vec2<u32>(0u), vec2<u32>(0u));
    if (n1_2 < 676u) {
      c1_2 = temporalUpscalerDivMod(n1_2, 26u, 2521u) + vec2<i32>(1);
      r1_2 = temporalUpscalerStep1Pixel(c1_2.x, c1_2.y, minL, maxL, useMoire);
    }
    workgroupBarrier();
    let i1_0 = u32(c1_0.y * 28 + c1_0.x);
    rejectTileA[i1_0] = r1_0.a; rejectTileB[i1_0] = r1_0.b;
    let i1_1 = u32(c1_1.y * 28 + c1_1.x);
    rejectTileA[i1_1] = r1_1.a; rejectTileB[i1_1] = r1_1.b;
    if (n1_2 < 676u) {
      let i1_2 = u32(c1_2.y * 28 + c1_2.x);
      rejectTileA[i1_2] = r1_2.a; rejectTileB[i1_2] = r1_2.b;
    }
    workgroupBarrier();

    // Step 2: AnnihilateMutually3x3 second pass (24x24 -> [2..25]) + pack |ownA - s2A|.
    let c2_0 = temporalUpscalerDivMod(lane, 24u, 2731u) + vec2<i32>(2);
    let r2_0 = temporalUpscalerStep2Pixel(c2_0.x, c2_0.y, tileOrigin, minL, maxL, useResurrect);
    let c2_1 = temporalUpscalerDivMod(lane + 256u, 24u, 2731u) + vec2<i32>(2);
    let r2_1 = temporalUpscalerStep2Pixel(c2_1.x, c2_1.y, tileOrigin, minL, maxL, useResurrect);
    let n2_2 = lane + 512u;
    var c2_2 = vec2<i32>(0);
    var r2_2 = TemporalUpscalerStep2Packed(vec2<u32>(0u), vec2<u32>(0u), 0u);
    if (n2_2 < 576u) {
      c2_2 = temporalUpscalerDivMod(n2_2, 24u, 2731u) + vec2<i32>(2);
      r2_2 = temporalUpscalerStep2Pixel(c2_2.x, c2_2.y, tileOrigin, minL, maxL, useResurrect);
    }
    workgroupBarrier();
    let i2_0 = u32(c2_0.y * 28 + c2_0.x);
    rejectTileA[i2_0] = r2_0.a; rejectTileB[i2_0] = r2_0.b; rejectTileD[lane] = r2_0.d;
    let i2_1 = u32(c2_1.y * 28 + c2_1.x);
    rejectTileA[i2_1] = r2_1.a; rejectTileB[i2_1] = r2_1.b; rejectTileD[lane + 256u] = r2_1.d;
    if (n2_2 < 576u) {
      let i2_2 = u32(c2_2.y * 28 + c2_2.x);
      rejectTileA[i2_2] = r2_2.a; rejectTileB[i2_2] = r2_2.b; rejectTileD[n2_2] = r2_2.d;
    }
    workgroupBarrier();

    // Step 3: 3x3 blur, TV, inputBoxSize, filteredHistory (22x22 -> [3..24]).
    let c3_0 = temporalUpscalerDivMod(lane, 22u, 2979u) + vec2<i32>(3);
    let r3_0 = temporalUpscalerStep3Pixel(c3_0.x, c3_0.y, minL, maxL);
    let n3_1 = lane + 256u;
    var c3_1 = vec2<i32>(0);
    var r3_1 = TemporalUpscalerStep3Packed(vec2<u32>(0u), vec2<u32>(0u), vec2<u32>(0u), vec2<u32>(0u));
    if (n3_1 < 484u) {
      c3_1 = temporalUpscalerDivMod(n3_1, 22u, 2979u) + vec2<i32>(3);
      r3_1 = temporalUpscalerStep3Pixel(c3_1.x, c3_1.y, minL, maxL);
    }
    workgroupBarrier();
    let i3_0 = u32(c3_0.y * 28 + c3_0.x);
    rejectTileA[i3_0] = r3_0.blur; rejectTileB[i3_0] = r3_0.tv;
    rejectTileD[lane] = temporalUpscalerPack111110(temporalUpscalerRejectUnpack3(r3_0.filtHist));
    if (n3_1 < 484u) {
      let i3_1 = u32(c3_1.y * 28 + c3_1.x);
      rejectTileA[i3_1] = r3_1.blur; rejectTileB[i3_1] = r3_1.tv;
      rejectTileD[n3_1] = temporalUpscalerPack111110(temporalUpscalerRejectUnpack3(r3_1.filtHist));
    }
    if (useMoire && temporalUpscalerDecodeFeatureFlags(params.resurrection.z).thinGeometry) {
      workgroupBarrier();
      let bLo = max(vec2<i32>(3), minL);
      let bHi = min(vec2<i32>(24), maxL);
      var lc0 = 0u;
      var lc1 = 0u;
      for (var k = 0u; k < 2u; k++) {
        let nl = lane + k * 256u;
        if (nl < 484u) {
          let qc = temporalUpscalerDivMod(nl, 22u, 2979u) + vec2<i32>(3);
          let qRaw = temporalUpscalerLoadIn(temporalUpscalerMoireError, tileOrigin + qc).g;
          let qRelax = vec3<f32>(select(0.0, qRaw, qRaw > (1.0 / 127.0)));
          var inMin = vec3<f32>(1e30); var inMax = vec3<f32>(-1e30);
          var hiMin = vec3<f32>(1e30); var hiMax = vec3<f32>(-1e30);
          for (var dy = -1; dy <= 1; dy++) {
            let ry = clamp(qc.y + dy, bLo.y, bHi.y);
            for (var dx = -1; dx <= 1; dx++) {
              let rx = clamp(qc.x + dx, bLo.x, bHi.x);
              let bi = temporalUpscalerRejectUnpack3(rejectTileA[u32(ry * 28 + rx)]);
              let bh = temporalUpscalerUnpack111110(rejectTileD[u32((ry - 3) * 22 + (rx - 3))]);
              inMin = min(inMin, bi); inMax = max(inMax, bi);
              hiMin = min(hiMin, bh); hiMax = max(hiMax, bh);
            }
          }
          let fhQ = temporalUpscalerUnpack111110(rejectTileD[nl]);
          let packedLc = temporalUpscalerPack111110(temporalUpscalerFastClamp(fhQ, mix(inMin, hiMin, qRelax), mix(inMax, hiMax, qRelax)));
          if (k == 0u) { lc0 = packedLc; } else { lc1 = packedLc; }
        }
      }
      workgroupBarrier();
      rejectTileD[lane] = lc0;
      if (n3_1 < 484u) { rejectTileD[n3_1] = lc1; }
    }
    workgroupBarrier();

    // Step 4: MeasureRejection (20x20 -> [4..23], same thread ownership as Step 3).
    let in4_0 = c3_0.x >= 4 && c3_0.x <= 23 && c3_0.y >= 4 && c3_0.y <= 23;
    var r4_0 = TemporalUpscalerPackedPair(vec2<u32>(0u), vec2<u32>(0u));
    if (in4_0) { r4_0 = temporalUpscalerStep4Pixel(c3_0.x, c3_0.y, tileOrigin, minL, maxL, r3_0.blur, r3_0.filtHist, r3_0.boxSize, useMoire); }
    let in4_1 = n3_1 < 484u && c3_1.x >= 4 && c3_1.x <= 23 && c3_1.y >= 4 && c3_1.y <= 23;
    var r4_1 = TemporalUpscalerPackedPair(vec2<u32>(0u), vec2<u32>(0u));
    if (in4_1) { r4_1 = temporalUpscalerStep4Pixel(c3_1.x, c3_1.y, tileOrigin, minL, maxL, r3_1.blur, r3_1.filtHist, r3_1.boxSize, useMoire); }
    workgroupBarrier();
    if (in4_0) { rejectTileA[i3_0] = r4_0.a; rejectTileB[i3_0] = r4_0.b; }
    if (in4_1) {
      let i3_1 = u32(c3_1.y * 28 + c3_1.x);
      rejectTileA[i3_1] = r4_1.a; rejectTileB[i3_1] = r4_1.b;
    }
    workgroupBarrier();

    // Step 5a: Median3x3 of raw (18x18 -> [5..22]).
    let c5_0 = temporalUpscalerDivMod(lane, 18u, 3641u) + vec2<i32>(5);
    let r5_0 = temporalUpscalerStep5aPixel(c5_0.x, c5_0.y, minL, maxL);
    let n5_1 = lane + 256u;
    var c5_1 = vec2<i32>(0);
    var r5_1 = vec2<u32>(0u);
    if (n5_1 < 324u) {
      c5_1 = temporalUpscalerDivMod(n5_1, 18u, 3641u) + vec2<i32>(5);
      r5_1 = temporalUpscalerStep5aPixel(c5_1.x, c5_1.y, minL, maxL);
    }
    workgroupBarrier();
    rejectTileA[u32(c5_0.y * 28 + c5_0.x)] = r5_0;
    if (n5_1 < 324u) { rejectTileA[u32(c5_1.y * 28 + c5_1.x)] = r5_1; }
    workgroupBarrier();

    // Step 5b: MaxRGBMinA3x3 on 16x16 output core ([6..21]).
    let measured = temporalUpscalerStep5bPixel(coreLocal.x + 6, coreLocal.y + 6, minL, maxL);

    if (passIdx == 0u) {
      blend = measured;
      let prevQ = temporalUpscalerHalf(blend.rejection);
      if (inside && params.resurrection.x != 0u && prevQ < temporalUpscalerHalf(0.5)) {
        atomicOr(&rejectAnyResurrect, 1u);
      }
      workgroupBarrier();
      if (lane == 0u) { rejectDoResurrect = atomicLoad(&rejectAnyResurrect); }
      workgroupBarrier();
      if (workgroupUniformLoad(&rejectDoResurrect) == 0u) { break; }

      if (inside) { resurrection = temporalUpscalerLoadIn(temporalUpscalerResurrected, pixel); }
      let resOnScreen = inside && resurrection.a >= 0.0;
      closer = temporalUpscalerCooperativeCloser(groupOrigin, coreLocal, lane, resOnScreen);
      if (lane == 0u) { atomicStore(&rejectAnyResurrect, 0u); }
      workgroupBarrier();
      if (closer && prevQ < temporalUpscalerHalf(0.5)) { atomicOr(&rejectAnyResurrect, 1u); }
      workgroupBarrier();
      if (lane == 0u) { rejectDoResurrect = atomicLoad(&rejectAnyResurrect); }
      workgroupBarrier();
      if (workgroupUniformLoad(&rejectDoResurrect) == 0u) { break; }
    } else {
      if (closer && temporalUpscalerHalf(measured.rejection) - temporalUpscalerHalf(blend.rejection) > temporalUpscalerHalf(0.1)) {
        resurrect = true;
        blend = measured;
      }
    }
  }

  let decOrigin = groupOrigin - vec2<i32>(1);
  let dc0 = temporalUpscalerDivMod(lane, 18u, 3641u);
  rejectTileD[lane] = pack4x8unorm(vec4<f32>(temporalUpscalerLoadIn(temporalUpscalerDecimate, decOrigin + dc0).rg, 0.0, 0.0));
  let dn1 = lane + 256u;
  if (dn1 < 324u) {
    let dc1 = temporalUpscalerDivMod(dn1, 18u, 3641u);
    rejectTileD[dn1] = pack4x8unorm(vec4<f32>(temporalUpscalerLoadIn(temporalUpscalerDecimate, decOrigin + dc1).rg, 0.0, 0.0));
  }
  workgroupBarrier();

  if (!inside) { return; }
  let input = temporalUpscalerLoadIn(temporalUpscalerInput, pixel).rgb;
  let rawHistory = temporalUpscalerLoadIn(temporalUpscalerHistory, pixel);
  let disoccluded = rawHistory.a < 0.5;
  let historyRgb = select(rawHistory.rgb, resurrection.rgb, resurrect);
  let rejection = blend.rejection;
  let aliasingVisible = (atomicLoad(&rejectAlias[lane >> 5u]) & (1u << (lane & 31u))) != 0u;
  let freshHistory = disoccluded && !resurrect;
  let spatialAntiAlias = aliasingVisible && (rejection < 0.25 || freshHistory);
  let inputRatioS = temporalUpscalerInputResolutionFraction(params);
  let theoric = 1.0 / (1.0 + temporalUpscalerDecodeMaxHistorySamples(params) / max(inputRatioS * inputRatioS, 1e-6));
  let total = select(saturate(1.0 - rejection * 4.0), 1.0, disoccluded);
  let blendFinal = max(max(theoric, 1.0 - rejection), total);
  let exposedInput = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(input));
  let exposedHistory = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(historyRgb));
  let guide = temporalUpscalerLinearToGcs(temporalUpscalerRemovePerceptionAdd(
    exposedInput * blendFinal - exposedHistory * (blendFinal - 1.0)));

  let dx = coreLocal.x + 1;
  let dy = coreLocal.y + 1;
  let dr0 = (dy - 1) * 18;
  let dr1 = dy * 18;
  let dr2 = (dy + 1) * 18;
  let centerDec = unpack4x8unorm(rejectTileD[u32(dr1 + dx)]);
  let inputUncertainty = centerDec.r;
  var historyUncertainty = select(centerDec.g, resurrection.a, resurrect);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr0 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr0 + dx)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr0 + dx + 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr1 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr1 + dx + 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr2 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr2 + dx)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rejectTileD[u32(dr2 + dx + 1)]).g);

  let disableClamp = select(min(blend.clampBlend, min(inputUncertainty, historyUncertainty)), 0.0, freshHistory);
  let increaseValidity = select(blend.clampBlend, 0.0, freshHistory);
  let mask = (select(0.0, 1.0, spatialAntiAlias) + select(0.0, 2.0, resurrect)) * (1.0 / 255.0);
  textureStore(guideOutput, pixel, vec4<f32>(guide, inputUncertainty));
  textureStore(decisionOutput, pixel, vec4<f32>(rejection, disableClamp, 1.0 - increaseValidity, mask));
  temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel, resurrect);
}

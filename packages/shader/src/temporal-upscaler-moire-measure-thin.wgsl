// Single-channel anti-flickering measure stage with 2-step LerpClamp3x3 thin-geometry relaxation.
// 16x16 output core inside 22x22 LDS tile (3-pixel apron, 5,808 B LDS).
@group(0) @binding(0) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(1) var thinGeometryTex: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(4) var moireRawOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> mmtTileC: array<u32, 484>;
var<workgroup> mmtTileHM: array<u32, 484>;
var<workgroup> mmtTileBT: array<u32, 484>;

fn mmtDivMod(n: u32, w: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * w), i32(y));
}

fn mmtStep1(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> vec2<u32> {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 22;
  let y1 = clamp(ly, minL.y, maxL.y) * 22;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 22;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var v = unpack2x16float(mmtTileC[u32(y0 + x0)]);
  var h = unpack2x16float(mmtTileHM[u32(y0 + x0)]).x;
  var cornerC = v.x; var sumC = v.x; var sumD = v.y; var cornerH = h;
  v = unpack2x16float(mmtTileC[u32(y0 + x2)]); h = unpack2x16float(mmtTileHM[u32(y0 + x2)]).x;
  cornerC += v.x; sumC += v.x; sumD += v.y; cornerH += h;
  v = unpack2x16float(mmtTileC[u32(y2 + x0)]); h = unpack2x16float(mmtTileHM[u32(y2 + x0)]).x;
  cornerC += v.x; sumC += v.x; sumD += v.y; cornerH += h;
  v = unpack2x16float(mmtTileC[u32(y2 + x2)]); h = unpack2x16float(mmtTileHM[u32(y2 + x2)]).x;
  cornerC += v.x; sumC += v.x; sumD += v.y; cornerH += h;

  v = unpack2x16float(mmtTileC[u32(y0 + x1)]); h = unpack2x16float(mmtTileHM[u32(y0 + x1)]).x;
  var edgeC = v.x; sumC += v.x; sumD += v.y; var edgeH = h;
  v = unpack2x16float(mmtTileC[u32(y1 + x0)]); h = unpack2x16float(mmtTileHM[u32(y1 + x0)]).x;
  edgeC += v.x; sumC += v.x; sumD += v.y; edgeH += h;
  v = unpack2x16float(mmtTileC[u32(y1 + x2)]); h = unpack2x16float(mmtTileHM[u32(y1 + x2)]).x;
  edgeC += v.x; sumC += v.x; sumD += v.y; edgeH += h;
  v = unpack2x16float(mmtTileC[u32(y2 + x1)]); h = unpack2x16float(mmtTileHM[u32(y2 + x1)]).x;
  edgeC += v.x; sumC += v.x; sumD += v.y; edgeH += h;

  let c11 = unpack2x16float(mmtTileC[u32(y1 + x1)]);
  let h11 = unpack2x16float(mmtTileHM[u32(y1 + x1)]).x;
  sumC += c11.x; sumD += c11.y;
  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11.x * 0.25;
  let filtH = cornerH * 0.0625 + edgeH * 0.125 + h11 * 0.25;
  let tv = min(abs(1.125 * c11.y - 0.125 * sumD), abs(1.125 * c11.x - 0.125 * sumC));
  return vec2<u32>(pack2x16float(vec2<f32>(blur, tv)), pack2x16float(vec2<f32>(filtH, 0.0)));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire_measure(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(3);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(21), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 484u) {
      let f = temporalUpscalerLoadIn(moireFieldTex, tileOrigin + mmtDivMod(n, 22u, 2979u));
      mmtTileC[n] = pack2x16float(vec2<f32>(f.x, abs(f.w - f.x)));
      mmtTileHM[n] = pack2x16float(vec2<f32>(f.y, f.z));
    }
  }
  workgroupBarrier();

  let cx = i32(local.x) + 3;
  let cy = i32(local.y) + 3;
  var filtMod = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let wy = select(0.25, 0.5, dy == 0);
    let ry = clamp(cy + dy, minL.y, maxL.y) * 22;
    for (var dx = -1; dx <= 1; dx++) {
      let wx = select(0.25, 0.5, dx == 0);
      let rx = clamp(cx + dx, minL.x, maxL.x);
      filtMod += unpack2x16float(mmtTileHM[u32(ry + rx)]).y * (wx * wy);
    }
  }

  // Pass 1 (20x20 -> [1..20], 400 elements): blurInput, TV, blurHistory.
  var bt0 = vec2<u32>(0u);
  var bt1 = vec2<u32>(0u);
  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 400u) {
      let c = mmtDivMod(n, 20u, 3277u) + vec2<i32>(1);
      let r = mmtStep1(c.x, c.y, minL, maxL);
      if (k == 0u) { bt0 = r; } else { bt1 = r; }
    }
  }
  workgroupBarrier();

  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 400u) {
      let c = mmtDivMod(n, 20u, 3277u) + vec2<i32>(1);
      let r = select(bt1, bt0, k == 0u);
      let idx = u32(c.y * 22 + c.x);
      mmtTileBT[idx] = r.x;
      mmtTileHM[idx] = r.y;
    }
  }
  workgroupBarrier();

  // Pass 1b (18x18 -> [2..19], 324 elements): LerpClampedHistoryInput for 2-step LerpClamp3x3.
  let thinEnabled = temporalUpscalerDecodeFeatureFlags(params.resurrection.z).thinGeometry;
  let bLo = max(vec2<i32>(1), minL);
  let bHi = min(vec2<i32>(20), maxL);
  var lc0 = 0.0;
  var lc1 = 0.0;
  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 324u) {
      let y = n / 18u;
      let x = n - y * 18u;
      let qx = i32(x) + 2;
      let qy = i32(y) + 2;
      let rawThin = temporalUpscalerLoadIn(thinGeometryTex, tileOrigin + vec2<i32>(qx, qy)).r;
      let dec = temporalUpscalerDecodeThinGeometryNorm(rawThin);
      let relax = select(0.0, dec.weight, thinEnabled && dec.weight > (1.0 / 127.0));
      var inMin = 1e30; var inMax = -1e30;
      var hiMin = 1e30; var hiMax = -1e30;
      for (var dy = -1; dy <= 1; dy++) {
        let ry = clamp(qy + dy, bLo.y, bHi.y) * 22;
        for (var dx = -1; dx <= 1; dx++) {
          let rx = clamp(qx + dx, bLo.x, bHi.x);
          let bi = unpack2x16float(mmtTileBT[u32(ry + rx)]).x;
          let bh = unpack2x16float(mmtTileHM[u32(ry + rx)]).x;
          inMin = min(inMin, bi); inMax = max(inMax, bi);
          hiMin = min(hiMin, bh); hiMax = max(hiMax, bh);
        }
      }
      let fhQ = unpack2x16float(mmtTileHM[u32(qy * 22 + qx)]).x;
      let clamped1 = temporalUpscalerFastClamp1(fhQ, mix(inMin, hiMin, relax), mix(inMax, hiMax, relax));
      if (k == 0u) { lc0 = clamped1; } else { lc1 = clamped1; }
    }
  }
  workgroupBarrier();

  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 324u) {
      let y = n / 18u;
      let x = n - y * 18u;
      let idx = u32((i32(y) + 2) * 22 + (i32(x) + 2));
      let fhQ = unpack2x16float(mmtTileHM[idx]).x;
      mmtTileHM[idx] = pack2x16float(vec2<f32>(fhQ, select(lc1, lc0, k == 0u)));
    }
  }
  workgroupBarrier();

  let keepSmp = textureSampleLevel(moireFieldTex, linearSampler, vec2<f32>(0.5), 0.0).x * 0.0;
  if (any(id.xy >= vec2<u32>(params.inputSize))) {
    return;
  }

  let pixel = vec2<i32>(id.xy);
  let ownThin = temporalUpscalerDecodeThinGeometryNorm(temporalUpscalerLoadIn(thinGeometryTex, pixel).r);
  let hasAnyRelax = thinEnabled && ownThin.weight > 0.0;
  let effRelax = select(0.0, ownThin.weight, thinEnabled && ownThin.weight > (1.0 / 127.0));

  let lLo = max(vec2<i32>(2), minL);
  let lHi = min(vec2<i32>(19), maxL);
  var boxLow = 1e30; var boxHigh = -1e30;
  var lcLow = 1e30; var lcHigh = -1e30;
  var c2Low = 1e30; var c2High = -1e30;
  var variation = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let wy = select(0.25, 0.5, dy == 0);
    let ry = clamp(cy + dy, minL.y, maxL.y) * 22;
    let lry = clamp(cy + dy, lLo.y, lHi.y) * 22;
    for (var dx = -1; dx <= 1; dx++) {
      let wx = select(0.25, 0.5, dx == 0);
      let rx = clamp(cx + dx, minL.x, maxL.x);
      let lrx = clamp(cx + dx, lLo.x, lHi.x);
      let bt = unpack2x16float(mmtTileBT[u32(ry + rx)]);
      let lc = unpack2x16float(mmtTileHM[u32(lry + lrx)]).y;
      let c2 = unpack2x16float(mmtTileC[u32(ry + rx)]).x;
      boxLow = min(boxLow, bt.x); boxHigh = max(boxHigh, bt.x);
      lcLow = min(lcLow, lc); lcHigh = max(lcHigh, lc);
      c2Low = min(c2Low, c2); c2High = max(c2High, c2);
      variation += bt.y * (wx * wy);
    }
  }
  if (effRelax > 0.0) {
    boxLow = lcLow;
    boxHigh = lcHigh;
  }

  let ownIdx = u32(cy * 22 + cx);
  let filteredInput = unpack2x16float(mmtTileBT[ownIdx]).x;
  let filteredHistory = unpack2x16float(mmtTileHM[ownIdx]).x;
  let inputBoxSize = c2High - c2Low;
  var clampError = max(TEMPORAL_UPSCALER_QUANTIZATION_ERROR, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + TEMPORAL_UPSCALER_QUANTIZATION_ERROR;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let boxSize = inputBoxSize * TEMPORAL_UPSCALER_FILTERING_WEIGHT + TEMPORAL_UPSCALER_QUANTIZATION_ERROR * (2.0 * TEMPORAL_UPSCALER_FILTERING_WEIGHT);
  let clampedHistory = temporalUpscalerFastClamp1(filteredHistory, boxLow, boxHigh);
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let energy = abs(clampedHistory - filteredHistory);
  let signedMod = select(filtMod, -(filtMod + 1.0), hasAnyRelax);
  textureStore(
    moireRawOutput,
    pixel,
    vec4<f32>(energy + keepSmp, saturate(1.0 - max(energy, 0.0) / delta), delta, signedMod),
  );
}

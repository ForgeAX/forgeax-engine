// Shading-rejection MeasureRejection stage (22x22 LDS tile around 16x16 output core, 11,616 B LDS).
// Implements exact 2-step LerpClamp3x3 history clamp-box interpolation when thinGeometry is active.
@group(0) @binding(0) var temporalUpscalerInput: texture_2d<f32>;
@group(0) @binding(1) var temporalUpscalerClampedInput: texture_2d<f32>;
@group(0) @binding(2) var temporalUpscalerClampedHistory: texture_2d<f32>;
@group(0) @binding(3) var temporalUpscalerMoireError: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(6) var rawEnergy: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var rawDelta: texture_storage_2d<rgba16float, write>;

var<workgroup> rmTileA: array<vec2<u32>, 484>;
var<workgroup> rmTileB: array<vec2<u32>, 484>;
var<workgroup> rmTileD: array<vec2<u32>, 484>;

fn rmPack3(v: vec3<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(vec2<f32>(v.z, 0.0)));
}
fn rmUnpack3(p: vec2<u32>) -> vec3<f32> {
  return vec3<f32>(unpack2x16float(p.x), unpack2x16float(p.y).x);
}
fn rmUnpack4(p: vec2<u32>) -> vec4<f32> {
  return vec4<f32>(unpack2x16float(p.x), unpack2x16float(p.y));
}
fn rmDivMod(n: u32, w: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * w), i32(y));
}

struct RmCoreMetrics {
  boxSize: vec3<f32>,
  smcsSum: f32,
};

struct RmStep1Out {
  blur: vec2<u32>,
  tv: vec2<u32>,
  filtHist: vec2<u32>,
};

fn rmEvalCoreBoxAndSmcs(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> RmCoreMetrics {
  var cLo = vec3<f32>(1e30);
  var cHi = vec3<f32>(-1e30);
  var smcsSum = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let ry = clamp(ly + dy, minL.y, maxL.y) * 22;
    for (var dx = -1; dx <= 1; dx++) {
      let rx = clamp(lx + dx, minL.x, maxL.x);
      let j = u32(ry + rx);
      let c = rmUnpack3(rmTileA[j]);
      let hb = rmUnpack4(rmTileB[j]);
      cLo = min(cLo, c);
      cHi = max(cHi, c);
      smcsSum += hb.w;
    }
  }
  return RmCoreMetrics(cHi - cLo, smcsSum);
}

fn rmStep1At(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> RmStep1Out {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 22;
  let y1 = clamp(ly, minL.y, maxL.y) * 22;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 22;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var j = u32(y0 + x0); var c = rmUnpack3(rmTileA[j]); var hb = rmUnpack4(rmTileB[j]);
  var sumC = c; var cornerC = c; var cornerH = hb.xyz; var sumD = rmUnpack3(rmTileD[j]);
  j = u32(y0 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; cornerC += c; cornerH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);
  j = u32(y2 + x0); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; cornerC += c; cornerH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);
  j = u32(y2 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; cornerC += c; cornerH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);

  j = u32(y0 + x1); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; var edgeC = c; var edgeH = hb.xyz; sumD += rmUnpack3(rmTileD[j]);
  j = u32(y1 + x0); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; edgeC += c; edgeH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);
  j = u32(y1 + x2); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; edgeC += c; edgeH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);
  j = u32(y2 + x1); c = rmUnpack3(rmTileA[j]); hb = rmUnpack4(rmTileB[j]);
  sumC += c; edgeC += c; edgeH += hb.xyz; sumD += rmUnpack3(rmTileD[j]);

  j = u32(y1 + x1);
  let c11 = rmUnpack3(rmTileA[j]);
  let h11 = rmUnpack4(rmTileB[j]);
  let d11 = rmUnpack3(rmTileD[j]);
  sumC += c11; sumD += d11;

  let blur = cornerC * 0.0625 + edgeC * 0.125 + c11 * 0.25;
  let filtHist = cornerH * 0.0625 + edgeH * 0.125 + h11.xyz * 0.25;
  let tv = min(abs(1.125 * d11 - 0.125 * sumD), abs(1.125 * c11 - 0.125 * sumC));
  return RmStep1Out(rmPack3(blur), rmPack3(tv), rmPack3(filtHist));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_measure(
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
      let p = tileOrigin + rmDivMod(n, 22u, 2979u);
      let c = temporalUpscalerLoadIn(temporalUpscalerClampedInput, p).rgb;
      let h = temporalUpscalerLoadIn(temporalUpscalerClampedHistory, p);
      let own = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p).rgb);
      rmTileA[n] = rmPack3(c);
      rmTileB[n] = vec2<u32>(pack2x16float(h.xy), pack2x16float(h.zw));
      rmTileD[n] = rmPack3(abs(own - c));
    }
  }
  workgroupBarrier();

  let cx = i32(local.x) + 3;
  let cy = i32(local.y) + 3;
  let coreMetrics = rmEvalCoreBoxAndSmcs(cx, cy, minL, maxL);

  // Step 1 (20x20 -> [1..20], 400 elements): FilteredInput, TV, FilteredHistory.
  var s1_0 = RmStep1Out(vec2<u32>(0u), vec2<u32>(0u), vec2<u32>(0u));
  var s1_1 = RmStep1Out(vec2<u32>(0u), vec2<u32>(0u), vec2<u32>(0u));
  for (var k = 0u; k < 2u; k++) {
    let n = lane + k * 256u;
    if (n < 400u) {
      let c = rmDivMod(n, 20u, 3277u) + vec2<i32>(1);
      let r = rmStep1At(c.x, c.y, minL, maxL);
      if (k == 0u) { s1_0 = r; } else { s1_1 = r; }
    }
  }
  workgroupBarrier();

  {
    let c0 = rmDivMod(lane, 20u, 3277u) + vec2<i32>(1);
    let idx0 = u32(c0.y * 22 + c0.x);
    rmTileA[idx0] = s1_0.blur;
    rmTileB[idx0] = s1_0.tv;
    rmTileD[idx0] = s1_0.filtHist;
    let n1 = lane + 256u;
    if (n1 < 400u) {
      let c1 = rmDivMod(n1, 20u, 3277u) + vec2<i32>(1);
      let idx1 = u32(c1.y * 22 + c1.x);
      rmTileA[idx1] = s1_1.blur;
      rmTileB[idx1] = s1_1.tv;
      rmTileD[idx1] = s1_1.filtHist;
    }
  }
  workgroupBarrier();

  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  let filteredHistory = rmUnpack3(rmTileD[u32(cy * 22 + cx)]);
  let bLo = max(vec2<i32>(1), minL);
  let bHi = min(vec2<i32>(20), maxL);

  // Step 1b (18x18 -> [2..19], 324 elements): exact 2-step LerpClamp3x3 intermediate when thinGeometry is active.
  if (flags.thinGeometry) {
    var lc0 = vec2<u32>(0u);
    var lc1 = vec2<u32>(0u);
    for (var k = 0u; k < 2u; k++) {
      let n = lane + k * 256u;
      if (n < 324u) {
        let y = n / 18u;
        let x = n - y * 18u;
        let qx = i32(x) + 2;
        let qy = i32(y) + 2;
        let rawRelax = temporalUpscalerLoadIn(temporalUpscalerMoireError, tileOrigin + vec2<i32>(qx, qy)).g;
        let relax = vec3<f32>(select(0.0, rawRelax, rawRelax > (1.0 / 127.0)));
        var inMin = vec3<f32>(1e30); var inMax = vec3<f32>(-1e30);
        var hiMin = vec3<f32>(1e30); var hiMax = vec3<f32>(-1e30);
        for (var dy = -1; dy <= 1; dy++) {
          let ry = clamp(qy + dy, bLo.y, bHi.y) * 22;
          for (var dx = -1; dx <= 1; dx++) {
            let rx = clamp(qx + dx, bLo.x, bHi.x);
            let bi = rmUnpack3(rmTileA[u32(ry + rx)]);
            let bh = rmUnpack3(rmTileD[u32(ry + rx)]);
            inMin = min(inMin, bi); inMax = max(inMax, bi);
            hiMin = min(hiMin, bh); hiMax = max(hiMax, bh);
          }
        }
        let fhQ = rmUnpack3(rmTileD[u32(qy * 22 + qx)]);
        let clamped1 = temporalUpscalerFastClamp(fhQ, mix(inMin, hiMin, relax), mix(inMax, hiMax, relax));
        let packed1 = rmPack3(clamped1);
        if (k == 0u) { lc0 = packed1; } else { lc1 = packed1; }
      }
    }
    workgroupBarrier();
    for (var k = 0u; k < 2u; k++) {
      let n = lane + k * 256u;
      if (n < 324u) {
        let y = n / 18u;
        let x = n - y * 18u;
        rmTileD[u32((i32(y) + 2) * 22 + (i32(x) + 2))] = select(lc1, lc0, k == 0u);
      }
    }
    workgroupBarrier();
  }

  if (any(id.xy >= vec2<u32>(params.inputSize))) {
    return;
  }

  let error = vec3<f32>(TEMPORAL_UPSCALER_QUANTIZATION_ERROR);
  let y0 = clamp(cy - 1, bLo.y, bHi.y) * 22;
  let y1 = clamp(cy, bLo.y, bHi.y) * 22;
  let y2 = clamp(cy + 1, bLo.y, bHi.y) * 22;
  let x0 = clamp(cx - 1, bLo.x, bHi.x);
  let x1 = clamp(cx, bLo.x, bHi.x);
  let x2 = clamp(cx + 1, bLo.x, bHi.x);

  var j = u32(y0 + x0); var b = rmUnpack3(rmTileA[j]);
  var boxLow = b; var boxHigh = b; var cornerT = rmUnpack3(rmTileB[j]);
  j = u32(y0 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x0); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); cornerT += rmUnpack3(rmTileB[j]);

  j = u32(y0 + x1); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); var edgeT = rmUnpack3(rmTileB[j]);
  j = u32(y1 + x0); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);
  j = u32(y1 + x2); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);
  j = u32(y2 + x1); b = rmUnpack3(rmTileA[j]); boxLow = min(boxLow, b); boxHigh = max(boxHigh, b); edgeT += rmUnpack3(rmTileB[j]);

  j = u32(y1 + x1);
  let filteredInput = rmUnpack3(rmTileA[j]);
  boxLow = min(boxLow, filteredInput);
  boxHigh = max(boxHigh, filteredInput);
  let variation = cornerT * 0.0625 + edgeT * 0.125 + rmUnpack3(rmTileB[j]) * 0.25;

  let pixel = vec2<i32>(id.xy);
  let moireTexel = temporalUpscalerLoadIn(temporalUpscalerMoireError, pixel);
  let moireError = moireTexel.r;
  let thinWeight = select(0.0, moireTexel.g, flags.thinGeometry && moireTexel.g > (1.0 / 127.0));
  if (thinWeight > 0.0) {
    let lLo = max(vec2<i32>(2), minL);
    let lHi = min(vec2<i32>(19), maxL);
    var lcLo = vec3<f32>(1e30);
    var lcHi = vec3<f32>(-1e30);
    for (var dy = -1; dy <= 1; dy++) {
      let lry = clamp(cy + dy, lLo.y, lHi.y) * 22;
      for (var dx = -1; dx <= 1; dx++) {
        let lrx = clamp(cx + dx, lLo.x, lHi.x);
        let lc = rmUnpack3(rmTileD[u32(lry + lrx)]);
        lcLo = min(lcLo, lc);
        lcHi = max(lcHi, lc);
      }
    }
    boxLow = lcLo;
    boxHigh = lcHi;
  }

  let inputBoxSize = coreMetrics.boxSize;
  var clampError = max(error, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + error;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let moireSize = vec3<f32>(TEMPORAL_UPSCALER_MOIRE_LUMA_TO_CHANNEL * moireError);
  let stableLow = min(boxLow, boxHigh - moireSize);
  let stableHigh = max(boxHigh, boxLow + moireSize);
  let clampedFiltered = temporalUpscalerFastClamp(filteredHistory, stableLow, stableHigh);
  let clampedEnergy = abs(clampedFiltered - filteredHistory);
  let energySum = clampedEnergy.x + clampedEnergy.y + clampedEnergy.z;
  let energyAmount = select(vec3<f32>(0.0), clampedEnergy / energySum, energySum > 0.0);
  var boxSize = inputBoxSize * TEMPORAL_UPSCALER_FILTERING_WEIGHT + error * (2.0 * TEMPORAL_UPSCALER_FILTERING_WEIGHT);
  boxSize = max(boxSize, energyAmount * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 3.0 * moireError));
  let delta = max(abs(filteredInput - filteredHistory), boxSize);
  let factor = saturate(vec3<f32>(1.0) - clampedEnergy / delta);
  let minFactor = temporalUpscalerMin3(factor);
  textureStore(rawEnergy, pixel, vec4<f32>(clampedEnergy, minFactor));
  let maxEnergy = max(clampedEnergy.x, max(clampedEnergy.y, clampedEnergy.z));
  let resBallot = select(
    coreMetrics.smcsSum,
    -(coreMetrics.smcsSum + 0.001),
    maxEnergy > 0.24 * TEMPORAL_UPSCALER_QUANTIZATION_ERROR,
  );
  textureStore(rawDelta, pixel, vec4<f32>(delta, resBallot));
}

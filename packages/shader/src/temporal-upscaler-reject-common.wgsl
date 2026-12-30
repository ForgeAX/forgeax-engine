// Shading-change rejection pipeline split into input-resolution texture stages: clamp, measure,
// and reject. Every stage loads its neighborhood with texel reads clamped to the input extent.
const TEMPORAL_UPSCALER_FILTERING_WEIGHT: f32 = 0.25; // 1 / (1 + 4*0.5 + 4*0.25) 3x3 binomial norm
const TEMPORAL_UPSCALER_QUANTIZATION_ERROR: f32 = 0.00048828125; // MeasureBackbufferLDRQuantizationError, 0.5/1024
const TEMPORAL_UPSCALER_MOIRE_LUMA_TO_CHANNEL: f32 = 3.0;

fn temporalUpscalerLoadIn(t: texture_2d<f32>, p: vec2<i32>) -> vec4<f32> {
  return textureLoad(t, clamp(p, vec2<i32>(0), vec2<i32>(params.inputSize) - 1), 0);
}
fn temporalUpscalerMin3(v: vec3<f32>) -> f32 { return min(v.x, min(v.y, v.z)); }
// Squared perceptual guide space (SMCS = GCS^2) used for shading-rejection variance analysis.
fn temporalUpscalerSmcs(g: vec3<f32>) -> vec3<f32> { return g * g; }
fn temporalUpscalerBlurWeight(x: i32, y: i32) -> f32 {
  return select(0.5, 0.25, x != 0) * select(0.5, 0.25, y != 0);
}

// ---------------------------------------------------------------- clamp stage
// Mutual 3x3 neighborhood clamping between current input and reprojected history:
// ClampedInput = Clamp3x3(EI, fastClamp(EH, MinMax3x3(EI))) and ClampedHistory = Clamp3x3(EH, Clamp3x3(EI, EH)).
struct TemporalUpscalerClampResult {
  @location(0) input: vec4<f32>,
  @location(1) history: vec4<f32>,
};
fn temporalUpscalerEncoded(tex: texture_2d<f32>, p: vec2<i32>) -> vec3<f32> {
  return temporalUpscalerSmcs(temporalUpscalerLoadIn(tex, p).rgb);
}
// The 5x5 neighborhood is read straight from the textures: a private array indexed by the unrolled
// loop counters spills to scratch memory on some compilers, which costs more than the cached reloads.
fn temporalUpscalerClamp(inputTex: texture_2d<f32>, historyTex: texture_2d<f32>, pixel: vec2<i32>) -> TemporalUpscalerClampResult {
  var inputBoundLow = vec3<f32>(1e30);
  var inputBoundHigh = vec3<f32>(-1e30);
  var historyBoundLow = vec3<f32>(1e30);
  var historyBoundHigh = vec3<f32>(-1e30);
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      let q = pixel + vec2<i32>(qx, qy);
      var inputLow = vec3<f32>(1e30);
      var inputHigh = vec3<f32>(-1e30);
      var historyLow = vec3<f32>(1e30);
      var historyHigh = vec3<f32>(-1e30);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let a = temporalUpscalerEncoded(inputTex, q + vec2<i32>(x, y));
          let b = temporalUpscalerEncoded(historyTex, q + vec2<i32>(x, y));
          inputLow = min(inputLow, a);
          inputHigh = max(inputHigh, a);
          historyLow = min(historyLow, b);
          historyHigh = max(historyHigh, b);
        }
      }
      let boundary = temporalUpscalerFastClamp(temporalUpscalerEncoded(historyTex, q), inputLow, inputHigh);
      inputBoundLow = min(inputBoundLow, boundary);
      inputBoundHigh = max(inputBoundHigh, boundary);
      let guide = temporalUpscalerFastClamp(temporalUpscalerEncoded(inputTex, q), historyLow, historyHigh);
      historyBoundLow = min(historyBoundLow, guide);
      historyBoundHigh = max(historyBoundHigh, guide);
    }
  }
  return TemporalUpscalerClampResult(
    vec4<f32>(temporalUpscalerFastClamp(temporalUpscalerEncoded(inputTex, pixel), inputBoundLow, inputBoundHigh), 1.0),
    vec4<f32>(temporalUpscalerFastClamp(temporalUpscalerEncoded(historyTex, pixel), historyBoundLow, historyBoundHigh), 1.0));
}

// -------------------------------------------------------------- measure stage
struct TemporalUpscalerMeasureResult {
  @location(0) raw: vec4<f32>,
  @location(1) delta: vec4<f32>,
};
// Measures clamped shading energy, rejection factor, and channel delta with moire variance
// relaxation enabled. The 5x5 fields (clamped input, |input - clamped input|, clamped history)
// are read on demand: 3x3 total variation and the separable (0.25, 0.5, 0.25) blur share one loop.
fn temporalUpscalerMeasure(inputTex: texture_2d<f32>, clampedInputTex: texture_2d<f32>,
  clampedHistoryTex: texture_2d<f32>, moireSample: vec2<f32>, pixel: vec2<i32>) -> TemporalUpscalerMeasureResult {
  let error = vec3<f32>(TEMPORAL_UPSCALER_QUANTIZATION_ERROR);
  var filteredHistory = vec3<f32>(0.0);
  var filteredInput = vec3<f32>(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let p = pixel + vec2<i32>(x, y);
      filteredHistory += temporalUpscalerLoadIn(clampedHistoryTex, p).rgb * temporalUpscalerBlurWeight(x, y);
      filteredInput += temporalUpscalerLoadIn(clampedInputTex, p).rgb * temporalUpscalerBlurWeight(x, y);
    }
  }
  var variation = vec3<f32>(0.0);
  var boxLow = vec3<f32>(1e30);
  var boxHigh = vec3<f32>(-1e30);
  var inputLow = vec3<f32>(1e30);
  var inputHigh = vec3<f32>(-1e30);
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      let q = pixel + vec2<i32>(qx, qy);
      var blur = vec3<f32>(0.0);
      var sumC = vec3<f32>(0.0);
      var sumD = vec3<f32>(0.0);
      var centerC = vec3<f32>(0.0);
      var centerD = vec3<f32>(0.0);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = q + vec2<i32>(x, y);
          let c = temporalUpscalerLoadIn(clampedInputTex, p).rgb;
          let d = abs(temporalUpscalerSmcs(temporalUpscalerLoadIn(inputTex, p).rgb) - c);
          blur += c * temporalUpscalerBlurWeight(x, y);
          sumC += c;
          sumD += d;
          if (x == 0 && y == 0) { centerC = c; centerD = d; }
        }
      }
      let variationD = 1.125 * centerD - 0.125 * sumD;
      let variationC = 1.125 * centerC - 0.125 * sumC;
      variation += min(abs(variationD), abs(variationC)) * temporalUpscalerBlurWeight(qx, qy);
      boxLow = min(boxLow, blur);
      boxHigh = max(boxHigh, blur);
      inputLow = min(inputLow, centerC);
      inputHigh = max(inputHigh, centerC);
    }
  }
  let moireError = moireSample.x;
  let inputBoxSize = inputHigh - inputLow;
  var clampError = max(error, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + error;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let moireSize = vec3<f32>(TEMPORAL_UPSCALER_MOIRE_LUMA_TO_CHANNEL * moireError);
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
  return TemporalUpscalerMeasureResult(vec4<f32>(clampedEnergy, temporalUpscalerMin3(factor)), vec4<f32>(delta, 1.0));
}


fn temporalUpscalerMeasureRelaxed(
  inputTex: texture_2d<f32>,
  clampedInputTex: texture_2d<f32>,
  clampedHistoryTex: texture_2d<f32>,
  moireErrorTex: texture_2d<f32>,
  pixel: vec2<i32>,
) -> TemporalUpscalerMeasureResult {
  let moireSample = temporalUpscalerLoadIn(moireErrorTex, pixel).rg;
  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  if (!flags.thinGeometry || moireSample.y <= (1.0 / 127.0)) {
    return temporalUpscalerMeasure(inputTex, clampedInputTex, clampedHistoryTex, moireSample, pixel);
  }
  let error = vec3<f32>(TEMPORAL_UPSCALER_QUANTIZATION_ERROR);
  var filteredHistory = vec3<f32>(0.0);
  var filteredInput = vec3<f32>(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let p = pixel + vec2<i32>(x, y);
      let w = temporalUpscalerBlurWeight(x, y);
      filteredHistory += temporalUpscalerLoadIn(clampedHistoryTex, p).rgb * w;
      filteredInput += temporalUpscalerLoadIn(clampedInputTex, p).rgb * w;
    }
  }
  var variation = vec3<f32>(0.0);
  var inputLow = vec3<f32>(1e30);
  var inputHigh = vec3<f32>(-1e30);
  var boxLow = vec3<f32>(1e30);
  var boxHigh = vec3<f32>(-1e30);
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      let q = pixel + vec2<i32>(qx, qy);
      var sumC = vec3<f32>(0.0);
      var sumD = vec3<f32>(0.0);
      var centerC = vec3<f32>(0.0);
      var centerD = vec3<f32>(0.0);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = q + vec2<i32>(x, y);
          let c = temporalUpscalerLoadIn(clampedInputTex, p).rgb;
          let d = abs(temporalUpscalerSmcs(temporalUpscalerLoadIn(inputTex, p).rgb) - c);
          sumC += c;
          sumD += d;
          if (x == 0 && y == 0) { centerC = c; centerD = d; }
        }
      }
      variation += min(abs(1.125 * centerD - 0.125 * sumD), abs(1.125 * centerC - 0.125 * sumC)) * temporalUpscalerBlurWeight(qx, qy);
      inputLow = min(inputLow, centerC);
      inputHigh = max(inputHigh, centerC);

      let qRaw = temporalUpscalerLoadIn(moireErrorTex, q).y;
      let qRelax = vec3<f32>(select(0.0, qRaw, qRaw > (1.0 / 127.0)));
      var inMin = vec3<f32>(1e30); var inMax = vec3<f32>(-1e30);
      var hiMin = vec3<f32>(1e30); var hiMax = vec3<f32>(-1e30);
      var fhQ = vec3<f32>(0.0);
      for (var ry = -1; ry <= 1; ry++) {
        for (var rx = -1; rx <= 1; rx++) {
          let r = q + vec2<i32>(rx, ry);
          var bi = vec3<f32>(0.0);
          var bh = vec3<f32>(0.0);
          for (var sy = -1; sy <= 1; sy++) {
            for (var sx = -1; sx <= 1; sx++) {
              let w = temporalUpscalerBlurWeight(sx, sy);
              bi += temporalUpscalerLoadIn(clampedInputTex, r + vec2<i32>(sx, sy)).rgb * w;
              bh += temporalUpscalerLoadIn(clampedHistoryTex, r + vec2<i32>(sx, sy)).rgb * w;
            }
          }
          inMin = min(inMin, bi); inMax = max(inMax, bi);
          hiMin = min(hiMin, bh); hiMax = max(hiMax, bh);
          if (rx == 0 && ry == 0) { fhQ = bh; }
        }
      }
      let lc = temporalUpscalerFastClamp(fhQ, mix(inMin, hiMin, qRelax), mix(inMax, hiMax, qRelax));
      boxLow = min(boxLow, lc);
      boxHigh = max(boxHigh, lc);
    }
  }
  let moireError = moireSample.x;
  let inputBoxSize = inputHigh - inputLow;
  var clampError = max(error, variation);
  clampError = max(clampError, inputBoxSize * (TEMPORAL_UPSCALER_FILTERING_WEIGHT * 0.25));
  clampError = clampError + error;
  boxLow = boxLow - clampError;
  boxHigh = boxHigh + clampError;
  let moireSize = vec3<f32>(TEMPORAL_UPSCALER_MOIRE_LUMA_TO_CHANNEL * moireError);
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
  return TemporalUpscalerMeasureResult(vec4<f32>(clampedEnergy, temporalUpscalerMin3(factor)), vec4<f32>(delta, 1.0));
}

// --------------------------------------------------------------- reject stage
// Exact 3x3 per-component median via Smith's sorting network:
// median(max of column lows, median of column mids, min of column highs).
fn temporalUpscalerMedian3(a: vec4<f32>, b: vec4<f32>, c: vec4<f32>) -> vec4<f32> {
  return max(min(a, b), min(max(a, b), c));
}
fn temporalUpscalerMedian9(tex: texture_2d<f32>, center: vec2<i32>) -> vec4<f32> {
  var lows = vec4<f32>(-1e30);
  var highs = vec4<f32>(1e30);
  var mids: array<vec4<f32>, 3>;
  for (var x = -1; x <= 1; x++) {
    let a = temporalUpscalerLoadIn(tex, center + vec2<i32>(x, -1));
    let b = temporalUpscalerLoadIn(tex, center + vec2<i32>(x, 0));
    let c = temporalUpscalerLoadIn(tex, center + vec2<i32>(x, 1));
    lows = max(lows, min(a, min(b, c)));
    highs = min(highs, max(a, max(b, c)));
    mids[x + 1] = temporalUpscalerMedian3(a, b, c);
  }
  return temporalUpscalerMedian3(lows, temporalUpscalerMedian3(mids[0], mids[1], mids[2]), highs);
}
struct TemporalUpscalerRejectResult {
  @location(0) guide: vec4<f32>,
  @location(1) decision: vec4<f32>,
};
// Final rejection blend and clamp-relaxation blend over the 3x3 neighborhood of 3x3 medians.
struct TemporalUpscalerBlend {
  rejection: f32,
  clampBlend: f32,
};
fn temporalUpscalerRejectionBlend(rawTex: texture_2d<f32>, deltaTex: texture_2d<f32>, pixel: vec2<i32>) -> TemporalUpscalerBlend {
  var energy = vec3<f32>(0.0);
  var clampBlend = 1.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let median = temporalUpscalerMedian9(rawTex, pixel + vec2<i32>(x, y));
      energy = max(energy, median.rgb);
      clampBlend = min(clampBlend, median.a);
    }
  }
  let delta = temporalUpscalerLoadIn(deltaTex, pixel).rgb;
  return TemporalUpscalerBlend(temporalUpscalerMin3(saturate(vec3<f32>(1.0) - energy / delta)), clampBlend);
}
// Tests whether the resurrected snapshot guide matches current input better than reprojected
// previous history by > 0.05 per channel over > 4 of the 9 surrounding 3x3 windows.
fn temporalUpscalerResurrectionCloser(inputTex: texture_2d<f32>, historyTex: texture_2d<f32>,
  resurrectedTex: texture_2d<f32>, pixel: vec2<i32>) -> bool {
  if (temporalUpscalerLoadIn(resurrectedTex, pixel).a < 0.0) { return false; }
  var closerCount = 0.0;
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      var totalMatchDiff = 0.0;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = pixel + vec2<i32>(qx + x, qy + y);
          let exposedInput = temporalUpscalerSmcs(temporalUpscalerLoadIn(inputTex, p).rgb);
          let previous = abs(exposedInput - temporalUpscalerSmcs(temporalUpscalerLoadIn(historyTex, p).rgb));
          let resurrection = abs(exposedInput - temporalUpscalerSmcs(temporalUpscalerLoadIn(resurrectedTex, p).rgb));
          let matchDiff = previous - resurrection;
          totalMatchDiff += matchDiff.x + matchDiff.y + matchDiff.z;
        }
      }
      closerCount += select(0.0, 1.0, totalMatchDiff > 0.05 * 3.0 * 9.0);
    }
  }
  return closerCount > 4.0;
}
// Updates the temporal guide color and emits fp16 rejection decisions:
// (rejection, disableHistoryClamp, decreaseValidityMultiplier, bitMask).
// InputUncertainty encodes this frame's velocity edge and HistoryUncertainty the reprojected
// previous one (decimate.rg). When a tile exhibits low rejection (< 0.5) and the snapshot
// resurrection candidate improves rejection by > 0.1, pixels switch to the resurrected guide.
fn temporalUpscalerReject(inputTex: texture_2d<f32>, historyTex: texture_2d<f32>, rawTex: texture_2d<f32>,
  deltaTex: texture_2d<f32>, decimateTex: texture_2d<f32>, resurrectedTex: texture_2d<f32>,
  resurrectedRawTex: texture_2d<f32>, resurrectedDeltaTex: texture_2d<f32>,
  pixel: vec2<i32>) -> TemporalUpscalerRejectResult {
  var blend = temporalUpscalerRejectionBlend(rawTex, deltaTex, pixel);
  let input = temporalUpscalerLoadIn(inputTex, pixel).rgb;
  var history = temporalUpscalerLoadIn(historyTex, pixel);
  let disoccluded = history.a < 0.5;
  let resurrection = temporalUpscalerLoadIn(resurrectedTex, pixel);
  var resurrect = false;
  if (params.resurrection.x != 0u &&
    temporalUpscalerResurrectionCloser(inputTex, historyTex, resurrectedTex, pixel)) {
    let candidate = temporalUpscalerRejectionBlend(resurrectedRawTex, resurrectedDeltaTex, pixel);
    let prevQ = temporalUpscalerHalf(blend.rejection);
    let candQ = temporalUpscalerHalf(candidate.rejection);
    if (candQ - prevQ > temporalUpscalerHalf(0.1)) {
      var tileTriggered = prevQ < temporalUpscalerHalf(0.5);
      if (!tileTriggered) {
        let vpMax = max(vec2<i32>(params.inputSize), vec2<i32>(1));
        let tileMin = (pixel / vec2<i32>(16)) * vec2<i32>(16);
        let tileMax = min(tileMin + vec2<i32>(16), vpMax);
        for (var ty = tileMin.y; ty < tileMax.y; ty++) {
          for (var tx = tileMin.x; tx < tileMax.x; tx++) {
            if (tileTriggered) { break; }
            let tp = vec2<i32>(tx, ty);
            let tPrev = temporalUpscalerHalf(temporalUpscalerRejectionBlend(rawTex, deltaTex, tp).rejection);
            if (tPrev < temporalUpscalerHalf(0.5) && temporalUpscalerResurrectionCloser(inputTex, historyTex, resurrectedTex, tp)) {
              tileTriggered = true;
            }
          }
          if (tileTriggered) { break; }
        }
      }
      if (tileTriggered) {
        resurrect = true;
        blend = candidate;
        history = vec4<f32>(resurrection.rgb, history.a);
      }
    }
  }
  let rejection = blend.rejection;
  // High-contrast aliasing check from the 3x3 exposed input luma range.
  var boxLow = vec3<f32>(1e30);
  var boxHigh = vec3<f32>(-1e30);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let c = temporalUpscalerSmcs(temporalUpscalerLoadIn(inputTex, pixel + vec2<i32>(x, y)).rgb);
      boxLow = min(boxLow, c);
      boxHigh = max(boxHigh, c);
    }
  }
  let aliasingVisible = dot(boxHigh - boxLow, vec3<f32>(0.299, 0.587, 0.114)) > 0.05;
  // Trigger spatial edge anti-aliasing on high-contrast disoccluded or rejected pixels.
  let freshHistory = disoccluded && !resurrect;
  let spatialAntiAlias = aliasingVisible && (rejection < 0.25 || freshHistory);
  // Theoretical steady-state blend factor from input resolution ratio and max history sample count.
  let inputRatioS = temporalUpscalerInputResolutionFraction(params);
  let theoric = 1.0 / (1.0 + temporalUpscalerDecodeMaxHistorySamples(params) / max(inputRatioS * inputRatioS, 1e-6));
  let total = select(saturate(1.0 - rejection * 4.0), 1.0, disoccluded);
  let blendFinal = max(max(theoric, 1.0 - rejection), total);
  let exposedInput = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(input));
  let exposedHistory = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(history.rgb));
  let guide = temporalUpscalerLinearToGcs(temporalUpscalerRemovePerceptionAdd(
    exposedInput * blendFinal - exposedHistory * (blendFinal - 1.0)));
  // Freshly disoccluded pixels disable clamp relief and validity growth; otherwise clamp relief
  // is bounded by velocity edges and validity attenuation stores the complement of clampBlend.
  let inputUncertainty = temporalUpscalerLoadIn(decimateTex, pixel).r;
  var historyUncertainty = 1.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let uncertainty = temporalUpscalerLoadIn(decimateTex, pixel + vec2<i32>(x, y)).g;
      historyUncertainty = min(historyUncertainty,
        select(uncertainty, resurrection.a, resurrect && x == 0 && y == 0));
    }
  }
  let disableClamp = select(min(blend.clampBlend, min(inputUncertainty, historyUncertainty)), 0.0, freshHistory);
  let increaseValidity = select(blend.clampBlend, 0.0, freshHistory);
  let mask = (select(0.0, 1.0, spatialAntiAlias) + select(0.0, 2.0, resurrect)) * (1.0 / 255.0);
  return TemporalUpscalerRejectResult(vec4<f32>(guide, inputUncertainty),
    vec4<f32>(rejection, disableClamp, 1.0 - increaseValidity, mask));
}

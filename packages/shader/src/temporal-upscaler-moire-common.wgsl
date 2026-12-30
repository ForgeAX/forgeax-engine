// Temporal moire / subpixel flicker error estimation, split into input-resolution stages
// exchanging single-channel textures:
//   clamp   -> spatial 3x3 bounds and guide luma clamping
//   measure -> clamped energy, rejection delta, and variance
//   update  -> simulated temporal update and sign-flip gradient test
//   history -> dilated total variation, updated moire state, and error bound
// Flicker luma is encoded in GCS; single-channel error analysis runs in squared space (GCS^2).
const TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR: f32 = 1.0 / 127.0;
const TEMPORAL_UPSCALER_MOIRE_MIN_BLEND: f32 = 0.05;
const TEMPORAL_UPSCALER_MOIRE_MAX_COUNT: f32 = 20.0;
const TEMPORAL_UPSCALER_MOIRE_LUMA_ENCODING_ERROR: f32 = 0.5 / 255.0;
const TEMPORAL_UPSCALER_MOIRE_VALID_GEOMETRY_GRADIENT_THRESHOLD: f32 = 0.00007;

fn temporalUpscalerFastClamp1(x: f32, lo: f32, hi: f32) -> f32 {
  return min(max(x, lo), hi);
}

fn temporalUpscalerMoireGradient(encoded: f32) -> f32 { return encoded * (255.0 / 127.0) - 1.0; }

// ---------------------------------------------------------------- clamp stage
// (InputC2, HistoryC2, InputLumaModification, InputLuma). AnnihilateMutuallySingleChannel3x3 is
// Clamp3x3(A, Clamp3x3(B, A)) for each of the two fields; the modification is the luma the final
// scene color gained over the opaque scene color (usf:237-259, 0.5/255 encoding error).
fn temporalUpscalerMoireSquared(tex: texture_2d<f32>, p: vec2<i32>) -> f32 {
  let g = temporalUpscalerLoadIn(tex, p).x;
  return g * g;
}
fn temporalUpscalerMoireClamp(inputLumaTex: texture_2d<f32>, historyTex: texture_2d<f32>,
  opaqueTex: texture_2d<f32>, pixel: vec2<i32>) -> vec4<f32> {
  var inputBound = vec2<f32>(1e30, -1e30);
  var historyBound = vec2<f32>(1e30, -1e30);
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      let q = pixel + vec2<i32>(qx, qy);
      var inputBox = vec2<f32>(1e30, -1e30);
      var historyBox = vec2<f32>(1e30, -1e30);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let a = temporalUpscalerMoireSquared(inputLumaTex, q + vec2<i32>(x, y));
          let b = temporalUpscalerMoireSquared(historyTex, q + vec2<i32>(x, y));
          inputBox = vec2<f32>(min(inputBox.x, a), max(inputBox.y, a));
          historyBox = vec2<f32>(min(historyBox.x, b), max(historyBox.y, b));
        }
      }
      let boundary = min(max(temporalUpscalerMoireSquared(historyTex, q), inputBox.x), inputBox.y);
      inputBound = vec2<f32>(min(inputBound.x, boundary), max(inputBound.y, boundary));
      let guide = min(max(temporalUpscalerMoireSquared(inputLumaTex, q), historyBox.x), historyBox.y);
      historyBound = vec2<f32>(min(historyBound.x, guide), max(historyBound.y, guide));
    }
  }
  let own = temporalUpscalerMoireSquared(inputLumaTex, pixel);
  let inputC2 = min(max(own, inputBound.x), inputBound.y);
  let historyC2 = min(max(temporalUpscalerMoireSquared(historyTex, pixel), historyBound.x), historyBound.y);
  let rawSceneTap = temporalUpscalerLoadIn(opaqueTex, pixel);
  let hasSepTrans = (params.resurrection.w & 1u) != 0u;
  let sceneGcs = select(
    temporalUpscalerLinearToGcs(rawSceneTap.rgb * temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x)),
    rawSceneTap.rgb,
    hasSepTrans,
  );
  let sceneSmcs = sceneGcs * sceneGcs;
  let sceneLuma = dot(sceneSmcs, vec3<f32>(1.0 / 3.0));
  var modification = max(abs(own - sceneLuma) - TEMPORAL_UPSCALER_MOIRE_LUMA_ENCODING_ERROR, 0.0);
  if (hasSepTrans) {
    modification = max(modification, clamp(1.0 - rawSceneTap.a, 0.0, 1.0));
  }
  return vec4<f32>(inputC2, historyC2, modification, own);
}

// -------------------------------------------------------------- measure stage
// MeasureRejection on one channel (usf:288-370) with the engine's responsive clamp error:
// (RawClampedEnergy, RawRejection, Delta, FilteredInputLumaModification).
fn temporalUpscalerMoireMeasure(fieldTex: texture_2d<f32>, pixel: vec2<i32>) -> vec4<f32> {
  var boxLow = 1e30;
  var boxHigh = -1e30;
  var c2Low = 1e30;
  var c2High = -1e30;
  var variation = 0.0;
  for (var qy = -1; qy <= 1; qy++) {
    for (var qx = -1; qx <= 1; qx++) {
      let q = pixel + vec2<i32>(qx, qy);
      var blur = 0.0;
      var sumC = 0.0;
      var sumD = 0.0;
      var centerC = 0.0;
      var centerD = 0.0;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let field = temporalUpscalerLoadIn(fieldTex, q + vec2<i32>(x, y));
          let d = abs(field.w - field.x);
          blur += field.x * temporalUpscalerBlurWeight(x, y);
          sumC += field.x;
          sumD += d;
          if (x == 0 && y == 0) { centerC = field.x; centerD = d; }
        }
      }
      boxLow = min(boxLow, blur);
      boxHigh = max(boxHigh, blur);
      c2Low = min(c2Low, centerC);
      c2High = max(c2High, centerC);
      variation += min(abs(1.125 * centerD - 0.125 * sumD), abs(1.125 * centerC - 0.125 * sumC))
        * temporalUpscalerBlurWeight(qx, qy);
    }
  }
  var filteredInput = 0.0;
  var filteredHistory = 0.0;
  var filteredModification = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let field = temporalUpscalerLoadIn(fieldTex, pixel + vec2<i32>(x, y));
      let weight = temporalUpscalerBlurWeight(x, y);
      filteredInput += field.x * weight;
      filteredHistory += field.y * weight;
      filteredModification += field.z * weight;
    }
  }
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
  return vec4<f32>(energy, saturate(1.0 - max(energy, 0.0) / delta), delta, filteredModification);
}

// -------------------------------------------------------------- update stage
// Simulated single-channel temporal update and gradient sign-flip flicker test:
// (GradientVariation, IsFlicker, CurrentGradient, FinalFlickeringHistory in GCS).
fn temporalUpscalerMoireUpdate(rawTex: texture_2d<f32>, fieldTex: texture_2d<f32>, historyTex: texture_2d<f32>,
  pixel: vec2<i32>) -> vec4<f32> {
  // MaxRMinG3x3(Median3x3((RawClampedEnergy, RawRejection))).
  var energy = 0.0;
  var clampBlend = 1.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let median = temporalUpscalerMedian9(rawTex, pixel + vec2<i32>(x, y));
      energy = max(energy, median.x);
      clampBlend = min(clampBlend, median.y);
    }
  }
  let own = temporalUpscalerLoadIn(rawTex, pixel);
  let blendFinal = saturate(1.0 - max(energy, 0.0) / own.z);
  let input = temporalUpscalerLoadIn(fieldTex, pixel).w;
  // ClampPlus3x3(PrevFlickeringHistory, InputLuma): the plus neighbourhood bounds the history.
  var low = input;
  var high = input;
  for (var i = 0; i < 4; i++) {
    let offset = select(select(vec2<i32>(-1, 0), vec2<i32>(1, 0), i == 1),
      select(vec2<i32>(0, -1), vec2<i32>(0, 1), i == 3), i >= 2);
    let neighbour = temporalUpscalerLoadIn(fieldTex, pixel + offset).w;
    low = min(low, neighbour);
    high = max(high, neighbour);
  }
  let previous = temporalUpscalerLoadIn(historyTex, pixel);
  let previousLuma = previous.x * previous.x;
  let finalPrevious = mix(min(max(previousLuma, low), high), previousLuma, clampBlend);
  let finalBlend = max(1.0 - blendFinal, TEMPORAL_UPSCALER_MOIRE_MIN_BLEND);
  let finalHistory = input * finalBlend - finalPrevious * (finalBlend - 1.0);
  let ghosting = input * TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - previousLuma * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0);
  // Remove the luma that changed between the measurement and the final scene color (usf:400-405).
  let rawGradient = finalHistory - ghosting;
  let gradient = sign(rawGradient) * max(abs(rawGradient) - own.w, 0.0);
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  let withinError = abs(gradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR || abs(previousGradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR;
  let isFlicker = select(1.0, 0.0,
    gradient * previousGradient > 0.0 || withinError || params.historyValid == 0u);
  return vec4<f32>(min(abs(previousGradient), abs(gradient)) * isFlicker, isFlicker, gradient,
    sqrt(max(finalHistory, 0.0)));
}

// ------------------------------------------------------------- history stage
struct TemporalUpscalerMoireHistoryResult {
  @location(0) history: vec4<f32>,
  @location(1) error: vec4<f32>,
};
// New moire history (GCS luma, gradient, total variation, count) and the moire error in .r
// (usf:422-490). Max3x3(Max3x3(.)) dilates the variation and its count over 5x5 texels so the
// nearest-neighbour history reprojection stays stable. bIsStatic is one until moving pixels are
// classified.
fn temporalUpscalerMoireHistory(updateTex: texture_2d<f32>, fieldTex: texture_2d<f32>,
  previousTex: texture_2d<f32>, guideTex: texture_2d<f32>, edgeTex: texture_2d<f32>,
  pixel: vec2<i32>) -> TemporalUpscalerMoireHistoryResult {
  var variationContribution = 0.0;
  var countContribution = 0.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let neighbour = temporalUpscalerLoadIn(updateTex, pixel + vec2<i32>(x, y));
      variationContribution = max(variationContribution, neighbour.x);
      countContribution = max(countContribution, neighbour.y);
    }
  }
  let own = temporalUpscalerLoadIn(updateTex, pixel);
  let previous = temporalUpscalerLoadIn(previousTex, pixel);
  // Static mask = 1 - movingMask.
  let isStatic = 1.0 - temporalUpscalerLoadIn(edgeTex, pixel).a;
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  let previousVariation = previous.z * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  let previousCount = previous.w * TEMPORAL_UPSCALER_MOIRE_MAX_COUNT * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  var gradient = previousGradient * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0) * (own.y - 1.0) + own.z;
  var variation = previousVariation + variationContribution;
  var count = previousCount + countContribution;
  // Parallax disocclusion discards the whole moire history (usf:455-458).
  if (temporalUpscalerLoadIn(guideTex, pixel).a < 0.5) {
    gradient = 0.0;
    variation = 0.0;
    count = 0.0;
  }
  let quantized = floor(count * (255.0 / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT)) * (TEMPORAL_UPSCALER_MOIRE_MAX_COUNT / 255.0);
  let inverseCount = select(0.0, 1.0 / count, count > 0.0);
  variation = variation * quantized * inverseCount;
  let thinGradRegion = own.w < -0.5;
  let finalHistSqrt = select(own.w, -own.w - 1.0, thinGradRegion);
  let oneMinusFlicker = clamp(1.0 - params.flicker.x, 0.0, 1.0);
  let thinInvThresh = 1.0 - oneMinusFlicker * oneMinusFlicker * oneMinusFlicker;
  let invThresh = select(params.flicker.x, thinInvThresh, thinGradRegion);
  let fadeIn = saturate(count * invThresh - 0.5);
  let error = (abs(variation * inverseCount) + count * TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR) * fadeIn;
  let modification = temporalUpscalerLoadIn(fieldTex, pixel).z;
  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  let edgeTap = temporalUpscalerLoadIn(edgeTex, pixel);
  let decThin = temporalUpscalerDecodeThinGeometryNorm(edgeTap.r);
  var moireOut = vec4<f32>(saturate(error * isStatic - modification), 0.0, 0.0, 0.0);
  if (flags.thinGeometry) {
    moireOut = vec4<f32>(moireOut.x, decThin.weight, select(0.0, 1.0, decThin.isClusterHole), edgeTap.g);
  }
  return TemporalUpscalerMoireHistoryResult(
    vec4<f32>(finalHistSqrt, gradient * (127.0 / 255.0) + 127.0 / 255.0, variation, quantized / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT),
    moireOut);
}

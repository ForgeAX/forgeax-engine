struct AutoExposureParameters {
  compensationEv: f32,
  rangeMinEv: f32,
  rangeMaxEv: f32,
  upRate: f32,
  downRate: f32,
  deltaTime: f32,
  fallback: f32,
  generation: f32,
  // Mode lane (.x = 1.0 active histogram metering), OneOverPreExposure lane (.y).
  adaptation: vec4<f32>,
};

fn finite(value: f32) -> bool {
  // Equality rejects NaN; the magnitude bound rejects +/-infinity.
  return value == value && abs(value) <= 3.402823e+37;
}

fn autoExposureOneOverPreExposure(parameters: AutoExposureParameters) -> f32 {
  return select(1.0, parameters.adaptation.y, finite(parameters.adaptation.y) && parameters.adaptation.y > 0.0);
}

// 64-bin log-luminance eye-adaptation histogram constants (aligned with UE 5.9.0
// PostProcessEyeAdaptation.cpp: const float kMiddleGrey = 0.18f, default [-10, 20] EV).
const HISTOGRAM_SIZE = 64u;
const HISTOGRAM_MIN_LOG = -10.0;
const HISTOGRAM_MAX_LOG = 20.0;
const MIDDLE_GREY = 0.18;
const SAMPLE_BIT = 0x80000000u;

fn exposureSampleScale(grid: vec2<u32>) -> u32 {
  // Portable u32 histogram accumulation: cap per-sample fixed-point scale so up to
  // four half-resolution samples per block never overflow any bin or sampleTotal.
  return min(524288u, 0xffffffffu / 4u / max(grid.x, 1u) / max(grid.y, 1u));
}

fn histogramLogBounds(parameters: AutoExposureParameters) -> vec2<f32> {
  // Cover the camera's configured exposure range [rangeMinEv, rangeMaxEv] around 18%
  // middle grey (kMiddleGrey = 0.18), while never shrinking narrower than [-10, 20].
  let hasRange =
    finite(parameters.rangeMinEv) &&
    finite(parameters.rangeMaxEv) &&
    parameters.rangeMinEv <= parameters.rangeMaxEv;
  let midGrayLog = log2(MIDDLE_GREY);
  let rangeLowLog = select(HISTOGRAM_MIN_LOG, midGrayLog - parameters.rangeMaxEv, hasRange);
  let rangeHighLog = select(HISTOGRAM_MAX_LOG, midGrayLog - parameters.rangeMinEv, hasRange);
  let minLog = clamp(min(HISTOGRAM_MIN_LOG, rangeLowLog), -24.0, HISTOGRAM_MIN_LOG);
  let maxLog = clamp(max(HISTOGRAM_MAX_LOG, rangeHighLog), HISTOGRAM_MAX_LOG, 32.0);
  return vec2<f32>(minLog, maxLog);
}

fn classifyExposureQuad(
  source: texture_2d<f32>,
  origin: vec2<u32>,
  bounds: vec2<f32>,
  scale: u32,
  oneOverPreExposure: f32,
) -> u32 {
  let pixel = vec2<i32>(origin);
  let filtered = (
    textureLoad(source, pixel, 0).rgb +
    textureLoad(source, pixel + vec2<i32>(1, 0), 0).rgb +
    textureLoad(source, pixel + vec2<i32>(0, 1), 0).rgb +
    textureLoad(source, pixel + vec2<i32>(1, 1), 0).rgb
  ) * 0.25;
  return classifyExposureColor(filtered, bounds, scale, oneOverPreExposure);
}

fn classifyExposureColor(
  color: vec3<f32>,
  bounds: vec2<f32>,
  scale: u32,
  oneOverPreExposure: f32,
) -> u32 {
  let luminance = dot(color, vec3<f32>(1.0 / 3.0)) * oneOverPreExposure;
  // Exclude only non-finite and exact-zero void/letterbox pixels; keep every positive
  // scene luminance so dimly lit interiors still drive eye adaptation.
  if (!finite(luminance) || luminance <= 0.0) { return 0u; }
  let range = max(bounds.y - bounds.x, 1e-4);
  let position = saturate((log2(luminance) - bounds.x) / range) * f32(HISTOGRAM_SIZE - 1u);
  let low = u32(position);
  let highWeight = u32(fract(position) * f32(scale));
  return SAMPLE_BIT | (highWeight << 8u) | low;
}

fn classifyExposureBlock(
  source: texture_2d<f32>,
  parameters: AutoExposureParameters,
  block: vec2<u32>,
  dimensions: vec2<u32>,
  scale: u32,
  halfResolution: bool,
) -> vec4<u32> {
  let oneOverPreExposure = autoExposureOneOverPreExposure(parameters);
  let bounds = histogramLogBounds(parameters);
  if (halfResolution) {
    if (any(block >= dimensions / vec2<u32>(2u))) { return vec4<u32>(0u); }
    let p = vec2<i32>(block * 2u);
    return vec4<u32>(
      classifyExposureColor(textureLoad(source, p, 0).rgb, bounds, scale, oneOverPreExposure),
      classifyExposureColor(textureLoad(source, p + vec2<i32>(1, 0), 0).rgb, bounds, scale, oneOverPreExposure),
      classifyExposureColor(textureLoad(source, p + vec2<i32>(0, 1), 0).rgb, bounds, scale, oneOverPreExposure),
      classifyExposureColor(textureLoad(source, p + 1, 0).rgb, bounds, scale, oneOverPreExposure),
    );
  }
  // Full-resolution fallback reads complete 2x2 quads of each 4x4 block.
  if (any(block >= dimensions / vec2<u32>(4u))) { return vec4<u32>(0u); }
  let origin = block * 4u;
  return vec4<u32>(
    classifyExposureQuad(source, origin, bounds, scale, oneOverPreExposure),
    classifyExposureQuad(source, origin + vec2<u32>(2u, 0u), bounds, scale, oneOverPreExposure),
    classifyExposureQuad(source, origin + vec2<u32>(0u, 2u), bounds, scale, oneOverPreExposure),
    classifyExposureQuad(source, origin + vec2<u32>(2u, 2u), bounds, scale, oneOverPreExposure),
  );
}

// A record stores a low bin index and split high-bin weight. Pure-black void pixels
// return 0u above, so bin 0 holds genuine positive dim scene pixels with full weight.
fn exposureBinWeights(record: u32, scale: u32) -> vec3<u32> {
  if ((record & SAMPLE_BIT) == 0u) { return vec3<u32>(0u, 0u, 0u); }
  let bin = record & 255u;
  let weight = (record & ~SAMPLE_BIT) >> 8u;
  return vec3<u32>(bin, scale - weight, weight);
}

// Eye adaptation operates on scene luminance EV (the inverse of camera gain).
fn adaptExposureRate(current: f32, targetGain: f32, parameters: AutoExposureParameters) -> f32 {
  let currentEv = -log2(current);
  let targetEv = -log2(targetGain);
  let difference = targetEv - currentEv;
  let distance = abs(difference);
  let rate = select(parameters.downRate, parameters.upRate, difference > 0.0);
  let dt = parameters.deltaTime;
  if (rate <= 0.0 || dt <= 0.0 || distance == 0.0) { return current; }
  let transition = 1.5;
  if (distance > transition) {
    let step = min(distance, dt * rate);
    return exp2(-(currentEv + sign(difference) * step));
  }
  // Match the linear derivative at the 60 Hz calibration step.
  let referenceStep = 1.0 / 60.0;
  let referenceFraction = 1.0 - exp2(-referenceStep * rate);
  let frameFraction = 1.0 - exp2(-dt * rate);
  let fractionRatio = select(dt / referenceStep, frameFraction / referenceFraction, referenceFraction > 0.0);
  let blend = min(1.0, fractionRatio * (referenceStep * rate / transition));
  return exp2(-mix(currentEv, targetEv, blend));
}

fn adaptExposureHistogram(counts: array<u32, 256>, sampleTotal: u32, previous: vec4<f32>, parameters: AutoExposureParameters) -> vec4<f32> {
  let validParameters =
    finite(parameters.compensationEv) &&
    finite(parameters.rangeMinEv) &&
    finite(parameters.rangeMaxEv) &&
    parameters.rangeMinEv <= parameters.rangeMaxEv &&
    finite(parameters.upRate) &&
    finite(parameters.downRate) &&
    finite(parameters.deltaTime) &&
    parameters.deltaTime >= 0.0 &&
    finite(parameters.fallback) &&
    parameters.fallback > 0.0 &&
    finite(parameters.generation);
  let safeFallback = select(
    1.0,
    parameters.fallback,
    finite(parameters.fallback) && parameters.fallback > 0.0,
  );
  let safeGeneration = select(0.0, parameters.generation, finite(parameters.generation));
  let total = f32(sampleTotal);
  let lowRank = total * 0.10;
  let highRank = total * 0.90;
  var cumulative = 0u;
  var clippedWeightedLog = 0.0;
  var clippedTotal = 0.0;
  let bounds = histogramLogBounds(parameters);
  for (var index = 0u; index < HISTOGRAM_SIZE; index += 1u) {
    let count = counts[index];
    let begin = cumulative;
    cumulative += count;
    let keptBegin = max(f32(begin), lowRank);
    let keptEnd = min(f32(cumulative), highRank);
    if (keptEnd > keptBegin) {
      let kept = keptEnd - keptBegin;
      clippedTotal += kept;
      let binLog = mix(bounds.x, bounds.y, f32(index) / f32(HISTOGRAM_SIZE - 1u));
      clippedWeightedLog += kept * binLog;
    }
  }
  let averageLog = select(0.0, clippedWeightedLog / clippedTotal, clippedTotal > 0.0);
  let measuredExposure = exp2(-averageLog) * MIDDLE_GREY;
  // Adapt uncompensated scene exposure temporally and store it in `.w`; apply
  // `compensationEv` immediately to published output `.x` so manual EV bias
  // changes take effect without lagging through SpeedUp / SpeedDown.
  let gainEv = clamp(log2(MIDDLE_GREY) - averageLog, parameters.rangeMinEv, parameters.rangeMaxEv);
  let uncompTarget = min(10000.0, exp2(gainEv));
  let compScale = select(1.0, exp2(parameters.compensationEv), validParameters);
  let hasPrevious =
    validParameters &&
    previous.y > 0.5 &&
    previous.z == safeGeneration &&
    finite(previous.w) &&
    previous.w > 0.0;
  let hasTarget =
    validParameters &&
    clippedTotal > 0.0 &&
    finite(measuredExposure) &&
    finite(uncompTarget) &&
    uncompTarget > 0.0;
  if (!hasTarget) {
    if (!hasPrevious) {
      return vec4<f32>(safeFallback, 0.0, safeGeneration, safeFallback);
    }
    let held = previous.w * compScale;
    let exposure = select(safeFallback, held, finite(held) && held > 0.0);
    return vec4<f32>(exposure, 1.0, safeGeneration, previous.w);
  }
  var uncompensated = uncompTarget;
  if (hasPrevious) {
    let adapted = adaptExposureRate(previous.w, uncompTarget, parameters);
    uncompensated = select(previous.w, adapted, finite(adapted) && adapted > 0.0);
  }
  let compensated = uncompensated * compScale;
  let exposure = select(safeFallback, compensated, finite(compensated) && compensated > 0.0);
  return vec4<f32>(exposure, 1.0, safeGeneration, uncompensated);
}

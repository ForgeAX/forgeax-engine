struct AutoExposureParameters {
  compensationEv: f32,
  minBrightness: f32,
  maxBrightness: f32,
  upRate: f32,
  downRate: f32,
  deltaTime: f32,
  fallback: f32,
  generation: f32,
  // Mode lane (.x = 1.0 active histogram metering), OneOverPreExposure (.y), force target (.z).
  adaptation: vec4<f32>,
};

fn finite(value: f32) -> bool {
  // Equality rejects NaN; the magnitude bound rejects +/-infinity.
  return value == value && abs(value) <= 3.402823e+37;
}

fn autoExposureOneOverPreExposure(parameters: AutoExposureParameters) -> f32 {
  return select(1.0, parameters.adaptation.y, finite(parameters.adaptation.y) && parameters.adaptation.y > 0.0);
}

// 64-bin log-luminance eye-adaptation histogram constants (18% middle grey, [-10, 20] EV100).
// Lens attenuation q = 0.78 yields LuminanceMax = 0.78 / max(q, 0.01) = 1.0.
const HISTOGRAM_SIZE = 64u;
const HISTOGRAM_MIN_LOG = -10.0;
const HISTOGRAM_MAX_LOG = 20.0;
const MIDDLE_GREY = 0.18;
const LUMINANCE_MAX = 1.0;
const MIN_EXPOSURE_DENOM = 0.0001;
// Histogram accumulation uses 13.19 fixed-point weights, independently truncated for both bins.
const HISTOGRAM_WEIGHT = 1u << 19u;
const SPLIT_TRUNCATED = 1u << 31u;

fn exposureSampleScale(grid: vec2<u32>) -> u32 {
  // Portable u32 histogram accumulation: cap per-sample fixed-point scale so up to
  // four half-resolution samples per block never overflow any bin or sampleTotal.
  return min(HISTOGRAM_WEIGHT, 0xffffffffu / 4u / max(grid.x, 1u) / max(grid.y, 1u));
}

fn histogramLogBounds(parameters: AutoExposureParameters) -> vec2<f32> {
  // Cover EV100 brightness bounds [minBrightness, maxBrightness] around 18% middle grey
  // (log2(0.18 * LuminanceMax) + brightness), while never shrinking narrower than [-10, 20].
  let hasRange =
    finite(parameters.minBrightness) &&
    finite(parameters.maxBrightness) &&
    parameters.minBrightness <= parameters.maxBrightness;
  let midGrayLog = log2(MIDDLE_GREY * LUMINANCE_MAX);
  let rangeLowLog = select(HISTOGRAM_MIN_LOG, midGrayLog + parameters.minBrightness, hasRange);
  let rangeHighLog = select(HISTOGRAM_MAX_LOG, midGrayLog + parameters.maxBrightness, hasRange);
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
  let last = vec2<i32>(textureDimensions(source, 0)) - 1;
  let filtered = (
    textureLoad(source, pixel, 0).rgb +
    textureLoad(source, min(pixel + vec2<i32>(1, 0), last), 0).rgb +
    textureLoad(source, min(pixel + vec2<i32>(0, 1), last), 0).rgb +
    textureLoad(source, min(pixel + vec2<i32>(1, 1), last), 0).rgb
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
  if (!finite(luminance) || luminance <= 0.0) { return 0u; }
  let invRange = 1.0 / (bounds.y - bounds.x);
  let position = saturate(log2(luminance) * invRange - bounds.x * invRange) * f32(HISTOGRAM_SIZE - 1u);
  let low = u32(position);
  let highWeight = u32(fract(position) * f32(scale));
  let lowWeight = u32((1.0 - fract(position)) * f32(scale));
  return select(0u, SPLIT_TRUNCATED, lowWeight + highWeight < scale) | (highWeight << 8u) | low;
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
  let stride = select(2u, 1u, halfResolution);
  let origin = block * (stride * 2u);
  var records = vec4<u32>(0u);
  for (var i = 0u; i < 4u; i++) {
    let p = origin + vec2<u32>(i & 1u, i >> 1u) * stride;
    if (any(p >= dimensions)) { continue; }
    if (halfResolution) {
      records[i] = classifyExposureColor(textureLoad(source, vec2<i32>(p), 0).rgb, bounds, scale, oneOverPreExposure);
    } else {
      records[i] = classifyExposureQuad(source, p, bounds, scale, oneOverPreExposure);
    }
  }
  return records;
}

// Ignore bucket zero, including only the low component of a split across bins 0 and 1.
fn exposureBinWeights(record: u32, scale: u32) -> vec3<u32> {
  let bin = record & 255u;
  let high = (record & ~SPLIT_TRUNCATED) >> 8u;
  let low = scale - high - (record >> 31u);
  return vec3<u32>(bin, select(low, 0u, bin == 0u), high);
}

// Eye adaptation operates on scene luminance EV100 (target / 0.18).
fn adaptExposureRate(currentExposure: f32, targetExposure: f32, parameters: AutoExposureParameters) -> f32 {
  let currentEv = log2(currentExposure);
  let targetEv = log2(targetExposure);
  let difference = targetEv - currentEv;
  let distance = abs(difference);
  let rate = select(parameters.downRate, parameters.upRate, difference > 0.0);
  let dt = parameters.deltaTime;
  if (rate <= 0.0 || dt <= 0.0 || distance == 0.0) { return currentExposure; }
  let transition = 1.5;
  if (distance > transition) {
    let step = min(distance, dt * rate);
    return exp2(currentEv + sign(difference) * step);
  }
  // Match the linear derivative at the 60 Hz calibration step.
  let referenceStep = 1.0 / 60.0;
  let referenceFraction = 1.0 - exp2(-referenceStep * rate);
  let frameFraction = 1.0 - exp2(-dt * rate);
  let fractionRatio = select(dt / referenceStep, frameFraction / referenceFraction, referenceFraction > 0.0);
  let blend = min(1.0, fractionRatio * (referenceStep * rate / transition));
  return exp2(mix(currentEv, targetEv, blend));
}

fn adaptExposureHistogram(counts: array<f32, 64>, sampleTotal: f32, previous: vec4<f32>, parameters: AutoExposureParameters) -> vec4<f32> {
  let validParameters =
    finite(parameters.compensationEv) &&
    finite(parameters.minBrightness) &&
    finite(parameters.maxBrightness) &&
    parameters.minBrightness <= parameters.maxBrightness &&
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
  let total = sampleTotal;
  let lowRank = total * 0.10;
  let highRank = total * 0.90;
  var cumulative = 0.0;
  var clippedWeightedLog = 0.0;
  var clippedTotal = 0.0;
  let bounds = histogramLogBounds(parameters);
  for (var index = 0u; index < HISTOGRAM_SIZE; index += 1u) {
    let count = counts[index];
    let begin = cumulative;
    cumulative += count;
    let keptBegin = max(begin, lowRank);
    let keptEnd = min(cumulative, highRank);
    if (keptEnd > keptBegin) {
      let kept = keptEnd - keptBegin;
      clippedTotal += kept;
      let binLog = mix(bounds.x, bounds.y, f32(index) / f32(HISTOGRAM_SIZE - 1u));
      clippedWeightedLog += kept * binLog;
    }
  }
  let minWhitePointLuminance = LUMINANCE_MAX * exp2(parameters.minBrightness);
  let maxWhitePointLuminance = LUMINANCE_MAX * exp2(parameters.maxBrightness);
  let minAverageLuminance = minWhitePointLuminance * MIDDLE_GREY;
  let maxAverageLuminance = maxWhitePointLuminance * MIDDLE_GREY;
  // Empty histograms fall back to MinAverageLuminance.
  let averageLuminance = select(
    minAverageLuminance,
    exp2(clippedWeightedLog / max(clippedTotal, 1e-20)),
    clippedTotal > 0.0,
  );
  let targetAverageLuminance = clamp(averageLuminance, minAverageLuminance, maxAverageLuminance);
  let targetExposure = targetAverageLuminance / MIDDLE_GREY;
  let uncompTarget = 1.0 / max(MIN_EXPOSURE_DENOM, targetExposure);
  let compScale = select(1.0, exp2(parameters.compensationEv), validParameters);
  let hasPrevious =
    validParameters &&
    previous.y > 0.5 &&
    previous.z == safeGeneration &&
    finite(previous.w) &&
    previous.w > 0.0;
  let hasTarget =
    validParameters &&
    finite(averageLuminance) &&
    finite(targetExposure) &&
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
  var smoothedExposure = targetExposure;
  if (hasPrevious && parameters.adaptation.z == 0.0 && parameters.minBrightness < parameters.maxBrightness) {
    let oldGain = previous.x / compScale;
    let oldExposure = select(1.0, 1.0 / oldGain, finite(oldGain) && oldGain > 0.0);
    let adapted = adaptExposureRate(oldExposure, targetExposure, parameters);
    let fallbackExposure = 1.0 / max(MIN_EXPOSURE_DENOM, previous.w);
    smoothedExposure = select(fallbackExposure, adapted, finite(adapted) && adapted > 0.0);
  }
  smoothedExposure = clamp(
    smoothedExposure,
    minAverageLuminance / MIDDLE_GREY,
    maxAverageLuminance / MIDDLE_GREY,
  );
  let uncompensated = 1.0 / max(MIN_EXPOSURE_DENOM, smoothedExposure);
  let compensated = uncompensated * compScale;
  let exposure = select(safeFallback, compensated, finite(compensated) && compensated > 0.0);
  return vec4<f32>(exposure, 1.0, safeGeneration, uncompensated);
}

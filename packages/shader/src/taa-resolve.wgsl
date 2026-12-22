#define_import_path forgeax_view::taa_resolve

// Keep the fragment input shape explicit for compilers that tree-shake imported
// type declarations before resolving the vertex entry point.
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) {
    x = 3.0;
  }
  if (vertex_index == 2u) {
    y = 3.0;
  }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

struct TaaResolveParams {
  currentJitterUv : vec2<f32>,
  historyValid : u32,
  temporalFrameIndex : u32,
  hasSecondaryReactivity : u32,
  hasOutputTemporal : u32,
  hasSecondaryRows : u32,
  // Unreal TSR flickering temporal analysis (r.TSR.ShadingRejection.Flickering).
  flickerEnabled : u32,
  // TotalVariationCountInvThreshold = 1 - (1 - 0.05)^FlickeringFramePeriod.
  flickerInvThreshold : f32,
  // 1 / (RefreshRateToFrameRateCap * MaxParallaxVelocity * width / 1920).
  flickerInvMaxParallax : f32,
  // PrevSceneColorPreExposureCorrection (P_N / P_{N-1}, <= 0 defaults to 1.0).
  prevPreExposureCorrection : f32,
};

struct TaaResolveOutput {
  @location(0) color : vec4<f32>,
  @location(1) temporal : vec4<f32>,
  @location(2) stability : f32,
  // Flickering history: GCS luma, encoded gradient, total variation, count / 20.
  @location(3) flicker : vec4<f32>,
};

@group(1) @binding(0) var currentColor : texture_2d<f32>;
@group(1) @binding(1) var currentSampler : sampler;
@group(1) @binding(2) var historyColor : texture_2d<f32>;
@group(1) @binding(3) var historySampler : sampler;
@group(1) @binding(4) var historyTemporal : texture_2d<f32>;
@group(1) @binding(5) var temporalSampler : sampler;
@group(1) @binding(6) var currentTemporal : texture_2d<f32>;
@group(1) @binding(7) var currentTemporalSampler : sampler;
@group(1) @binding(8) var<uniform> params : TaaResolveParams;
@group(1) @binding(9) var historyStability : texture_2d<f32>;
@group(1) @binding(10) var secondaryReactivity : texture_2d<f32>;
@group(1) @binding(11) var currentOutputTemporal : texture_2d<f32>;
@group(1) @binding(12) var secondaryReactivitySource : texture_2d<f32>;
@group(1) @binding(13) var historyFlicker : texture_2d<f32>;

fn secondaryReactivityTap(pixel : vec2<i32>) -> f32 {
  let value = textureLoad(secondaryReactivity, pixel, 0).r;
  if (value != value || abs(value) > 3.402823e+38) { return 1.0; }
  return saturate(value);
}

// Row half of the separable 7x7 footprint max. Equal physical and declared
// extents put both passes on the same texel lattice, so the resolve reads 7
// instead of 49 producer texels. The resolve keeps the actual producer view
// too: an imported texture can retain its prior physical extent during resize,
// and then the declared-size copy is a different lattice.
@fragment
fn fs_secondary_reactivity_rows(in : FullscreenOutput) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(secondaryReactivity));
  let center = clamp(vec2<i32>(in.uv * vec2<f32>(size)), vec2<i32>(0), size - vec2<i32>(1));
  var reactive = 0.0;
  for (var x = -3; x <= 3; x++) {
    let pixel = clamp(center + vec2<i32>(x, 0), vec2<i32>(0), size - vec2<i32>(1));
    reactive = max(reactive, secondaryReactivityTap(pixel));
  }
  return vec4<f32>(reactive, 0.0, 0.0, 1.0);
}

fn sampleSecondaryReactivity(uv : vec2<f32>) -> f32 {
  if (params.hasSecondaryReactivity == 0u) { return 0.0; }
  let size = vec2<i32>(textureDimensions(secondaryReactivity));
  let center = vec2<i32>(uv * vec2<f32>(size));
  var reactive = 0.0;
  let sourceSize = vec2<i32>(textureDimensions(secondaryReactivitySource));
  if (params.hasSecondaryRows != 0u && all(size == sourceSize)) {
    // Columns come pre-reduced by fs_secondary_reactivity_rows on this same
    // texel lattice; max remains exactly the original 7x7 footprint.
    for (var y = -3; y <= 3; y++) {
      let pixel = clamp(center + vec2<i32>(0, y), vec2<i32>(0), size - vec2<i32>(1));
      reactive = max(reactive, textureLoad(secondaryReactivity, pixel, 0).r);
    }
  } else {
    // A resized row copy has different texel centers. Evaluate the same
    // source-centered footprint on the producer's physical lattice instead.
    let sourceCenter = vec2<i32>(uv * vec2<f32>(sourceSize));
    for (var y = -3; y <= 3; y++) {
      for (var x = -3; x <= 3; x++) {
        let pixel = clamp(sourceCenter + vec2<i32>(x, y), vec2<i32>(0), sourceSize - vec2<i32>(1));
        let value = textureLoad(secondaryReactivitySource, pixel, 0).r;
        let finiteValue = select(1.0, saturate(value), value == value && abs(value) <= 3.402823e+38);
        reactive = max(reactive, finiteValue);
      }
    }
  }
  return reactive;
}

// One complete eight-phase jitter cycle must settle after motion/rejection.
// Store the state in a private r8unorm attachment; temporal-v1's
// reactive lane includes secondary-source changes; receiver velocity and depth
// remain unchanged for downstream effects such as Motion Blur.
const TAA_STABILITY_FRAMES : f32 = 8.0;
const TAA_HISTORY_SETTLE_FRAMES : f32 = 128.0;

fn taaStableAge(previous : f32, accepted : bool, temporal : vec4<f32>, priorMotion : vec2<f32>) -> f32 {
  let stationary = max(length(temporal.xy), length(priorMotion)) < 1e-5;
  let count = min(floor(saturate(previous) * 255.0 + 0.5), TAA_HISTORY_SETTLE_FRAMES);
  return select(0.0, min(count + 1.0, TAA_HISTORY_SETTLE_FRAMES), accepted && temporal.w == 0.0 && stationary);
}

fn rgbToYCoCg(rgb : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    dot(rgb, vec3<f32>(0.25, 0.5, 0.25)),
    dot(rgb, vec3<f32>(0.5, 0.0, -0.5)),
    dot(rgb, vec3<f32>(-0.25, 0.5, -0.25)),
  );
}

fn yCoCgToRgb(value : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(value.x + value.y - value.z, value.x + value.z, value.x - value.y - value.z);
}

fn luminance(rgb : vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn taaAccumulationWeight(frameIndex : u32, steadyWeight : f32) -> f32 {
  let samples = f32(frameIndex);
  return min(steadyWeight, samples / (samples + 1.0));
}

// Karis, High Quality Temporal Supersampling (SIGGRAPH 2014), slide 20.
// With linear luminance, these normalized weights are equivalent to
// T(C)=C/(1+luma(C)), temporal blending, then T^-1(C)=C/(1-luma(C)).
// One scalar per color preserves chroma and avoids an unstable explicit
// inverse near one. History and the post-processing output remain HDR.
// Three r184 motion uses input pixels per frame, independent of viewport size.
// TRAA raises the current weight for subpixel motion; TAAU starts at 0.025.
fn taaMotionCurrentWeight(velocityUv: vec2<f32>, inputSize: vec2<f32>, upscale: bool) -> f32 {
  let velocityPixels = velocityUv * inputSize;
  let motion = saturate(length(velocityPixels) / 128.0);
  let phase = abs(fract(velocityPixels));
  let phaseWeight = max(phase, vec2<f32>(1.0) - phase);
  let subpixel = (1.0 - phaseWeight.x * phaseWeight.y) / 0.75;
  return saturate(select(0.05 + 0.25 * subpixel, 0.025, upscale) + motion);
}

fn blendTaaHistory(current : vec3<f32>, history : vec3<f32>, historyWeight : f32) -> vec3<f32> {
  let currentWeight = (1.0 - historyWeight) / (1.0 + max(0.0, luminance(current)));
  let previousWeight = historyWeight / (1.0 + max(0.0, luminance(history)));
  return (current * currentWeight + history * previousWeight) / max(currentWeight + previousWeight, 0.00001);
}

// Render-target FP16 conversion can consistently round down. Feeding that
// error back every frame darkens history, increasingly so at high weights.
// Choose between the two exactly representable neighbors without bias before
// the attachment conversion. One shared RGB threshold preserves neutral color;
// frame/pixel hashing avoids locking rounding to the eight jitter phases.
fn taaRoundingNoise(pixel : vec2<u32>, frame : u32) -> f32 {
  var bits = pixel.x * 0x9e3779b9u + pixel.y * 0x85ebca6bu + frame * 0xc2b2ae35u;
  bits = (bits ^ (bits >> 16u)) * 0x7feb352du;
  bits = (bits ^ (bits >> 15u)) * 0x846ca68bu;
  bits = bits ^ (bits >> 16u);
  return f32(bits >> 8u) / 16777216.0;
}

fn roundTaaHistory(color : vec3<f32>, noise : f32) -> vec3<f32> {
  let magnitude = min(abs(color), vec3<f32>(65504.0));
  let exponent = (bitcast<vec3<u32>>(magnitude) >> vec3<u32>(23u)) & vec3<u32>(255u);
  // Normal spacing is 2^(exponent - 127 - 10); subnormals use 2^-24.
  let step = bitcast<vec3<f32>>((max(exponent, vec3<u32>(113u)) - vec3<u32>(10u)) << vec3<u32>(23u));
  let scaled = magnitude / step;
  let integral = floor(scaled);
  let rounded = (integral + select(vec3<f32>(0.0), vec3<f32>(1.0), vec3<f32>(noise) < scaled - integral)) * step;
  return select(rounded, -rounded, color < vec3<f32>(0.0));
}

struct TaaCurrentTemporal {
  temporal : vec4<f32>,
  depthEdge : bool,
};

fn loadCurrentTemporal(pixel : vec2<i32>) -> vec4<f32> {
  // The Renderer binds output geometry or current internal geometry here once.
  return textureLoad(currentOutputTemporal, pixel, 0);
}

fn closestCurrentTemporal(pixel : vec2<i32>, dimensions : vec2<i32>) -> TaaCurrentTemporal {
  let clamped = clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1));
  var closest = loadCurrentTemporal(clamped);
  var farthestDepth = closest.z;
  var hasBackground = closest.z < 0.0;
  // One input texel of reconstruction support spans up to three output
  // pixels after the Standard extent's alignment (authored scale >= 0.5).
  let ratio = vec2<f32>(dimensions) / vec2<f32>(textureDimensions(currentColor));
  let radius = select(1, min(3, i32(ceil(max(ratio.x, ratio.y)))), params.hasOutputTemporal != 0u);
  // Jitter changes coverage at silhouettes and subpixel gaps. Select the
  // nearest valid surface in the reconstruction footprint, carrying its
  // motion and reactive flag together. The negative clear depth is absent
  // geometry, not a surface closer than every real sample.
  for (var y = -radius; y <= radius; y++) {
    for (var x = -radius; x <= radius; x++) {
      let samplePixel = clamp(pixel + vec2<i32>(x, y), vec2<i32>(0), dimensions - vec2<i32>(1));
      let candidate = loadCurrentTemporal(samplePixel);
      hasBackground = hasBackground || candidate.z < 0.0;
      farthestDepth = max(farthestDepth, candidate.z);
      if (candidate.z >= 0.0 && (closest.z < 0.0 || candidate.z < closest.z)) {
        closest = candidate;
      }
    }
  }
  // Three.js TRAA exempts current depth edges from the disocclusion test.
  // Use the existing logarithmic-depth tolerance, not a perspective threshold.
  return TaaCurrentTemporal(closest, closest.z >= 0.0 &&
    (hasBackground || farthestDepth - closest.z > 0.0025 + closest.z * 0.01));
}

struct TaaBounds {
  minimum : vec3<f32>,
  maximum : vec3<f32>,
};

fn taaBoundsSample(pixel : vec2<i32>, dimensions : vec2<i32>) -> vec3<f32> {
  return rgbToYCoCg(textureLoad(currentColor, clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1)), 0).rgb);
}

fn taaBoundsRow(pixel : vec2<i32>, dimensions : vec2<i32>, wide : bool) -> TaaBounds {
  let a = taaBoundsSample(pixel + vec2<i32>(-1, 0), dimensions);
  let b = taaBoundsSample(pixel, dimensions);
  let c = taaBoundsSample(pixel + vec2<i32>(1, 0), dimensions);
  var bounds = TaaBounds(min(min(a, b), c), max(max(a, b), c));
  if (wide) {
    let left = taaBoundsSample(pixel + vec2<i32>(-2, 0), dimensions);
    let right = taaBoundsSample(pixel + vec2<i32>(2, 0), dimensions);
    bounds.minimum = min(bounds.minimum, min(left, right));
    bounds.maximum = max(bounds.maximum, max(left, right));
  }
  return bounds;
}

fn taaNeighborhood(uv : vec2<f32>, current : vec3<f32>, settled : bool) -> TaaBounds {
  let dimensions = vec2<i32>(textureDimensions(currentColor));
  let pixel = vec2<i32>(uv * vec2<f32>(dimensions));
  let center = rgbToYCoCg(current);
  let top = taaBoundsRow(pixel + vec2<i32>(0, -1), dimensions, settled);
  let bottom = taaBoundsRow(pixel + vec2<i32>(0, 1), dimensions, settled);
  var bounds = TaaBounds(
    min(min(top.minimum, bottom.minimum), center),
    max(max(top.maximum, bottom.maximum), center),
  );
  // Keep the moving eight-neighbor footprint and the settled symmetric 5x5
  // support. Reduce directly in YCoCg instead of materializing 25 RGB values
  // and then dynamically indexing them in a second loop.
  if (settled) {
    let first = taaBoundsRow(pixel + vec2<i32>(0, -2), dimensions, true);
    let last = taaBoundsRow(pixel + vec2<i32>(0, 2), dimensions, true);
    let middle = taaBoundsRow(pixel, dimensions, true);
    bounds.minimum = min(bounds.minimum, min(min(first.minimum, last.minimum), middle.minimum));
    bounds.maximum = max(bounds.maximum, max(max(first.maximum, last.maximum), middle.maximum));
  } else {
    let left = taaBoundsSample(pixel + vec2<i32>(-1, 0), dimensions);
    let right = taaBoundsSample(pixel + vec2<i32>(1, 0), dimensions);
    bounds.minimum = min(bounds.minimum, min(left, right));
    bounds.maximum = max(bounds.maximum, max(left, right));
  }
  return bounds;
}

// ---------------------------------------------------------------------------
// Flickering temporal analysis, ported from Unreal Engine 5 TSR
// (Shaders/Private/TemporalSuperResolution/TSRShadingAnalysis.ush
// ComputeMoireError, lines 213-491, and the StableFilteredBox in
// MeasureRejection, lines 570-616). It runs on one luma channel in UE's
// Shading Measurement Color Space (SMCS(L) = (L / (L + 0.17))^2, TSRColorSpace.ush)
// and watches whether the history gradient flips sign over time. A pixel that
// keeps flipping is a sub-pixel flicker (sun glints on a rough wet surface):
// the clip box is then widened by the measured error so history may ghost
// inside it instead of following every jitter phase.
const FLICKER_MIN_BLEND : f32 = 0.05;
const FLICKER_ENCODING_ERROR : f32 = 0.007874016; // 1 / 127
const FLICKER_MAX_COUNT : f32 = 20.0;
const FLICKER_QUANT_ERROR : f32 = 0.00048828125; // 0.5 / 1024 (10-bit backbuffer)
const FLICKER_FILTER_WEIGHT : f32 = 0.25; // 1 / (1 + 4 * 0.5 + 4 * 0.25)
const FLICKER_LUMA_TO_CHANNEL : f32 = 3.0; // kMoireLumaToChannel
const FLICKER_PERCEPTION_ADD : f32 = 0.17; // kGCSPreceptionAdd

fn flickerChannelToSmcs(linear : f32) -> f32 {
  let g = max(linear, 0.0) / (max(linear, 0.0) + FLICKER_PERCEPTION_ADD);
  return g * g;
}

fn flickerSmcsToLinear(smcs : f32) -> f32 {
  let g = clamp(sqrt(max(smcs, 0.0)), 0.0, 0.995);
  return FLICKER_PERCEPTION_ADD * g / (1.0 - g);
}

// kMoireSMCSWeights = 1/3 per channel.
fn flickerSmcsLuma(rgb : vec3<f32>) -> f32 {
  let linear = max(rgb, vec3<f32>(0.0));
  let g = linear / (linear + vec3<f32>(FLICKER_PERCEPTION_ADD));
  let s = g * g;
  return (s.x + s.y + s.z) / 3.0;
}

// A fresh history: luma of the current sample, no gradient, no variation.
fn taaFlickerReset(current : vec3<f32>) -> vec4<f32> {
  return vec4<f32>(sqrt(flickerSmcsLuma(current)), 127.0 / 255.0, 0.0, 0.0);
}

struct TaaFlicker {
  history : vec4<f32>,
  error : f32,
};

fn taaFlickerAnalysis(
  sourcePixel : vec2<i32>,
  dimensions : vec2<i32>,
  current : vec3<f32>,
  previous : vec4<f32>,
  isStatic : f32,
  preExpCorr : f32,
) -> TaaFlicker {
  let inputLuma = flickerSmcsLuma(current);
  var lumaMin = inputLuma;
  var lumaMax = inputLuma;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let tap = clamp(sourcePixel + vec2<i32>(x, y), vec2<i32>(0), dimensions - vec2<i32>(1));
      let luma = flickerSmcsLuma(textureLoad(currentColor, tap, 0).rgb);
      lumaMin = min(lumaMin, luma);
      lumaMax = max(lumaMax, luma);
    }
  }
  // Unpack history (GCS luma, gradient, total variation, count) and rescale
  // GCS luma into the current PreExposure domain (UE TSRColorSpace.ush PreExposureCorrectGCS).
  let gOld = clamp(max(previous.r, 0.0), 0.0, 1.0);
  let gScaled = gOld * preExpCorr;
  let gCorr = clamp(gScaled / max(gScaled + (1.0 - gOld), 1e-6), 0.0, 1.0);
  let prevLuma = gCorr * gCorr;
  let prevGradient = previous.g * (255.0 / 127.0) - 1.0;
  let prevVariation = previous.b * (1.0 - FLICKER_MIN_BLEND) * isStatic;
  let prevCount = previous.a * FLICKER_MAX_COUNT * (1.0 - FLICKER_MIN_BLEND) * isStatic;

  // Same heuristic as the colour clip below, on one channel: how far would the
  // history have been clamped, and what blend would the resolve have used?
  let boxSize = lumaMax - lumaMin;
  let clampError = max(FLICKER_QUANT_ERROR, boxSize * FLICKER_FILTER_WEIGHT * 0.25) + FLICKER_QUANT_ERROR;
  let clampedPrev = clamp(prevLuma, lumaMin - clampError, lumaMax + clampError);
  let weightedBox = boxSize * FLICKER_FILTER_WEIGHT + FLICKER_QUANT_ERROR * 2.0 * FLICKER_FILTER_WEIGHT;
  let delta = max(abs(inputLuma - prevLuma), weightedBox);
  let rejection = saturate(1.0 - abs(clampedPrev - prevLuma) / delta);
  let finalPrev = mix(clamp(prevLuma, lumaMin, lumaMax), prevLuma, rejection);
  let finalBlend = max(1.0 - rejection, FLICKER_MIN_BLEND);
  let finalHistory = inputLuma * finalBlend - finalPrev * (finalBlend - 1.0);
  let ghostingHistory = inputLuma * FLICKER_MIN_BLEND - prevLuma * (FLICKER_MIN_BLEND - 1.0);
  let gradient = finalHistory - ghostingHistory;

  // A gradient that reverses sign beyond the 8-bit encoding error is a flicker.
  let sameSign = gradient * prevGradient > 0.0;
  let withinError = abs(gradient) < FLICKER_ENCODING_ERROR || abs(prevGradient) < FLICKER_ENCODING_ERROR;
  let isFlicker = select(1.0, 0.0, sameSign || withinError);
  let variation = min(abs(prevGradient), abs(gradient)) * isFlicker;
  let newGradient = prevGradient * (FLICKER_MIN_BLEND - 1.0) * (isFlicker - 1.0) + gradient;
  var totalVariation = prevVariation + variation;
  let count = prevCount + isFlicker;
  // Quantise the count to history bit depth so variation cannot drift.
  let quantizedCount = floor(count * (255.0 / FLICKER_MAX_COUNT)) * (FLICKER_MAX_COUNT / 255.0);
  totalVariation = totalVariation * quantizedCount / max(count, 1e-6);

  let countFadeIn = saturate(count * params.flickerInvThreshold - 0.5);
  let error = (abs(totalVariation / max(count, 1e-6)) + count * FLICKER_ENCODING_ERROR) * countFadeIn;
  return TaaFlicker(
    vec4<f32>(
      sqrt(max(finalHistory, 0.0)),
      saturate(newGradient * (127.0 / 255.0) + 127.0 / 255.0),
      saturate(totalVariation),
      quantizedCount / FLICKER_MAX_COUNT,
    ),
    // Moving pixels create little moire with jitter: keep them responsive.
    saturate(error * isStatic),
  );
}

// StableFilteredBox of MeasureRejection: let history ghost inside a luma
// window of 3x the error (kMoireLumaToChannel) instead of clamping to the
// 3x3 neighbourhood. Chroma is untouched.
fn taaStabilizeBounds(bounds : TaaBounds, error : f32) -> TaaBounds {
  if (error <= 0.0) { return bounds; }
  let size = FLICKER_LUMA_TO_CHANNEL * error;
  let boxMin = flickerChannelToSmcs(bounds.minimum.x);
  let boxMax = flickerChannelToSmcs(bounds.maximum.x);
  var stable = bounds;
  let stableMin = min(boxMin, boxMax - size);
  let stableMax = max(boxMax, boxMin + size);
  if (stableMin < boxMin) { stable.minimum.x = flickerSmcsToLinear(stableMin); }
  if (stableMax > boxMax) { stable.maximum.x = flickerSmcsToLinear(stableMax); }
  return stable;
}

// IsMovingMask of TSRDilateVelocity.usf (333-365), from screen velocity:
// the parallax term saturates at MaxParallaxVelocity, the world term at two
// pixels of displacement; any reactive pixel counts as animated.
fn taaFlickerIsStatic(velocityPixels : f32, reactive : f32) -> f32 {
  var moving = max(
    saturate(velocityPixels * 0.5 - 1.0),
    saturate(velocityPixels * params.flickerInvMaxParallax - 0.5),
  );
  if (reactive > 0.0) { moving = 1.0; }
  return 1.0 - moving;
}

fn clipTaaHistory(neighbors : TaaBounds, history : vec3<f32>) -> vec3<f32> {
  let clipMin = neighbors.minimum;
  let clipMax = neighbors.maximum;
  return yCoCgToRgb(clamp(rgbToYCoCg(history), clipMin, clipMax));
}

struct TaaClipDecision {
  history : vec3<f32>,
  state : f32,
};

fn resolveTaaClipping(clipped : vec3<f32>, history : vec3<f32>, previous : f32, age : f32) -> TaaClipDecision {
  // Codes 0..128 are accepted stationary age. The remaining 42 codes store
  // 1..7 consecutive misses in one of six signed RGB directions. Reversing
  // direction or finding support breaks the streak, so one dark jitter phase
  // cannot erase the accumulated coverage of a thin bright surface. Eight
  // persistent misses restore clipping even without motion. Color clipping
  // must not invalidate the accepted geometric reconstruction footprint.
  if (age < TAA_HISTORY_SETTLE_FRAMES) {
    // Release phase-local clipping while accumulation is still responsive.
    // Waiting until the 0.99 history weight has engaged locks in the earlier
    // clipped mean and makes a static image drift for hundreds more frames.
    return TaaClipDecision(mix(clipped, history, smoothstep(TAA_STABILITY_FRAMES, 64.0, age)), age / 255.0);
  }
  let delta = clipped - history;
  let magnitude = abs(delta);
  var axis = 0u;
  if (magnitude.y > magnitude.x) { axis = 1u; }
  if (magnitude.z > magnitude[axis]) { axis = 2u; }
  let scale = max(1.0, max(abs(history.x), max(abs(history.y), abs(history.z))));
  if (magnitude[axis] <= scale * 0.00001) {
    return TaaClipDecision(history, TAA_HISTORY_SETTLE_FRAMES / 255.0);
  }
  let direction = axis * 2u + select(0u, 1u, delta[axis] > 0.0);
  let code = u32(floor(saturate(previous) * 255.0 + 0.5));
  var streak = 1u;
  if (code >= 129u && code <= 170u) {
    let prior = code - 129u;
    if (prior / 7u == direction) { streak = prior % 7u + 2u; }
  }
  if (streak >= 8u) { return TaaClipDecision(clipped, TAA_HISTORY_SETTLE_FRAMES / 255.0); }
  return TaaClipDecision(history, f32(129u + direction * 7u + streak - 1u) / 255.0);
}

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex : u32) -> FullscreenOutput {
  return fullscreen_triangle(vertexIndex);
}

// Repeated bilinear reprojection broadens moving subpixel surfaces each frame.
// Catmull-Rom reconstructs the retained output lattice with nine bilinear taps;
// the current neighborhood still bounds accepted history below.
fn filterTaaHistory(center : vec2<f32>, size : vec2<f32>) -> vec4<f32> {
  let position = center - 0.5;
  let base = floor(position);
  let f = position - base;
  // At a texel center the Catmull-Rom weights are exactly (0, 1, 0, 0).
  // A normalized linear lookup can still mix in a bright neighbor when the
  // sampler converts back to texels. Preserve the exact tap on every backend.
  if (all(f == vec2<f32>(0.0))) {
    return textureLoad(historyColor, vec2<i32>(base), 0);
  }
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = -0.5 * f + f2 - 0.5 * f3;
  let w1 = vec2<f32>(1.0) - 2.5 * f2 + 1.5 * f3;
  let w2 = 0.5 * f + 2.0 * f2 - 1.5 * f3;
  let w3 = -0.5 * f2 + 0.5 * f3;
  let middle = w1 + w2;
  let positions = array<vec2<f32>, 3>(
    (base - 0.5) / size,
    (base + 0.5 + w2 / middle) / size,
    (base + 2.5) / size,
  );
  let weights = array<vec2<f32>, 3>(w0, middle, w3);
  var color = vec4<f32>(0.0);
  for (var y = 0u; y < 3u; y++) {
    for (var x = 0u; x < 3u; x++) {
      color += textureSampleLevel(historyColor, historySampler,
        vec2<f32>(positions[x].x, positions[y].y), 0.0) * weights[x].x * weights[y].y;
    }
  }
  return color;
}

fn sampleTaaHistory(center : vec2<f32>, size : vec2<f32>) -> vec4<f32> {
  let sampled = max(filterTaaHistory(center, size), vec4<f32>(0.0));
  let preExpCorr = select(1.0, params.prevPreExposureCorrection, params.prevPreExposureCorrection > 0.0);
  return vec4<f32>(min(sampled.rgb * preExpCorr, vec3<f32>(65504.0)), sampled.a);
}

fn fs_taa_resolve(in : FullscreenOutput) -> TaaResolveOutput {
  let dimensions = vec2<i32>(textureDimensions(currentColor, 0));
  // The history read and write targets share the output lattice, also for TAAU.
  // Start at the raster pixel center. A UV interpolation error of 1/32768 px
  // gives the Catmull-Rom side lobes visible weight next to an HDR emitter.
  let outputSize = vec2<f32>(textureDimensions(historyColor));
  let currentUv = in.position.xy / outputSize + params.currentJitterUv;
  // Integrate the actual jittered sample at every scale. Filtering current
  // again before history accumulation adds a second tent footprint, blurring
  // textured detail and broadening thin HDR surfaces.
  let sourcePixel = clamp(vec2<i32>(currentUv * vec2<f32>(dimensions)), vec2<i32>(0), dimensions - vec2<i32>(1));
  let current = textureLoad(currentColor, sourcePixel, 0);
  // Reduced radiance can miss a whole thin surface in one jitter phase.
  // Its output-domain geometry producer retains current velocity, validity
  // and depth instead of substituting a binary coverage sample for identity.
  let temporalDimensions = vec2<i32>(textureDimensions(currentOutputTemporal));
  let pixel = vec2<i32>(currentUv * vec2<f32>(temporalDimensions));
  let currentSample = closestCurrentTemporal(pixel, temporalDimensions);
  let sceneTemporal = currentSample.temporal;
  let temporal = vec4<f32>(sceneTemporal.xyz,
    max(sceneTemporal.w, sampleSecondaryReactivity(currentUv)));
  let historyCenter = in.position.xy - temporal.xy * outputSize;
  let historyUv = historyCenter / outputSize;
  let historyInBounds = all(historyUv >= vec2<f32>(0.0)) && all(historyUv <= vec2<f32>(1.0));
  let previousTemporal = textureSampleLevel(historyTemporal, temporalSampler, historyUv, 0.0);
  let depthDelta = abs(previousTemporal.z - temporal.z);
  let depthThreshold = 0.0025 + temporal.z * 0.01;
  let rejected =
    params.historyValid == 0u ||
    !historyInBounds ||
    temporal.z < 0.0 ||
    ((previousTemporal.z < 0.0 || depthDelta > depthThreshold) && !currentSample.depthEdge);
  // Rejected history contributes neither color nor stability. Avoid its
  // neighborhood and clipping work, especially over empty reduced-scale views.
  if (rejected) {
    return TaaResolveOutput(
      vec4<f32>(roundTaaHistory(current.rgb, taaRoundingNoise(vec2<u32>(in.position.xy), params.temporalFrameIndex)), current.a),
      temporal,
      0.0,
      taaFlickerReset(current.rgb),
    );
  }
  let history = sampleTaaHistory(historyCenter, outputSize);
  let historyDimensions = vec2<i32>(textureDimensions(historyStability));
  let historyPixel = clamp(vec2<i32>(historyUv * vec2<f32>(historyDimensions)), vec2<i32>(0), historyDimensions - vec2<i32>(1));
  let priorStability = textureLoad(historyStability, historyPixel, 0).r;
  let stableAge = taaStableAge(priorStability, !rejected, temporal, previousTemporal.xy);
  var flickerHistory = taaFlickerReset(current.rgb);
  var flickerError = 0.0;
  if (params.flickerEnabled != 0u) {
    let isStatic = taaFlickerIsStatic(length(temporal.xy * vec2<f32>(dimensions)), temporal.w);
    let preExpCorr = select(1.0, params.prevPreExposureCorrection, params.prevPreExposureCorrection > 0.0);
    let analysis = taaFlickerAnalysis(
      sourcePixel, dimensions, current.rgb,
      textureLoad(historyFlicker, historyPixel, 0), isStatic, preExpCorr);
    flickerHistory = analysis.history;
    flickerError = analysis.error;
  }
  let bounds = taaStabilizeBounds(
    taaNeighborhood(currentUv, current.rgb, stableAge >= TAA_STABILITY_FRAMES), flickerError);
  let clipped = clipTaaHistory(bounds, history.rgb);
  let clipping = resolveTaaClipping(clipped, history.rgb, priorStability, stableAge);
  let clippedHistoryRgb = clipping.history;
  let reactiveFactor = 1.0 - saturate(temporal.w);
  let upscale = params.hasOutputTemporal != 0u;
  let movingWeight = 1.0 - taaMotionCurrentWeight(temporal.xy, vec2<f32>(dimensions), upscale);
  // Motion ending is not the same as settled radiance. Keep fast recovery
  // for 64 stationary frames before reducing the residual jitter response.
  // Any rejection, receiver motion, or secondary reactivity resets this age.
  let steadyWeight = mix(select(0.95, 0.975, upscale), 0.99, smoothstep(64.0, TAA_HISTORY_SETTLE_FRAMES, stableAge));
  var progressiveWeight = taaAccumulationWeight(params.temporalFrameIndex, steadyWeight);
  if (length(temporal.xy) < 1e-5 && temporal.w == 0.0 && stableAge < TAA_STABILITY_FRAMES) {
    // A late stop has an old global frame index but a fresh local lattice.
    // Retain one accepted prior sample at the first stop, then rebuild its
    // first jitter cycle from local stationary samples rather
    // than retaining 95% of the previously moving reconstruction each frame.
    progressiveWeight = min(progressiveWeight, taaAccumulationWeight(u32(max(stableAge, 1.0)), steadyWeight));
  }
  // Depth is a disocclusion gate, not a continuous history fade. A sloped
  // static surface changes sampled depth under jitter without changing its
  // identity; attenuating accepted history makes those edges oscillate.
  let motionWeight = select(1.0, movingWeight, length(temporal.xy) > 1e-7);
  let historyWeight = min(progressiveWeight, motionWeight) * reactiveFactor;
  let resolved = select(blendTaaHistory(current.rgb, clippedHistoryRgb, historyWeight), current.rgb, rejected);
  return TaaResolveOutput(
    vec4<f32>(roundTaaHistory(resolved, taaRoundingNoise(vec2<u32>(in.position.xy), params.temporalFrameIndex)), current.a),
    temporal,
    clipping.state,
    flickerHistory,
  );
}

@fragment
fn fs_main(in : FullscreenOutput) -> TaaResolveOutput {
  return fs_taa_resolve(in);
}

// Default temporal accumulation history sample quotas (target steady-state, rejected, and velocity-clamped).
const TEMPORAL_UPSCALER_HISTORY_SAMPLE_COUNT: f32 = 16.0;
const TEMPORAL_UPSCALER_REJECTED_SAMPLE_COUNT: f32 = 2.0;
const TEMPORAL_UPSCALER_VELOCITY_SAMPLE_COUNT: f32 = 4.0;

struct TemporalUpscalerParams {
  jitter: vec2<f32>,
  previousJitter: vec2<f32>,
  inputSize: vec2<f32>,
  previousInputSize: vec2<f32>,
  historyValid: u32,
  analysisValid: u32,
  frameIndex: u32,
  hasSecondary: u32,
  hasCoverage: u32,
  deltaSeconds: f32,
  outputSize: vec2<f32>,
  // Per-pixel world-space depth tolerance model: (perspective tanHalfFovX / width, orthographic halfWidth / width, orthographic far, 0).
  depthModel: vec4<f32>,
  // Temporal flicker-suppression and exposure-domain parameters: x = total-variation inverse threshold,
  // y = inverse max parallax velocity for moire dampening, z = current analysis/HDR-weight exposure,
  // w = previous guide/moire exposure.
  flicker: vec4<f32>,
  // Unjittered current-clip to previous-clip reprojection matrices (full and camera-rotation-only,
  // column-vector convention).
  clipToPrevClip: mat4x4<f32>,
  rotationalClipToPrevClip: mat4x4<f32>,
  // (P22, P32, P23, P33) of the projection: clip.z = P22 * viewZ + P32, clip.w = P23 * viewZ + P33.
  projectionZ: vec4<f32>,
  // Unjittered current-clip to snapshot-clip reprojection matrix for disocclusion history resurrection,
  // availability flag in resurrection.x, and bitcast f32 snapshot exposure in resurrection.y.
  clipToResurrectionClip: mat4x4<f32>,
  resurrection: vec4<u32>,
  // x = OneOverPreExposure (1 / P_N), y = PrevPreExposureCorrection (P_N / P_{N-1}),
  // z = ResurrectionPreExposureCorrection (P_N / P_R), w = 0.
  preExposure: vec4<f32>,
};

// Packed TemporalUpscaler feature and history-layout flags in TemporalUpscalerParams.resurrection.z:
// bit 0: previous dilated temporal history occupies the input sub-rectangle [0, previousInputSize)
// bit 1: local 2x2 velocity Jacobian & subpixel dilation boundary offset
// bit 2: compute thin-geometry ridge relaxation
// bit 3: pixel-animation clamping & 3x3 translucent rejection share
const TEMPORAL_UPSCALER_FLAG_INPUT_DILATED_PREV: u32 = 1u;
const TEMPORAL_UPSCALER_FLAG_REPROJECTION_FIELD: u32 = 2u;
const TEMPORAL_UPSCALER_FLAG_THIN_GEOMETRY: u32 = 4u;
const TEMPORAL_UPSCALER_FLAG_PIXEL_ANIMATION_CLAMP: u32 = 8u;

struct TemporalUpscalerFeatureFlags {
  inputDilatedPrev: bool,
  reprojectionField: bool,
  thinGeometry: bool,
  pixelAnimationClamp: bool,
};

fn temporalUpscalerDecodeFeatureFlags(mask: u32) -> TemporalUpscalerFeatureFlags {
  return TemporalUpscalerFeatureFlags(
    (mask & TEMPORAL_UPSCALER_FLAG_INPUT_DILATED_PREV) != 0u,
    (mask & TEMPORAL_UPSCALER_FLAG_REPROJECTION_FIELD) != 0u,
    (mask & TEMPORAL_UPSCALER_FLAG_THIN_GEOMETRY) != 0u,
    (mask & TEMPORAL_UPSCALER_FLAG_PIXEL_ANIMATION_CLAMP) != 0u,
  );
}

struct TemporalUpscalerHistoryUpdateQuota {
  historyRatio: f32,
  maxSampleCount: f32,
  sampleCount: f32,
  hysteresis: f32,
  velocityClampAmplitude: f32,
  invVelocityThreshold: f32,
  rejectionFactor: f32,
};

fn temporalUpscalerHasSecondaryInput(p: TemporalUpscalerParams) -> bool {
  return (p.hasSecondary & 1u) != 0u;
}

// Packed in p.hasSecondary bits [1..2] as (3 - quality) so zero-initialized buffers default to Epic (3).
fn temporalUpscalerDecodeUpdateQuality(p: TemporalUpscalerParams) -> u32 {
  return 3u - ((p.hasSecondary >> 1u) & 3u);
}

// Packed in p.hasSecondary bits [3..4]: 0 -> 8 iterations (default), 1 -> 0 (off), 2 -> 3 iterations.
// Low history update quality (0) disables rejection spatial anti-aliasing.
fn temporalUpscalerDecodeSpatialAaIterations(p: TemporalUpscalerParams) -> i32 {
  if (temporalUpscalerDecodeUpdateQuality(p) == 0u) {
    return 0;
  }
  let code = (p.hasSecondary >> 3u) & 3u;
  if (code == 1u) {
    return 0;
  }
  if (code == 2u) {
    return 3;
  }
  return 8;
}

fn temporalUpscalerDecodeMaxHistorySamples(p: TemporalUpscalerParams) -> f32 {
  let raw = (p.hasSecondary >> 8u) & 0xffu;
  return select(TEMPORAL_UPSCALER_HISTORY_SAMPLE_COUNT, clamp(f32(raw), 8.0, 32.0), raw > 0u);
}

fn temporalUpscalerInputResolutionFraction(p: TemporalUpscalerParams) -> f32 {
  let safeInW = max(p.inputSize.x, 1.0);
  let safeOutW = select(max(p.outputSize.x, 1.0), safeInW, p.outputSize.x <= 0.0);
  return safeInW / safeOutW;
}

fn temporalUpscalerComputeHistoryUpdateQuota(
  actualHistoryWidth: f32,
  outputWidth: f32,
  configuredMaxSamples: f32,
) -> TemporalUpscalerHistoryUpdateQuota {
  let safeHistW = max(actualHistoryWidth, 1.0);
  let safeOutW = select(max(outputWidth, 1.0), safeHistW, outputWidth <= 0.0);
  let r = safeHistW / safeOutW;
  let r2 = max(r * r, 1e-6);
  let maxSamples = clamp(configuredMaxSamples, 8.0, 32.0);
  let sampleCount = maxSamples / r2;
  let hysteresis = 1.0 / max(sampleCount, 1e-6);
  let velocityClampAmplitude = clamp(1.0 - TEMPORAL_UPSCALER_VELOCITY_SAMPLE_COUNT * hysteresis, 0.0, 1.0);
  let invVelocityThreshold = 1.0 / r;
  let rejectionFactor = 1.0 - (TEMPORAL_UPSCALER_REJECTED_SAMPLE_COUNT / r2) * hysteresis;
  return TemporalUpscalerHistoryUpdateQuota(
    r,
    maxSamples,
    sampleCount,
    hysteresis,
    velocityClampAmplitude,
    invVelocityThreshold,
    rejectionFactor,
  );
}

struct TemporalUpscalerPreviousTemporalLayout {
  inputDilatedPrev: bool,
  prevExtentF: vec2<f32>,
  velScaleF: vec2<f32>,
  prevJitter: vec2<f32>,
};

fn temporalUpscalerDecodePreviousTemporalLayout(
  p: TemporalUpscalerParams,
  prevTexSizeU: vec2<u32>,
) -> TemporalUpscalerPreviousTemporalLayout {
  let flags = temporalUpscalerDecodeFeatureFlags(p.resurrection.z);
  let prevTexSize = vec2<f32>(prevTexSizeU);
  let prevExtentF = select(
    prevTexSize,
    max(p.previousInputSize, vec2<f32>(1.0)),
    flags.inputDilatedPrev,
  );
  let velScaleF = select(prevTexSize, p.outputSize, flags.inputDilatedPrev);
  let prevJitter = select(vec2<f32>(0.0), p.previousJitter, flags.inputDilatedPrev);
  return TemporalUpscalerPreviousTemporalLayout(flags.inputDilatedPrev, prevExtentF, velScaleF, prevJitter);
}

// Reject decision bitmask stored in rgba8unorm alpha as bitMask / 255.0:
// bit 0 requests spatial anti-aliasing, bit 1 selects resurrected snapshot history.
fn temporalUpscalerDecisionSpatial(a: f32) -> bool { return (u32(round(a * 255.0)) & 1u) != 0u; }
fn temporalUpscalerDecisionResurrected(a: f32) -> bool { return (u32(round(a * 255.0)) & 2u) != 0u; }

// Exposure scalar for shading/guide/luma spaces (default 1 when uninitialized).
fn temporalUpscalerExposure(exposure: f32) -> f32 { return select(exposure, 1.0, exposure <= 0.0); }
// Convert pre-exposed SceneColor (L * P_N) into exposed radiance (L * E_N) via E_N * (1 / P_N).
fn temporalUpscalerSceneToExposed(exposure: f32, oneOverPreExposure: f32) -> f32 {
  return temporalUpscalerExposure(exposure) * temporalUpscalerExposure(oneOverPreExposure);
}

// Exposure-domain rescaling for rational-compressed guide color g = (c * E_old) / (c * E_old + k)
// into a new exposure E_new via ratio r = E_new / E_old: g' = (r * g) / (r * g + (1 - g)).
fn temporalUpscalerExposureRatio(current: f32, stored: f32) -> f32 {
  return temporalUpscalerExposure(current) / temporalUpscalerExposure(stored);
}
fn temporalUpscalerCorrectGcsExposure(g: vec3<f32>, ratio: f32) -> vec3<f32> {
  let safe = saturate(max(g, vec3<f32>(0.0)));
  let scaled = safe * ratio;
  return saturate(scaled / max(scaled + (vec3<f32>(1.0) - safe), vec3<f32>(1e-6)));
}
fn temporalUpscalerCorrectMoireExposure(moire: vec4<f32>, ratio: f32) -> vec4<f32> {
  let g = saturate(max(moire.x, 0.0));
  let scaled = g * ratio;
  let corrected = saturate(scaled / max(scaled + (1.0 - g), 1e-6));
  return vec4<f32>(corrected, moire.yzw);
}

// 4-bit spatial anti-aliasing subpixel offset encoding inside rgba8unorm: exact 0 stays 0/255,
// quantized offsets [-0.5, +0.5] in 1/14 steps map to integer codes [1..15] / 255.
fn temporalUpscalerAaEncode(offset: vec2<f32>) -> vec2<f32> {
  let q = clamp(round(offset * 14.0) + 8.0, vec2<f32>(1.0), vec2<f32>(15.0));
  return select(q * (1.0 / 255.0), vec2<f32>(0.0), offset == vec2<f32>(0.0));
}
fn temporalUpscalerAaDecode(encoded: vec2<f32>) -> vec2<f32> {
  let q = round(encoded * 255.0);
  return select((q - 8.0) * (0.5 / 7.0), vec2<f32>(0.0), q < vec2<f32>(0.5));
}

fn temporalUpscalerScreenToUv(ndc: vec2<f32>) -> vec2<f32> { return vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5); }
// Clip position of a pixel at a view depth, from TemporalUpscalerParams.projectionZ.
fn temporalUpscalerClipAtDepth(ndc: vec2<f32>, viewDepth: f32, projectionZ: vec4<f32>) -> vec4<f32> {
  let viewZ = -viewDepth;
  let w = projectionZ.z * viewZ + projectionZ.w;
  return vec4<f32>(ndc * w, projectionZ.x * viewZ + projectionZ.y, w);
}
// Reprojected clip-space screen position (xy) and clip w of the surface at uv in the snapshot
// frame used for disocclusion resurrection. A clip w <= 0 lies behind the snapshot camera.
fn temporalUpscalerResurrectionScreen(uv: vec2<f32>, viewDepth: f32, clipToResurrectionClip: mat4x4<f32>,
  projectionZ: vec4<f32>) -> vec3<f32> {
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = clipToResurrectionClip * temporalUpscalerClipAtDepth(ndc, viewDepth, projectionZ);
  return vec3<f32>(clip.xy / clip.w, clip.w);
}

fn temporalUpscalerLuma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// Bounded analysis encoding; radiance history itself stays linear HDR.
fn temporalUpscalerGuide(c: vec3<f32>) -> vec3<f32> {
  let safe = clamp(c, vec3<f32>(0.0), vec3<f32>(65504.0));
  // Sixteen stops cover finite positive FP16 radiance without the high-end
  // saturation of c/(1+c), which hides persistent HDR shading changes.
  return log2(vec3<f32>(1.0) + safe) / 16.0;
}

// Perceptually compressed guide color space (GCS: c / (c + 0.17)) and Karis 2014 HDR tone weighting
// (Karis 2014, "High-Quality Temporal Supersampling", SIGGRAPH Advances in Real-Time Rendering).
const TEMPORAL_UPSCALER_GCS_SCALE: f32 = 0.17;
const TEMPORAL_UPSCALER_MAX_HALF: f32 = 65504.0;
// Inverse-luma Karis HDR weight `1 / (luma4 * exposure + 4)` to suppress subpixel firefly dominance
// during spatial filtering and temporal accumulation. Callers pass params.flicker.z explicitly.
fn temporalUpscalerHdrWeightY(luma: f32, exposure: f32) -> f32 {
  return max(0.0001, 1.0/(luma*exposure + 4.0));
}
fn temporalUpscalerLuma4(c: vec3<f32>) -> f32 { return 2.0*c.g + c.r + c.b; }
fn temporalUpscalerHdrWeight4(c: vec3<f32>, exposure: f32) -> f32 { return temporalUpscalerHdrWeightY(temporalUpscalerLuma4(c), exposure); }
fn temporalUpscalerLinearToGcs(c: vec3<f32>) -> vec3<f32> {
  let finite = select(vec3<f32>(0.0), c, c == c);
  let safe = clamp(finite, vec3<f32>(0.0), vec3<f32>(TEMPORAL_UPSCALER_MAX_HALF));
  return safe / (safe + vec3<f32>(TEMPORAL_UPSCALER_GCS_SCALE));
}
fn temporalUpscalerGcsToLinear(g: vec3<f32>) -> vec3<f32> {
  return g * min(vec3<f32>(TEMPORAL_UPSCALER_GCS_SCALE) / max(vec3<f32>(1.0) - g, vec3<f32>(1e-6)), vec3<f32>(TEMPORAL_UPSCALER_MAX_HALF));
}
// Reversible Reinhard tone operator `c / (c + 1)` for bounded perceptual history accumulation.
fn temporalUpscalerAddPerceptionAdd(c: vec3<f32>) -> vec3<f32> { return c / (c + vec3<f32>(1.0)); }
fn temporalUpscalerRemovePerceptionAdd(c: vec3<f32>) -> vec3<f32> {
  return c * min(vec3<f32>(1.0) / max(vec3<f32>(1.0) - c, vec3<f32>(1e-6)), vec3<f32>(TEMPORAL_UPSCALER_MAX_HALF));
}
// fastClamp tolerates an inverted range: the upper bound wins.
fn temporalUpscalerFastClamp(x: vec3<f32>, low: vec3<f32>, high: vec3<f32>) -> vec3<f32> {
  return min(max(x, low), high);
}

// RMS luma in guide color space for temporal flicker/moire variance measurement.
fn temporalUpscalerFlickerLuma(c: vec3<f32>) -> f32 {
  let g = temporalUpscalerLinearToGcs(c);
  return sqrt(dot(g * g, vec3<f32>(1.0 / 3.0)));
}

fn temporalUpscalerGuideToLinear(g: vec3<f32>) -> vec3<f32> {
  return exp2(g * 16.0) - vec3<f32>(1.0);
}

fn temporalUpscalerInside(uv: vec2<f32>) -> bool {
  return all(uv >= vec2<f32>(0.0)) && all(uv < vec2<f32>(1.0));
}

fn temporalUpscalerPixel(uv: vec2<f32>, size: vec2<u32>) -> vec2<i32> {
  return clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), vec2<i32>(size) - 1);
}

fn temporalUpscalerPrevInputPixel(uv: vec2<f32>, prevInputSize: vec2<f32>, texSize: vec2<u32>) -> vec2<i32> {
  let maxValid = min(
    max(vec2<i32>(prevInputSize) - vec2<i32>(1), vec2<i32>(0)),
    max(vec2<i32>(texSize) - vec2<i32>(1), vec2<i32>(0)),
  );
  return clamp(vec2<i32>(uv * vec2<f32>(texSize)), vec2<i32>(0), maxValid);
}

// Depth-continuity parallax disocclusion test over the 2x2 bilinear previous-frame taps:
// each tap scores saturate(2 - |historyDepth - depth| / epsilon), where epsilon spans 6 pixel radii
// plus the current pixel depth error (with a 0.5% / 5 mm floor). Scores below 0.5 signal disocclusion.
// Missing depth velocity keeps previous depth compared directly against current depth; hole filling
// runs in temporalUpscalerReproject. `depthModel` is TemporalUpscalerParams.depthModel.
fn temporalUpscalerParallaxTap(sample: SceneTemporalV1, depth: f32, depthErrorAbs: f32, depthModel: vec4<f32>,
  sizeF: vec2<f32>, motionUv: vec2<f32>, allowVelocityMatch: bool) -> f32 {
  if (!sample.validDepth || !sample.motionValid) { return 0.0; }
  let historyRadius = depthModel.x * sample.viewDepth + depthModel.y;
  let epsilon = max(historyRadius * 6.0 + depthErrorAbs, max(0.005, depth * 0.005));
  let depthRejection = saturate(2.0 - abs(sample.viewDepth - depth) / epsilon);
  let velDiff = length((sample.motionUv - motionUv) * sizeF);
  let minParallaxMask = select(0.0, saturate(1.0 - velDiff * 4.0), allowVelocityMatch);
  return max(depthRejection, minParallaxMask);
}

fn temporalUpscalerParallaxMask(previous: texture_2d<f32>, previousUv: vec2<f32>, depth: f32,
  depthModel: vec4<f32>, motionUv: vec2<f32>, allowVelocityMatch: bool,
  prevJitter: vec2<f32>, prevExtentF: vec2<f32>, velScaleF: vec2<f32>) -> f32 {
  let maxP = vec2<i32>(prevExtentF) - vec2<i32>(1);
  let position = (previousUv + prevJitter) * prevExtentF - vec2<f32>(0.5);
  let base = vec2<i32>(floor(position));
  let fraction = position - vec2<f32>(base);
  let ortho = depthModel.z > 0.0;
  let radius = depthModel.x * depth + depthModel.y;
  let depthErrorAbs = abs(select(depth - 1.0 / (2.0 / depth - 1.0 / (depth + radius * 2.0)), radius * 2.0, ortho));
  let fx0 = 1.0 - fraction.x;
  let fy0 = 1.0 - fraction.y;
  let s00 = unpackSceneTemporalV1(textureLoad(previous, clamp(base, vec2<i32>(0), maxP), 0));
  let s10 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxP), 0));
  let s01 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxP), 0));
  let s11 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxP), 0));
  return
    (fx0 * fy0) * temporalUpscalerParallaxTap(s00, depth, depthErrorAbs, depthModel, velScaleF, motionUv, allowVelocityMatch) +
    (fraction.x * fy0) * temporalUpscalerParallaxTap(s10, depth, depthErrorAbs, depthModel, velScaleF, motionUv, allowVelocityMatch) +
    (fx0 * fraction.y) * temporalUpscalerParallaxTap(s01, depth, depthErrorAbs, depthModel, velScaleF, motionUv, allowVelocityMatch) +
    (fraction.x * fraction.y) * temporalUpscalerParallaxTap(s11, depth, depthErrorAbs, depthModel, velScaleF, motionUv, allowVelocityMatch);
}

struct TemporalUpscalerGeometry {
  packed: vec4<f32>,
  depthEdge: bool,
};

fn temporalUpscalerHasProjectionZ(projectionZ: vec4<f32>) -> bool {
  return abs(projectionZ.x) + abs(projectionZ.y) >= 1e-12;
}

fn temporalUpscalerConvertToDeviceZ(viewDepth: f32, depthModel: vec4<f32>, projectionZ: vec4<f32>) -> f32 {
  let safeDepth = max(viewDepth, 1e-6);
  if (temporalUpscalerHasProjectionZ(projectionZ)) {
    let viewZ = -safeDepth;
    let clipW = projectionZ.z * viewZ + projectionZ.w;
    if (abs(clipW) >= 1e-12) {
      return clamp((projectionZ.x * viewZ + projectionZ.y) / clipW, 0.0, 1.99);
    }
  }
  return select(
    1.0 / safeDepth,
    saturate(1.0 - safeDepth / max(depthModel.z, 1e-6)),
    depthModel.z > 0.0,
  );
}

fn temporalUpscalerConvertFromDeviceZ(deviceZ: f32, depthModel: vec4<f32>, projectionZ: vec4<f32>) -> f32 {
  if (temporalUpscalerHasProjectionZ(projectionZ)) {
    let denom = projectionZ.x - deviceZ * projectionZ.z;
    if (abs(denom) >= 1e-12) {
      return max((projectionZ.y - deviceZ * projectionZ.w) / denom, 1e-6);
    }
  }
  return select(
    1.0 / max(deviceZ, 1e-6),
    max(depthModel.z * (1.0 - deviceZ), 1e-6),
    depthModel.z > 0.0,
  );
}

fn temporalUpscalerPixelDeviceZErrorAtDeviceZ(
  deviceZ: f32,
  depthModel: vec4<f32>,
  projectionZ: vec4<f32>,
) -> f32 {
  if (deviceZ <= 0.0) { return 0.0; }
  let depth = temporalUpscalerConvertFromDeviceZ(deviceZ, depthModel, projectionZ);
  let radius = depthModel.x * depth + depthModel.y;
  let shiftedZ = temporalUpscalerConvertToDeviceZ(depth + radius * 2.0, depthModel, projectionZ);
  return abs(shiftedZ - deviceZ);
}

fn temporalUpscalerExpectedPrevDepth(uv: vec2<f32>, depth: f32, depthModel: vec4<f32>,
  clipToPrevClip: mat4x4<f32>, projectionZ: vec4<f32>) -> f32 {
  if (!temporalUpscalerHasProjectionZ(projectionZ)) { return depth; }
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = temporalUpscalerClipAtDepth(ndc, depth, projectionZ);
  let prevClip = clipToPrevClip * clip;
  if (abs(prevClip.w) < 1e-6 || abs(prevClip.w) >= 1e30) { return depth; }
  if (depthModel.z > 0.0 || abs(projectionZ.z) < 0.5) {
    let prevDeviceZ = clamp(prevClip.z / prevClip.w, 0.0, 1.99);
    return temporalUpscalerConvertFromDeviceZ(prevDeviceZ, depthModel, projectionZ);
  }
  return select(depth, prevClip.w, prevClip.w > 1e-4 && prevClip.w < 1e30);
}

fn temporalUpscalerEncodeDilateOffset(hasOffset: bool, key: i32) -> f32 {
  return select(0.0, f32(128 + clamp(key, 0, 10)) * (1.0 / 255.0), hasOffset);
}

fn temporalUpscalerDecodeDilateOffset(encodedG: f32) -> vec2<i32> {
  let raw = i32(round(encodedG * 255.0));
  if (raw < 128 || raw > 138) {
    return vec2<i32>(0, 0);
  }
  let key = raw - 128;
  let oy = key / 4;
  let ox = key - oy * 4;
  return vec2<i32>(ox - 1, oy - 1);
}

fn temporalUpscalerCommonTupleDepth(packed: vec4<f32>) -> f32 {
  return max(exp2(packed.z) - 1.0, 1e-6);
}

const TEMPORAL_UPSCALER_HOLE_FILL_BITS: u32 = 18u;
const TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_MASK: u32 = 8191u;
const TEMPORAL_UPSCALER_HOLE_FILL_ANGLE_MASK: u32 = 31u;
const TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_PRECISION: f32 = 32.0;
const TEMPORAL_UPSCALER_HOLE_FILL_PI: f32 = 3.14159265;

const TEMPORAL_UPSCALER_ENCODED_REPROJECTION_NO_BOUNDARY: u32 = 0x03ffc005u;
const TEMPORAL_UPSCALER_IDENTITY_ENCODED_JACOBIAN: u32 = 0x7f7f7f7fu;
const TEMPORAL_UPSCALER_RF_BOUNDARY_MASK: u32 = 0x03ffffffu;
const TEMPORAL_UPSCALER_RF_FLAG_OFFSCREEN: u32 = 0x04000000u;
const TEMPORAL_UPSCALER_RF_FLAG_DISOCCLUDED: u32 = 0x08000000u;
const TEMPORAL_UPSCALER_RF_FLAG_PIXEL_ANIM: u32 = 0x10000000u;
const TEMPORAL_UPSCALER_RF_FLAG_HOLE_FILLED: u32 = 0x20000000u;
const TEMPORAL_UPSCALER_RF_FLAG_RESURRECTED: u32 = 0x40000000u;
const TEMPORAL_UPSCALER_RF_FLAG_TRUSTED_JACOBIAN: u32 = 0x80000000u;

fn temporalUpscalerMaxEncodableHoleFillLength() -> f32 {
  return (8192.0 - 1.5) / TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_PRECISION;
}

fn temporalUpscalerAtomicInputExtent(p: TemporalUpscalerParams) -> vec2<u32> {
  let vp = max(vec2<u32>(p.inputSize), vec2<u32>(1u));
  let raw = bitcast<u32>(p.preExposure.w);
  if (raw == 0u) { return vp; }
  return max(vec2<u32>(raw & 0xffffu, raw >> 16u), vp);
}

fn temporalUpscalerPrevAtomicBufferIndex(pixelPos: vec2<u32>, slice: u32, inputExtent: vec2<u32>) -> u32 {
  let tiles = (inputExtent + vec2<u32>(7u)) / 8u;
  let tile = pixelPos / 8u;
  return ((slice * tiles.y + tile.y) * tiles.x + tile.x) * 64u +
    (pixelPos.y % 8u) * 8u + (pixelPos.x % 8u);
}

fn temporalUpscalerIsPrevAtomicBufferPixel(pixelPos: vec2<u32>, inputExtent: vec2<u32>) -> bool {
  return all(pixelPos < inputExtent);
}

fn temporalUpscalerPolarHoleFillingVelocity(pixelVelocity: vec2<f32>) -> vec2<f32> {
  let len = length(pixelVelocity);
  let angle = select(0.0, atan2(pixelVelocity.y, pixelVelocity.x), len > 1e-8);
  return vec2<f32>(angle, len);
}

fn temporalUpscalerEncodeHoleFillingVelocity(pixelVelocity: vec2<f32>) -> u32 {
  let polar = temporalUpscalerPolarHoleFillingVelocity(pixelVelocity);
  let encAngle = polar.x * (16.0 / TEMPORAL_UPSCALER_HOLE_FILL_PI) + 16.0;
  let iAngle = u32(i32(round(encAngle)) & 31);
  let iLen = clamp(u32(ceil(polar.y * TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_PRECISION)), 0u, TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_MASK);
  return iAngle * 8192u + iLen;
}

fn temporalUpscalerDecodeHoleFillingVelocityPolar(encoded: u32) -> vec2<f32> {
  let iLen = encoded & TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_MASK;
  let iAngle = (encoded >> 13u) & TEMPORAL_UPSCALER_HOLE_FILL_ANGLE_MASK;
  let len = f32(iLen) * (1.0 / TEMPORAL_UPSCALER_HOLE_FILL_LENGTH_PRECISION);
  let angle = f32(iAngle) * (2.0 * TEMPORAL_UPSCALER_HOLE_FILL_PI / 32.0) - TEMPORAL_UPSCALER_HOLE_FILL_PI;
  return vec2<f32>(angle, len);
}

fn temporalUpscalerCartesianHoleFillingVelocity(polar: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(cos(polar.x), sin(polar.x)) * polar.y;
}

fn temporalUpscalerEncodeDeviceZError(parallaxDepthError: f32, pixelZError: f32) -> u32 {
  let denom = max(64.0 * pixelZError, 1e-12);
  return u32(ceil(saturate(parallaxDepthError / denom) * 255.0));
}

fn temporalUpscalerDecodeDeviceZError(pixelZError: f32, encodedError: u32) -> f32 {
  return pixelZError * (f32(encodedError & 255u) * (64.0 / 255.0));
}

fn temporalUpscalerPackPrevZAndError(prevDeviceZ: f32, encodedError: u32) -> u32 {
  let qPrevZ = clamp(u32(round(clamp(prevDeviceZ, 0.0, 1.999) * 8388607.0)), 0u, 0xffffffu);
  return (encodedError & 0xffu) | (qPrevZ << 8u);
}

const TEMPORAL_UPSCALER_ZERO_ENCODED_JACOBIAN: u32 = 0x7f7f7f7fu;
const TEMPORAL_UPSCALER_MAX_10_BIT_FLOAT: f32 = 64512.0;

// IEEE-754 binary16 round-to-nearest-even via integer bit-rounding so Vulkan/NIR algebraic passes
// cannot elide pack2x16float/unpack2x16float round-trips into unquantized binary32 values.
fn temporalUpscalerHalf(v: f32) -> f32 {
  let bits = bitcast<u32>(v);
  let sign = bits & 0x80000000u;
  let absBits = bits & 0x7fffffffu;
  if (absBits >= 0x477ff000u) {
    return bitcast<f32>(sign | select(0x7f800000u, 0x7fc00000u, absBits > 0x7f800000u));
  }
  if (absBits >= 0x38800000u) {
    let odd = (absBits >> 13u) & 1u;
    let rounded = (absBits + 0x0fffu + odd) & 0xffffe000u;
    return bitcast<f32>(sign | rounded);
  }
  if (absBits < 0x33000000u) {
    return bitcast<f32>(sign);
  }
  let e = absBits >> 23u;
  let mant = (absBits & 0x007fffffu) | 0x00800000u;
  let shift = 126u - e;
  let halfBit = 1u << (shift - 1u);
  let odd = (mant >> shift) & 1u;
  let sub = (mant + (halfBit - 1u) + odd) >> shift;
  return bitcast<f32>(sign | bitcast<u32>(f32(sub) * (1.0 / 16777216.0)));
}

fn temporalUpscalerPackRfPrevAndCurrZ(prevDeviceZ: f32, currDeviceZ: f32, isOrtho: bool) -> u32 {
  let pair = vec2<f32>(max(prevDeviceZ, 0.0), max(currDeviceZ, 0.0));
  if (isOrtho) {
    return pack2x16unorm(clamp(pair, vec2<f32>(0.0), vec2<f32>(1.0)));
  }
  return pack2x16float(pair);
}

fn temporalUpscalerUnpackRfPrevDeviceZ(packed: u32, isOrtho: bool) -> f32 {
  if (isOrtho) {
    return unpack2x16unorm(packed).x;
  }
  return unpack2x16float(packed).x;
}

fn temporalUpscalerUnpackRfCurrDeviceZ(packed: u32, isOrtho: bool) -> f32 {
  if (isOrtho) {
    return unpack2x16unorm(packed).y;
  }
  return unpack2x16float(packed).y;
}

struct TemporalUpscalerTranslucencyInputConfig {
  hasSeparateTranslucency: bool,
  hasSeparateOpaqueScene: bool,
  hasTranslucencyPixelAnim: bool,
  hasNonSeparateTransparent: bool,
  validMin: vec2<i32>,
  validMax: vec2<i32>,
};

fn temporalUpscalerDecodeTranslucencyConfig(p: TemporalUpscalerParams) -> TemporalUpscalerTranslucencyInputConfig {
  let minBits = p.resurrection.z;
  let maxAndFlags = p.resurrection.w;
  let minX = i32((minBits >> 4u) & 0x3fffu);
  let minY = i32((minBits >> 18u) & 0x3fffu);
  let rawMaxX = i32((maxAndFlags >> 4u) & 0x3fffu);
  let rawMaxY = i32((maxAndFlags >> 18u) & 0x3fffu);
  let defMax = max(vec2<i32>(p.inputSize), vec2<i32>(1));
  return TemporalUpscalerTranslucencyInputConfig(
    (maxAndFlags & 1u) != 0u,
    (maxAndFlags & 2u) != 0u,
    (maxAndFlags & 4u) != 0u,
    (maxAndFlags & 8u) != 0u,
    vec2<i32>(minX, minY),
    vec2<i32>(select(defMax.x, rawMaxX, rawMaxX > 0), select(defMax.y, rawMaxY, rawMaxY > 0)),
  );
}

fn temporalUpscalerUnpackPrevDeviceZ(packedW: u32) -> f32 {
  return f32((packedW >> 8u) & 0xffffffu) * (1.0 / 8388607.0);
}

fn temporalUpscalerEncodeReprojectionOffset(offset: vec2<i32>) -> u32 {
  let o = clamp(offset, vec2<i32>(-1), vec2<i32>(1)) + vec2<i32>(1);
  return u32(o.x + o.y * 4);
}

fn temporalUpscalerEncodeReprojectionBoundary(offset: vec2<i32>, boundary: vec2<f32>) -> u32 {
  let encOff = temporalUpscalerEncodeReprojectionOffset(offset);
  let bits = clamp(
    vec2<i32>(round(boundary * 1023.0)) + vec2<i32>(1024),
    vec2<i32>(1),
    vec2<i32>(2047),
  );
  return encOff | (u32(bits.x) << 4u) | (u32(bits.y) << 15u);
}

fn temporalUpscalerDecodeReprojectionOffsetBits(encodedBoundary: u32) -> vec2<i32> {
  let m = encodedBoundary & TEMPORAL_UPSCALER_RF_BOUNDARY_MASK;
  return vec2<i32>(i32(m & 3u) - 1, i32((m >> 2u) & 3u) - 1);
}

fn temporalUpscalerDecodeReprojectionBoundaryVec(encodedBoundary: u32) -> vec2<f32> {
  let m = encodedBoundary & TEMPORAL_UPSCALER_RF_BOUNDARY_MASK;
  let bx = i32((m >> 4u) & 0x7ffu) - 1024;
  let by = i32((m >> 15u) & 0x7ffu) - 1024;
  return clamp(vec2<f32>(f32(bx), f32(by)) * (1.0 / 1023.0), vec2<f32>(-1.0), vec2<f32>(1.0));
}

fn temporalUpscalerIsHistoryPixelWithinOffsetBoundary(
  dInputKO: vec2<f32>,
  boundary: vec2<f32>,
  historyToInputFactor: f32,
) -> bool {
  let sbX = f32((bitcast<u32>(boundary.x) >> 31u) & 1u);
  let sbY = f32((bitcast<u32>(boundary.y) >> 31u) & 1u);
  let dInputKC = vec2<f32>(0.5 - sbX, 0.5 - sbY);
  let dInputOR = dInputKC * historyToInputFactor;
  let dInputBR = boundary - dInputKC + dInputKO + dInputOR;
  return dot(dInputBR, boundary) > 0.0;
}

struct TemporalUpscalerJacobian2x2 {
  col0: vec2<f32>,
  col1: vec2<f32>,
};

fn temporalUpscalerEncodeReprojectionJacobian(col0: vec2<f32>, col1: vec2<f32>) -> u32 {
  let c0 = clamp(col0, vec2<f32>(-2.0), vec2<f32>(2.0));
  let c1 = clamp(col1, vec2<f32>(-2.0), vec2<f32>(2.0));
  let s0 = sign(c0) * sqrt(abs(c0)) * sqrt(2.0);
  let s1 = sign(c1) * sqrt(abs(c1)) * sqrt(2.0);
  let mul = 127.0 / 2.0;
  let d0 = clamp(vec2<u32>(vec2<i32>(mul * s0 + 127.5)), vec2<u32>(0u), vec2<u32>(254u));
  let d1 = clamp(vec2<u32>(vec2<i32>(mul * s1 + 127.5)), vec2<u32>(0u), vec2<u32>(254u));
  return d0.x | (d0.y << 8u) | (d1.x << 16u) | (d1.y << 24u);
}

fn temporalUpscalerDecodeReprojectionJacobian(encoded: u32) -> TemporalUpscalerJacobian2x2 {
  let d0 = vec2<f32>(f32(encoded & 0xffu), f32((encoded >> 8u) & 0xffu));
  let d1 = vec2<f32>(f32((encoded >> 16u) & 0xffu), f32((encoded >> 24u) & 0xffu));
  let mul = 2.0 / 127.0;
  let r0 = d0 * mul - vec2<f32>(2.0);
  let r1 = d1 * mul - vec2<f32>(2.0);
  return TemporalUpscalerJacobian2x2(r0 * abs(r0) * 0.5, r1 * abs(r1) * 0.5);
}

fn temporalUpscalerComputeReprojectionUpscaleFactor(col0: vec2<f32>, col1: vec2<f32>) -> f32 {
  let vecE = vec2<f32>(1.0, 0.0) + col0;
  let vecS = vec2<f32>(0.0, 1.0) + col1;
  return sqrt(max(dot(vecE, vecE), 1.0) * max(dot(vecS, vecS), 1.0));
}

struct TemporalUpscalerReprojection {
  motionUv: vec2<f32>,
  matches: bool,
  usable: bool,
  clampBox: bool,
};

fn temporalUpscalerCloserOccluderTap(
  tap: SceneTemporalV1,
  tapMatch: f32,
  weight: f32,
  expectedDepth: f32,
  depthErrorAbs: f32,
) -> bool {
  return weight > 0.01 && tap.validDepth && tapMatch < 0.5 && tap.viewDepth + depthErrorAbs < expectedDepth;
}

fn temporalUpscalerReproject(a: SceneTemporalV1, previous: texture_2d<f32>, uv: vec2<f32>, motionUv: vec2<f32>,
  depthModel: vec4<f32>, clipToPrevClip: mat4x4<f32>, rotationalClipToPrevClip: mat4x4<f32>,
  projectionZ: vec4<f32>, edge: bool,
  prevJitter: vec2<f32>, prevExtentF: vec2<f32>, velScaleF: vec2<f32>) -> TemporalUpscalerReprojection {
  let expectedDepth = select(
    0.0,
    temporalUpscalerExpectedPrevDepth(uv, a.viewDepth, depthModel, clipToPrevClip, projectionZ),
    a.validDepth,
  );
  return temporalUpscalerReprojectWithExpectedDepth(
    a, previous, uv, motionUv, expectedDepth, depthModel, rotationalClipToPrevClip, projectionZ,
    edge, prevJitter, prevExtentF, velScaleF,
  );
}

// Fused unrolled 4-tap parallax match + closest-occluder extraction at an explicit expected previous depth.
fn temporalUpscalerReprojectWithExpectedDepth(
  a: SceneTemporalV1, previous: texture_2d<f32>, uv: vec2<f32>, motionUv: vec2<f32>,
  expectedDepth: f32, depthModel: vec4<f32>, rotationalClipToPrevClip: mat4x4<f32>,
  projectionZ: vec4<f32>, edge: bool,
  prevJitter: vec2<f32>, prevExtentF: vec2<f32>, velScaleF: vec2<f32>,
) -> TemporalUpscalerReprojection {
  let maxP = vec2<i32>(prevExtentF) - vec2<i32>(1);
  if (!a.validDepth) {
    let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    let farDepth = select(1e4, depthModel.z, depthModel.z > 0.0);
    let rotClip = rotationalClipToPrevClip * temporalUpscalerClipAtDepth(ndc, farDepth, projectionZ);
    let bgPrevUv = select(uv, temporalUpscalerScreenToUv(rotClip.xy / rotClip.w), abs(rotClip.w) >= 1e-6);
    let bgMotionUv = uv - bgPrevUv;
    if (!temporalUpscalerInside(bgPrevUv)) {
      return TemporalUpscalerReprojection(bgMotionUv, false, false, true);
    }
    let prevBg = unpackSceneTemporalV1(textureLoad(previous, temporalUpscalerPixel(bgPrevUv + prevJitter, vec2<u32>(prevExtentF)), 0));
    let bgSpeed = length(bgMotionUv * velScaleF);
    let prevStatic = !prevBg.validDepth ||
      (prevBg.motionValid && length(prevBg.motionUv * velScaleF) < 0.25 && bgSpeed < 0.25);
    return TemporalUpscalerReprojection(bgMotionUv, prevStatic, prevStatic, !prevStatic);
  }
  let previousUv = uv - motionUv;
  if (!temporalUpscalerInside(previousUv) || !a.motionValid) {
    return TemporalUpscalerReprojection(motionUv, false, false, true);
  }
  let speed = length(motionUv * velScaleF);
  let position = (previousUv + prevJitter) * prevExtentF - vec2<f32>(0.5);
  let base = vec2<i32>(floor(position));
  let fraction = position - vec2<f32>(base);
  let coarsePrev = any(velScaleF > prevExtentF * vec2<f32>(1.05));
  let nearX = select(0, 1, fraction.x >= 0.5);
  let nearY = select(0, 1, fraction.y >= 0.5);
  let farX = 1 - nearX;
  let farY = 1 - nearY;
  let wxNear = select(1.0 - fraction.x, fraction.x, nearX != 0);
  let wyNear = select(1.0 - fraction.y, fraction.y, nearY != 0);
  let wxFar = 1.0 - wxNear;
  let wyFar = 1.0 - wyNear;
  let w1 = wxNear * wyNear;
  let sNear = unpackSceneTemporalV1(textureLoad(previous, clamp(base + vec2<i32>(nearX, nearY), vec2<i32>(0), maxP), 0));
  if (!sNear.validDepth && edge && speed < 0.25) {
    return TemporalUpscalerReprojection(motionUv, true, true, false);
  }
  let ortho = depthModel.z > 0.0;
  let radius = depthModel.x * expectedDepth + depthModel.y;
  let depthErrorAbs = abs(select(expectedDepth - 1.0 / (2.0 / expectedDepth - 1.0 / (expectedDepth + radius * 2.0)), radius * 2.0, ortho));
  var mask = 0.0;
  var t1 = 0.0;
  if (sNear.validDepth) {
    t1 = temporalUpscalerParallaxTap(sNear, expectedDepth, depthErrorAbs, depthModel, velScaleF, motionUv, true);
    mask = w1 * t1;
    if (!coarsePrev && mask >= 0.5) { return TemporalUpscalerReprojection(motionUv, true, true, false); }
  }
  let pickYFirst = wxNear >= wyNear;
  let o2 = select(vec2<i32>(farX, nearY), vec2<i32>(nearX, farY), pickYFirst);
  let o3 = select(vec2<i32>(nearX, farY), vec2<i32>(farX, nearY), pickYFirst);
  let w2 = select(wxFar * wyNear, wxNear * wyFar, pickYFirst);
  let w3 = select(wxNear * wyFar, wxFar * wyNear, pickYFirst);
  let w4 = wxFar * wyFar;
  let s2 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + o2, vec2<i32>(0), maxP), 0));
  var t2 = 0.0;
  if (sNear.validDepth || coarsePrev) {
    t2 = temporalUpscalerParallaxTap(s2, expectedDepth, depthErrorAbs, depthModel, velScaleF, motionUv, true);
    mask += w2 * t2;
    if (!coarsePrev && sNear.validDepth && mask >= 0.5) { return TemporalUpscalerReprojection(motionUv, true, true, false); }
  }
  let s3 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + o3, vec2<i32>(0), maxP), 0));
  var t3 = 0.0;
  if (sNear.validDepth || coarsePrev) {
    t3 = temporalUpscalerParallaxTap(s3, expectedDepth, depthErrorAbs, depthModel, velScaleF, motionUv, true);
    mask += w3 * t3;
    if (!coarsePrev && sNear.validDepth && mask >= 0.5) { return TemporalUpscalerReprojection(motionUv, true, true, false); }
  }
  let s4 = unpackSceneTemporalV1(textureLoad(previous, clamp(base + vec2<i32>(farX, farY), vec2<i32>(0), maxP), 0));
  var t4 = 0.0;
  if (sNear.validDepth || coarsePrev) {
    t4 = temporalUpscalerParallaxTap(s4, expectedDepth, depthErrorAbs, depthModel, velScaleF, motionUv, true);
    mask += w4 * t4;
    if (mask >= 0.5) {
      let closerBorder = coarsePrev && (
        temporalUpscalerCloserOccluderTap(sNear, t1, w1, expectedDepth, depthErrorAbs) ||
        temporalUpscalerCloserOccluderTap(s2, t2, w2, expectedDepth, depthErrorAbs) ||
        temporalUpscalerCloserOccluderTap(s3, t3, w3, expectedDepth, depthErrorAbs) ||
        temporalUpscalerCloserOccluderTap(s4, t4, w4, expectedDepth, depthErrorAbs)
      );
      return TemporalUpscalerReprojection(motionUv, true, true, closerBorder);
    }
  }
  var found = vec3<f32>(0.0);
  var closest = expectedDepth;
  if (sNear.validDepth && sNear.motionValid && sNear.viewDepth < closest) { closest = sNear.viewDepth; found = vec3<f32>(sNear.motionUv, 1.0); }
  if (s2.validDepth && s2.motionValid && s2.viewDepth < closest) { closest = s2.viewDepth; found = vec3<f32>(s2.motionUv, 1.0); }
  if (s3.validDepth && s3.motionValid && s3.viewDepth < closest) { closest = s3.viewDepth; found = vec3<f32>(s3.motionUv, 1.0); }
  if (s4.validDepth && s4.motionValid && s4.viewDepth < closest) { closest = s4.viewDepth; found = vec3<f32>(s4.motionUv, 1.0); }
  let filledUv = uv - found.xy;
  if (found.z > 0.0 && temporalUpscalerInside(filledUv) &&
    temporalUpscalerParallaxMask(previous, filledUv, expectedDepth, depthModel, motionUv, false, prevJitter, prevExtentF, velScaleF) >= 0.5) {
    return TemporalUpscalerReprojection(found.xy, false, true, true);
  }
  return TemporalUpscalerReprojection(motionUv, false, false, true);
}

// Coverage holes at a jittered silhouette are not new surfaces. Borrow one
// complete nearest-depth tuple; never interpolate depth, motion or validity.
fn temporalUpscalerClosestTemporal(source: texture_2d<f32>, uv: vec2<f32>, radius: i32) -> TemporalUpscalerGeometry {
  return temporalUpscalerClosestTemporalAt(source, temporalUpscalerPixel(uv, textureDimensions(source)), radius);
}

fn temporalUpscalerClosestTemporalAt(source: texture_2d<f32>, center: vec2<i32>, radius: i32) -> TemporalUpscalerGeometry {
  let size = textureDimensions(source);
  var packed = textureLoad(source, center, 0);
  // Explicit material/motion invalidity is a hard veto, not a coverage hole.
  let centerTemporal = unpackSceneTemporalV1(packed);
  if (centerTemporal.validDepth && (!centerTemporal.motionValid || centerTemporal.reactive >= 1.0)) {
    return TemporalUpscalerGeometry(packed, false);
  }
  var background = packed.z < 0.0;
  var farthest = packed.z;
  for (var y = -radius; y <= radius; y++) {
    for (var x = -radius; x <= radius; x++) {
      let p = clamp(center + vec2<i32>(x,y), vec2<i32>(0), vec2<i32>(size)-1);
      let candidate = textureLoad(source, p, 0);
      let candTemporal = unpackSceneTemporalV1(candidate);
      background = background || candidate.z < 0.0;
      farthest = max(farthest,candidate.z);
      if (candTemporal.validDepth && candTemporal.motionValid &&
        (packed.z < 0.0 || candidate.z < packed.z)) {
        packed = candidate;
      }
    }
  }
  return TemporalUpscalerGeometry(packed, packed.z >= 0.0 && (background || farthest-packed.z > 0.0025+packed.z*0.01));
}

// Reconstruction math is shared; each lane owns only its neighborhood reads.
struct TsrReconstructionResult {
  @location(0) color: vec4<f32>,
  @location(1) temporal: vec4<f32>,
  @location(2) metadata: vec4<f32>,
};


// UE 5.8.1 5-tap optimized Catmull-Rom (Stubbe, TSRKernels.ush:355-395) with bilinear taps.
struct TsrCatmull5 {
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  w0: f32,
  w1: f32,
  w3: f32,
  w4: f32,
};

fn tsrCatmull5Coords(uv: vec2<f32>, size: vec2<f32>) -> TsrCatmull5 {
  let inverse = 1.0 / size;
  let coordinate = uv * size;
  let origin = floor(coordinate - 0.5) + 1.0;
  let f = coordinate - origin;
  let f2 = f * f;
  let t0 = (0.25 * f2 - 0.0625) * (1.125 - 0.5 * f2.yx);
  let w0 = t0 - 2.0 * f * t0;
  let w3 = t0 + 2.0 * f * t0;
  let centerUv = (origin - 0.5) * inverse;
  let tap = ((1.25 - f2) * f + 0.5) * inverse;
  let low = 0.5 * inverse;
  let high = vec2<f32>(1.0) - low;
  return TsrCatmull5(
    clamp(centerUv + vec2<f32>(-inverse.x, tap.y), low, high),
    clamp(centerUv + vec2<f32>(2.0 * inverse.x, tap.y), low, high),
    clamp(centerUv + tap, low, high),
    clamp(centerUv + vec2<f32>(tap.x, -inverse.y), low, high),
    clamp(centerUv + vec2<f32>(tap.x, 2.0 * inverse.y), low, high),
    w0.x, w3.x, w0.y, w3.y,
  );
}

// UE 5.9.0 TSRUpdateHistory.usf:988-1052: 5-tap Stubbe Catmull-Rom evaluated in perceptual
// Karis/Reinhard tone-mapped space (c*e / (c*e + 1)) for HDR-safe dark-edge undershoot, while
// capping upward overshoot per channel at the linear 5-tap Stubbe Catmull-Rom envelope
// max(cLin, safeC2). Because f^-1(t) = t/(1-t) is convex with a pole at t = 1, bounding upward
// sharpening by cLin prevents single-channel HDR pole blowups (neon fringes on sunlit edges)
// without collapsing LDR thin-line Catmull-Rom sharpening to bilinear.
fn tsrSafeHistorySample(c: vec3<f32>) -> vec3<f32> {
  return clamp(select(vec3<f32>(0.0), c, c == c), vec3<f32>(0.0), vec3<f32>(TSR_MAX_10_BIT_FLOAT));
}

fn tsrHistory(history: texture_2d<f32>, k: TsrCatmull5, exposure: f32) -> vec3<f32> {
  let safeC2 = tsrSafeHistorySample(textureSampleLevel(history, linearSampler, k.uv2, 0.0).rgb);
  if (abs(k.w0) + abs(k.w1) + abs(k.w3) + abs(k.w4) < 1e-4) {
    return safeC2;
  }
  let expSafe = max(exposure, 1e-4);
  let safeC0 = tsrSafeHistorySample(textureSampleLevel(history, linearSampler, k.uv0, 0.0).rgb);
  let safeC1 = tsrSafeHistorySample(textureSampleLevel(history, linearSampler, k.uv1, 0.0).rgb);
  let safeC3 = tsrSafeHistorySample(textureSampleLevel(history, linearSampler, k.uv3, 0.0).rgb);
  let safeC4 = tsrSafeHistorySample(textureSampleLevel(history, linearSampler, k.uv4, 0.0).rgb);
  let cLin = safeC2 + (safeC0 - safeC2) * k.w0 + (safeC1 - safeC2) * k.w1 + (safeC3 - safeC2) * k.w3 + (safeC4 - safeC2) * k.w4;
  let upperBound = max(cLin, safeC2);
  let t0 = tsrAddPerceptionAdd(safeC0 * expSafe);
  let t1 = tsrAddPerceptionAdd(safeC1 * expSafe);
  let t2 = tsrAddPerceptionAdd(safeC2 * expSafe);
  let t3 = tsrAddPerceptionAdd(safeC3 * expSafe);
  let t4 = tsrAddPerceptionAdd(safeC4 * expSafe);
  let tRes = t2 + (t0 - t2) * k.w0 + (t1 - t2) * k.w1 + (t3 - t2) * k.w3 + (t4 - t2) * k.w4;
  let safeTRes = clamp(select(vec3<f32>(0.0), tRes, tRes == tRes), vec3<f32>(0.0), vec3<f32>(0.999999));
  let cPerc = tsrRemovePerceptionAdd(safeTRes) / expSafe;
  let cUp = select(min(cPerc, upperBound), upperBound, tRes >= vec3<f32>(1.0));
  let bounded = select(safeC2, cUp, tRes >= vec3<f32>(0.0));
  if (any(bounded < vec3<f32>(0.0)) || any(bounded != bounded)) {
    return safeC2;
  }
  return min(bounded, vec3<f32>(TSR_MAX_10_BIT_FLOAT));
}

// Hardware bilinear history validity: eliminates 4 of 5 4K texture fetches on motion
// without Catmull-Rom negative-lobe ringing on scalar [0, 1] sample-count validity.
fn tsrHistoryValidity(metadata: texture_2d<f32>, uv: vec2<f32>, size: vec2<f32>) -> f32 {
  let halfTexel = vec2<f32>(0.5) / size;
  let clamped = clamp(uv, halfTexel, vec2<f32>(1.0) - halfTexel);
  return saturate(textureSampleLevel(metadata, linearSampler, clamped, 0.0).r);
}

// UE 5.8.1 TSRKernels.ush:438-446 ComputeSampleWeigth: 1 - 1.9x^2 + 0.9x^4 over
// x^2 = saturate(u^2 |d|^2). Kernel taps use MinimalContribution 0.005
// (TSRUpdateHistory.usf:1187), the history weights use 0 (usf:1118-1164).
fn tsrSampleWeight(upscaleFactor: f32, delta: vec2<f32>, minContribution: f32) -> f32 {
  let x2 = saturate(upscaleFactor*upscaleFactor*dot(delta,delta));
  return saturate((0.9*x2 - 1.9)*x2 + 1.0 + minContribution);
}

// Vector in input pixels from the center K of an input pixel to the jittered output O (usf:1107).
fn tsrInputOffset(position: vec2<f32>, pixel: vec2<i32>) -> vec2<f32> {
  return clamp(position - (vec2<f32>(pixel) + 0.5), vec2<f32>(-0.5), vec2<f32>(0.5));
}

// TSRCommon.ush:497-500. A zero blend factor (fully accepted history) is an infinite
// multiplier in UE: any positive current weight saturates to the validity clamp. 1e20 is
// the largest finite stand-in that keeps weight*multiplier finite in f32.
fn tsrPrevWeightMultiplier(blendFactor: f32) -> f32 {
  return (1.0 - blendFactor)/max(blendFactor, 1e-20);
}

// Current-frame input of the history update: UE's five-tap PLUS_MOVE_FAR kernel
// (TSRUpdateHistory.usf:301-348, 1164-1260). The jittered output position O lies
// dKO from the center K of its input pixel; taps are K, the horizontal and vertical
// neighbors toward O, and two more that move to the closest corner when O is far
// from K. Each tap is weighted by its distance to O and by HdrWeight4 (usf:1216,
// TSRColorSpace.ush:191-219) of its exposed color.
struct TsrFilteredInput {
  color: vec3<f32>,
  low: vec3<f32>,
  high: vec3<f32>,
};
fn tsrFilteredInput(dKO: vec2<f32>, sourcePixel: vec2<i32>, sceneSize: vec2<u32>,
  inputOrigin: vec2<i32>, kernelFactor: f32, exposure: f32, center: vec3<f32>,
  moveFarToCorner: bool) -> TsrFilteredInput {
  let signNeg = (bitcast<vec2<u32>>(dKO) & vec2<u32>(0x80000000u)) != vec2<u32>(0u);
  let toward = select(vec2<f32>(1.0), vec2<f32>(-1.0), signNeg);
  let square = select(
    vec2<f32>(-1.0),
    select(vec2<f32>(-1.0), vec2<f32>(1.0), abs(dKO) >= vec2<f32>(0.25)),
    moveFarToCorner,
  );
  let duplicated = moveFarToCorner && (square.x + square.y == 2.0);
  let maxS = min(max(vec2<i32>(params.inputSize), vec2<i32>(1)), vec2<i32>(sceneSize)) - vec2<i32>(1);
  // Tap 0: center (reused from nearest when kernelPixel == sourcePixel).
  var total = tsrSampleWeight(kernelFactor, -dKO, 0.005) * tsrHdrWeight4(center, exposure);
  var delta = vec3<f32>(0.0);
  var low = center;
  var high = center;
  // Tap 1: horizontal neighbor toward O (or +X in fixed PLUS).
  let o1 = vec2<f32>(toward.x, 0.0);
  let s1 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o1), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw1 = tsrSampleWeight(kernelFactor, o1 - dKO, 0.005) * tsrHdrWeight4(s1, exposure);
  low = min(low, s1); high = max(high, s1); delta += (s1 - center) * tw1; total += tw1;
  // Tap 2: vertical neighbor toward O (or +Y in fixed PLUS).
  let o2 = vec2<f32>(0.0, toward.y);
  let s2 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o2), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw2 = tsrSampleWeight(kernelFactor, o2 - dKO, 0.005) * tsrHdrWeight4(s2, exposure);
  low = min(low, s2); high = max(high, s2); delta += (s2 - center) * tw2; total += tw2;
  // Tap 3: opposite horizontal neighbor, or closest corner when moveFarToCorner && |dKO.x| >= 0.25.
  let o3 = vec2<f32>(square.x * toward.x, saturate(square.x) * toward.y);
  let s3 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o3), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw3 = tsrSampleWeight(kernelFactor, o3 - dKO, 0.005) * tsrHdrWeight4(s3, exposure);
  low = min(low, s3); high = max(high, s3); delta += (s3 - center) * tw3; total += tw3;
  // Tap 4: opposite vertical neighbor, or closest corner (skipped when duplicated onto corner).
  if (!duplicated) {
    let o4 = vec2<f32>(saturate(square.y) * toward.x, square.y * toward.y);
    let s4 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o4), vec2<i32>(0), maxS), inputOrigin).rgb;
    let tw4 = tsrSampleWeight(kernelFactor, o4 - dKO, 0.005) * tsrHdrWeight4(s4, exposure);
    low = min(low, s4); high = max(high, s4); delta += (s4 - center) * tw4; total += tw4;
  }
  return TsrFilteredInput(center + delta / total, low, high);
}

struct TsrReconstructionInput {
  uv: vec2<f32>,
  currentUv: vec2<f32>,
  sourcePixel: vec2<i32>,
  coveragePixel: vec2<i32>,
  secondaryPixel: vec2<i32>,
  column: u32,
};
fn tsrReconstructionInput(pixel: vec2<u32>, size: vec2<u32>) -> TsrReconstructionInput {
  let uv=(vec2<f32>(pixel)+0.5)/vec2<f32>(size);
  let currentUv=uv+params.jitter;
  var coveragePixel = vec2<i32>(0);
  if (TSR_RECONSTRUCT_HAS_COVERAGE) { coveragePixel = tsrPixel(currentUv, textureDimensions(coverage)); }
  var secondaryPixel = vec2<i32>(0);
  if (TSR_RECONSTRUCT_HAS_SECONDARY) { secondaryPixel = tsrPixel(uv, textureDimensions(secondary)); }
  return TsrReconstructionInput(uv, currentUv, tsrPixel(currentUv, textureDimensions(scene)),
    coveragePixel, secondaryPixel, pixel.x & 7u);
}
struct TsrConsumedReprojectionField {
  shiftedInputPixel: vec2<i32>,
  boundaryDilateOffset: vec2<i32>,
  jacobianCoord: vec2<f32>,
  hasStoredField: bool,
  baseMotionUv: vec2<f32>,
  motionCorrectionUv: vec2<f32>,
  upscaleCorrection: f32,
  rfFlags: u32,
  rfWordW: u32,
};

// Consumes the dilation-produced (and decimate/reject-updated) reprojection field directly.
// No bilateral Jacobian recomputation occurs in reconstruction.
fn tsrConsumeReprojectionField(
  inputPixel: vec2<i32>,
  currentUv: vec2<f32>,
  historyToInputFactor: f32,
  fallbackMotionUv: vec2<f32>,
  allowBoundaryOffset: bool,
) -> TsrConsumedReprojectionField {
  let flags = tsrDecodeFeatureFlags(params.resurrection.z);
  let maxInput = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let dInputKO = clamp(
    currentUv * params.inputSize - (vec2<f32>(inputPixel) + vec2<f32>(0.5)),
    vec2<f32>(-0.5),
    vec2<f32>(0.5),
  );
  if (!tsrHasReprojectionFieldBuffer()) {
    return TsrConsumedReprojectionField(
      inputPixel, vec2<i32>(0), dInputKO, false, fallbackMotionUv, vec2<f32>(0.0), 1.0, 0u, 0u,
    );
  }
  let rfCenter = tsrLoadReprojectionField(inputPixel);
  if ((rfCenter.z & 0x03fffff0u) == 0u) {
    return TsrConsumedReprojectionField(
      inputPixel, vec2<i32>(0), dInputKO, false, fallbackMotionUv, vec2<f32>(0.0), 1.0, 0u, 0u,
    );
  }
  let encBoundary = rfCenter.z & TSR_RF_BOUNDARY_MASK;
  var boundaryOffset = vec2<i32>(0);
  if (flags.reprojectionField && allowBoundaryOffset && encBoundary != TSR_ENCODED_REPROJECTION_NO_BOUNDARY) {
    let reprojOffset = tsrDecodeReprojectionOffsetBits(encBoundary);
    if (any(reprojOffset != vec2<i32>(0))) {
      let boundary = tsrDecodeReprojectionBoundaryVec(encBoundary);
      let within = tsrIsHistoryPixelWithinOffsetBoundary(dInputKO, boundary, historyToInputFactor);
      boundaryOffset = select(-reprojOffset, reprojOffset, within);
    }
  }
  let jacobianCoord = dInputKO - vec2<f32>(boundaryOffset);
  let shiftedPixel = clamp(inputPixel + boundaryOffset, vec2<i32>(0), maxInput);
  let rf = tsrLoadReprojectionField(shiftedPixel);
  if ((rf.z & 0x03fffff0u) == 0u) {
    return TsrConsumedReprojectionField(
      inputPixel, vec2<i32>(0), dInputKO, false, fallbackMotionUv, vec2<f32>(0.0), 1.0, 0u, 0u,
    );
  }
  let baseMotion = select(
    fallbackMotionUv,
    decodeSceneVelocity(rf.x),
    rf.x != 0u && rf.x != SCENE_VELOCITY_INVALID_MOTION,
  );
  var corrUv = vec2<f32>(0.0);
  var upscaleCorr = 1.0;
  if (flags.reprojectionField) {
    let jac = tsrDecodeReprojectionJacobian(rf.y);
    let corrPx = jac.col0 * jacobianCoord.x + jac.col1 * jacobianCoord.y;
    corrUv = corrPx / max(params.inputSize, vec2<f32>(1.0));
    upscaleCorr = 1.0 / max(tsrComputeReprojectionUpscaleFactor(jac.col0, jac.col1), 1.0);
  }
  return TsrConsumedReprojectionField(
    shiftedPixel,
    boundaryOffset,
    jacobianCoord,
    true,
    baseMotion,
    corrUv,
    upscaleCorr,
    rf.z & ~TSR_RF_BOUNDARY_MASK,
    rf.w,
  );
}

struct TsrReconstructionTrace {
  output: TsrReconstructionResult,
  filteredColor: vec3<f32>,
  rawHistory: vec3<f32>,
  clampedHistory: vec3<f32>,
  normCurrentWeight: f32,
  normHistoryWeight: f32,
  reprojectionMotionUv: vec2<f32>,
  previousUv: vec2<f32>,
  prevValidity: f32,
  disableClamp: f32,
  lfr: f32,
  reactive: f32,
  historySampleValid: bool,
  disoccluded: bool,
  resurrected: bool,
};

fn tsrReconstructTrace(input: TsrReconstructionInput, size: vec2<u32>, inputOrigin: vec2<i32>,
  coverageOrigin: vec2<i32>, secondaryOrigin: vec2<i32>, useSecondaryCache: bool) -> TsrReconstructionTrace {
  let uv=input.uv;
  let currentUv=input.currentUv;
  let sourcePixel=input.sourcePixel;
  let coveragePixel=input.coveragePixel;
  let sceneSize = textureDimensions(scene);
  let inputSizeU = vec2<u32>(params.inputSize);
  let inputPixel = select(tsrPixel(currentUv, inputSizeU), sourcePixel, all(sceneSize == inputSizeU));
  let exposure = tsrSceneToExposed(params.flicker.z, params.preExposure.x);
  let nearest = tsrCachedScene(sourcePixel,inputOrigin);
  let rawAnalysis = tsrLoadInputDecision(inputPixel);
  let edgeCenter = tsrLoadInputDilatedEdge(inputPixel);
  let inputGeometry = TsrGeometry(
    tsrLoadInputDilated(inputPixel),
    edgeCenter.b > 0.5,
  );
  let hasFullCoverage = TSR_RECONSTRUCT_HAS_COVERAGE && params.hasCoverage != 0u;
  var geometry = inputGeometry;
  var usedFullCoverage = false;
  if (hasFullCoverage) {
    let ratio=vec2<f32>(textureDimensions(coverage))/params.inputSize;
    let coverageRadius=min(3,i32(ceil(max(ratio.x,ratio.y))));
    let full = tsrCoverageGeometry(coveragePixel,coverageRadius,coverageOrigin,input.column);
    if (full.packed.z >= 0.0) { geometry = full; usedFullCoverage = true; }
    let inputTemporal = unpackSceneTemporalV1(inputGeometry.packed);
    if (inputTemporal.validDepth && (!inputTemporal.motionValid || inputTemporal.reactive >= 1.0)) { geometry = inputGeometry; usedFullCoverage = false; }
  }
  let historyToInputFactor = params.inputSize.x / max(f32(size.x), 1.0);
  let consumedField = tsrConsumeReprojectionField(
    inputPixel,
    currentUv,
    historyToInputFactor,
    geometry.packed.xy,
    !usedFullCoverage,
  );
  if (consumedField.hasStoredField && !usedFullCoverage && any(consumedField.boundaryDilateOffset != vec2<i32>(0))) {
    let shiftedEdge = tsrLoadInputDilatedEdge(consumedField.shiftedInputPixel);
    geometry = TsrGeometry(tsrLoadInputDilated(consumedField.shiftedInputPixel), shiftedEdge.b > 0.5);
  }
  let dilatedAnalysis = select(
    rawAnalysis,
    tsrLoadInputDecision(consumedField.shiftedInputPixel),
    consumedField.hasStoredField && !usedFullCoverage,
  );
  let packed = geometry.packed;
  let temporal = unpackSceneTemporalV1(packed);

  var snapshot = vec3<f32>(0.0);
  var resurrected = false;
  if (params.analysisValid != 0u && params.resurrection.x != 0u && temporal.validDepth &&
      tsrDecisionResurrected(dilatedAnalysis.a)) {
    snapshot = tsrResurrectionScreen(uv, temporal.viewDepth, params.clipToResurrectionClip, params.projectionZ);
    resurrected = snapshot.z > 0.0;
  }

  let prevLayout = tsrDecodePreviousTemporalLayout(params, textureDimensions(previousTemporal));
  let fieldMotionUv = select(temporal.motionUv, consumedField.baseMotionUv, consumedField.hasStoredField && !usedFullCoverage) +
    select(vec2<f32>(0.0), consumedField.motionCorrectionUv, !usedFullCoverage);
  let rfHoleFilled = consumedField.hasStoredField && !usedFullCoverage &&
    (consumedField.rfFlags & TSR_RF_FLAG_HOLE_FILLED) != 0u;
  let rfResurrected = consumedField.hasStoredField && !usedFullCoverage &&
    (consumedField.rfFlags & TSR_RF_FLAG_RESURRECTED) != 0u;

  var motionUv = fieldMotionUv;
  var disoccluded = false;
  var usable = false;
  var clampBox = true;
  let useStoredReprojField = tsrDecodeFeatureFlags(params.resurrection.z).reprojectionField &&
    consumedField.hasStoredField && !usedFullCoverage;
  if (resurrected) {
    motionUv = select(uv - tsrScreenToUv(snapshot.xy), fieldMotionUv, useStoredReprojField);
    disoccluded = false;
    usable = true;
    clampBox = false;
  } else if (consumedField.hasStoredField && !usedFullCoverage) {
    let expectedPrevDepth = select(
      0.0,
      tsrConvertFromDeviceZ(tsrUnpackRfPrevDeviceZ(consumedField.rfWordW, params.depthModel.z > 0.0), params.depthModel, params.projectionZ),
      temporal.validDepth,
    );
    let prevCheck = tsrReprojectWithExpectedDepth(temporal, previousTemporal, uv, fieldMotionUv,
      expectedPrevDepth, params.depthModel, params.rotationalClipToPrevClip, params.projectionZ, geometry.depthEdge,
      prevLayout.prevJitter, prevLayout.prevExtentF, prevLayout.velScaleF);
    if (rfHoleFilled) {
      motionUv = fieldMotionUv;
      disoccluded = true;
      usable = tsrInside(uv - fieldMotionUv);
      clampBox = true;
    } else {
      motionUv = prevCheck.motionUv;
      disoccluded = !prevCheck.matches;
      usable = prevCheck.usable;
      clampBox = prevCheck.clampBox;
    }
  } else {
    let reprojection = tsrReproject(temporal, previousTemporal, uv, fieldMotionUv,
      params.depthModel, params.clipToPrevClip, params.rotationalClipToPrevClip, params.projectionZ, geometry.depthEdge,
      prevLayout.prevJitter, prevLayout.prevExtentF, prevLayout.velScaleF);
    motionUv = reprojection.motionUv;
    disoccluded = !reprojection.matches;
    usable = reprojection.usable;
    clampBox = reprojection.clampBox;
  }

  let previousUv = uv - motionUv;
  var reactive = select(0.0, temporal.reactive, temporal.validDepth);
  if (TSR_RECONSTRUCT_HAS_SECONDARY && tsrHasSecondaryInput(params)) {
    reactive = max(reactive, tsrSecondaryReactive(input.secondaryPixel, secondaryOrigin, useSecondaryCache));
  }
  let speed = length(motionUv*vec2<f32>(size));
  let valid = params.historyValid != 0u && tsrInside(previousUv) &&
    (resurrected || usable) && reactive < 1.0;

  let quota = tsrComputeHistoryUpdateQuota(
    f32(size.x),
    params.outputSize.x,
    tsrDecodeMaxHistorySamples(params),
  );
  let h = quota.hysteresis;
  let inputToHistory = f32(size.x) / max(params.inputSize.x, 1.0);
  let analysed = params.analysisValid != 0u;
  let lfrVal = min(rawAnalysis.r, dilatedAnalysis.r);
  let disableClampVal = min(rawAnalysis.g, dilatedAnalysis.g);
  let decValidVal = max(rawAnalysis.b, dilatedAnalysis.b);
  let lfr = select(1.0, lfrVal, analysed);
  let rfPixelAnim = consumedField.hasStoredField && !usedFullCoverage && (consumedField.rfFlags & TSR_RF_FLAG_PIXEL_ANIM) != 0u;
  let hasPixelAnim = tsrDecodeFeatureFlags(params.resurrection.z).pixelAnimationClamp &&
    (rfPixelAnim || (temporal.validDepth && temporal.hasPixelAnimation));
  let disableClamp = select(
    0.0,
    disableClampVal,
    analysed && !disoccluded && !clampBox && !hasPixelAnim,
  );
  let decreaseValidity = select(select(0.0, decValidVal, analysed), 1.0, disoccluded);
  let sizeF = vec2<f32>(size);
  var prevValidity = 0.0;
  if (valid && resurrected) { prevValidity = tsrHistoryValidity(resurrectedMetadata, previousUv, sizeF); }
  else if (valid) { prevValidity = tsrHistoryValidity(previousMetadata, previousUv, sizeF); }

  let updateQuality = tsrDecodeUpdateQuality(params);
  let enableRejectionAa = updateQuality > 0u && tsrDecodeSpatialAaIterations(params) > 0;
  var aa = vec4<f32>(0.0);
  var aaOffset = vec2<f32>(0.0);
  if (enableRejectionAa) {
    aa = tsrLoadInputSpatial(inputPixel);
    aaOffset = tsrAaDecode(aa.xy);
  }
  // An unfilled disocclusion still needs spatial AA and the coarse input kernel.
  // The Jacobian can land on different history taps, so keep their depth test independent.
  let inputDisoccluded = disoccluded || (useStoredReprojField && !resurrected &&
    (consumedField.rfFlags & TSR_RF_FLAG_DISOCCLUDED) != 0u);
  let aaLerp = select(1.0, saturate(1.0 - lfr*4.0), valid && !inputDisoccluded);
  let validInputExtent = min(max(vec2<i32>(params.inputSize), vec2<i32>(1)), vec2<i32>(textureDimensions(scene)));
  let outputPosition = currentUv*vec2<f32>(validInputExtent) + aaOffset*aaLerp;
  let kernelPixel = clamp(vec2<i32>(floor(outputPosition)), vec2<i32>(0), validInputExtent - 1);
  let dKO = clamp(outputPosition - (floor(outputPosition) + vec2<f32>(0.5)), vec2<f32>(-0.5), vec2<f32>(0.5));
  let minRejLfr = min(lfr, consumedField.upscaleCorrection);
  let blendFactor = select(1.0, 1.0 - minRejLfr, valid);
  let clampedPrev = min(prevValidity,
    1.0 - quota.rejectionFactor*max(decreaseValidity, reactive));
  let coarseCurrent = tsrSampleWeight(1.0, dKO, 0.0)*h;
  let effRatio = max(inputToHistory, 1.0);
  let idealCurrent = tsrSampleWeight(effRatio, dKO, 0.0)*h;
  let refiningHysteresis = select(1.0, idealCurrent/(clampedPrev + idealCurrent), clampedPrev + idealCurrent > 0.0);
  let coarseRejected = min(coarseCurrent*tsrPrevWeightMultiplier(blendFactor), 1.0);
  let coarseRefining = min(coarseCurrent*tsrPrevWeightMultiplier(refiningHysteresis), 1.0);
  let refining = min(select(1.0, 0.0, coarseRejected < coarseRefining), saturate(clampedPrev*quota.sampleCount));
  let kernelLerp = select(0.0, saturate(lfr*16.0 - 13.0)*refining, valid && !inputDisoccluded);
  let kernelCenter = select(tsrCachedScene(kernelPixel, inputOrigin).rgb, nearest.rgb, all(kernelPixel == sourcePixel));
  let filtered = tsrFilteredInput(dKO, kernelPixel, textureDimensions(scene), inputOrigin,
    mix(1.0 - 0.5*aa.z, effRatio, kernelLerp), exposure, kernelCenter, updateQuality >= 2u);
  let current = filtered.color;
  let currentWeight = tsrSampleWeight(mix(1.0, effRatio, kernelLerp), dKO, 0.0)*h;
  var prevWeight = min(select(coarseCurrent, currentWeight, currentWeight > 0.0)*tsrPrevWeightMultiplier(blendFactor), clampedPrev);
  prevWeight = min(prevWeight, 1.0 - currentWeight);
  var result = current;
  var rawHistOut = vec3<f32>(0.0);
  var clampedHistOut = vec3<f32>(0.0);
  var normCurrW = 1.0;
  var normHistW = 0.0;
  var histSampled = false;
  if (valid && prevWeight > 0.0) {
    let historyKernel = tsrCatmull5Coords(previousUv, sizeF);
    var reprojected: vec3<f32>;
    if (resurrected) {
      reprojected = min(
        tsrHistory(resurrectedColor, historyKernel, exposure) * tsrExposure(params.preExposure.z),
        vec3<f32>(TSR_MAX_10_BIT_FLOAT),
      );
    } else {
      reprojected = min(
        tsrHistory(previousColor, historyKernel, exposure) * tsrExposure(params.preExposure.y),
        vec3<f32>(TSR_MAX_10_BIT_FLOAT),
      );
    }
    let clampedHistory = clamp(reprojected, filtered.low, filtered.high);
    let blendClamped = (1.0 - disableClamp)*tsrHdrWeight4(clampedHistory, exposure);
    let blendRaw = disableClamp*tsrHdrWeight4(reprojected, exposure);
    let blendSum = blendClamped + blendRaw;
    let history = select(clampedHistory, clampedHistory + (reprojected - clampedHistory)*(blendRaw/blendSum), blendSum > 0.0);
    let historyLuma = history.r + 2.0*history.g + history.b;
    let currentLuma = current.r + 2.0*current.g + current.b;
    let stability = abs(currentLuma - historyLuma)/max(max(currentLuma, historyLuma), 1e-4);
    let speedNorm = saturate(speed * quota.invVelocityThreshold);
    prevWeight = min(prevWeight, max(1.0 - quota.velocityClampAmplitude*speedNorm, stability));
    let blendHistory = prevWeight*tsrHdrWeightY(tsrLuma4(history), exposure);
    let blendCurrent = currentWeight*tsrHdrWeight4(current, exposure);
    let total = blendHistory + blendCurrent;
    rawHistOut = reprojected;
    clampedHistOut = history;
    histSampled = true;
    if (total > 0.0) {
      normCurrW = blendCurrent / total;
      normHistW = blendHistory / total;
      result = history + (current - history)*normCurrW;
    }
  }
  let validity = ceil(255.0*(currentWeight + prevWeight))/255.0;
  let safeResult = clamp(select(vec3<f32>(0.0), result, result == result), vec3<f32>(0.0), vec3<f32>(TSR_MAX_10_BIT_FLOAT));
  let outRes = TsrReconstructionResult(
    vec4<f32>(safeResult, nearest.a),
    packed,
    vec4<f32>(validity, lfr, reactive, 1.0),
  );
  return TsrReconstructionTrace(
    outRes,
    current,
    rawHistOut,
    clampedHistOut,
    normCurrW,
    normHistW,
    motionUv,
    previousUv,
    prevValidity,
    disableClamp,
    lfr,
    reactive,
    histSampled,
    disoccluded,
    resurrected,
  );
}

fn tsrReconstruct(input: TsrReconstructionInput, size: vec2<u32>, inputOrigin: vec2<i32>,
  coverageOrigin: vec2<i32>, secondaryOrigin: vec2<i32>, useSecondaryCache: bool) -> TsrReconstructionResult {
  return tsrReconstructTrace(input, size, inputOrigin, coverageOrigin, secondaryOrigin, useSecondaryCache).output;
}

// Reconstruction math is shared; each lane owns only its neighborhood reads.
struct TsrReconstructionResult {
  @location(0) color: vec4<f32>,
  @location(1) temporal: vec4<f32>,
  @location(2) metadata: vec4<f32>,
};

const TSR_MAX_10_BIT_FLOAT: f32 = 64512.0;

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

// UE 5.8.1 TSRUpdateHistory.usf:988-1052: 5-tap Stubbe Catmull-Rom with center-tap anti-ringing
// fallback on negative overshoot, offset from center tap so uniform histories stay bit-exact.
fn tsrHistory(history: texture_2d<f32>, k: TsrCatmull5) -> vec3<f32> {
  let c2 = textureSampleLevel(history, linearSampler, k.uv2, 0.0).rgb;
  let safeC2 = min(
    select(vec3<f32>(0.0), max(c2, vec3<f32>(0.0)), c2 == c2),
    vec3<f32>(TSR_MAX_10_BIT_FLOAT),
  );
  if (abs(k.w0) + abs(k.w1) + abs(k.w3) + abs(k.w4) < 1e-4) {
    return safeC2;
  }
  let c0 = textureSampleLevel(history, linearSampler, k.uv0, 0.0).rgb;
  let c1 = textureSampleLevel(history, linearSampler, k.uv1, 0.0).rgb;
  let c3 = textureSampleLevel(history, linearSampler, k.uv3, 0.0).rgb;
  let c4 = textureSampleLevel(history, linearSampler, k.uv4, 0.0).rgb;
  var result = c2 + (c0 - c2) * k.w0 + (c1 - c2) * k.w1 + (c3 - c2) * k.w3 + (c4 - c2) * k.w4;
  if (any(result < vec3<f32>(0.0)) || any(result != result)) {
    result = safeC2;
  }
  return min(result, vec3<f32>(TSR_MAX_10_BIT_FLOAT));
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
  inputOrigin: vec2<i32>, kernelFactor: f32, exposure: f32, center: vec3<f32>) -> TsrFilteredInput {
  let toward = select(vec2<f32>(1.0), vec2<f32>(-1.0), dKO < vec2<f32>(0.0));
  let square = select(vec2<f32>(-1.0), vec2<f32>(1.0), abs(dKO) >= vec2<f32>(0.25));
  let duplicated = square.x + square.y == 2.0;
  let maxS = vec2<i32>(sceneSize) - vec2<i32>(1);
  // Tap 0: center (reused from nearest when kernelPixel == sourcePixel).
  var total = tsrSampleWeight(kernelFactor, -dKO, 0.005) * tsrHdrWeight4(center, exposure);
  var delta = vec3<f32>(0.0);
  var low = center;
  var high = center;
  // Tap 1: horizontal neighbor toward O.
  let o1 = vec2<f32>(toward.x, 0.0);
  let s1 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o1), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw1 = tsrSampleWeight(kernelFactor, o1 - dKO, 0.005) * tsrHdrWeight4(s1, exposure);
  low = min(low, s1); high = max(high, s1); delta += (s1 - center) * tw1; total += tw1;
  // Tap 2: vertical neighbor toward O.
  let o2 = vec2<f32>(0.0, toward.y);
  let s2 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o2), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw2 = tsrSampleWeight(kernelFactor, o2 - dKO, 0.005) * tsrHdrWeight4(s2, exposure);
  low = min(low, s2); high = max(high, s2); delta += (s2 - center) * tw2; total += tw2;
  // Tap 3: first moved/opposite tap.
  let o3 = vec2<f32>(square.x * toward.x, saturate(square.x) * toward.y);
  let s3 = tsrCachedScene(clamp(sourcePixel + vec2<i32>(o3), vec2<i32>(0), maxS), inputOrigin).rgb;
  let tw3 = tsrSampleWeight(kernelFactor, o3 - dKO, 0.005) * tsrHdrWeight4(s3, exposure);
  low = min(low, s3); high = max(high, s3); delta += (s3 - center) * tw3; total += tw3;
  // Tap 4: second moved/opposite tap (skipped when duplicated onto corner).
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
struct TsrReprojectionFieldSample {
  geometry: TsrGeometry,
  motionCorrectionUv: vec2<f32>,
  upscaleCorrection: f32,
};

struct TsrBilateralAxis {
  wPos: f32,
  wNeg: f32,
  valid: bool,
};

fn tsrEvalBilateralPair(
  zc: f32,
  zPos: f32,
  zNeg: f32,
  okPos: bool,
  okNeg: bool,
  finalDeriv: f32,
) -> TsrBilateralAxis {
  let bothOk = okPos && okNeg;
  let variation = select(1e6, abs(zc - (zPos + zNeg) * 0.5), bothOk);
  let diffPos = abs(zPos - zc);
  let diffNeg = abs(zNeg - zc);
  var wPos = select(0.0, saturate(1.5 - min(diffPos, variation) / finalDeriv), okPos);
  var wNeg = select(0.0, saturate(1.5 - min(diffNeg, variation) / finalDeriv), okNeg);
  let sumW = wPos + wNeg;
  if (sumW <= 1e-5) {
    return TsrBilateralAxis(0.0, 0.0, false);
  }
  let inv = 1.0 / sumW;
  return TsrBilateralAxis(wPos * inv, wNeg * inv, true);
}

fn tsrJacobianUpscaleFactor(jPxX: vec2<f32>, jPxY: vec2<f32>) -> f32 {
  let vecE = vec2<f32>(1.0, 0.0) + jPxX;
  let vecS = vec2<f32>(0.0, 1.0) + jPxY;
  return sqrt(max(dot(vecE, vecE), 1.0) * max(dot(vecS, vecS), 1.0));
}

struct TsrBilateralJacobian {
  jE: vec2<f32>,
  jS: vec2<f32>,
  valid: bool,
};

fn tsrComputeBilateralJacobianAxes(
  anchor: vec2<i32>,
  maxInput: vec2<i32>,
  centerTuple: vec4<f32>,
  dirE: vec2<i32>,
  dirS: vec2<i32>,
) -> TsrBilateralJacobian {
  let zc = tsrCommonDeviceZ(centerTuple, params.depthModel);
  let vc = centerTuple.xy * params.inputSize;
  let distScale = length(vec2<f32>(dirE));
  let zErr = max(tsrCommonPixelDeviceZError(centerTuple, params.depthModel) * distScale, 1e-6);

  let pE = clamp(anchor + dirE, vec2<i32>(0), maxInput);
  let pW = clamp(anchor - dirE, vec2<i32>(0), maxInput);
  let pS = clamp(anchor + dirS, vec2<i32>(0), maxInput);
  let pN = clamp(anchor - dirS, vec2<i32>(0), maxInput);

  let tE = tsrLoadInputDilated(pE);
  let tW = tsrLoadInputDilated(pW);
  let tS = tsrLoadInputDilated(pS);
  let tN = tsrLoadInputDilated(pN);

  let okE = any(pE != anchor) && tE.z >= 0.0 && tE.w < 2.0 && tsrLoadInputDilatedEdge(pE).g < 0.5;
  let okW = any(pW != anchor) && tW.z >= 0.0 && tW.w < 2.0 && tsrLoadInputDilatedEdge(pW).g < 0.5;
  let okS = any(pS != anchor) && tS.z >= 0.0 && tS.w < 2.0 && tsrLoadInputDilatedEdge(pS).g < 0.5;
  let okN = any(pN != anchor) && tN.z >= 0.0 && tN.w < 2.0 && tsrLoadInputDilatedEdge(pN).g < 0.5;

  let zE = select(zc, tsrCommonDeviceZ(tE, params.depthModel), okE);
  let zW = select(zc, tsrCommonDeviceZ(tW, params.depthModel), okW);
  let zS = select(zc, tsrCommonDeviceZ(tS, params.depthModel), okS);
  let zN = select(zc, tsrCommonDeviceZ(tN, params.depthModel), okN);

  let dE = select(1e6, abs(zE - zc), okE);
  let dW = select(1e6, abs(zW - zc), okW);
  let dEW = select(1e6, abs(zE - zW), okE && okW);
  let dS = select(1e6, abs(zS - zc), okS);
  let dN = select(1e6, abs(zN - zc), okN);
  let dSN = select(1e6, abs(zS - zN), okS && okN);

  let minDerivE = min(dEW, min(dE, dW));
  let minDerivS = min(dSN, min(dS, dN));
  let finalDerivE = max(min(max(minDerivE, zErr), max(minDerivS, 8.0 * zErr)), 1e-6);
  let finalDerivS = max(min(max(minDerivS, zErr), max(minDerivE, 8.0 * zErr)), 1e-6);

  let axisE = tsrEvalBilateralPair(zc, zE, zW, okE, okW, finalDerivE);
  let axisS = tsrEvalBilateralPair(zc, zS, zN, okS, okN, finalDerivS);
  if (!axisE.valid && !axisS.valid) {
    return TsrBilateralJacobian(vec2<f32>(0.0), vec2<f32>(0.0), false);
  }
  let vE = tE.xy * params.inputSize;
  let vW = tW.xy * params.inputSize;
  let vS = tS.xy * params.inputSize;
  let vN = tN.xy * params.inputSize;
  let jE = (vE - vc) * axisE.wPos + (vc - vW) * axisE.wNeg;
  let jS = (vS - vc) * axisS.wPos + (vc - vN) * axisS.wNeg;
  return TsrBilateralJacobian(jE, jS, true);
}

fn tsrEvaluateReprojectionField(
  inputPixel: vec2<i32>,
  currentUv: vec2<f32>,
  baseGeometry: TsrGeometry,
  edgeCenter: vec4<f32>,
  allowBoundaryOffset: bool,
) -> TsrReprojectionFieldSample {
  if ((params.resurrection.z & 2u) == 0u) {
    return TsrReprojectionFieldSample(baseGeometry, vec2<f32>(0.0), 1.0);
  }
  let maxInput = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let rawDko = clamp(
    currentUv * params.inputSize - (vec2<f32>(inputPixel) + vec2<f32>(0.5)),
    vec2<f32>(-0.5),
    vec2<f32>(0.5),
  );
  var anchor = inputPixel;
  var geometry = baseGeometry;
  var jacobianCoord = rawDko;

  if (allowBoundaryOffset) {
    let dilateOffset = tsrDecodeDilateOffset(edgeCenter.g);
    if (any(dilateOffset != vec2<i32>(0))) {
      let offsetF = vec2<f32>(dilateOffset);
      let backPixel = clamp(inputPixel - dilateOffset, vec2<i32>(0), maxInput);
      let backEdge = tsrLoadInputDilatedEdge(backPixel);
      let backTuple = tsrLoadInputDilated(backPixel);
      let useBackSide = dot(rawDko, offsetF) < -0.125 &&
        backEdge.g < 0.5 &&
        (backTuple.z < 0.0 || (geometry.packed.z >= 0.0 && backTuple.z > geometry.packed.z));
      if (useBackSide) {
        anchor = backPixel;
        geometry = TsrGeometry(backTuple, edgeCenter.b > 0.5);
        jacobianCoord = rawDko + offsetF;
      } else {
        anchor = clamp(inputPixel + dilateOffset, vec2<i32>(0), maxInput);
        jacobianCoord = rawDko - offsetF;
      }
    }
  }

  if (geometry.packed.z < 0.0 || geometry.packed.w >= 2.0) {
    return TsrReprojectionFieldSample(geometry, vec2<f32>(0.0), 1.0);
  }

  let anchorTuple = select(geometry.packed, tsrLoadInputDilated(anchor), allowBoundaryOffset);
  let cardinal = tsrComputeBilateralJacobianAxes(
    anchor,
    maxInput,
    anchorTuple,
    vec2<i32>(1, 0),
    vec2<i32>(0, 1),
  );
  var jPxX = cardinal.jE;
  var jPxY = cardinal.jS;
  if (!cardinal.valid) {
    let diag = tsrComputeBilateralJacobianAxes(
      anchor,
      maxInput,
      anchorTuple,
      vec2<i32>(1, 1),
      vec2<i32>(-1, 1),
    );
    if (diag.valid) {
      jPxX = (diag.jE - diag.jS) * 0.5;
      jPxY = (diag.jE + diag.jS) * 0.5;
    } else {
      jPxX = vec2<f32>(0.0);
      jPxY = vec2<f32>(0.0);
    }
  }
  jPxX = clamp(jPxX, vec2<f32>(-2.0), vec2<f32>(2.0));
  jPxY = clamp(jPxY, vec2<f32>(-2.0), vec2<f32>(2.0));
  let corrPx = jPxX * jacobianCoord.x + jPxY * jacobianCoord.y;
  let invInput = vec2<f32>(1.0) / max(params.inputSize, vec2<f32>(1.0));
  let upscaleCorr = 1.0 / max(tsrJacobianUpscaleFactor(jPxX, jPxY), 1.0);
  return TsrReprojectionFieldSample(geometry, corrPx * invInput, upscaleCorr);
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
  let analysis = tsrLoadInputDecision(inputPixel);
  let edgeCenter = tsrLoadInputDilatedEdge(inputPixel);
  let inputGeometry = TsrGeometry(
    tsrLoadInputDilated(inputPixel),
    edgeCenter.b > 0.5,
  );
  let hasFullCoverage = TSR_RECONSTRUCT_HAS_COVERAGE && params.hasCoverage != 0u;
  var geometry = inputGeometry;
  if (hasFullCoverage) {
    let ratio=vec2<f32>(textureDimensions(coverage))/params.inputSize;
    let coverageRadius=min(3,i32(ceil(max(ratio.x,ratio.y))));
    let full = tsrCoverageGeometry(coveragePixel,coverageRadius,coverageOrigin,input.column);
    if (full.packed.z >= 0.0) { geometry = full; }
    if (inputGeometry.packed.z >= 0.0 && inputGeometry.packed.w >= 1.0) { geometry = inputGeometry; }
  }
  let fieldSample = tsrEvaluateReprojectionField(
    inputPixel,
    currentUv,
    geometry,
    edgeCenter,
    !hasFullCoverage,
  );
  geometry = fieldSample.geometry;
  let packed = geometry.packed;
  let temporal = unpackSceneTemporalV1(packed);

  var snapshot = vec3<f32>(0.0);
  var resurrected = false;
  if (params.analysisValid != 0u && params.resurrection.x != 0u && temporal.validDepth &&
      tsrDecisionResurrected(analysis.a)) {
    snapshot = tsrResurrectionScreen(uv, temporal.viewDepth, params.clipToResurrectionClip, params.projectionZ);
    resurrected = snapshot.z > 0.0;
  }

  let dilatedPrev = (params.resurrection.z & 1u) != 0u;
  let prevTexSize = vec2<f32>(textureDimensions(previousTemporal));
  let prevExtentF = select(prevTexSize, max(params.previousInputSize, vec2<f32>(1.0)), dilatedPrev);
  let velScaleF = select(prevTexSize, params.outputSize, dilatedPrev);
  let prevJitter = select(vec2<f32>(0.0), params.previousJitter, dilatedPrev);
  let baseMotionUv = temporal.motionUv + fieldSample.motionCorrectionUv;
  let reprojection = tsrReproject(temporal, previousTemporal, uv, baseMotionUv,
    params.depthModel, params.clipToPrevClip, params.rotationalClipToPrevClip, params.projectionZ, geometry.depthEdge,
    prevJitter, prevExtentF, velScaleF);
  let motionUv = select(reprojection.motionUv, uv - tsrScreenToUv(snapshot.xy), resurrected);
  let previousUv = uv - motionUv;
  let disoccluded = !resurrected && !reprojection.matches;
  var reactive = select(0.0, temporal.reactive, temporal.validDepth);
  if (TSR_RECONSTRUCT_HAS_SECONDARY && params.hasSecondary != 0u) {
    reactive = max(reactive, tsrSecondaryReactive(input.secondaryPixel, secondaryOrigin, useSecondaryCache));
  }
  let speed = length(motionUv*vec2<f32>(size));
  let valid = params.historyValid != 0u && tsrInside(previousUv) &&
    (resurrected || reprojection.usable) && reactive < 1.0;

  let h = 1.0/TSR_HISTORY_SAMPLE_COUNT;
  let inputToHistory = (f32(size.x)/params.inputSize.x) * fieldSample.upscaleCorrection;
  let analysed = params.analysisValid != 0u;
  let lfr = select(1.0, analysis.r, analysed);
  let hasPixelAnim = (params.resurrection.z & 8u) != 0u && reactive > 0.0 && reactive < 0.99;
  let disableClamp = select(
    0.0,
    analysis.g,
    analysed && !disoccluded && !reprojection.clampBox && !hasPixelAnim,
  );
  let decreaseValidity = select(select(0.0, analysis.b, analysed), 1.0, disoccluded);
  let sizeF = vec2<f32>(size);
  var prevValidity = 0.0;
  if (valid && resurrected) { prevValidity = tsrHistoryValidity(resurrectedMetadata, previousUv, sizeF); }
  else if (valid) { prevValidity = tsrHistoryValidity(previousMetadata, previousUv, sizeF); }

  let aa = tsrLoadInputSpatial(inputPixel);
  let aaOffset = tsrAaDecode(aa.xy);
  let aaLerp = select(1.0, saturate(1.0 - lfr*4.0), valid && !disoccluded);
  let sceneExtent = vec2<i32>(textureDimensions(scene));
  let outputPosition = currentUv*vec2<f32>(sceneExtent) + aaOffset*aaLerp;
  let kernelPixel = clamp(vec2<i32>(floor(outputPosition)), vec2<i32>(0), sceneExtent - 1);
  let dKO = tsrInputOffset(outputPosition, kernelPixel);
  let blendFactor = select(1.0, 1.0 - lfr, valid);
  let clampedPrev = min(prevValidity,
    1.0 - (1.0 - TSR_REJECTED_SAMPLE_COUNT*h)*max(decreaseValidity, reactive));
  let coarseCurrent = tsrSampleWeight(1.0, dKO, 0.0)*h;
  let idealCurrent = tsrSampleWeight(max(inputToHistory, 1.0), dKO, 0.0)*h;
  let refiningHysteresis = select(1.0, idealCurrent/(clampedPrev + idealCurrent), clampedPrev + idealCurrent > 0.0);
  let coarseRejected = min(coarseCurrent*tsrPrevWeightMultiplier(blendFactor), 1.0);
  let coarseRefining = min(coarseCurrent*tsrPrevWeightMultiplier(refiningHysteresis), 1.0);
  let refining = min(select(1.0, 0.0, coarseRejected < coarseRefining), saturate(clampedPrev*TSR_HISTORY_SAMPLE_COUNT));
  let kernelLerp = select(0.0, saturate(lfr*16.0 - 13.0)*refining, valid && !disoccluded);
  let effRatio = max(inputToHistory, 1.0);
  let kernelCenter = select(tsrCachedScene(kernelPixel, inputOrigin).rgb, nearest.rgb, all(kernelPixel == sourcePixel));
  let filtered = tsrFilteredInput(dKO, kernelPixel, textureDimensions(scene), inputOrigin,
    mix(1.0 - 0.5*aa.z, effRatio, kernelLerp), exposure, kernelCenter);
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
        tsrHistory(resurrectedColor, historyKernel) * tsrExposure(params.preExposure.z),
        vec3<f32>(TSR_MAX_10_BIT_FLOAT),
      );
    } else {
      reprojected = min(
        tsrHistory(previousColor, historyKernel) * tsrExposure(params.preExposure.y),
        vec3<f32>(TSR_MAX_10_BIT_FLOAT),
      );
    }
    let clampedHistory = clamp(reprojected, filtered.low, filtered.high);
    let blendClamped = (1.0 - disableClamp)*tsrHdrWeight4(clampedHistory, exposure);
    let blendRaw = disableClamp*tsrHdrWeight4(reprojected, exposure);
    let blendSum = blendClamped + blendRaw;
    let history = select(clampedHistory, clampedHistory + (reprojected - clampedHistory)*(blendRaw/blendSum), blendSum > 0.0);
    let amplitude = clamp(1.0 - TSR_VELOCITY_SAMPLE_COUNT*h, 0.0, 1.0);
    let historyLuma = history.r + 2.0*history.g + history.b;
    let currentLuma = current.r + 2.0*current.g + current.b;
    let stability = abs(currentLuma - historyLuma)/max(max(currentLuma, historyLuma), 1e-4);
    prevWeight = min(prevWeight, max(1.0 - amplitude*saturate(speed), stability));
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

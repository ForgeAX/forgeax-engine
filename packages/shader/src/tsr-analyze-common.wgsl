struct TsrAnalysisResult {
  @location(0) input: vec4<f32>,
  @location(1) history: vec4<f32>,
  @location(2) moire: vec4<f32>,
  @location(3) decimate: vec4<f32>,
};

fn tsrRand3dPcg16(p: vec3<i32>) -> vec3<u32> {
  var v = vec3<u32>(p) * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v >> vec3<u32>(16u);
}

fn tsrLoadDilated(p: vec2<i32>) -> vec4<f32> {
  return textureLoad(dilated, clamp(p, vec2<i32>(0), vec2<i32>(params.inputSize) - 1), 0);
}

fn tsrEdgePair(center: vec2<f32>, pixel: vec2<i32>, offset: vec2<i32>, dilatedOrigin: vec2<i32>) -> f32 {
  let offF = vec2<f32>(offset);
  let a = center - tsrAnalyzeDilatedMotion(pixel + offset, dilatedOrigin) * params.inputSize;
  let b = center - tsrAnalyzeDilatedMotion(pixel - offset, dilatedOrigin) * params.inputSize;
  let overlapA = 1.0 - dot(saturate(abs(a * offF)), vec2<f32>(1.0));
  let overlapB = 1.0 - dot(saturate(abs(b * (-offF))), vec2<f32>(1.0));
  return min(overlapA, overlapB);
}

fn tsrNeighbourhoodEdge(pixel: vec2<i32>, dilatedOrigin: vec2<i32>) -> f32 {
  let center = tsrAnalyzeDilatedMotion(pixel, dilatedOrigin) * params.inputSize;
  let e0 = tsrEdgePair(center, pixel, vec2<i32>(-1, -1), dilatedOrigin);
  let e1 = tsrEdgePair(center, pixel, vec2<i32>(0, -1), dilatedOrigin);
  let e2 = tsrEdgePair(center, pixel, vec2<i32>(1, -1), dilatedOrigin);
  let e3 = tsrEdgePair(center, pixel, vec2<i32>(-1, 0), dilatedOrigin);
  return saturate(min(min(e0, e1), min(e2, e3)) * 1.1);
}

fn tsrCatmullGuide(uv: vec2<f32>) -> vec4<f32> {
  let size = vec2<f32>(textureDimensions(previousGuide));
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
  let high = max((params.previousInputSize - 0.5) * inverse, low);
  let center = 1.0 - w0.x - w3.x - w0.y - w3.y;
  return
    textureSampleLevel(previousGuide, linearSampler, clamp(centerUv + vec2<f32>(-inverse.x, tap.y), low, high), 0.0) * w0.x +
    textureSampleLevel(previousGuide, linearSampler, clamp(centerUv + vec2<f32>(2.0 * inverse.x, tap.y), low, high), 0.0) * w3.x +
    textureSampleLevel(previousGuide, linearSampler, clamp(centerUv + tap, low, high), 0.0) * center +
    textureSampleLevel(previousGuide, linearSampler, clamp(centerUv + vec2<f32>(tap.x, -inverse.y), low, high), 0.0) * w0.y +
    textureSampleLevel(previousGuide, linearSampler, clamp(centerUv + vec2<f32>(tap.x, 2.0 * inverse.y), low, high), 0.0) * w3.y;
}

struct TsrAtomicOcclusionDecision {
  isParallaxDisocclusion: bool,
  holeFillingPixelVelocity: vec2<f32>,
  canHoleFill: bool,
};

fn tsrProcessPrevAtomicSamples(
  prevViewportUv: vec2<f32>,
  motionUv: vec2<f32>,
  prevDeviceZ: f32,
  deviceZError: f32,
  isOffScreen: bool,
) -> TsrAtomicOcclusionDecision {
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let inputExtent = tsrAtomicInputExtent(params);
  let extentF = vec2<f32>(inputExtent);
  let prevInputBufferUv = prevViewportUv * (vec2<f32>(viewportMax) / extentF);
  let coord = prevInputBufferUv * extentF - vec2<f32>(0.5);
  let baseI = vec2<i32>(floor(coord));
  let frac = coord - vec2<f32>(baseI);

  let worldDepth = tsrConvertFromDeviceZ(prevDeviceZ, params.depthModel, params.projectionZ);
  let worldDepthError = abs(
    worldDepth - tsrConvertFromDeviceZ(clamp(prevDeviceZ + deviceZError, 0.0, 1.999), params.depthModel, params.projectionZ),
  );
  let isOrtho = params.depthModel.z > 0.0;

  var parallaxRejectionMask = 0.0;
  var hasAnyValidPixel = false;
  var hasNonZeroTap = false;
  var encodedHoleFillingVelocity = 0u;
  var closestOrthoZ = 0.0;

  for (var i = 0u; i < 4u; i++) {
    let ox = i32(i & 1u);
    let oy = i32((i >> 1u) & 1u);
    let weight = select(1.0 - frac.x, frac.x, ox != 0) * select(1.0 - frac.y, frac.y, oy != 0);
    let tapI = baseI + vec2<i32>(ox, oy);
    let validPixelPos = all(tapI >= vec2<i32>(0)) && all(vec2<u32>(tapI) < viewportMax);
    let tapU = vec2<u32>(max(tapI, vec2<i32>(0)));
    let s0 = select(0u, tsrAnalyzeLoadPrevAtomic(tapU, 0u, inputExtent), all(tapI >= vec2<i32>(0)));
    let s1 = select(0u, tsrAnalyzeLoadPrevAtomic(tapU, 1u, inputExtent), all(tapI >= vec2<i32>(0)) && isOrtho);

    var historyClosestZ = 0.0;
    if (isOrtho) {
      let sampleEncoded = ((s0 & 0x1ffu) << 9u) | (s1 & 0x1ffu);
      historyClosestZ = f32((s0 & 0xfffffe00u) >> 9u) * (1.0 / 8388607.0);
      if (validPixelPos && (historyClosestZ > closestOrthoZ ||
          (historyClosestZ == closestOrthoZ && sampleEncoded > encodedHoleFillingVelocity))) {
        closestOrthoZ = historyClosestZ;
        encodedHoleFillingVelocity = sampleEncoded;
      }
    } else {
      historyClosestZ = unpack2x16float((s0 >> TSR_HOLE_FILL_BITS) & 0x3fffu).x;
      if (validPixelPos && s0 > encodedHoleFillingVelocity) {
        encodedHoleFillingVelocity = s0;
      }
    }

    hasAnyValidPixel = hasAnyValidPixel || validPixelPos;
    hasNonZeroTap = hasNonZeroTap || (validPixelPos && s0 != 0u);
    if (validPixelPos) {
      let histWorldDepth = tsrConvertFromDeviceZ(historyClosestZ, params.depthModel, params.projectionZ);
      let radius = params.depthModel.x * histWorldDepth + params.depthModel.y;
      let eps = max(radius * 6.0 + worldDepthError, 1e-6);
      let depthRej = saturate(2.0 - abs(histWorldDepth - worldDepth) / eps);
      parallaxRejectionMask += weight * depthRej;
    }
  }

  let holePolar = tsrDecodeHoleFillingVelocityPolar(encodedHoleFillingVelocity);
  let holeAngle = holePolar.x;
  let holeLen = holePolar.y;
  let encodableLen = holeLen < tsrMaxEncodableHoleFillLength();
  let holeCart = tsrCartesianHoleFillingVelocity(holePolar);
  let canHoleFill = hasNonZeroTap && encodableLen;

  if (hasAnyValidPixel && encodableLen) {
    let anglePrec = 2.0 * TSR_HOLE_FILL_PI / 32.0;
    let pixelVel = motionUv * params.inputSize;
    let velPolar = tsrPolarHoleFillingVelocity(pixelVel);
    let velAngle = velPolar.x;
    let velLen = velPolar.y;
    let cartPrec = anglePrec * velLen;
    let lenDiff = abs(holeLen - velLen) - 2.0;
    var angleDiff = abs(velAngle - holeAngle);
    angleDiff = min(angleDiff, 2.0 * TSR_HOLE_FILL_PI - angleDiff);
    let velDiff = length(holeCart - pixelVel);
    let angleCmp = saturate(2.0 - angleDiff / anglePrec);
    let lenCmp = saturate(1.0 + (1.0 / TSR_HOLE_FILL_LENGTH_PRECISION) - lenDiff);
    let minPolar = min(lenCmp, angleCmp);
    let minCart = saturate(1.0 + cartPrec - velDiff);
    let minMask = mix(minCart, minPolar, saturate(min(holeLen, velLen) - 2.0));
    parallaxRejectionMask = max(parallaxRejectionMask, minMask);
  }

  return TsrAtomicOcclusionDecision(
    !isOffScreen && parallaxRejectionMask < 0.5,
    holeCart,
    canHoleFill,
  );
}

fn tsrAnalyze(pixel: vec2<i32>, dilatedOrigin: vec2<i32>) -> TsrAnalysisResult {
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize;
  let currentUv = uv + params.jitter;
  let dilatedTuple = tsrLoadDilated(pixel);
  let dilatedEdge = textureLoad(dilatedEdgeTex, pixel, 0);
  let inputGeometry = TsrGeometry(dilatedTuple, dilatedEdge.b > 0.5);
  var geometry = inputGeometry;
  var usedCoverage = false;
  if (params.hasCoverage != 0u) {
    let ratio = vec2<f32>(textureDimensions(coverage)) / params.inputSize;
    let scale = max(ratio.x, ratio.y);
    let radius = min(3, i32(ceil(scale))) + i32(ceil(max(scale - 1.0, 0.0) * 0.5));
    let full = tsrClosestTemporal(coverage, currentUv, radius);
    if (full.packed.z >= 0.0) {
      geometry = full;
      usedCoverage = true;
    }
    let inputTemporal = unpackSceneTemporalV1(inputGeometry.packed);
    if (inputTemporal.validDepth && (!inputTemporal.motionValid || inputTemporal.reactive >= 1.0)) {
      geometry = inputGeometry;
      usedCoverage = false;
    }
  }
  let temporal = unpackSceneTemporalV1(geometry.packed);
  let prevLayout = tsrDecodePreviousTemporalLayout(params, textureDimensions(previousTemporal));

  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let rfIdx = u32(pixel.y) * viewportMax.x + u32(pixel.x);
  let rfIn = select(vec4<u32>(0u), tsrAnalyzeLoadRf(rfIdx), tsrAnalyzeHasAtomics());
  let hasRfFromDilate = tsrDecodeFeatureFlags(params.resurrection.z).reprojectionField && tsrAnalyzeHasAtomics() && (rfIn.z & 0x03fffff0u) != 0u && !usedCoverage;

  var origMotionUv = temporal.motionUv;
  var expectedPrevDepth = select(
    0.0,
    tsrExpectedPrevDepth(uv, temporal.viewDepth, params.depthModel, params.clipToPrevClip, params.projectionZ),
    temporal.validDepth,
  );
  var prevDeviceZ = select(
    0.0,
    tsrConvertToDeviceZ(expectedPrevDepth, params.depthModel, params.projectionZ),
    temporal.validDepth,
  );
  var deviceZError = 0.0;
  let rfInvalidMotion = hasRfFromDilate && rfIn.x == SCENE_VELOCITY_INVALID_MOTION;
  if (hasRfFromDilate && !rfInvalidMotion && rfIn.x != 0u) {
    origMotionUv = decodeSceneVelocity(rfIn.x);
    prevDeviceZ = select(0.0, tsrUnpackPrevDeviceZ(rfIn.w), temporal.validDepth);
    expectedPrevDepth = select(
      0.0,
      tsrConvertFromDeviceZ(prevDeviceZ, params.depthModel, params.projectionZ),
      temporal.validDepth,
    );
    let pxZErr = select(0.0, tsrPixelDeviceZErrorAtDeviceZ(prevDeviceZ, params.depthModel, params.projectionZ), temporal.validDepth);
    deviceZError = select(0.0, tsrDecodeDeviceZError(pxZErr, rfIn.w & 0xffu), temporal.validDepth);
  } else if (!temporal.validDepth) {
    let skyRotClip = params.rotationalClipToPrevClip * tsrClipAtDepth(
      vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0),
      select(1e4, params.depthModel.z, params.depthModel.z > 0.0),
      params.projectionZ,
    );
    let skyPrevUv = select(uv, tsrScreenToUv(skyRotClip.xy / skyRotClip.w), abs(skyRotClip.w) >= 1e-6);
    origMotionUv = uv - skyPrevUv;
  }

  let origPrevUv = uv - origMotionUv;
  // Missing previous pose (!temporal.motionValid or rfInvalidMotion) is an explicit hard veto.
  let isOffScreen =
    params.historyValid == 0u || !tsrInside(origPrevUv) || !temporal.motionValid || rfInvalidMotion;

  // Fetch Guide and Moire strictly at the original dilated motion vector before hole-fill rewrite.
  var guideSamplePrevUv = origPrevUv;
  var isParallaxDisocclusion = false;
  var doHoleFill = false;
  var holeFillMotionUv = origMotionUv;

  if (hasRfFromDilate) {
    if (temporal.validDepth) {
      let atomicDec = tsrProcessPrevAtomicSamples(
        origPrevUv,
        origMotionUv,
        prevDeviceZ,
        deviceZError,
        isOffScreen,
      );
      isParallaxDisocclusion = atomicDec.isParallaxDisocclusion;
      if (atomicDec.canHoleFill && atomicDec.isParallaxDisocclusion) {
        let candidateMotionUv = atomicDec.holeFillingPixelVelocity / max(params.inputSize, vec2<f32>(1.0));
        if (tsrInside(uv - candidateMotionUv)) {
          doHoleFill = true;
          holeFillMotionUv = candidateMotionUv;
        }
      }
    } else if (!isOffScreen) {
      // Sky / invalid-depth background on atomic path checks whether any foreground occluder covered origPrevUv.
      let skyAtomicDec = tsrProcessPrevAtomicSamples(origPrevUv, origMotionUv, 0.0, 0.0, isOffScreen);
      isParallaxDisocclusion = skyAtomicDec.isParallaxDisocclusion;
    }
  } else {
    let prevTempCheck = tsrReprojectWithExpectedDepth(
      temporal, previousTemporal, uv, origMotionUv, expectedPrevDepth, params.depthModel,
      params.rotationalClipToPrevClip, params.projectionZ, geometry.depthEdge,
      prevLayout.prevJitter, prevLayout.prevExtentF, prevLayout.velScaleF,
    );
    isParallaxDisocclusion = !isOffScreen && !prevTempCheck.matches;
  }

  let previousGuideUv = guideSamplePrevUv * params.previousInputSize /
    vec2<f32>(textureDimensions(previousGuide));
  let valid = params.historyValid != 0u && params.analysisValid != 0u && !isOffScreen && !isParallaxDisocclusion;
  let maxIn = vec2<i32>(params.inputSize) - vec2<i32>(1);
  let inputGcs = tsrLinearToGcs(
    textureLoad(scene, clamp(pixel, vec2<i32>(0), maxIn), 0).rgb *
      tsrSceneToExposed(params.flicker.z, params.preExposure.x),
  );
  let historyExposureRatio = tsrExposureRatio(params.flicker.z, params.flicker.w);
  var reprojectedGuide = vec4<f32>(0.0);
  if (params.analysisValid != 0u) {
    reprojectedGuide = tsrCatmullGuide(previousGuideUv);
  }
  let oldGuide = tsrCorrectGcsExposure(reprojectedGuide.rgb, historyExposureRatio);
  var reprojectedMoire = vec4<f32>(0.0);
  if (params.analysisValid != 0u && params.flicker.x > 0.0) {
    let moireTexDims = textureDimensions(previousMoire);
    let moireSize = vec2<f32>(moireTexDims);
    let random = vec2<f32>(tsrRand3dPcg16(vec3<i32>(pixel, i32(params.frameIndex % 8u))).xy) * (1.0 / 65536.0);
    let moireUv = guideSamplePrevUv * params.previousInputSize / moireSize + (random - 0.5) / moireSize;
    reprojectedMoire = tsrCorrectMoireExposure(
      textureLoad(previousMoire, tsrPrevInputPixel(moireUv, params.previousInputSize, moireTexDims), 0),
      historyExposureRatio,
    );
  }
  let preliminary = dilatedEdge.r;
  var velocityEdge = 1.0;
  if (dilatedEdge.g > 0.5) {
    velocityEdge = select(tsrNeighbourhoodEdge(pixel, dilatedOrigin), preliminary, preliminary > 0.9);
  }
  let historyUncertainty = select(0.0, reprojectedGuide.a, params.historyValid != 0u && params.analysisValid != 0u);

  let flags = tsrDecodeFeatureFlags(params.resurrection.z);
  let hasPixelAnim = flags.pixelAnimationClamp && temporal.validDepth && temporal.hasPixelAnimation;
  let decimateBitMask =
    select(0u, 0x01u, isOffScreen) |
    select(0u, 0x02u, isParallaxDisocclusion) |
    select(0u, 0x04u, hasPixelAnim) |
    select(0u, 0x08u, doHoleFill);

  if (hasRfFromDilate) {
    let isOrtho = params.depthModel.z > 0.0;
    let currDeviceZ = select(
      0.0,
      tsrConvertToDeviceZ(temporal.viewDepth, params.depthModel, params.projectionZ),
      temporal.validDepth,
    );
    let outVec = select(rfIn.x, encodeSceneVelocity(holeFillMotionUv), doHoleFill);
    // Hole-filled disoccluded pixels extrude neighbor velocity and disable Jacobian distortion (0x2x2).
    let outJac = select(rfIn.y, TSR_ZERO_ENCODED_JACOBIAN, doHoleFill);
    let outStatus = (rfIn.z & (TSR_RF_BOUNDARY_MASK | TSR_RF_FLAG_TRUSTED_JACOBIAN)) |
      select(0u, TSR_RF_FLAG_OFFSCREEN, isOffScreen) |
      select(0u, TSR_RF_FLAG_DISOCCLUDED, isParallaxDisocclusion) |
      select(0u, TSR_RF_FLAG_PIXEL_ANIM, hasPixelAnim) |
      select(0u, TSR_RF_FLAG_HOLE_FILLED, doHoleFill);
    tsrAnalyzeStoreRf(rfIdx, vec4<u32>(outVec, outJac, outStatus, tsrPackRfPrevAndCurrZ(prevDeviceZ, currDeviceZ, isOrtho)));
  }

  return TsrAnalysisResult(
    vec4<f32>(inputGcs, 1.0),
    vec4<f32>(oldGuide, select(0.0, 1.0, valid)),
    reprojectedMoire,
    vec4<f32>(velocityEdge, historyUncertainty, f32(decimateBitMask) * (1.0 / 255.0), 0.0),
  );
}

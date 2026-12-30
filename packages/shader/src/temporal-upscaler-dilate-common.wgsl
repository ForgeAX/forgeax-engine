struct TemporalUpscalerDilateResult {
  @location(0) dilated: vec4<f32>,
  @location(1) edge: vec4<f32>,
};

struct TemporalUpscalerDilateExtended {
  result: TemporalUpscalerDilateResult,
  rfWord: vec4<u32>,
  bestPrevZ: f32,
  bestHasPrevZ: bool,
  bestValidMotion: bool,
};

fn temporalUpscalerDeviceZAtDepth(depth: f32) -> f32 {
  return temporalUpscalerConvertToDeviceZ(depth, params.depthModel, params.projectionZ);
}
fn temporalUpscalerTupleDepth(packed: vec4<f32>) -> f32 { return max(exp2(packed.z) - 1.0, 1e-6); }
fn temporalUpscalerDeviceZ(packed: vec4<f32>) -> f32 {
  return select(temporalUpscalerDeviceZAtDepth(temporalUpscalerTupleDepth(packed)), 0.0, packed.z < 0.0);
}
fn temporalUpscalerPixelDeviceZError(packed: vec4<f32>) -> f32 {
  let depth = temporalUpscalerTupleDepth(packed);
  let radius = params.depthModel.x * depth + params.depthModel.y;
  return select(
    abs(temporalUpscalerDeviceZAtDepth(depth + radius * 2.0) - temporalUpscalerDeviceZAtDepth(depth)), 0.0, packed.z < 0.0);
}

fn temporalUpscalerLoadTemporal(p: vec2<i32>) -> vec4<f32> {
  return loadSceneTemporal(clamp(p, vec2<i32>(0), vec2<i32>(textureDimensions(sceneTemporal)) - 1));
}

fn temporalUpscalerDilateLoadGlobalZ(p: vec2<i32>, origin: vec2<i32>) -> f32 {
  let local = p - origin;
  if (all(local >= vec2<i32>(0)) && all(local < vec2<i32>(10))) {
    return temporalUpscalerDilateZSample(p, origin);
  }
  return temporalUpscalerDeviceZ(temporalUpscalerLoadTemporal(p));
}

struct TemporalUpscalerClosest {
  packed: vec4<f32>,
  z: f32,
  prevZ: f32,
  hasPrevZ: bool,
  offset: vec2<i32>,
  key: i32,
};

fn temporalUpscalerIsMoving(tuple: vec4<f32>, pixel: vec2<i32>) -> f32 {
  let temporal = unpackSceneTemporalV1(tuple);
  if (!temporal.validDepth) { return 0.0; }
  if (!temporal.motionValid) { return 1.0; }
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize;
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = temporalUpscalerClipAtDepth(ndc, temporal.viewDepth, params.projectionZ);
  let staticClip = params.clipToPrevClip * clip;
  let rotationalClip = params.rotationalClipToPrevClip * clip;
  if (abs(staticClip.w) < 1e-6 || abs(rotationalClip.w) < 1e-6) { return 0.0; }
  let staticUv = temporalUpscalerScreenToUv(staticClip.xy / staticClip.w);
  let rotationalUv = temporalUpscalerScreenToUv(rotationalClip.xy / rotationalClip.w);
  let worldPixels = length((uv - temporal.motionUv - staticUv) * params.inputSize);
  let parallaxPixels = length((rotationalUv - staticUv) * params.inputSize);
  let moving = max(saturate(worldPixels * 0.5 - 1.0),
    saturate(parallaxPixels * params.flicker.y - 0.5));
  return select(moving, 1.0, temporal.reactive > 0.0);
}

fn temporalUpscalerConsiderZ(
  best: ptr<function, TemporalUpscalerClosest>,
  candidate: vec4<f32>,
  z: f32,
  prevZ: f32,
  hasPrevZ: bool,
  offset: vec2<i32>,
) {
  let key = (1 + offset.x) + 4 * (1 + offset.y);
  let candTemporal = unpackSceneTemporalV1(candidate);
  if (candTemporal.motionValid && (z > (*best).z || (z == (*best).z && key > (*best).key))) {
    (*best).packed = candidate;
    (*best).z = z;
    (*best).prevZ = prevZ;
    (*best).hasPrevZ = hasPrevZ;
    (*best).offset = offset;
    (*best).key = key;
  }
}

fn temporalUpscalerDilatePair(
  best: ptr<function, TemporalUpscalerClosest>,
  center: vec2<i32>,
  origin: vec2<i32>,
  offset: vec2<i32>,
  error: f32,
) {
  let pa = center + offset;
  let pb = center - offset;
  let za = temporalUpscalerDilateZSample(pa, origin);
  let zb = temporalUpscalerDilateZSample(pb, origin);
  if ((za + zb) * 0.5 - (*best).z > max(abs(zb - za) * 0.25, error)) {
    let auxA = temporalUpscalerDilateAuxSample(pa, origin);
    let auxB = temporalUpscalerDilateAuxSample(pb, origin);
    temporalUpscalerConsiderZ(best, temporalUpscalerDilateSample(pa, origin), za, auxA.prevDeviceZ, auxA.hasPrevDeviceZ, offset);
    temporalUpscalerConsiderZ(best, temporalUpscalerDilateSample(pb, origin), zb, auxB.prevDeviceZ, auxB.hasPrevDeviceZ, -offset);
  }
}

struct TemporalUpscalerDilateJacobian {
  col0: vec2<f32>,
  col1: vec2<f32>,
  depthError: f32,
  valid: bool,
};

fn temporalUpscalerDilateBilateralAxes(
  center: vec2<i32>,
  origin: vec2<i32>,
  maxInput: vec2<i32>,
  centerTuple: vec4<f32>,
  zc: f32,
  dirE: vec2<i32>,
  dirS: vec2<i32>,
) -> TemporalUpscalerDilateJacobian {
  let pE = clamp(center + dirE, vec2<i32>(0), maxInput);
  let pW = clamp(center - dirE, vec2<i32>(0), maxInput);
  let pS = clamp(center + dirS, vec2<i32>(0), maxInput);
  let pN = clamp(center - dirS, vec2<i32>(0), maxInput);

  let tE = temporalUpscalerDilateSample(pE, origin);
  let tW = temporalUpscalerDilateSample(pW, origin);
  let tS = temporalUpscalerDilateSample(pS, origin);
  let tN = temporalUpscalerDilateSample(pN, origin);

  let decE = unpackSceneTemporalV1(tE);
  let decW = unpackSceneTemporalV1(tW);
  let decS = unpackSceneTemporalV1(tS);
  let decN = unpackSceneTemporalV1(tN);
  let okE = any(pE != center) && decE.validDepth && decE.motionValid;
  let okW = any(pW != center) && decW.validDepth && decW.motionValid;
  let okS = any(pS != center) && decS.validDepth && decS.motionValid;
  let okN = any(pN != center) && decN.validDepth && decN.motionValid;

  let zE = select(zc, temporalUpscalerDilateZSample(pE, origin), okE);
  let zW = select(zc, temporalUpscalerDilateZSample(pW, origin), okW);
  let zS = select(zc, temporalUpscalerDilateZSample(pS, origin), okS);
  let zN = select(zc, temporalUpscalerDilateZSample(pN, origin), okN);

  let varEW = select(1e6, abs(zc - (zE + zW) * 0.5), okE && okW);
  let varSN = select(1e6, abs(zc - (zS + zN) * 0.5), okS && okN);
  let dE = select(1e6, abs(zE - zc), okE);
  let dW = select(1e6, abs(zW - zc), okW);
  let dEW = select(1e6, abs(zE - zW), okE && okW);
  let dS = select(1e6, abs(zS - zc), okS);
  let dN = select(1e6, abs(zN - zc), okN);
  let dSN = select(1e6, abs(zS - zN), okS && okN);

  let minDerivE = min(dEW, min(dE, dW));
  let minDerivS = min(dSN, min(dS, dN));
  let distScale = length(vec2<f32>(dirE));
  let zErr = max(temporalUpscalerPixelDeviceZErrorAtDeviceZ(zc, params.depthModel, params.projectionZ) * distScale, 1e-6);
  let finalDerivE = max(min(max(minDerivE, zErr), max(minDerivS, 8.0 * zErr)), 1e-6);
  let finalDerivS = max(min(max(minDerivS, zErr), max(minDerivE, 8.0 * zErr)), 1e-6);

  var wE = select(0.0, saturate(1.5 - min(dE, varEW) / finalDerivE), okE);
  var wW = select(0.0, saturate(1.5 - min(dW, varEW) / finalDerivE), okW);
  var wS = select(0.0, saturate(1.5 - min(dS, varSN) / finalDerivS), okS);
  var wN = select(0.0, saturate(1.5 - min(dN, varSN) / finalDerivS), okN);

  let sumEW = wE + wW;
  let sumSN = wS + wN;
  let okEW = sumEW > 1e-5;
  let okSN = sumSN > 1e-5;
  if (!okEW && !okSN) {
    return TemporalUpscalerDilateJacobian(vec2<f32>(0.0), vec2<f32>(0.0), 0.0, false);
  }
  wE = select(0.0, wE / max(sumEW, 1e-6), okEW);
  wW = select(0.0, wW / max(sumEW, 1e-6), okEW);
  wS = select(0.0, wS / max(sumSN, 1e-6), okSN);
  wN = select(0.0, wN / max(sumSN, 1e-6), okSN);

  let vc = centerTuple.xy * params.inputSize;
  let vE = tE.xy * params.inputSize;
  let vW = tW.xy * params.inputSize;
  let vS = tS.xy * params.inputSize;
  let vN = tN.xy * params.inputSize;
  let jE = (vE - vc) * wE + (vc - vW) * wW;
  let jS = (vS - vc) * wS + (vc - vN) * wN;
  let depthErr = max(
    select(0.0, abs(zE - zc) * wE + abs(zW - zc) * wW, okEW),
    select(0.0, abs(zS - zc) * wS + abs(zN - zc) * wN, okSN),
  );
  return TemporalUpscalerDilateJacobian(jE, jS, depthErr, true);
}

fn temporalUpscalerComputeDilationJacobian(
  center: vec2<i32>,
  origin: vec2<i32>,
  ownTuple: vec4<f32>,
  ownZ: f32,
) -> TemporalUpscalerDilateJacobian {
  let ownTemporal = unpackSceneTemporalV1(ownTuple);
  if (!ownTemporal.validDepth || !ownTemporal.motionValid || ownZ <= 0.0) {
    return TemporalUpscalerDilateJacobian(vec2<f32>(0.0), vec2<f32>(0.0), 0.0, false);
  }
  let maxInput = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let card = temporalUpscalerDilateBilateralAxes(center, origin, maxInput, ownTuple, ownZ, vec2<i32>(1, 0), vec2<i32>(0, 1));
  if (card.valid) {
    return card;
  }
  let diag = temporalUpscalerDilateBilateralAxes(center, origin, maxInput, ownTuple, ownZ, vec2<i32>(1, 1), vec2<i32>(-1, 1));
  if (diag.valid) {
    return TemporalUpscalerDilateJacobian(
      (diag.col0 - diag.col1) * 0.5,
      (diag.col0 + diag.col1) * 0.5,
      diag.depthError,
      true,
    );
  }
  return TemporalUpscalerDilateJacobian(vec2<f32>(0.0), vec2<f32>(0.0), 0.0, false);
}

fn temporalUpscalerDepthBilinearTap(p: vec2<i32>, side: vec2<i32>, origin: vec2<i32>) -> f32 {
  return 0.5 * (temporalUpscalerDilateLoadGlobalZ(p, origin) + temporalUpscalerDilateLoadGlobalZ(p + side, origin));
}

fn temporalUpscalerComputeDilationBoundary(
  pixel: vec2<i32>,
  origin: vec2<i32>,
  ownMotionUv: vec2<f32>,
  dilatedMotionUv: vec2<f32>,
  reprojFieldEnabled: bool,
) -> vec2<f32> {
  let fullBoundary = vec2<f32>(0.0, 1.0);
  if (!reprojFieldEnabled) { return fullBoundary; }
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize;
  let prevUv = uv - dilatedMotionUv;
  let offscreen = any(prevUv < vec2<f32>(0.0)) || any(prevUv > vec2<f32>(1.0));
  let velDiffPx = (ownMotionUv - dilatedMotionUv) * params.inputSize;
  let ratio = temporalUpscalerInputResolutionFraction(params);
  let threshRoot = max(0.125 * ratio, 1.0 / 64.0);
  if (offscreen || dot(velDiffPx, velDiffPx) <= threshRoot * threshRoot) {
    return fullBoundary;
  }

  let zC = temporalUpscalerDilateZSample(pixel, origin);
  let zN = temporalUpscalerDilateZSample(pixel + vec2<i32>(0, -1), origin);
  let zS = temporalUpscalerDilateZSample(pixel + vec2<i32>(0, 1), origin);
  let zE = temporalUpscalerDilateZSample(pixel + vec2<i32>(1, 0), origin);
  let zW = temporalUpscalerDilateZSample(pixel + vec2<i32>(-1, 0), origin);
  let zNE = temporalUpscalerDilateZSample(pixel + vec2<i32>(1, -1), origin);
  let zNW = temporalUpscalerDilateZSample(pixel + vec2<i32>(-1, -1), origin);
  let zSE = temporalUpscalerDilateZSample(pixel + vec2<i32>(1, 1), origin);
  let zSW = temporalUpscalerDilateZSample(pixel + vec2<i32>(-1, 1), origin);

  let varH = abs(0.5 * (zNE + zNW) - zN) + abs(0.5 * (zE + zW) - zC) + abs(0.5 * (zSE + zSW) - zS);
  let varV = abs(0.5 * (zNE + zSE) - zE) + abs(0.5 * (zN + zS) - zC) + abs(0.5 * (zNW + zSW) - zW);
  let diffN = abs(zN - zC);
  let diffS = abs(zS - zC);
  let diffE = abs(zE - zC);
  let diffW = abs(zW - zC);
  let browseV = varH > varV;
  var direction = vec2<i32>(1, 0);
  var side = vec2<i32>(0, select(1, -1, diffN > diffS));
  var edgeInput = select(zS, zN, diffN > diffS);
  if (browseV) {
    direction = vec2<i32>(0, 1);
    side = vec2<i32>(select(1, -1, diffW > diffE), 0);
    edgeInput = select(zE, zW, diffW > diffE);
  }
  if (abs(edgeInput - zC) <= 1e-7) { return fullBoundary; }

  let merged = 0.5 * (edgeInput + zC);
  let band = 0.25 * abs(edgeInput - zC);
  let minZ = merged - band;
  let maxZ = merged + band;
  let edgeHigher = edgeInput > zC;
  var stopMinP = false;
  var stopMaxP = false;
  var stopMinN = false;
  var stopMaxN = false;
  var lenP = 3;
  var lenN = 3;
  for (var i = 1; i <= 3; i++) {
    let sP = temporalUpscalerDepthBilinearTap(pixel + direction * i, side, origin);
    let sN = temporalUpscalerDepthBilinearTap(pixel - direction * i, side, origin);
    let byMinP = sP < minZ && !stopMaxP;
    let byMaxP = sP > maxZ && !stopMinP;
    let byMinN = sN < minZ && !stopMaxN;
    let byMaxN = sN > maxZ && !stopMinN;
    stopMinP = stopMinP || byMinP;
    stopMaxP = stopMaxP || byMaxP;
    stopMinN = stopMinN || byMinN;
    stopMaxN = stopMaxN || byMaxN;
    lenP -= select(0, 1, stopMinP || stopMaxP);
    lenN -= select(0, 1, stopMinN || stopMaxN);
  }
  let incP = select(stopMinP, stopMaxP, edgeHigher);
  let incN = select(stopMinN, stopMaxN, edgeHigher);
  let decP = select(stopMaxP, stopMinP, edgeHigher);
  let decN = select(stopMaxN, stopMinN, edgeHigher);

  let fMaxInv = 0.25;
  let fLenP = f32(lenP);
  let fLenN = f32(lenN);
  let fEdgeInv = 1.0 / (1.0 + fLenN + fLenP);
  let stepInv = max(fEdgeInv, fMaxInv);

  var maxDist = 1.0;
  var maxInc = 0.0;
  if (decP && decN) {
    maxDist = (min(fLenP, fLenN) + 0.5) * fMaxInv;
    maxInc = select(select(0.0, fMaxInv, fLenN < fLenP), -fMaxInv, fLenP < fLenN);
  } else if (decP) {
    maxDist = (fLenP + 0.5) * stepInv;
    maxInc = -stepInv;
  } else if (decN) {
    maxDist = (fLenN + 0.5) * stepInv;
    maxInc = stepInv;
  }

  var minDist = 0.0;
  var minInc = 0.0;
  if (incP && incN) {
    minDist = 1.0 - (min(fLenP, fLenN) + 0.5) * fMaxInv;
    minInc = select(select(0.0, -fMaxInv, fLenN < fLenP), fMaxInv, fLenP < fLenN);
  } else if (incP) {
    minDist = 1.0 - (fLenP + 0.5) * stepInv;
    minInc = stepInv;
  } else if (incN) {
    minDist = 1.0 - (fLenN + 0.5) * stepInv;
    minInc = -stepInv;
  }
  minDist = max(minDist, 1.0 / 1023.0);

  let dilateAmount = 0.5;
  let distToEdge = max(minDist, min(maxDist, dilateAmount));
  var edgeInc = select(0.0, maxInc, maxDist <= dilateAmount);
  edgeInc = select(edgeInc, minInc, minDist > dilateAmount);

  let fSide = vec2<f32>(side);
  let fDirP = vec2<f32>(abs(fSide.y), abs(fSide.x));
  let edgeDir = normalize(fSide + fDirP * edgeInc);
  let kCorner = clamp(sign(edgeDir), vec2<f32>(0.0), vec2<f32>(1.0));
  let ePos = vec2<f32>(0.5, 0.5) + fSide * (0.5 - distToEdge);
  let kFromEdge = dot(kCorner - ePos, edgeDir);
  return kFromEdge * edgeDir;
}

fn temporalUpscalerDilateExtended(pixel: vec2<i32>, origin: vec2<i32>) -> TemporalUpscalerDilateExtended {
  let center = pixel;
  let own = temporalUpscalerDilateSample(center, origin);
  let ownZ = temporalUpscalerDilateZSample(center, origin);
  let ownAux = temporalUpscalerDilateAuxSample(center, origin);
  var best = TemporalUpscalerClosest(own, ownZ, ownAux.prevDeviceZ, ownAux.hasPrevDeviceZ, vec2<i32>(0, 0), 5);
  let ownTemporal = unpackSceneTemporalV1(own);
  let vetoed = ownTemporal.validDepth && (!ownTemporal.motionValid || ownTemporal.reactive >= 1.0);
  if (!vetoed) {
    let error = temporalUpscalerPixelDeviceZError(own);
    temporalUpscalerDilatePair(&best, center, origin, vec2<i32>(1, 0), error);
    temporalUpscalerDilatePair(&best, center, origin, vec2<i32>(0, 1), error);
    temporalUpscalerDilatePair(&best, center, origin, vec2<i32>(1, 1), error);
    temporalUpscalerDilatePair(&best, center, origin, vec2<i32>(1, -1), error);
  }
  let z00 = temporalUpscalerDilateSample(center + vec2<i32>(-1, -1), origin).z;
  let z10 = temporalUpscalerDilateSample(center + vec2<i32>(0, -1), origin).z;
  let z20 = temporalUpscalerDilateSample(center + vec2<i32>(1, -1), origin).z;
  let z01 = temporalUpscalerDilateSample(center + vec2<i32>(-1, 0), origin).z;
  let z21 = temporalUpscalerDilateSample(center + vec2<i32>(1, 0), origin).z;
  let z02 = temporalUpscalerDilateSample(center + vec2<i32>(-1, 1), origin).z;
  let z12 = temporalUpscalerDilateSample(center + vec2<i32>(0, 1), origin).z;
  let z22 = temporalUpscalerDilateSample(center + vec2<i32>(1, 1), origin).z;
  let minZ = min(min(min(z00, z10), min(z20, z01)), min(min(own.z, z21), min(z02, min(z12, z22))));
  let farthest = max(max(max(z00, z10), max(z20, z01)), max(max(own.z, z21), max(z02, max(z12, z22))));
  let background = minZ < 0.0;
  let depthEdge = !vetoed && best.packed.z >= 0.0 &&
    (background || farthest - best.packed.z > 0.0025 + best.packed.z * 0.01);
  let hasOffset = any(best.offset != vec2<i32>(0, 0));
  let delta = (best.packed.xy - own.xy) * params.inputSize;
  let edge = saturate(1.1 - dot(abs(delta), vec2<f32>(1.1)));

  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  var jac = TemporalUpscalerDilateJacobian(vec2<f32>(0.0), vec2<f32>(0.0), 0.0, false);
  if (flags.reprojectionField) {
    jac = temporalUpscalerComputeDilationJacobian(center, origin, own, ownZ);
  }
  let encJac = select(
    TEMPORAL_UPSCALER_IDENTITY_ENCODED_JACOBIAN,
    temporalUpscalerEncodeReprojectionJacobian(jac.col0, jac.col1),
    flags.reprojectionField && jac.valid,
  );
  let dilateUv = (vec2<f32>(center) + 0.5) / params.inputSize;
  let dilateNdc = vec2<f32>(dilateUv.x * 2.0 - 1.0, 1.0 - dilateUv.y * 2.0);
  let farDepth = select(1e4, params.depthModel.z, params.depthModel.z > 0.0);
  let rotClip = params.rotationalClipToPrevClip * temporalUpscalerClipAtDepth(dilateNdc, farDepth, params.projectionZ);
  let bgPrevUv = select(dilateUv, temporalUpscalerScreenToUv(rotClip.xy / rotClip.w), abs(rotClip.w) >= 1e-6);
  let skyMotionUv = dilateUv - bgPrevUv;
  let ownMotionUv = select(skyMotionUv, own.xy, own.z >= 0.0);
  let bestMotionUv = select(skyMotionUv, best.packed.xy, best.packed.z >= 0.0);
  let bestPrevZ = select(0.0, best.prevZ, best.packed.z >= 0.0);

  let boundaryVec = temporalUpscalerComputeDilationBoundary(
    center,
    origin,
    ownMotionUv,
    bestMotionUv,
    flags.reprojectionField,
  );
  let encBoundary = select(
    TEMPORAL_UPSCALER_ENCODED_REPROJECTION_NO_BOUNDARY,
    temporalUpscalerEncodeReprojectionBoundary(best.offset, boundaryVec),
    flags.reprojectionField,
  );
  let bestTemporal = unpackSceneTemporalV1(best.packed);
  let isSky = !bestTemporal.validDepth && bestTemporal.motionValid;
  let validMotion = bestTemporal.validDepth && bestTemporal.motionValid && best.hasPrevZ;
  let encVec = select(
    SCENE_VELOCITY_INVALID_MOTION,
    encodeSceneVelocity(bestMotionUv),
    isSky || validMotion,
  );
  let prevZErr = select(0.0, temporalUpscalerPixelDeviceZErrorAtDeviceZ(bestPrevZ, params.depthModel, params.projectionZ), !isSky);
  let encZErr = select(0u, temporalUpscalerEncodeDeviceZError(jac.depthError, prevZErr), !isSky);
  let statusBits = select(0u, TEMPORAL_UPSCALER_RF_FLAG_TRUSTED_JACOBIAN, flags.reprojectionField && jac.valid) |
    select(0u, TEMPORAL_UPSCALER_RF_FLAG_PIXEL_ANIM, bestTemporal.validDepth && bestTemporal.hasPixelAnimation);
  let rfWord = vec4<u32>(
    encVec,
    encJac,
    (encBoundary & TEMPORAL_UPSCALER_RF_BOUNDARY_MASK) | statusBits,
    temporalUpscalerPackPrevZAndError(bestPrevZ, encZErr),
  );
  let res = TemporalUpscalerDilateResult(
    best.packed,
    vec4<f32>(
      edge,
      temporalUpscalerEncodeDilateOffset(hasOffset, best.key),
      select(0.0, 1.0, depthEdge),
      temporalUpscalerIsMoving(best.packed, pixel),
    ),
  );
  return TemporalUpscalerDilateExtended(res, rfWord, bestPrevZ, best.hasPrevZ, validMotion);
}

fn temporalUpscalerDilate(pixel: vec2<i32>, origin: vec2<i32>) -> TemporalUpscalerDilateResult {
  return temporalUpscalerDilateExtended(pixel, origin).result;
}

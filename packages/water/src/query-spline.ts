// ForgeaX TypeScript implementation of spline closest-key root finding and water spline
// cross-section evaluation (SI metric meters & m/s, ForgeaX RH Y-up basis).

import type { WaterQuat } from '@forgeax/engine-types';
import {
  CompiledWaterSpline,
  compileWaterSpline,
  cubicInterpVec3,
  type InterpCurveVec3,
  makeWaterSplineQuaternionFromForwardAndUp,
  UE_KINDA_SMALL_NUMBER,
  UE_SMALL_NUMBER,
  vec3SafeNormal,
  WATER_IDENTITY_QUAT,
  WATER_SPLINE_DEFAULT_FORWARD,
  WATER_SPLINE_DEFAULT_RIGHT,
  WATER_SPLINE_DEFAULT_UP,
  type WaterSplineInput,
  waterQuaternionRight,
  waterQuaternionUp,
} from './body-spline.js';
import { requireWaterValue, type Vec3 } from './contracts.js';
import {
  clampScalar,
  freezeVec3,
  IDENTITY_MATRIX_M as IDENTITY_WORLD_MATRIX_M,
  vec3Dot,
  vec3LengthSq,
  vec3Lerp,
  vec3Scale,
  vec3Sub,
} from './internal-math.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';

const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0]);

/** Default Newton-bisection iteration cap in TPolynomialRootSolver (PolynomialRootSolver.h:36). */
const DEFAULT_MAX_NEWTON_ITERATIONS = 20;

export type QuinticPolynomialCoefficients = readonly [
  coeff0: number,
  coeff1: number,
  coeff2: number,
  coeff3: number,
  coeff4: number,
  coeff5: number,
];

export interface WaterSplineNearestResult {
  readonly inputKey: number;
  readonly segmentIndex: number;
  readonly distanceSquaredLocalM2: number;
}

export interface WaterSplineWorldEvaluation {
  readonly inputKey: number;
  readonly positionM: Vec3;
  readonly direction: Vec3;
  readonly rotationQuat: WaterQuat;
  readonly right: Vec3;
  readonly up: Vec3;
  readonly widthM: number;
  readonly depthM: number;
  readonly velocityScalarMPerSec: number;
  readonly velocityVectorMPerSec: Vec3;
  readonly audioIntensity: number;
}

export interface WaterSplineCrossSectionProjection extends WaterSplineWorldEvaluation {
  readonly segmentIndex: number;
  readonly queryPositionM: Vec3;
  /** Signed offset along cross-section +X right axis in meters. */
  readonly lateralOffsetM: number;
  /** Signed offset along cross-section +Y up surface normal in meters. */
  readonly normalOffsetM: number;
  /** Signed residual offset along spline tangent direction in meters (non-zero beyond open endpoints). */
  readonly longitudinalOffsetM: number;
  /** Distance from query point to 3D spline centerline curve in meters. */
  readonly centerlineDistanceM: number;
  /** True when |lateralOffsetM| <= widthM * 0.5. */
  readonly withinRiverWidth: boolean;
  /** Dimensionless normalized lateral coordinate in [-1, 1] across river width (clamped, 0 when width <= 0). */
  readonly normalizedLateralCoordinate: number;
}

function isNearlyEqual(left: number, right: number, tolerance = UE_KINDA_SMALL_NUMBER): boolean {
  return Math.abs(left - right) <= tolerance;
}

function ensureCompiledSpline(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
): CompiledWaterSpline {
  return splineOrInput instanceof CompiledWaterSpline
    ? splineOrInput
    : compileWaterSpline(splineOrInput);
}

function isIdentityMatrix(matrix: readonly number[] | undefined): boolean {
  if (matrix === undefined || matrix.length !== 16) {
    return matrix === undefined;
  }
  for (let idx = 0; idx < 16; idx++) {
    const expected = idx % 5 === 0 ? 1 : 0;
    if (matrix[idx] !== expected) {
      return false;
    }
  }
  return true;
}

/** FTransform::TransformVector (applies 3x3 rotation + scale without translation). */
function transformVectorWithScale(matrix: readonly number[], vector: Vec3): Vec3 {
  const col0X = requireWaterValue(matrix[0]);
  const col0Y = requireWaterValue(matrix[1]);
  const col0Z = requireWaterValue(matrix[2]);
  const col1X = requireWaterValue(matrix[4]);
  const col1Y = requireWaterValue(matrix[5]);
  const col1Z = requireWaterValue(matrix[6]);
  const col2X = requireWaterValue(matrix[8]);
  const col2Y = requireWaterValue(matrix[9]);
  const col2Z = requireWaterValue(matrix[10]);
  return freezeVec3(
    col0X * vector[0] + col1X * vector[1] + col2X * vector[2],
    col0Y * vector[0] + col1Y * vector[1] + col2Y * vector[2],
    col0Z * vector[0] + col1Z * vector[1] + col2Z * vector[2],
  );
}

/** FTransform::TransformVectorNoScale (normalizes each basis column before rotating). */
function transformVectorNoScale(matrix: readonly number[], vector: Vec3): Vec3 {
  const col0X = requireWaterValue(matrix[0]);
  const col0Y = requireWaterValue(matrix[1]);
  const col0Z = requireWaterValue(matrix[2]);
  const col1X = requireWaterValue(matrix[4]);
  const col1Y = requireWaterValue(matrix[5]);
  const col1Z = requireWaterValue(matrix[6]);
  const col2X = requireWaterValue(matrix[8]);
  const col2Y = requireWaterValue(matrix[9]);
  const col2Z = requireWaterValue(matrix[10]);

  const len0 = Math.hypot(col0X, col0Y, col0Z);
  const len1 = Math.hypot(col1X, col1Y, col1Z);
  const len2 = Math.hypot(col2X, col2Y, col2Z);
  const inv0 = len0 > UE_SMALL_NUMBER ? 1.0 / len0 : 0.0;
  const inv1 = len1 > UE_SMALL_NUMBER ? 1.0 / len1 : 0.0;
  const inv2 = len2 > UE_SMALL_NUMBER ? 1.0 / len2 : 0.0;

  return freezeVec3(
    col0X * inv0 * vector[0] + col1X * inv1 * vector[1] + col2X * inv2 * vector[2],
    col0Y * inv0 * vector[0] + col1Y * inv1 * vector[1] + col2Y * inv2 * vector[2],
    col0Z * inv0 * vector[0] + col1Z * inv1 * vector[1] + col2Z * inv2 * vector[2],
  );
}

function toLocalSplinePosition(
  worldLocationM: Vec3,
  worldMatrixM: readonly number[] | undefined,
): Vec3 {
  if (worldMatrixM === undefined || isIdentityMatrix(worldMatrixM)) {
    return worldLocationM;
  }
  const inverted = inverseTransformPoint(worldMatrixM, worldLocationM);
  if (inverted !== undefined) {
    return freezeVec3(inverted[0], inverted[1], inverted[2]);
  }
  const transX = Number(worldMatrixM[12] ?? 0.0);
  const transY = Number(worldMatrixM[13] ?? 0.0);
  const transZ = Number(worldMatrixM[14] ?? 0.0);
  return freezeVec3(
    worldLocationM[0] - transX,
    worldLocationM[1] - transY,
    worldLocationM[2] - transZ,
  );
}

function evalPolynomialHorner(coeffs: readonly number[], degree: number, param: number): number {
  let value = requireWaterValue(coeffs[degree]);
  for (let idx = degree - 1; idx >= 0; idx--) {
    value = value * param + requireWaterValue(coeffs[idx]);
  }
  return value;
}

function refineBracketedRootNewtonBisection(
  localCoeffs: readonly number[],
  derivCoeffs: readonly number[],
  curDegree: number,
  curStart: number,
  curStartValue: number,
  curEnd: number,
  tolerance: number,
  maxNewtonIterations: number,
): number {
  let searchBegin = curStart;
  const beginSign = Math.sign(curStartValue);
  let searchEnd = curEnd;
  let searchParam = 0.5 * (searchBegin + searchEnd);
  let remainingIters = maxNewtonIterations;
  let searchStepSize = 0.0;

  do {
    const searchParamValue = evalPolynomialHorner(localCoeffs, curDegree, searchParam);
    if (searchParamValue * beginSign > 0.0) {
      searchBegin = searchParam;
    } else {
      searchEnd = searchParam;
    }

    const derivValue = evalPolynomialHorner(derivCoeffs, curDegree - 1, searchParam);
    let nextSearchParam = 0.5 * (searchBegin + searchEnd);
    if (derivValue !== 0.0) {
      const newtonApprox = searchParam - searchParamValue / derivValue;
      if (newtonApprox > searchBegin && newtonApprox < searchEnd) {
        nextSearchParam = newtonApprox;
      }
    }

    searchStepSize = Math.abs(nextSearchParam - searchParam);
    searchParam = nextSearchParam;
    remainingIters -= 1;
  } while (searchStepSize > tolerance && remainingIters > 0);

  return searchParam;
}

function solveQuadraticThirdDerivativeRoots(
  localCoeffs: number[],
  foundRoots: number[],
  rangeStart: number,
  rangeEnd: number,
): number {
  const coeff0 = requireWaterValue(localCoeffs[0]);
  const coeff1 = requireWaterValue(localCoeffs[1]);
  const coeff2 = requireWaterValue(localCoeffs[2]);
  const discrim = coeff1 * coeff1 - 4.0 * coeff0 * coeff2;
  if (discrim < 0.0) {
    return 0;
  }

  let numFoundRoots = 0;
  const rootDiscrim = Math.sqrt(discrim);
  const quadTerm = -0.5 * (coeff1 + (coeff1 < 0.0 ? -rootDiscrim : rootDiscrim));

  if (quadTerm !== 0.0) {
    const root0 = coeff0 / quadTerm;
    if (root0 > rangeStart && root0 < rangeEnd) {
      foundRoots[0] = root0;
      numFoundRoots += 1;
    }
  }
  if (coeff2 !== 0.0) {
    const root1 = quadTerm / coeff2;
    if (root1 > rangeStart && root1 < rangeEnd) {
      foundRoots[numFoundRoots] = root1;
      numFoundRoots += 1;
    }
  }
  if (numFoundRoots === 2) {
    const firstRoot = requireWaterValue(foundRoots[0]);
    const secondRoot = requireWaterValue(foundRoots[1]);
    if (secondRoot < firstRoot) {
      foundRoots[0] = secondRoot;
      foundRoots[1] = firstRoot;
    } else if (firstRoot === secondRoot) {
      numFoundRoots = 1;
    }
  }
  return numFoundRoots;
}

function integrateNextDegreePolynomial(
  polyCoeffs: QuinticPolynomialCoefficients,
  localCoeffs: number[],
  derivCoeffs: number[],
  curDegree: number,
): void {
  const derivScale = 1 + 5 - curDegree;
  for (let coeffIdx = 0; coeffIdx < curDegree; coeffIdx++) {
    derivCoeffs[coeffIdx] = derivScale * requireWaterValue(localCoeffs[coeffIdx]);
  }
  if (curDegree < 5) {
    for (let coeffIdx = curDegree; coeffIdx > 0; coeffIdx--) {
      localCoeffs[coeffIdx] = requireWaterValue(derivCoeffs[coeffIdx - 1]) / coeffIdx;
    }
    localCoeffs[0] = requireWaterValue(polyCoeffs[5 - curDegree]);
    return;
  }
  for (let coeffIdx = 0; coeffIdx <= 5; coeffIdx++) {
    localCoeffs[coeffIdx] = requireWaterValue(polyCoeffs[coeffIdx]);
  }
}

/**
 * Implementation of `quintic polynomial root solver`
 * (`Engine/Source/Runtime/Core/Public/Math/PolynomialRootSolver.h:52-241`).
 *
 * Isolates all real roots of degree-5 polynomial `sum_{i=0..5} polyCoeffs[i] * x^i` in the open
 * interval `(rangeStart, rangeEnd)` via analytic 3rd-derivative quadratic roots followed by
 * Rolle-bracketed Newton-bisection up to degree 5.
 */
export function solveQuinticPolynomialRootsInOpenInterval(
  polyCoeffs: QuinticPolynomialCoefficients,
  rangeStart = 0.0,
  rangeEnd = 1.0,
  tolerance = UE_SMALL_NUMBER,
  maxNewtonIterations = DEFAULT_MAX_NEWTON_ITERATIONS,
  nearRootTolerance = UE_SMALL_NUMBER,
): readonly number[] {
  const localCoeffs = [polyCoeffs[3], 4.0 * polyCoeffs[4], 10.0 * polyCoeffs[5], 0.0, 0.0, 0.0];
  const derivCoeffs = [0.0, 0.0, 0.0, 0.0, 0.0];
  const foundRoots = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];

  let numFoundRoots = solveQuadraticThirdDerivativeRoots(
    localCoeffs,
    foundRoots,
    rangeStart,
    rangeEnd,
  );

  for (let curDegree = 3; curDegree <= 5; curDegree++) {
    foundRoots[numFoundRoots] = rangeEnd;
    integrateNextDegreePolynomial(polyCoeffs, localCoeffs, derivCoeffs, curDegree);

    let curStart = rangeStart;
    let curStartValue = evalPolynomialHorner(localCoeffs, curDegree, curStart);
    let numNewRoots = 0;

    for (let rootIdx = 0; rootIdx <= numFoundRoots; rootIdx++) {
      const curEnd = requireWaterValue(foundRoots[rootIdx]);
      const curEndValue = evalPolynomialHorner(localCoeffs, curDegree, curEnd);

      if (curStartValue * curEndValue < 0.0) {
        foundRoots[numNewRoots] = refineBracketedRootNewtonBisection(
          localCoeffs,
          derivCoeffs,
          curDegree,
          curStart,
          curStartValue,
          curEnd,
          tolerance,
          maxNewtonIterations,
        );
        numNewRoots += 1;
      } else if (rootIdx > 0 && Math.abs(curStartValue) <= nearRootTolerance) {
        foundRoots[numNewRoots] = curStart;
        numNewRoots += 1;
      }

      curStart = curEnd;
      curStartValue = curEndValue;
    }

    numFoundRoots = numNewRoots;
  }

  const out: number[] = [];
  for (let idx = 0; idx < numFoundRoots; idx++) {
    out.push(requireWaterValue(foundRoots[idx]));
  }
  return Object.freeze(out);
}

function solveCubicSegmentNearest(
  startInVal: number,
  diff: number,
  ptIdx: number,
  shiftedP0: Vec3,
  shiftedP1: Vec3,
  scaledLeaveTan: Vec3,
  scaledArriveTan: Vec3,
): WaterSplineNearestResult {
  const coeff0 = shiftedP0;
  const coeff1 = scaledLeaveTan;
  const coeff2 = freezeVec3(
    -3.0 * shiftedP0[0] - 2.0 * scaledLeaveTan[0] - scaledArriveTan[0] + 3.0 * shiftedP1[0],
    -3.0 * shiftedP0[1] - 2.0 * scaledLeaveTan[1] - scaledArriveTan[1] + 3.0 * shiftedP1[1],
    -3.0 * shiftedP0[2] - 2.0 * scaledLeaveTan[2] - scaledArriveTan[2] + 3.0 * shiftedP1[2],
  );
  const coeff3 = freezeVec3(
    2.0 * shiftedP0[0] + scaledLeaveTan[0] + scaledArriveTan[0] - 2.0 * shiftedP1[0],
    2.0 * shiftedP0[1] + scaledLeaveTan[1] + scaledArriveTan[1] - 2.0 * shiftedP1[1],
    2.0 * shiftedP0[2] + scaledLeaveTan[2] + scaledArriveTan[2] - 2.0 * shiftedP1[2],
  );

  const polyCoeffs: QuinticPolynomialCoefficients = [
    vec3Dot(coeff0, coeff1),
    vec3Dot(coeff1, coeff1) + 2.0 * vec3Dot(coeff0, coeff2),
    3.0 * vec3Dot(coeff2, coeff1) + 3.0 * vec3Dot(coeff3, coeff0),
    4.0 * vec3Dot(coeff3, coeff1) + 2.0 * vec3Dot(coeff2, coeff2),
    5.0 * vec3Dot(coeff3, coeff2),
    3.0 * vec3Dot(coeff3, coeff3),
  ];

  let bestDistSq = vec3LengthSq(shiftedP0);
  let bestParam = 0.0;
  const endDistSq = vec3LengthSq(shiftedP1);
  if (endDistSq < bestDistSq) {
    bestDistSq = endDistSq;
    bestParam = 1.0;
  }

  const roots = solveQuinticPolynomialRootsInOpenInterval(polyCoeffs, 0.0, 1.0);
  for (const root of roots) {
    const foundPoint = cubicInterpVec3(shiftedP0, scaledLeaveTan, shiftedP1, scaledArriveTan, root);
    const rootDistSq = vec3LengthSq(foundPoint);
    if (rootDistSq < bestDistSq) {
      bestDistSq = rootDistSq;
      bestParam = root;
    }
  }

  return Object.freeze({
    inputKey: bestParam * diff + startInVal,
    segmentIndex: ptIdx,
    distanceSquaredLocalM2: bestDistSq,
  });
}

/**
 * 1:1 translation of `FInterpCurve<FVector>::FindNearestOnSegment`
 * (`Engine/Source/Runtime/Core/Public/Math/InterpCurve.h:588-668`).
 */
export function findNearestOnPositionCurveSegment(
  positionCurve: InterpCurveVec3,
  localPointM: Vec3,
  segmentIndex: number,
): WaterSplineNearestResult {
  const points = positionCurve.points;
  const numPoints = points.length;
  const lastPoint = numPoints - 1;
  if (numPoints === 0) {
    return Object.freeze({ inputKey: 0.0, segmentIndex: -1, distanceSquaredLocalM2: 0.0 });
  }
  if (numPoints === 1) {
    const only = requireWaterValue(points[0]);
    return Object.freeze({
      inputKey: only.inVal,
      segmentIndex: 0,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(localPointM, only.outVal)),
    });
  }

  const maxSegmentIndex = positionCurve.isLooped ? lastPoint : lastPoint - 1;
  const ptIdx = clampScalar(Math.trunc(segmentIndex), 0, maxSegmentIndex);
  const isLoopSeg = positionCurve.isLooped && ptIdx === lastPoint;
  const nextPtIdx = isLoopSeg ? 0 : ptIdx + 1;

  const startPt = requireWaterValue(points[ptIdx]);
  const endPt = requireWaterValue(points[nextPtIdx]);
  const nextInVal = isLoopSeg ? startPt.inVal + positionCurve.loopKeyOffset : endPt.inVal;
  const diff = nextInVal - startPt.inVal;

  if (startPt.interpMode === 'constant' || diff <= 0.0) {
    const dist1 = vec3LengthSq(vec3Sub(startPt.outVal, localPointM));
    const dist2 = vec3LengthSq(vec3Sub(endPt.outVal, localPointM));
    const pickStart = startPt.interpMode === 'constant' ? dist1 < dist2 : dist1 <= dist2;
    return Object.freeze({
      inputKey: pickStart ? startPt.inVal : nextInVal,
      segmentIndex: ptIdx,
      distanceSquaredLocalM2: pickStart ? dist1 : dist2,
    });
  }

  if (startPt.interpMode === 'linear') {
    const segVec = vec3Sub(endPt.outVal, startPt.outVal);
    const numer = vec3Dot(vec3Sub(startPt.outVal, localPointM), segVec);
    const denom = vec3LengthSq(segVec);
    const alpha = denom > UE_SMALL_NUMBER ? clampScalar(-numer / denom, 0.0, 1.0) : 0.0;
    const closestPt = vec3Lerp(startPt.outVal, endPt.outVal, alpha);
    return Object.freeze({
      inputKey: alpha * diff + startPt.inVal,
      segmentIndex: ptIdx,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(closestPt, localPointM)),
    });
  }

  return solveCubicSegmentNearest(
    startPt.inVal,
    diff,
    ptIdx,
    vec3Sub(startPt.outVal, localPointM),
    vec3Sub(endPt.outVal, localPointM),
    vec3Scale(startPt.leaveTangent, diff),
    vec3Scale(endPt.arriveTangent, diff),
  );
}

/**
 * 1:1 translation of `FInterpCurve<FVector>::FindNearest`
 * (`Engine/Source/Runtime/Core/Public/Math/InterpCurve.h:545-579`).
 */
export function findNearestOnPositionCurve(
  positionCurve: InterpCurveVec3,
  localPointM: Vec3,
): WaterSplineNearestResult {
  const numPoints = positionCurve.points.length;
  const numSegments = positionCurve.isLooped ? numPoints : numPoints - 1;

  if (numPoints > 1) {
    let best = findNearestOnPositionCurveSegment(positionCurve, localPointM, 0);
    for (let segment = 1; segment < numSegments; segment++) {
      const candidate = findNearestOnPositionCurveSegment(positionCurve, localPointM, segment);
      if (candidate.distanceSquaredLocalM2 < best.distanceSquaredLocalM2) {
        best = candidate;
      }
    }
    return best;
  }

  if (numPoints === 1) {
    const only = requireWaterValue(positionCurve.points[0]);
    return Object.freeze({
      inputKey: only.inVal,
      segmentIndex: 0,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(localPointM, only.outVal)),
    });
  }

  return Object.freeze({ inputKey: 0.0, segmentIndex: -1, distanceSquaredLocalM2: 0.0 });
}

/**
 * 1:1 translation of `USplineComponent::FindInputKeyClosestToWorldLocation`
 * (`SplineComponent.cpp:2859-2867`), `WaterBody::FindInputKeyClosestToWorldLocation`
 * (`WaterBodyComponent.cpp:539-544`), and `WaterSplinePhysics::FindInputKeyClosestToWorldLocation`
 * (`WaterBodyTypes.cpp:33-38`).
 */
export function findInputKeyClosestToWorldLocation(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  worldLocationM: Vec3,
  worldMatrixM?: readonly number[] | undefined,
): number {
  const spline = ensureCompiledSpline(splineOrInput);
  if (spline.getNumberOfSplinePoints() === 0) {
    return 0.0;
  }
  const localLocationM = toLocalSplinePosition(worldLocationM, worldMatrixM);
  return findNearestOnPositionCurve(spline.position, localLocationM).inputKey;
}

/**
 * 1:1 translation of `GetWaterSplineKeyFast` (`BuoyancyComponent.cpp:526-586`).
 *
 * Uses per-(pontoon, waterBody) cached `segment` index to search only `[segment - 1, segment + 1]`,
 * falling back to full `FindNearest` on first lookup (`segment === -1`) or when `BestResult` lands
 * at either boundary of the 3-segment search window.
 */
export function getWaterSplineKeyFast<Key>(
  worldLocationM: Vec3,
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  segmentMap: Map<Key, number>,
  bodyKey: Key,
  worldMatrixM?: readonly number[] | undefined,
): number {
  const spline = ensureCompiledSpline(splineOrInput);
  const positionCurve = spline.position;
  const numPoints = positionCurve.points.length;
  if (numPoints <= 1) {
    const seg = numPoints === 1 ? 0 : -1;
    segmentMap.set(bodyKey, seg);
    return numPoints === 1 ? requireWaterValue(positionCurve.points[0]).inVal : 0.0;
  }

  const localLocationM = toLocalSplinePosition(worldLocationM, worldMatrixM);
  const cachedSegment = segmentMap.get(bodyKey) ?? -1;

  if (cachedSegment < 0 || positionCurve.isLooped) {
    const full = findNearestOnPositionCurve(positionCurve, localLocationM);
    segmentMap.set(bodyKey, full.segmentIndex);
    return full.inputKey;
  }

  const lastSegmentIdx = Math.max(0, numPoints - 2);
  const lowSegment = clampScalar(Math.trunc(cachedSegment) - 1, 0, lastSegmentIdx);
  const highSegment = clampScalar(Math.trunc(cachedSegment) + 1, 0, lastSegmentIdx);

  let best = findNearestOnPositionCurveSegment(positionCurve, localLocationM, lowSegment);
  for (let segIdx = lowSegment + 1; segIdx <= highSegment; segIdx++) {
    const candidate = findNearestOnPositionCurveSegment(positionCurve, localLocationM, segIdx);
    if (candidate.distanceSquaredLocalM2 < best.distanceSquaredLocalM2) {
      best = candidate;
    }
  }

  const lowBoundaryKey = requireWaterValue(positionCurve.points[lowSegment]).inVal;
  const highBoundaryKey = requireWaterValue(positionCurve.points[highSegment + 1]).inVal;
  const hitWindowEdge =
    isNearlyEqual(best.inputKey, cachedSegment - 1) ||
    isNearlyEqual(best.inputKey, cachedSegment + 1) ||
    (lowSegment > 0 && isNearlyEqual(best.inputKey, lowBoundaryKey)) ||
    (highSegment < lastSegmentIdx && isNearlyEqual(best.inputKey, highBoundaryKey));

  if (hitWindowEdge) {
    const full = findNearestOnPositionCurve(positionCurve, localLocationM);
    segmentMap.set(bodyKey, full.segmentIndex);
    return full.inputKey;
  }

  segmentMap.set(bodyKey, best.segmentIndex);
  return best.inputKey;
}

/**
 * Evaluates a `CompiledWaterSpline` in world space at `inputKey`, preserving full 3D orthonormal
 * quaternion cross-section framing on 90-degree vertical waterfalls and 3D banked curves
 * (`WaterBodyTypes.cpp:40-94, 356-366`, `WaterBodyComponent.cpp:900-916`, `WaterBodyRiverComponent.cpp:379-387`).
 */
export function evaluateWaterSplineWorldAtKey(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  inputKey: number,
  worldMatrixM: readonly number[] = IDENTITY_WORLD_MATRIX_M,
): WaterSplineWorldEvaluation {
  const spline = ensureCompiledSpline(splineOrInput);
  if (spline.getNumberOfSplinePoints() === 0) {
    const worldOrigin = transformPoint(worldMatrixM, ZERO_VEC3);
    return Object.freeze({
      inputKey,
      positionM: freezeVec3(worldOrigin[0], worldOrigin[1], worldOrigin[2]),
      direction: WATER_SPLINE_DEFAULT_FORWARD,
      rotationQuat: WATER_IDENTITY_QUAT,
      right: WATER_SPLINE_DEFAULT_RIGHT,
      up: WATER_SPLINE_DEFAULT_UP,
      widthM: 0.0,
      depthM: 0.0,
      velocityScalarMPerSec: 0.0,
      velocityVectorMPerSec: ZERO_VEC3,
      audioIntensity: 0.0,
    });
  }

  const localEval = spline.evaluateAtSplineInputKey(inputKey);
  if (isIdentityMatrix(worldMatrixM)) {
    const velocityVectorMPerSec = vec3Scale(localEval.direction, localEval.velocityMPerSec);
    return Object.freeze({
      inputKey: localEval.inputKey,
      positionM: localEval.positionM,
      direction: localEval.direction,
      rotationQuat: localEval.rotationQuat,
      right: localEval.right,
      up: localEval.up,
      widthM: Math.max(0.0, localEval.widthM),
      depthM: Math.max(0.0, localEval.depthM),
      velocityScalarMPerSec: localEval.velocityMPerSec,
      velocityVectorMPerSec,
      audioIntensity: localEval.audioIntensity,
    });
  }

  const rawWorldPos = transformPoint(worldMatrixM, localEval.positionM);
  const positionM = freezeVec3(rawWorldPos[0], rawWorldPos[1], rawWorldPos[2]);
  const direction = vec3SafeNormal(transformVectorWithScale(worldMatrixM, localEval.direction));
  const rawWorldUp = vec3SafeNormal(transformVectorNoScale(worldMatrixM, localEval.up));
  const upHint = vec3LengthSq(rawWorldUp) > UE_SMALL_NUMBER ? rawWorldUp : WATER_SPLINE_DEFAULT_UP;
  const forwardHint =
    vec3LengthSq(direction) > UE_SMALL_NUMBER ? direction : WATER_SPLINE_DEFAULT_FORWARD;
  const rotationQuat = makeWaterSplineQuaternionFromForwardAndUp(forwardHint, upHint);
  const right = waterQuaternionRight(rotationQuat);
  const up = waterQuaternionUp(rotationQuat);

  const scaledRight = transformVectorWithScale(worldMatrixM, localEval.right);
  const scaledUp = transformVectorWithScale(worldMatrixM, localEval.up);
  const rightScale = Math.hypot(scaledRight[0], scaledRight[1], scaledRight[2]);
  const upScale = Math.hypot(scaledUp[0], scaledUp[1], scaledUp[2]);
  const widthM =
    Math.max(0.0, localEval.widthM) * (rightScale > UE_SMALL_NUMBER ? rightScale : 1.0);
  const depthM = Math.max(0.0, localEval.depthM) * (upScale > UE_SMALL_NUMBER ? upScale : 1.0);

  const velocityScalarMPerSec = localEval.velocityMPerSec;
  const velocityVectorMPerSec = vec3Scale(direction, velocityScalarMPerSec);

  return Object.freeze({
    inputKey: localEval.inputKey,
    positionM,
    direction,
    rotationQuat,
    right,
    up,
    widthM,
    depthM,
    velocityScalarMPerSec,
    velocityVectorMPerSec,
    audioIntensity: localEval.audioIntensity,
  });
}

/**
 * Finds the closest spline input key to `worldLocationM` (or evaluates an already-known `knownInputKey`)
 * and projects `worldLocationM` onto the local orthonormal 3D cross-section frame `(right, up, direction)`.
 */
export function projectWorldPointToWaterSpline(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  worldLocationM: Vec3,
  worldMatrixM: readonly number[] = IDENTITY_WORLD_MATRIX_M,
  knownInputKey?: number | undefined,
): WaterSplineCrossSectionProjection {
  const spline = ensureCompiledSpline(splineOrInput);
  let inputKey = 0.0;
  let segmentIndex = -1;

  if (spline.getNumberOfSplinePoints() > 0) {
    if (knownInputKey !== undefined && Number.isFinite(knownInputKey)) {
      inputKey = knownInputKey;
      segmentIndex = Math.max(0, spline.position.getPointIndexForInputValue(inputKey));
    } else {
      const localPosM = toLocalSplinePosition(worldLocationM, worldMatrixM);
      const nearest = findNearestOnPositionCurve(spline.position, localPosM);
      inputKey = nearest.inputKey;
      segmentIndex = nearest.segmentIndex;
    }
  }

  const worldEval = evaluateWaterSplineWorldAtKey(spline, inputKey, worldMatrixM);
  const deltaM = vec3Sub(worldLocationM, worldEval.positionM);
  const lateralOffsetM = vec3Dot(deltaM, worldEval.right);
  const normalOffsetM = vec3Dot(deltaM, worldEval.up);
  const longitudinalOffsetM = vec3Dot(deltaM, worldEval.direction);
  const centerlineDistanceM = Math.hypot(deltaM[0], deltaM[1], deltaM[2]);
  const halfWidthM = worldEval.widthM * 0.5;
  const withinRiverWidth = Math.abs(lateralOffsetM) <= halfWidthM;
  const normalizedLateralCoordinate =
    halfWidthM > UE_SMALL_NUMBER ? clampScalar(lateralOffsetM / halfWidthM, -1.0, 1.0) : 0.0;

  return Object.freeze({
    ...worldEval,
    segmentIndex,
    queryPositionM: freezeVec3(worldLocationM[0], worldLocationM[1], worldLocationM[2]),
    lateralOffsetM,
    normalOffsetM,
    longitudinalOffsetM,
    centerlineDistanceM,
    withinRiverWidth,
    normalizedLateralCoordinate,
  });
}

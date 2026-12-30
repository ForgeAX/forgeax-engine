// First-principles closest-point projection onto piecewise cubic Hermite splines
// using Rolle-bracketed quintic root isolation and world-space cross-section framing
// (SI meters & m/s, ForgeaX right-handed Y-up basis).

import type { WaterQuat } from '@forgeax/engine-types';
import {
  CompiledWaterSpline,
  type CubicCurveVec3,
  compileWaterSpline,
  cubicInterpVec3,
  makeWaterSplineQuaternionFromForwardAndUp,
  vec3SafeNormal,
  WATER_COARSE_EPSILON,
  WATER_EPSILON,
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

function isNearlyEqual(left: number, right: number, tolerance = WATER_COARSE_EPSILON): boolean {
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
  for (let i = 0; i < 16; i++) {
    if (matrix[i] !== (i % 5 === 0 ? 1 : 0)) {
      return false;
    }
  }
  return true;
}

/** Transforms a direction vector by the upper-left 3x3 linear part of a column-major matrix. */
function transformLinearVector(matrix: readonly number[], vector: Vec3): Vec3 {
  const c0x = requireWaterValue(matrix[0]);
  const c0y = requireWaterValue(matrix[1]);
  const c0z = requireWaterValue(matrix[2]);
  const c1x = requireWaterValue(matrix[4]);
  const c1y = requireWaterValue(matrix[5]);
  const c1z = requireWaterValue(matrix[6]);
  const c2x = requireWaterValue(matrix[8]);
  const c2y = requireWaterValue(matrix[9]);
  const c2z = requireWaterValue(matrix[10]);
  return freezeVec3(
    c0x * vector[0] + c1x * vector[1] + c2x * vector[2],
    c0y * vector[0] + c1y * vector[1] + c2y * vector[2],
    c0z * vector[0] + c1z * vector[1] + c2z * vector[2],
  );
}

/** Rotates a direction vector by the normalized basis columns of a column-major 4x4 matrix. */
function transformUnitBasisVector(matrix: readonly number[], vector: Vec3): Vec3 {
  const c0x = requireWaterValue(matrix[0]);
  const c0y = requireWaterValue(matrix[1]);
  const c0z = requireWaterValue(matrix[2]);
  const c1x = requireWaterValue(matrix[4]);
  const c1y = requireWaterValue(matrix[5]);
  const c1z = requireWaterValue(matrix[6]);
  const c2x = requireWaterValue(matrix[8]);
  const c2y = requireWaterValue(matrix[9]);
  const c2z = requireWaterValue(matrix[10]);

  const len0 = Math.hypot(c0x, c0y, c0z);
  const len1 = Math.hypot(c1x, c1y, c1z);
  const len2 = Math.hypot(c2x, c2y, c2z);
  const inv0 = len0 > WATER_EPSILON ? 1.0 / len0 : 0.0;
  const inv1 = len1 > WATER_EPSILON ? 1.0 / len1 : 0.0;
  const inv2 = len2 > WATER_EPSILON ? 1.0 / len2 : 0.0;

  return freezeVec3(
    c0x * inv0 * vector[0] + c1x * inv1 * vector[1] + c2x * inv2 * vector[2],
    c0y * inv0 * vector[0] + c1y * inv1 * vector[1] + c2y * inv2 * vector[2],
    c0z * inv0 * vector[0] + c1z * inv1 * vector[1] + c2z * inv2 * vector[2],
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
  const tx = Number(worldMatrixM[12] ?? 0.0);
  const ty = Number(worldMatrixM[13] ?? 0.0);
  const tz = Number(worldMatrixM[14] ?? 0.0);
  return freezeVec3(worldLocationM[0] - tx, worldLocationM[1] - ty, worldLocationM[2] - tz);
}

function evalPolynomialHorner(coeffs: readonly number[], degree: number, x: number): number {
  let value = requireWaterValue(coeffs[degree]);
  for (let i = degree - 1; i >= 0; i--) {
    value = value * x + requireWaterValue(coeffs[i]);
  }
  return value;
}

function refineBracketedRootNewtonBisection(
  poly: readonly number[],
  deriv: readonly number[],
  degree: number,
  loInit: number,
  loVal: number,
  hiInit: number,
  tolerance: number,
  maxIterations: number,
): number {
  let lo = loInit;
  let hi = hiInit;
  const loSign = Math.sign(loVal);
  let x = 0.5 * (lo + hi);
  let remaining = maxIterations;
  let step = 0.0;

  do {
    const fx = evalPolynomialHorner(poly, degree, x);
    if (fx * loSign > 0.0) {
      lo = x;
    } else {
      hi = x;
    }

    const dfx = evalPolynomialHorner(deriv, degree - 1, x);
    let nextX = 0.5 * (lo + hi);
    if (dfx !== 0.0) {
      const newtonX = x - fx / dfx;
      if (newtonX > lo && newtonX < hi) {
        nextX = newtonX;
      }
    }
    step = Math.abs(nextX - x);
    x = nextX;
    remaining -= 1;
  } while (step > tolerance && remaining > 0);

  return x;
}

function solveQuadraticOpenIntervalRoots(
  poly: readonly number[],
  outRoots: number[],
  lo: number,
  hi: number,
): number {
  const c0 = requireWaterValue(poly[0]);
  const c1 = requireWaterValue(poly[1]);
  const c2 = requireWaterValue(poly[2]);
  const disc = c1 * c1 - 4.0 * c0 * c2;
  if (disc < 0.0) return 0;

  let count = 0;
  const sqrtDisc = Math.sqrt(disc);
  const q = -0.5 * (c1 + (c1 < 0.0 ? -sqrtDisc : sqrtDisc));

  if (q !== 0.0) {
    const r0 = c0 / q;
    if (r0 > lo && r0 < hi) {
      outRoots[count++] = r0;
    }
  }
  if (c2 !== 0.0) {
    const r1 = q / c2;
    if (r1 > lo && r1 < hi) {
      outRoots[count++] = r1;
    }
  }
  if (count === 2) {
    const r0 = requireWaterValue(outRoots[0]);
    const r1 = requireWaterValue(outRoots[1]);
    if (r1 < r0) {
      outRoots[0] = r1;
      outRoots[1] = r0;
    } else if (r0 === r1) {
      count = 1;
    }
  }
  return count;
}

function buildDerivativeDegreeCoefficients(
  quintic: QuinticPolynomialCoefficients,
  curPoly: number[],
  derivPoly: number[],
  degree: number,
): void {
  // Differentiate down to the current level directly from the target quintic:
  // p^{(k)}(x) / k! keeps coefficient scale well-conditioned before Rolle bracketing.
  const orderFromTop = 5 - degree;
  const scale = orderFromTop + 1;
  for (let i = 0; i < degree; i++) {
    derivPoly[i] = scale * requireWaterValue(curPoly[i]);
  }
  if (degree < 5) {
    for (let i = degree; i > 0; i--) {
      curPoly[i] = requireWaterValue(derivPoly[i - 1]) / i;
    }
    curPoly[0] = requireWaterValue(quintic[orderFromTop]);
    return;
  }
  for (let i = 0; i <= 5; i++) {
    curPoly[i] = requireWaterValue(quintic[i]);
  }
}

/**
 * Isolates all real roots of degree-5 polynomial sum_{i=0..5} polyCoeffs[i] * x^i
 * in the open interval (rangeStart, rangeEnd) using Rolle's theorem:
 * analytically solves the quadratic 3rd derivative, then ascends to degree 5 via
 * safeguarded Newton-bisection on each monotone sub-interval.
 */
export function solveQuinticPolynomialRootsInOpenInterval(
  polyCoeffs: QuinticPolynomialCoefficients,
  rangeStart = 0.0,
  rangeEnd = 1.0,
  tolerance = WATER_EPSILON,
  maxNewtonIterations = DEFAULT_MAX_NEWTON_ITERATIONS,
  nearRootTolerance = WATER_EPSILON,
): readonly number[] {
  // Scaled 3rd derivative: p'''(x) / 6 = c3 + 4*c4*x + 10*c5*x^2
  const curPoly = [polyCoeffs[3], 4.0 * polyCoeffs[4], 10.0 * polyCoeffs[5], 0.0, 0.0, 0.0];
  const derivPoly = [0.0, 0.0, 0.0, 0.0, 0.0];
  const roots = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];

  let rootCount = solveQuadraticOpenIntervalRoots(curPoly, roots, rangeStart, rangeEnd);

  for (let degree = 3; degree <= 5; degree++) {
    roots[rootCount] = rangeEnd;
    buildDerivativeDegreeCoefficients(polyCoeffs, curPoly, derivPoly, degree);

    let subStart = rangeStart;
    let subStartVal = evalPolynomialHorner(curPoly, degree, subStart);
    let nextCount = 0;

    for (let idx = 0; idx <= rootCount; idx++) {
      const subEnd = requireWaterValue(roots[idx]);
      const subEndVal = evalPolynomialHorner(curPoly, degree, subEnd);

      if (subStartVal * subEndVal < 0.0) {
        roots[nextCount++] = refineBracketedRootNewtonBisection(
          curPoly,
          derivPoly,
          degree,
          subStart,
          subStartVal,
          subEnd,
          tolerance,
          maxNewtonIterations,
        );
      } else if (idx > 0 && Math.abs(subStartVal) <= nearRootTolerance) {
        roots[nextCount++] = subStart;
      }

      subStart = subEnd;
      subStartVal = subEndVal;
    }

    rootCount = nextCount;
  }

  return Object.freeze(roots.slice(0, rootCount));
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
  // Represent C(t) - P in power basis: c0 + c1*t + c2*t^2 + c3*t^3, then solve
  // 0.5 * d/dt ||C(t) - P||^2 = (C(t) - P) . C'(t) = 0 on (0, 1).
  const c0 = shiftedP0;
  const c1 = scaledLeaveTan;
  const c2 = freezeVec3(
    -3.0 * shiftedP0[0] - 2.0 * scaledLeaveTan[0] - scaledArriveTan[0] + 3.0 * shiftedP1[0],
    -3.0 * shiftedP0[1] - 2.0 * scaledLeaveTan[1] - scaledArriveTan[1] + 3.0 * shiftedP1[1],
    -3.0 * shiftedP0[2] - 2.0 * scaledLeaveTan[2] - scaledArriveTan[2] + 3.0 * shiftedP1[2],
  );
  const c3 = freezeVec3(
    2.0 * shiftedP0[0] + scaledLeaveTan[0] + scaledArriveTan[0] - 2.0 * shiftedP1[0],
    2.0 * shiftedP0[1] + scaledLeaveTan[1] + scaledArriveTan[1] - 2.0 * shiftedP1[1],
    2.0 * shiftedP0[2] + scaledLeaveTan[2] + scaledArriveTan[2] - 2.0 * shiftedP1[2],
  );

  const quintic: QuinticPolynomialCoefficients = [
    vec3Dot(c0, c1),
    vec3Dot(c1, c1) + 2.0 * vec3Dot(c0, c2),
    3.0 * vec3Dot(c2, c1) + 3.0 * vec3Dot(c3, c0),
    4.0 * vec3Dot(c3, c1) + 2.0 * vec3Dot(c2, c2),
    5.0 * vec3Dot(c3, c2),
    3.0 * vec3Dot(c3, c3),
  ];

  let bestDistSq = vec3LengthSq(shiftedP0);
  let bestT = 0.0;
  const endDistSq = vec3LengthSq(shiftedP1);
  if (endDistSq < bestDistSq) {
    bestDistSq = endDistSq;
    bestT = 1.0;
  }

  for (const rootT of solveQuinticPolynomialRootsInOpenInterval(quintic, 0.0, 1.0)) {
    const sample = cubicInterpVec3(shiftedP0, scaledLeaveTan, shiftedP1, scaledArriveTan, rootT);
    const distSq = vec3LengthSq(sample);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestT = rootT;
    }
  }

  return Object.freeze({
    inputKey: bestT * diff + startInVal,
    segmentIndex: ptIdx,
    distanceSquaredLocalM2: bestDistSq,
  });
}

/** Finds the closest parametric key on a single segment of a 3D cubic curve. */
export function findNearestOnPositionCurveSegment(
  positionCurve: CubicCurveVec3,
  localPointM: Vec3,
  segmentIndex: number,
): WaterSplineNearestResult {
  const points = positionCurve.points;
  const count = points.length;
  const lastIdx = count - 1;
  if (count === 0) {
    return Object.freeze({ inputKey: 0.0, segmentIndex: -1, distanceSquaredLocalM2: 0.0 });
  }
  if (count === 1) {
    const only = requireWaterValue(points[0]);
    return Object.freeze({
      inputKey: only.inVal,
      segmentIndex: 0,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(localPointM, only.outVal)),
    });
  }

  const maxSegIdx = positionCurve.isLooped ? lastIdx : lastIdx - 1;
  const segIdx = clampScalar(Math.trunc(segmentIndex), 0, maxSegIdx);
  const isClosing = positionCurve.isLooped && segIdx === lastIdx;
  const nextIdx = isClosing ? 0 : segIdx + 1;

  const startPt = requireWaterValue(points[segIdx]);
  const endPt = requireWaterValue(points[nextIdx]);
  const nextInVal = isClosing ? startPt.inVal + positionCurve.loopKeyOffset : endPt.inVal;
  const diff = nextInVal - startPt.inVal;

  if (startPt.interpMode === 'constant' || diff <= 0.0) {
    const d0 = vec3LengthSq(vec3Sub(startPt.outVal, localPointM));
    const d1 = vec3LengthSq(vec3Sub(endPt.outVal, localPointM));
    const pickStart = startPt.interpMode === 'constant' ? d0 < d1 : d0 <= d1;
    return Object.freeze({
      inputKey: pickStart ? startPt.inVal : nextInVal,
      segmentIndex: segIdx,
      distanceSquaredLocalM2: pickStart ? d0 : d1,
    });
  }

  if (startPt.interpMode === 'linear') {
    const segVec = vec3Sub(endPt.outVal, startPt.outVal);
    const numer = vec3Dot(vec3Sub(startPt.outVal, localPointM), segVec);
    const denom = vec3LengthSq(segVec);
    const t = denom > WATER_EPSILON ? clampScalar(-numer / denom, 0.0, 1.0) : 0.0;
    const closest = vec3Lerp(startPt.outVal, endPt.outVal, t);
    return Object.freeze({
      inputKey: t * diff + startPt.inVal,
      segmentIndex: segIdx,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(closest, localPointM)),
    });
  }

  return solveCubicSegmentNearest(
    startPt.inVal,
    diff,
    segIdx,
    vec3Sub(startPt.outVal, localPointM),
    vec3Sub(endPt.outVal, localPointM),
    vec3Scale(startPt.leaveTangent, diff),
    vec3Scale(endPt.arriveTangent, diff),
  );
}

/** Finds the globally closest parametric key across all segments of a 3D cubic curve. */
export function findNearestOnPositionCurve(
  positionCurve: CubicCurveVec3,
  localPointM: Vec3,
): WaterSplineNearestResult {
  const count = positionCurve.points.length;
  const numSegments = positionCurve.isLooped ? count : count - 1;

  if (count > 1) {
    let best = findNearestOnPositionCurveSegment(positionCurve, localPointM, 0);
    for (let seg = 1; seg < numSegments; seg++) {
      const candidate = findNearestOnPositionCurveSegment(positionCurve, localPointM, seg);
      if (candidate.distanceSquaredLocalM2 < best.distanceSquaredLocalM2) {
        best = candidate;
      }
    }
    return best;
  }

  if (count === 1) {
    const only = requireWaterValue(positionCurve.points[0]);
    return Object.freeze({
      inputKey: only.inVal,
      segmentIndex: 0,
      distanceSquaredLocalM2: vec3LengthSq(vec3Sub(localPointM, only.outVal)),
    });
  }

  return Object.freeze({ inputKey: 0.0, segmentIndex: -1, distanceSquaredLocalM2: 0.0 });
}

/** Finds the spline input key closest to a world-space location. */
export function findInputKeyClosestToWorldLocation(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  worldLocationM: Vec3,
  worldMatrixM?: readonly number[] | undefined,
): number {
  const spline = ensureCompiledSpline(splineOrInput);
  if (spline.getNumberOfSplinePoints() === 0) return 0.0;
  const localPos = toLocalSplinePosition(worldLocationM, worldMatrixM);
  return findNearestOnPositionCurve(spline.position, localPos).inputKey;
}

/**
 * Temporal-coherence accelerated spline nearest-key lookup:
 * searches the 3-segment neighborhood [cached - 1, cached + 1] and automatically falls back
 * to a full curve scan whenever the query is uncached, closed-loop, or lands on a window edge.
 */
export function getWaterSplineKeyFast<Key>(
  worldLocationM: Vec3,
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  segmentMap: Map<Key, number>,
  bodyKey: Key,
  worldMatrixM?: readonly number[] | undefined,
): number {
  const spline = ensureCompiledSpline(splineOrInput);
  const posCurve = spline.position;
  const count = posCurve.points.length;
  if (count <= 1) {
    segmentMap.set(bodyKey, count === 1 ? 0 : -1);
    return count === 1 ? requireWaterValue(posCurve.points[0]).inVal : 0.0;
  }

  const localPos = toLocalSplinePosition(worldLocationM, worldMatrixM);
  const cachedSeg = segmentMap.get(bodyKey) ?? -1;

  if (cachedSeg < 0 || posCurve.isLooped) {
    const full = findNearestOnPositionCurve(posCurve, localPos);
    segmentMap.set(bodyKey, full.segmentIndex);
    return full.inputKey;
  }

  const lastSeg = Math.max(0, count - 2);
  const loSeg = clampScalar(Math.trunc(cachedSeg) - 1, 0, lastSeg);
  const hiSeg = clampScalar(Math.trunc(cachedSeg) + 1, 0, lastSeg);

  let best = findNearestOnPositionCurveSegment(posCurve, localPos, loSeg);
  for (let seg = loSeg + 1; seg <= hiSeg; seg++) {
    const cand = findNearestOnPositionCurveSegment(posCurve, localPos, seg);
    if (cand.distanceSquaredLocalM2 < best.distanceSquaredLocalM2) {
      best = cand;
    }
  }

  const loKey = requireWaterValue(posCurve.points[loSeg]).inVal;
  const hiKey = requireWaterValue(posCurve.points[hiSeg + 1]).inVal;
  const atWindowBoundary =
    isNearlyEqual(best.inputKey, cachedSeg - 1) ||
    isNearlyEqual(best.inputKey, cachedSeg + 1) ||
    (loSeg > 0 && isNearlyEqual(best.inputKey, loKey)) ||
    (hiSeg < lastSeg && isNearlyEqual(best.inputKey, hiKey));

  if (atWindowBoundary) {
    const full = findNearestOnPositionCurve(posCurve, localPos);
    segmentMap.set(bodyKey, full.segmentIndex);
    return full.inputKey;
  }

  segmentMap.set(bodyKey, best.segmentIndex);
  return best.inputKey;
}

/**
 * Evaluates a CompiledWaterSpline in world space at inputKey, preserving a non-degenerate
 * orthonormal 3D cross-section frame along banked channels and steep waterfalls.
 */
export function evaluateWaterSplineWorldAtKey(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
  inputKey: number,
  worldMatrixM: readonly number[] = IDENTITY_WORLD_MATRIX_M,
): WaterSplineWorldEvaluation {
  const spline = ensureCompiledSpline(splineOrInput);
  if (spline.getNumberOfSplinePoints() === 0) {
    const origin = transformPoint(worldMatrixM, ZERO_VEC3);
    return Object.freeze({
      inputKey,
      positionM: freezeVec3(origin[0], origin[1], origin[2]),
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
      velocityVectorMPerSec: vec3Scale(localEval.direction, localEval.velocityMPerSec),
      audioIntensity: localEval.audioIntensity,
    });
  }

  const rawPos = transformPoint(worldMatrixM, localEval.positionM);
  const positionM = freezeVec3(rawPos[0], rawPos[1], rawPos[2]);
  const direction = vec3SafeNormal(transformLinearVector(worldMatrixM, localEval.direction));
  const worldUp = vec3SafeNormal(transformUnitBasisVector(worldMatrixM, localEval.up));
  const upHint = vec3LengthSq(worldUp) > WATER_EPSILON ? worldUp : WATER_SPLINE_DEFAULT_UP;
  const fwdHint =
    vec3LengthSq(direction) > WATER_EPSILON ? direction : WATER_SPLINE_DEFAULT_FORWARD;
  const rotationQuat = makeWaterSplineQuaternionFromForwardAndUp(fwdHint, upHint);
  const right = waterQuaternionRight(rotationQuat);
  const up = waterQuaternionUp(rotationQuat);

  const scaledRight = transformLinearVector(worldMatrixM, localEval.right);
  const scaledUp = transformLinearVector(worldMatrixM, localEval.up);
  const rightScale = Math.hypot(scaledRight[0], scaledRight[1], scaledRight[2]);
  const upScale = Math.hypot(scaledUp[0], scaledUp[1], scaledUp[2]);
  const widthM = Math.max(0.0, localEval.widthM) * (rightScale > WATER_EPSILON ? rightScale : 1.0);
  const depthM = Math.max(0.0, localEval.depthM) * (upScale > WATER_EPSILON ? upScale : 1.0);

  return Object.freeze({
    inputKey: localEval.inputKey,
    positionM,
    direction,
    rotationQuat,
    right,
    up,
    widthM,
    depthM,
    velocityScalarMPerSec: localEval.velocityMPerSec,
    velocityVectorMPerSec: vec3Scale(direction, localEval.velocityMPerSec),
    audioIntensity: localEval.audioIntensity,
  });
}

/**
 * Projects worldLocationM onto the closest spline cross-section frame (right, up, direction),
 * or evaluates directly at knownInputKey when already resolved.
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
      const localPos = toLocalSplinePosition(worldLocationM, worldMatrixM);
      const nearest = findNearestOnPositionCurve(spline.position, localPos);
      inputKey = nearest.inputKey;
      segmentIndex = nearest.segmentIndex;
    }
  }

  const worldEval = evaluateWaterSplineWorldAtKey(spline, inputKey, worldMatrixM);
  const delta = vec3Sub(worldLocationM, worldEval.positionM);
  const lateralOffsetM = vec3Dot(delta, worldEval.right);
  const normalOffsetM = vec3Dot(delta, worldEval.up);
  const longitudinalOffsetM = vec3Dot(delta, worldEval.direction);
  const centerlineDistanceM = Math.hypot(delta[0], delta[1], delta[2]);
  const halfWidthM = worldEval.widthM * 0.5;
  const withinRiverWidth = Math.abs(lateralOffsetM) <= halfWidthM;
  const normalizedLateralCoordinate =
    halfWidthM > WATER_EPSILON ? clampScalar(lateralOffsetM / halfWidthM, -1.0, 1.0) : 0.0;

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

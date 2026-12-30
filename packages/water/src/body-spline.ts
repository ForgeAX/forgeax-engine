// First-principles piecewise cubic Hermite splines, quaternion SQUAD framing,
// 5-point Gauss-Legendre arc-length parameterization, and water spline metadata
// in ForgeaX right-handed Y-up (+X right, +Y up, -Z forward) SI meters.

import type {
  WaterQuat,
  WaterSplineAuthoringPoint,
  WaterSplineMetadataDefaults,
  WaterVec3,
} from '@forgeax/engine-types';
import { requireWaterValue, type Vec3 } from './contracts.js';
import {
  freezeVec3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3LengthSq,
  vec3Scale,
  vec3Sub,
} from './internal-math.js';

/** Fine numerical tolerance for length, determinant, and trigonometric guards. */
export const WATER_EPSILON = 1e-8;
/** Coarse numerical tolerance for collinearity and endpoint proximity checks. */
export const WATER_COARSE_EPSILON = 1e-4;

/** Default number of arc-length lookup samples per spline segment. */
export const WATER_SPLINE_DEFAULT_REPARAM_STEPS_PER_SEGMENT = 10;
/** Default key span bridging the last control point back to the first in a closed loop. */
export const WATER_SPLINE_DEFAULT_LOOP_KEY_OFFSET = 1.0;

/** Default maximum chord deviation in meters when resampling spline collision contours. */
export const WATER_SPLINE_RESAMPLE_MAX_DISTANCE_M = 0.5;
/** Default maximum chord deviation in meters when tessellating river centerlines. */
export const WATER_RIVER_SPLINE_POLYLINE_MAX_ERROR_M = 0.05;
/** Default maximum chord deviation in meters when tessellating lake and ocean contours. */
export const WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M = 0.1;

/** ForgeaX RH Y-up canonical local axes (+X right, +Y up, -Z forward). */
export const WATER_SPLINE_DEFAULT_RIGHT: Vec3 = Object.freeze([1, 0, 0]);
export const WATER_SPLINE_DEFAULT_UP: Vec3 = Object.freeze([0, 1, 0]);
export const WATER_SPLINE_DEFAULT_FORWARD: Vec3 = Object.freeze([0, 0, -1]);
export const WATER_IDENTITY_QUAT: WaterQuat = Object.freeze([0, 0, 0, 1]);

const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0]);
const ONE_VEC3: Vec3 = Object.freeze([1, 1, 1]);
const MAX_POLYLINE_SUBDIVISION_DEPTH = 16;

/** Default hydraulic metadata values for water spline channels in SI units (m, m/s). */
export const WATER_SPLINE_CURVE_DEFAULTS: WaterSplineMetadataDefaults = Object.freeze({
  depthM: 1.5,
  widthM: 20.48,
  velocityMPerSec: 1.28,
  audioIntensity: 1.0,
});

/** Segment interpolation mode between consecutive spline keys. */
export type WaterSplineInterpolationMode =
  | 'linear'
  | 'curve'
  | 'constant'
  | 'curve-custom-tangent'
  | 'curve-break'
  | 'curve-clamped';

/** Returns true when a key participates in cubic Hermite interpolation. */
export function isWaterSplineCurveKey(mode: WaterSplineInterpolationMode): boolean {
  return (
    mode === 'curve' ||
    mode === 'curve-clamped' ||
    mode === 'curve-custom-tangent' ||
    mode === 'curve-break'
  );
}

/** Control key in a piecewise cubic Hermite curve. */
export interface CubicCurveKey<T> {
  inVal: number;
  outVal: T;
  arriveTangent: T;
  leaveTangent: T;
  interpMode: WaterSplineInterpolationMode;
}

export interface WaterSplineScalarTangentOverride {
  readonly arriveTangent: number;
  readonly leaveTangent: number;
  readonly interpMode?: WaterSplineInterpolationMode;
}

export type WaterSplinePointInput = Omit<WaterSplineAuthoringPoint, 'interpolationMode'> & {
  readonly interpolationMode?: WaterSplineInterpolationMode;
  readonly depthTangents?: WaterSplineScalarTangentOverride;
  readonly widthTangents?: WaterSplineScalarTangentOverride;
  readonly velocityTangents?: WaterSplineScalarTangentOverride;
  readonly audioIntensityTangents?: WaterSplineScalarTangentOverride;
};

export interface WaterSplinePoint {
  readonly inputKey: number;
  readonly interpolationMode: WaterSplineInterpolationMode;
  readonly positionM: Vec3;
  readonly arriveTangentM: Vec3;
  readonly leaveTangentM: Vec3;
  readonly rotationQuat: WaterQuat;
  readonly arriveRotationQuat: WaterQuat;
  readonly leaveRotationQuat: WaterQuat;
  readonly up: Vec3;
  readonly widthM: number;
  readonly depthM: number;
  readonly velocityMPerSec: number;
  readonly audioIntensity: number;
}

export interface WaterSplineInput {
  readonly points: readonly WaterSplinePointInput[];
  readonly closed?: boolean;
  /** Parametric span from the last point's key back to the first point when closed. */
  readonly loopKeyOffset?: number;
  /** When true, open-spline endpoints receive zero automatic tangents. */
  readonly stationaryEndpoints?: boolean;
  /** Number of arc-length quadrature subdivisions per segment. */
  readonly reparamStepsPerSegment?: number;
  readonly metadataDefaults?: Partial<WaterSplineMetadataDefaults>;
  readonly scale3D?: Vec3;
}

export interface WaterSplineEvaluation {
  readonly inputKey: number;
  readonly positionM: Vec3;
  readonly tangentM: Vec3;
  readonly direction: Vec3;
  readonly rotationQuat: WaterQuat;
  readonly right: Vec3;
  readonly up: Vec3;
  readonly scale: Vec3;
  readonly depthM: number;
  readonly widthM: number;
  readonly velocityMPerSec: number;
  readonly audioIntensity: number;
}

export interface WaterSplinePolyLineSample {
  readonly pointsM: readonly Vec3[];
  readonly distancesM: readonly number[];
  readonly inputKeys: readonly number[];
}

export interface WaterSplineBounds {
  readonly minM: Vec3;
  readonly maxM: Vec3;
  readonly maxDepthM: number;
  readonly minFloorYM: number;
}

/**
 * Standard 5-point Gauss-Legendre quadrature nodes and weights on [-1, 1],
 * exact for polynomials up to degree 9.
 */
const GAUSS_LEGENDRE_5: readonly Readonly<{ node: number; weight: number }>[] = Object.freeze([
  Object.freeze({ node: 0.0, weight: 128.0 / 225.0 }),
  Object.freeze({
    node: -Math.sqrt(5.0 - 2.0 * Math.sqrt(10.0 / 7.0)) / 3.0,
    weight: (322.0 + 13.0 * Math.sqrt(70.0)) / 900.0,
  }),
  Object.freeze({
    node: Math.sqrt(5.0 - 2.0 * Math.sqrt(10.0 / 7.0)) / 3.0,
    weight: (322.0 + 13.0 * Math.sqrt(70.0)) / 900.0,
  }),
  Object.freeze({
    node: -Math.sqrt(5.0 + 2.0 * Math.sqrt(10.0 / 7.0)) / 3.0,
    weight: (322.0 - 13.0 * Math.sqrt(70.0)) / 900.0,
  }),
  Object.freeze({
    node: Math.sqrt(5.0 + 2.0 * Math.sqrt(10.0 / 7.0)) / 3.0,
    weight: (322.0 - 13.0 * Math.sqrt(70.0)) / 900.0,
  }),
]);

function freezeQuat(x: number, y: number, z: number, w: number): WaterQuat {
  return Object.freeze([x, y, z, w]);
}

function vec3Mul(a: WaterVec3, b: WaterVec3): Vec3 {
  return freezeVec3(a[0] * b[0], a[1] * b[1], a[2] * b[2]);
}

function vec3Length(v: WaterVec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

/** Normalizes a 3D vector, returning the zero vector when squared length is below tolerance. */
export function vec3SafeNormal(v: WaterVec3, tolerance = WATER_EPSILON): Vec3 {
  const lengthSq = vec3LengthSq(v);
  if (lengthSq === 1.0) {
    return freezeVec3(v[0], v[1], v[2]);
  }
  if (lengthSq < tolerance) {
    return ZERO_VEC3;
  }
  const invLen = 1.0 / Math.sqrt(lengthSq);
  return freezeVec3(v[0] * invLen, v[1] * invLen, v[2] * invLen);
}

function vec3Equals(a: WaterVec3, b: WaterVec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function lerpScalar(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec3(a: WaterVec3, b: WaterVec3, t: number): Vec3 {
  return freezeVec3(
    lerpScalar(a[0], b[0], t),
    lerpScalar(a[1], b[1], t),
    lerpScalar(a[2], b[2], t),
  );
}

/**
 * Computes an overshoot-clamped scalar tangent for monotone cubic Hermite interpolation:
 * returns zero at local extrema and smoothly limits the secant slope near step transitions.
 */
export function estimateMonotoneScalarTangent(
  prevVal: number,
  prevKey: number,
  curVal: number,
  curKey: number,
  nextVal: number,
  nextKey: number,
): number {
  const dtSpan = Math.max(WATER_COARSE_EPSILON, nextKey - prevKey);
  const dtLeft = Math.max(WATER_COARSE_EPSILON, curKey - prevKey);
  const dtRight = Math.max(WATER_COARSE_EPSILON, nextKey - curKey);

  const dvSpan = nextVal - prevVal;
  const dvLeft = curVal - prevVal;
  const dvRight = nextVal - curVal;

  if ((dvLeft >= 0.0 && dvRight <= 0.0) || (dvLeft <= 0.0 && dvRight >= 0.0)) {
    return 0.0;
  }

  const blendBand = 1.0 / 3.0;
  const slopeSpan = dvSpan / dtSpan;
  const slopeLeft = dvLeft / dtLeft;
  const slopeRight = dvRight / dtRight;
  const normalizedPos = dvLeft / dvSpan;

  let slope = slopeSpan;
  const limitFn = dvSpan > 0.0 ? Math.min : Math.max;
  if (normalizedPos < blendBand) {
    const weight = 1.0 - normalizedPos / blendBand;
    slope = limitFn(slope, lerpScalar(slopeSpan, slopeLeft, weight));
  }
  if (normalizedPos > 1.0 - blendBand) {
    const weight = (normalizedPos - (1.0 - blendBand)) / blendBand;
    slope = limitFn(slope, lerpScalar(slopeSpan, slopeRight, weight));
  }
  return slope;
}

/** Estimates a cardinal (Catmull-Rom) or monotone-clamped scalar tangent across a key triple. */
export function computeScalarCurveTangent(
  prevKey: number,
  prevVal: number,
  curKey: number,
  curVal: number,
  nextKey: number,
  nextVal: number,
  tension: number,
  clamped: boolean,
): number {
  if (clamped) {
    const slope = estimateMonotoneScalarTangent(prevVal, prevKey, curVal, curKey, nextVal, nextKey);
    return (1.0 - tension) * slope;
  }
  const dtSpan = Math.max(WATER_COARSE_EPSILON, nextKey - prevKey);
  return ((1.0 - tension) * (nextVal - prevVal)) / dtSpan;
}

/** Estimates a component-wise cardinal or monotone-clamped 3D vector tangent. */
export function computeVec3CurveTangent(
  prevKey: number,
  prevVal: WaterVec3,
  curKey: number,
  curVal: WaterVec3,
  nextKey: number,
  nextVal: WaterVec3,
  tension: number,
  clamped: boolean,
): Vec3 {
  return freezeVec3(
    computeScalarCurveTangent(
      prevKey,
      prevVal[0],
      curKey,
      curVal[0],
      nextKey,
      nextVal[0],
      tension,
      clamped,
    ),
    computeScalarCurveTangent(
      prevKey,
      prevVal[1],
      curKey,
      curVal[1],
      nextKey,
      nextVal[1],
      tension,
      clamped,
    ),
    computeScalarCurveTangent(
      prevKey,
      prevVal[2],
      curKey,
      curVal[2],
      nextKey,
      nextVal[2],
      tension,
      clamped,
    ),
  );
}

/** Evaluates scalar cubic Hermite interpolation H(t) for t in [0, 1]. */
export function cubicInterpScalar(
  p0: number,
  m0: number,
  p1: number,
  m1: number,
  t: number,
): number {
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
  const h10 = t3 - 2.0 * t2 + t;
  const h01 = -2.0 * t3 + 3.0 * t2;
  const h11 = t3 - t2;
  return h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
}

/** Evaluates first derivative H'(t) of a scalar cubic Hermite segment. */
export function cubicInterpDerivativeScalar(
  p0: number,
  m0: number,
  p1: number,
  m1: number,
  t: number,
): number {
  const t2 = t * t;
  const dh00 = 6.0 * (t2 - t);
  const dh10 = 3.0 * t2 - 4.0 * t + 1.0;
  const dh01 = 6.0 * (t - t2);
  const dh11 = 3.0 * t2 - 2.0 * t;
  return dh00 * p0 + dh10 * m0 + dh01 * p1 + dh11 * m1;
}

/** Evaluates second derivative H''(t) of a scalar cubic Hermite segment. */
export function cubicInterpSecondDerivativeScalar(
  p0: number,
  m0: number,
  p1: number,
  m1: number,
  t: number,
): number {
  const d2h00 = 12.0 * t - 6.0;
  const d2h10 = 6.0 * t - 4.0;
  const d2h01 = 6.0 - 12.0 * t;
  const d2h11 = 6.0 * t - 2.0;
  return d2h00 * p0 + d2h10 * m0 + d2h01 * p1 + d2h11 * m1;
}

/** Evaluates 3D cubic Hermite interpolation H(t). */
export function cubicInterpVec3(
  p0: WaterVec3,
  m0: WaterVec3,
  p1: WaterVec3,
  m1: WaterVec3,
  t: number,
): Vec3 {
  return freezeVec3(
    cubicInterpScalar(p0[0], m0[0], p1[0], m1[0], t),
    cubicInterpScalar(p0[1], m0[1], p1[1], m1[1], t),
    cubicInterpScalar(p0[2], m0[2], p1[2], m1[2], t),
  );
}

/** Evaluates first derivative H'(t) of a 3D cubic Hermite segment. */
export function cubicInterpDerivativeVec3(
  p0: WaterVec3,
  m0: WaterVec3,
  p1: WaterVec3,
  m1: WaterVec3,
  t: number,
): Vec3 {
  return freezeVec3(
    cubicInterpDerivativeScalar(p0[0], m0[0], p1[0], m1[0], t),
    cubicInterpDerivativeScalar(p0[1], m0[1], p1[1], m1[1], t),
    cubicInterpDerivativeScalar(p0[2], m0[2], p1[2], m1[2], t),
  );
}

/** Evaluates second derivative H''(t) of a 3D cubic Hermite segment. */
export function cubicInterpSecondDerivativeVec3(
  p0: WaterVec3,
  m0: WaterVec3,
  p1: WaterVec3,
  m1: WaterVec3,
  t: number,
): Vec3 {
  return freezeVec3(
    cubicInterpSecondDerivativeScalar(p0[0], m0[0], p1[0], m1[0], t),
    cubicInterpSecondDerivativeScalar(p0[1], m0[1], p1[1], m1[1], t),
    cubicInterpSecondDerivativeScalar(p0[2], m0[2], p1[2], m1[2], t),
  );
}

/** Computes exact analytic [min, max] bounds of a scalar Hermite segment via H'(t) = 0. */
function findScalarIntervalBounds(
  startVal: number,
  startLeaveSlope: number,
  startKey: number,
  endVal: number,
  endArriveSlope: number,
  endKey: number,
  isCubic: boolean,
): readonly [minVal: number, maxVal: number] {
  let lo = Math.min(startVal, endVal);
  let hi = Math.max(startVal, endVal);
  const dt = endKey - startKey;
  if (!isCubic || dt <= 0.0) {
    return [lo, hi];
  }

  const m0 = startLeaveSlope * dt;
  const m1 = endArriveSlope * dt;
  // H'(t) = a*t^2 + b*t + c = 0
  const a = 6.0 * (startVal - endVal) + 3.0 * (m0 + m1);
  const b = 6.0 * (endVal - startVal) - 4.0 * m0 - 2.0 * m1;
  const c = m0;

  const sampleStationary = (t: number) => {
    if (t > 0.0 && t < 1.0) {
      const val = cubicInterpScalar(startVal, m0, endVal, m1, t);
      if (val < lo) lo = val;
      if (val > hi) hi = val;
    }
  };

  if (Math.abs(a) <= WATER_EPSILON) {
    if (Math.abs(b) > WATER_EPSILON) {
      sampleStationary(-c / b);
    }
  } else {
    const disc = b * b - 4.0 * a * c;
    if (disc >= 0.0) {
      const sqrtDisc = Math.sqrt(disc);
      sampleStationary((-b + sqrtDisc) / (2.0 * a));
      sampleStationary((-b - sqrtDisc) / (2.0 * a));
    }
  }
  return [lo, hi];
}

/** Normalizes a Hamilton quaternion [x, y, z, w], falling back to identity when degenerate. */
export function waterQuaternionNormalize(quat: WaterQuat, tolerance = WATER_EPSILON): WaterQuat {
  const normSq = quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
  if (normSq >= tolerance) {
    const invNorm = 1.0 / Math.sqrt(normSq);
    return freezeQuat(quat[0] * invNorm, quat[1] * invNorm, quat[2] * invNorm, quat[3] * invNorm);
  }
  return WATER_IDENTITY_QUAT;
}

function quatDot(a: WaterQuat, b: WaterQuat): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

function quatNegate(q: WaterQuat): WaterQuat {
  return freezeQuat(-q[0], -q[1], -q[2], -q[3]);
}

/** Hamilton quaternion product A * B (applies B first, then A). */
export function waterQuaternionMultiply(a: WaterQuat, b: WaterQuat): WaterQuat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return freezeQuat(
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  );
}

/** Unit quaternion inverse (conjugate after normalization). */
export function waterQuaternionInverse(quat: WaterQuat): WaterQuat {
  const q = waterQuaternionNormalize(quat);
  return freezeQuat(-q[0], -q[1], -q[2], q[3]);
}

/** Pure-quaternion logarithm on the unit 3-sphere S^3: log(cos(theta) + u*sin(theta)) = u*theta. */
export function waterQuaternionLog(quat: WaterQuat): WaterQuat {
  if (Math.abs(quat[3]) < 1.0) {
    const angle = Math.acos(Math.max(-1.0, Math.min(1.0, quat[3])));
    const sinAngle = Math.sin(angle);
    if (Math.abs(sinAngle) >= WATER_EPSILON) {
      const scale = angle / sinAngle;
      return freezeQuat(quat[0] * scale, quat[1] * scale, quat[2] * scale, 0.0);
    }
  }
  return freezeQuat(quat[0], quat[1], quat[2], 0.0);
}

/** Exponential map from tangent space so(3) to unit quaternion S^3. */
export function waterQuaternionExp(quat: WaterQuat): WaterQuat {
  const angle = Math.hypot(quat[0], quat[1], quat[2]);
  const sinAngle = Math.sin(angle);
  const w = Math.cos(angle);
  if (Math.abs(sinAngle) >= WATER_EPSILON) {
    const scale = sinAngle / angle;
    return freezeQuat(quat[0] * scale, quat[1] * scale, quat[2] * scale, w);
  }
  return freezeQuat(quat[0], quat[1], quat[2], w);
}

function slerpShortestArcRaw(q1: WaterQuat, q2: WaterQuat, t: number): WaterQuat {
  let cosTheta = quatDot(q1, q2);
  const sign = cosTheta >= 0.0 ? 1.0 : -1.0;
  cosTheta *= sign;

  let w0 = 1.0 - t;
  let w1 = t * sign;
  if (cosTheta < 0.9999) {
    const theta = Math.acos(Math.min(1.0, cosTheta));
    const invSin = 1.0 / Math.sin(theta);
    w0 = Math.sin(w0 * theta) * invSin;
    w1 = Math.sin(w1 * theta) * invSin;
  }

  return freezeQuat(
    w0 * q1[0] + w1 * q2[0],
    w0 * q1[1] + w1 * q2[1],
    w0 * q1[2] + w1 * q2[2],
    w0 * q1[3] + w1 * q2[3],
  );
}

/** Shortest-arc spherical linear interpolation (SLERP) between unit quaternions. */
export function waterQuaternionSlerp(q1: WaterQuat, q2: WaterQuat, t: number): WaterQuat {
  return waterQuaternionNormalize(slerpShortestArcRaw(q1, q2, t));
}

function slerpDirectRaw(q1: WaterQuat, q2: WaterQuat, t: number): WaterQuat {
  const cosTheta = Math.max(-1.0, Math.min(1.0, quatDot(q1, q2)));
  const theta = Math.acos(cosTheta);
  if (Math.abs(theta) < WATER_COARSE_EPSILON) {
    return q1;
  }
  const invSin = 1.0 / Math.sin(theta);
  const w0 = Math.sin((1.0 - t) * theta) * invSin;
  const w1 = Math.sin(t * theta) * invSin;
  return freezeQuat(
    q1[0] * w0 + q2[0] * w1,
    q1[1] * w0 + q2[1] * w1,
    q1[2] * w0 + q2[2] * w1,
    q1[3] * w0 + q2[3] * w1,
  );
}

/** Shoemake spherical quadrangle interpolation (SQUAD) on S^3. */
export function waterQuaternionSquad(
  q1: WaterQuat,
  s1: WaterQuat,
  q2: WaterQuat,
  s2: WaterQuat,
  t: number,
): WaterQuat {
  const nq1 = waterQuaternionNormalize(q1);
  const nq2 = waterQuaternionNormalize(q2);
  let ns1 = waterQuaternionNormalize(s1);
  let ns2 = waterQuaternionNormalize(s2);
  if (quatDot(nq1, ns1) < 0.0) ns1 = quatNegate(ns1);
  if (quatDot(nq2, ns2) < 0.0) ns2 = quatNegate(ns2);
  if (quatDot(ns1, ns2) < 0.0) ns2 = quatNegate(ns2);

  const outer = slerpShortestArcRaw(nq1, nq2, t);
  const inner = slerpDirectRaw(ns1, ns2, t);
  return waterQuaternionNormalize(slerpDirectRaw(outer, inner, 2.0 * t * (1.0 - t)));
}

/** Computes smooth inner quadrangle control point for Shoemake SQUAD continuity. */
export function waterQuaternionCalcTangents(
  prevQ: WaterQuat,
  curQ: WaterQuat,
  nextQ: WaterQuat,
  tension = 0.0,
): WaterQuat {
  const cur = waterQuaternionNormalize(curQ);
  const prev = quatDot(cur, prevQ) < 0.0 ? quatNegate(prevQ) : waterQuaternionNormalize(prevQ);
  const next = quatDot(cur, nextQ) < 0.0 ? quatNegate(nextQ) : waterQuaternionNormalize(nextQ);
  const invCur = waterQuaternionInverse(cur);
  const logPrev = waterQuaternionLog(waterQuaternionMultiply(invCur, prev));
  const logNext = waterQuaternionLog(waterQuaternionMultiply(invCur, next));
  const scale = -0.5 * (1.0 - tension);
  const avgTangent = freezeQuat(
    (logPrev[0] + logNext[0]) * scale,
    (logPrev[1] + logNext[1]) * scale,
    (logPrev[2] + logNext[2]) * scale,
    0.0,
  );
  return waterQuaternionNormalize(waterQuaternionMultiply(cur, waterQuaternionExp(avgTangent)));
}

/** Rotates a 3D vector by a unit Hamilton quaternion: v' = q * v * q^-1. */
export function rotateWaterSplineVector(quat: WaterQuat, vector: WaterVec3): Vec3 {
  const [qx, qy, qz, qw] = waterQuaternionNormalize(quat);
  const [vx, vy, vz] = vector;
  const tx = 2.0 * (qy * vz - qz * vy);
  const ty = 2.0 * (qz * vx - qx * vz);
  const tz = 2.0 * (qx * vy - qy * vx);
  return freezeVec3(
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  );
}

/** Local +X right axis rotated by quaternion. */
export function waterQuaternionRight(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_RIGHT);
}

/** Local +Y up axis rotated by quaternion. */
export function waterQuaternionUp(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_UP);
}

/** Local -Z forward axis rotated by quaternion. */
export function waterQuaternionForward(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_FORWARD);
}

/** Shortest-arc quaternion rotating +Y onto upVector. */
export function waterQuaternionFromUpVector(upVector: WaterVec3): WaterQuat {
  const targetUp = vec3SafeNormal(upVector);
  if (vec3LengthSq(targetUp) <= WATER_EPSILON) {
    return WATER_IDENTITY_QUAT;
  }
  const dot = vec3Dot(WATER_SPLINE_DEFAULT_UP, targetUp);
  if (dot >= 1.0 - WATER_EPSILON) {
    return WATER_IDENTITY_QUAT;
  }
  if (dot <= -1.0 + WATER_EPSILON) {
    return freezeQuat(0.0, 0.0, 1.0, 0.0);
  }
  const axis = vec3Cross(WATER_SPLINE_DEFAULT_UP, targetUp);
  return waterQuaternionNormalize([axis[0], axis[1], axis[2], 1.0 + dot]);
}

/** Converts an orthonormal right-handed basis [right (+X), up (+Y), back (+Z = -forward)] to a unit quaternion. */
function quaternionFromOrthonormalAxes(right: Vec3, up: Vec3, back: Vec3): WaterQuat {
  const [m00, m10, m20] = right;
  const [m01, m11, m21] = up;
  const [m02, m12, m22] = back;
  const trace = m00 + m11 + m22;

  if (trace > 0.0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    return waterQuaternionNormalize([(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]);
  }
  if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    return waterQuaternionNormalize([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]);
  }
  if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    return waterQuaternionNormalize([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]);
  }
  const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
  return waterQuaternionNormalize([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]);
}

/**
 * Constructs an orthonormal RH Y-up frame quaternion aligning local -Z with forwardDirection
 * and keeping local +Y as close as possible to upHint without collapsing on vertical tangents.
 */
export function makeWaterSplineQuaternionFromForwardAndUp(
  forwardDirection: WaterVec3,
  upHint: WaterVec3,
  fallbackQuat: WaterQuat = WATER_IDENTITY_QUAT,
): WaterQuat {
  const newForward = vec3SafeNormal(forwardDirection);
  if (vec3LengthSq(newForward) <= WATER_EPSILON) {
    return waterQuaternionNormalize(fallbackQuat);
  }
  let normUp = vec3SafeNormal(upHint);
  if (vec3LengthSq(normUp) <= WATER_EPSILON) {
    normUp = WATER_SPLINE_DEFAULT_UP;
  }
  if (Math.abs(vec3Dot(newForward, normUp)) >= 1.0 - WATER_COARSE_EPSILON) {
    const curveForward = rotateWaterSplineVector(fallbackQuat, WATER_SPLINE_DEFAULT_FORWARD);
    if (Math.abs(vec3Dot(newForward, curveForward)) < 1.0 - WATER_COARSE_EPSILON) {
      normUp = curveForward;
    } else {
      normUp =
        Math.abs(newForward[1]) < 1.0 - WATER_COARSE_EPSILON
          ? WATER_SPLINE_DEFAULT_UP
          : WATER_SPLINE_DEFAULT_FORWARD;
    }
  }
  const right = vec3SafeNormal(vec3Cross(newForward, normUp));
  const orthoUp = vec3SafeNormal(vec3Cross(right, newForward));
  const back = freezeVec3(-newForward[0], -newForward[1], -newForward[2]);
  return quaternionFromOrthonormalAxes(right, orthoUp, back);
}

/** Binary search returning the largest key index with points[i].inVal <= key, or -1 if before first. */
function findCurveKeyIndex<T>(points: readonly CubicCurveKey<T>[], key: number): number {
  const count = points.length;
  if (count === 0) return -1;
  if (key < requireWaterValue(points[0]).inVal) return -1;
  const last = count - 1;
  if (key >= requireWaterValue(points[last]).inVal) return last;

  let lo = 0;
  let hi = count;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (requireWaterValue(points[mid]).inVal <= key) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

interface ResolvedCurveSegment<T> {
  readonly kind: 'segment';
  readonly prevPoint: CubicCurveKey<T>;
  readonly nextPoint: CubicCurveKey<T>;
  readonly diff: number;
}

abstract class PiecewiseCubicCurveBase<T> {
  readonly points: CubicCurveKey<T>[];
  isLooped = false;
  loopKeyOffset = 0.0;

  protected constructor(points: CubicCurveKey<T>[]) {
    this.points = points;
  }

  reset(): void {
    this.points.length = 0;
  }

  protected insertSortedPoint(point: CubicCurveKey<T>): number {
    let index = 0;
    while (
      index < this.points.length &&
      requireWaterValue(this.points[index]).inVal < point.inVal
    ) {
      index++;
    }
    this.points.splice(index, 0, point);
    return index;
  }

  setLoopKey(loopKey: number): void {
    if (this.points.length === 0) {
      this.isLooped = false;
      return;
    }
    const lastKey = requireWaterValue(this.points[this.points.length - 1]).inVal;
    if (loopKey > lastKey) {
      this.isLooped = true;
      this.loopKeyOffset = loopKey - lastKey;
    } else {
      this.isLooped = false;
    }
  }

  clearLoopKey(): void {
    this.isLooped = false;
  }

  getPointIndexForInputValue(inValue: number): number {
    return findCurveKeyIndex(this.points, inValue);
  }

  protected resolveCurveInterval(
    inVal: number,
  ):
    | { readonly kind: 'empty' }
    | { readonly kind: 'before-first'; readonly point: CubicCurveKey<T> }
    | { readonly kind: 'after-last'; readonly point: CubicCurveKey<T> }
    | ResolvedCurveSegment<T> {
    const count = this.points.length;
    const lastIdx = count - 1;
    if (count === 0 || Number.isNaN(inVal)) {
      return { kind: 'empty' };
    }
    const index = this.getPointIndexForInputValue(inVal);
    if (index === -1) {
      return { kind: 'before-first', point: requireWaterValue(this.points[0]) };
    }
    if (index === lastIdx) {
      const last = requireWaterValue(this.points[lastIdx]);
      if (!this.isLooped) {
        return { kind: 'after-last', point: last };
      }
      if (inVal >= last.inVal + this.loopKeyOffset) {
        return { kind: 'after-last', point: requireWaterValue(this.points[0]) };
      }
    }
    const isClosingSegment = this.isLooped && index === lastIdx;
    const prevPoint = requireWaterValue(this.points[index]);
    const nextPoint = requireWaterValue(this.points[isClosingSegment ? 0 : index + 1]);
    const diff = isClosingSegment ? this.loopKeyOffset : nextPoint.inVal - prevPoint.inVal;
    return { kind: 'segment', prevPoint, nextPoint, diff };
  }

  protected forEachNeighborTriple(
    visitor: (
      pointIndex: number,
      lastPoint: number,
      prevPoint: CubicCurveKey<T>,
      thisPoint: CubicCurveKey<T>,
      nextPoint: CubicCurveKey<T>,
      prevKey: number,
      nextKey: number,
    ) => void,
  ): void {
    const count = this.points.length;
    const lastIdx = count - 1;
    for (let i = 0; i < count; i++) {
      const prevIdx = i === 0 ? (this.isLooped ? lastIdx : 0) : i - 1;
      const nextIdx = i === lastIdx ? (this.isLooped ? 0 : lastIdx) : i + 1;
      const curPt = requireWaterValue(this.points[i]);
      const prevPt = requireWaterValue(this.points[prevIdx]);
      const nextPt = requireWaterValue(this.points[nextIdx]);
      const prevKey = this.isLooped && i === 0 ? curPt.inVal - this.loopKeyOffset : prevPt.inVal;
      const nextKey =
        this.isLooped && i === lastIdx ? curPt.inVal + this.loopKeyOffset : nextPt.inVal;
      visitor(i, lastIdx, prevPt, curPt, nextPt, prevKey, nextKey);
    }
  }
}

/** Piecewise scalar cubic Hermite / linear / step curve with analytic bounds and derivatives. */
export class CubicCurveFloat extends PiecewiseCubicCurveBase<number> {
  constructor(points: readonly CubicCurveKey<number>[] = []) {
    super(points.map((pt) => ({ ...pt })));
  }

  addPoint(
    inVal: number,
    outVal: number,
    interpMode: WaterSplineInterpolationMode = 'linear',
    arriveTangent = 0.0,
    leaveTangent = 0.0,
  ): number {
    return this.insertSortedPoint({ inVal, outVal, arriveTangent, leaveTangent, interpMode });
  }

  autoSetTangents(tension = 0.0, stationaryEndpoints = true): void {
    this.forEachNeighborTriple(
      (pointIndex, lastPoint, prevPoint, thisPoint, nextPoint, prevKey, nextKey) => {
        if (thisPoint.interpMode === 'curve' || thisPoint.interpMode === 'curve-clamped') {
          if (
            stationaryEndpoints &&
            (pointIndex === 0 || (pointIndex === lastPoint && !this.isLooped))
          ) {
            thisPoint.arriveTangent = 0.0;
            thisPoint.leaveTangent = 0.0;
          } else if (isWaterSplineCurveKey(prevPoint.interpMode)) {
            const slope = computeScalarCurveTangent(
              prevKey,
              prevPoint.outVal,
              thisPoint.inVal,
              thisPoint.outVal,
              nextKey,
              nextPoint.outVal,
              tension,
              thisPoint.interpMode === 'curve-clamped',
            );
            thisPoint.arriveTangent = slope;
            thisPoint.leaveTangent = slope;
          } else {
            thisPoint.arriveTangent = prevPoint.arriveTangent;
            thisPoint.leaveTangent = prevPoint.leaveTangent;
          }
        } else if (thisPoint.interpMode === 'linear') {
          thisPoint.leaveTangent = nextPoint.outVal - thisPoint.outVal;
          thisPoint.arriveTangent = isWaterSplineCurveKey(prevPoint.interpMode)
            ? thisPoint.leaveTangent
            : thisPoint.outVal - prevPoint.outVal;
        } else if (thisPoint.interpMode === 'constant') {
          thisPoint.arriveTangent = 0.0;
          thisPoint.leaveTangent = 0.0;
        }
      },
    );
  }

  eval(inVal: number, defaultVal = 0.0): number {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return defaultVal;
    if (res.kind !== 'segment') return res.point.outVal;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant') {
      const t = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? lerpScalar(prevPoint.outVal, nextPoint.outVal, t)
        : cubicInterpScalar(
            prevPoint.outVal,
            prevPoint.leaveTangent * diff,
            nextPoint.outVal,
            nextPoint.arriveTangent * diff,
            t,
          );
    }
    return prevPoint.outVal;
  }

  evalDerivative(inVal: number, defaultVal = 0.0): number {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return defaultVal;
    if (res.kind === 'before-first') return res.point.leaveTangent;
    if (res.kind === 'after-last') return res.point.arriveTangent;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant') {
      if (prevPoint.interpMode === 'linear') return (nextPoint.outVal - prevPoint.outVal) / diff;
      const t = (inVal - prevPoint.inVal) / diff;
      return (
        cubicInterpDerivativeScalar(
          prevPoint.outVal,
          prevPoint.leaveTangent * diff,
          nextPoint.outVal,
          nextPoint.arriveTangent * diff,
          t,
        ) / diff
      );
    }
    return 0.0;
  }

  evalSecondDerivative(inVal: number, defaultVal = 0.0): number {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return defaultVal;
    if (res.kind !== 'segment') return 0.0;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant' && prevPoint.interpMode !== 'linear') {
      const t = (inVal - prevPoint.inVal) / diff;
      return (
        cubicInterpSecondDerivativeScalar(
          prevPoint.outVal,
          prevPoint.leaveTangent * diff,
          nextPoint.outVal,
          nextPoint.arriveTangent * diff,
          t,
        ) /
        (diff * diff)
      );
    }
    return 0.0;
  }

  calcBounds(defaultVal = 0.0): readonly [minVal: number, maxVal: number] {
    const count = this.points.length;
    if (count === 0) return [defaultVal, defaultVal];
    const firstVal = requireWaterValue(this.points[0]).outVal;
    if (count === 1) return [firstVal, firstVal];

    let lo = firstVal;
    let hi = firstVal;
    const numSegments = this.isLooped ? count : count - 1;
    for (let i = 0; i < numSegments; i++) {
      const isClosing = this.isLooped && i === count - 1;
      const startPt = requireWaterValue(this.points[i]);
      const endPt = requireWaterValue(this.points[isClosing ? 0 : i + 1]);
      const endKey = isClosing ? startPt.inVal + this.loopKeyOffset : endPt.inVal;
      const [segMin, segMax] = findScalarIntervalBounds(
        startPt.outVal,
        startPt.leaveTangent,
        startPt.inVal,
        endPt.outVal,
        endPt.arriveTangent,
        endKey,
        isWaterSplineCurveKey(startPt.interpMode),
      );
      if (segMin < lo) lo = segMin;
      if (segMax > hi) hi = segMax;
    }
    return [lo, hi];
  }
}

/** Piecewise 3D vector cubic Hermite / linear / step curve. */
export class CubicCurveVec3 extends PiecewiseCubicCurveBase<Vec3> {
  constructor(points: readonly CubicCurveKey<Vec3>[] = []) {
    super(
      points.map((pt) => ({
        inVal: pt.inVal,
        outVal: freezeVec3(pt.outVal[0], pt.outVal[1], pt.outVal[2]),
        arriveTangent: freezeVec3(pt.arriveTangent[0], pt.arriveTangent[1], pt.arriveTangent[2]),
        leaveTangent: freezeVec3(pt.leaveTangent[0], pt.leaveTangent[1], pt.leaveTangent[2]),
        interpMode: pt.interpMode,
      })),
    );
  }

  addPoint(
    inVal: number,
    outVal: WaterVec3,
    interpMode: WaterSplineInterpolationMode = 'linear',
    arriveTangent: WaterVec3 = ZERO_VEC3,
    leaveTangent: WaterVec3 = ZERO_VEC3,
  ): number {
    return this.insertSortedPoint({
      inVal,
      outVal: freezeVec3(outVal[0], outVal[1], outVal[2]),
      arriveTangent: freezeVec3(arriveTangent[0], arriveTangent[1], arriveTangent[2]),
      leaveTangent: freezeVec3(leaveTangent[0], leaveTangent[1], leaveTangent[2]),
      interpMode,
    });
  }

  autoSetTangents(tension = 0.0, stationaryEndpoints = true): void {
    this.forEachNeighborTriple(
      (pointIndex, lastPoint, prevPoint, thisPoint, nextPoint, prevKey, nextKey) => {
        if (thisPoint.interpMode === 'curve' || thisPoint.interpMode === 'curve-clamped') {
          if (
            stationaryEndpoints &&
            (pointIndex === 0 || (pointIndex === lastPoint && !this.isLooped))
          ) {
            thisPoint.arriveTangent = ZERO_VEC3;
            thisPoint.leaveTangent = ZERO_VEC3;
          } else if (isWaterSplineCurveKey(prevPoint.interpMode)) {
            const tangent = computeVec3CurveTangent(
              prevKey,
              prevPoint.outVal,
              thisPoint.inVal,
              thisPoint.outVal,
              nextKey,
              nextPoint.outVal,
              tension,
              thisPoint.interpMode === 'curve-clamped',
            );
            thisPoint.arriveTangent = tangent;
            thisPoint.leaveTangent = tangent;
          } else {
            thisPoint.arriveTangent = prevPoint.arriveTangent;
            thisPoint.leaveTangent = prevPoint.leaveTangent;
          }
        } else if (thisPoint.interpMode === 'linear') {
          thisPoint.leaveTangent = vec3Sub(nextPoint.outVal, thisPoint.outVal);
          thisPoint.arriveTangent = isWaterSplineCurveKey(prevPoint.interpMode)
            ? thisPoint.leaveTangent
            : vec3Sub(thisPoint.outVal, prevPoint.outVal);
        } else if (thisPoint.interpMode === 'constant') {
          thisPoint.arriveTangent = ZERO_VEC3;
          thisPoint.leaveTangent = ZERO_VEC3;
        }
      },
    );
  }

  eval(inVal: number, defaultVal: WaterVec3 = ZERO_VEC3): Vec3 {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return freezeVec3(defaultVal[0], defaultVal[1], defaultVal[2]);
    if (res.kind !== 'segment') return res.point.outVal;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant') {
      const t = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? lerpVec3(prevPoint.outVal, nextPoint.outVal, t)
        : cubicInterpVec3(
            prevPoint.outVal,
            vec3Scale(prevPoint.leaveTangent, diff),
            nextPoint.outVal,
            vec3Scale(nextPoint.arriveTangent, diff),
            t,
          );
    }
    return prevPoint.outVal;
  }

  evalDerivative(inVal: number, defaultVal: WaterVec3 = ZERO_VEC3): Vec3 {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return freezeVec3(defaultVal[0], defaultVal[1], defaultVal[2]);
    if (res.kind === 'before-first') return res.point.leaveTangent;
    if (res.kind === 'after-last') return res.point.arriveTangent;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant') {
      if (prevPoint.interpMode === 'linear') {
        return vec3Scale(vec3Sub(nextPoint.outVal, prevPoint.outVal), 1.0 / diff);
      }
      const t = (inVal - prevPoint.inVal) / diff;
      return vec3Scale(
        cubicInterpDerivativeVec3(
          prevPoint.outVal,
          vec3Scale(prevPoint.leaveTangent, diff),
          nextPoint.outVal,
          vec3Scale(nextPoint.arriveTangent, diff),
          t,
        ),
        1.0 / diff,
      );
    }
    return ZERO_VEC3;
  }

  evalSecondDerivative(inVal: number, defaultVal: WaterVec3 = ZERO_VEC3): Vec3 {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return freezeVec3(defaultVal[0], defaultVal[1], defaultVal[2]);
    if (res.kind !== 'segment') return ZERO_VEC3;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant' && prevPoint.interpMode !== 'linear') {
      const t = (inVal - prevPoint.inVal) / diff;
      return vec3Scale(
        cubicInterpSecondDerivativeVec3(
          prevPoint.outVal,
          vec3Scale(prevPoint.leaveTangent, diff),
          nextPoint.outVal,
          vec3Scale(nextPoint.arriveTangent, diff),
          t,
        ),
        1.0 / (diff * diff),
      );
    }
    return ZERO_VEC3;
  }

  calcBounds(defaultVal: WaterVec3 = ZERO_VEC3): readonly [minM: Vec3, maxM: Vec3] {
    const count = this.points.length;
    if (count === 0) {
      const def = freezeVec3(defaultVal[0], defaultVal[1], defaultVal[2]);
      return [def, def];
    }
    const first = requireWaterValue(this.points[0]).outVal;
    if (count === 1) return [first, first];

    let [minX, minY, minZ] = first;
    let [maxX, maxY, maxZ] = first;
    const numSegments = this.isLooped ? count : count - 1;
    for (let i = 0; i < numSegments; i++) {
      const isClosing = this.isLooped && i === count - 1;
      const startPt = requireWaterValue(this.points[i]);
      const endPt = requireWaterValue(this.points[isClosing ? 0 : i + 1]);
      const endKey = isClosing ? startPt.inVal + this.loopKeyOffset : endPt.inVal;
      const isCubic = isWaterSplineCurveKey(startPt.interpMode);
      const [xMin, xMax] = findScalarIntervalBounds(
        startPt.outVal[0],
        startPt.leaveTangent[0],
        startPt.inVal,
        endPt.outVal[0],
        endPt.arriveTangent[0],
        endKey,
        isCubic,
      );
      const [yMin, yMax] = findScalarIntervalBounds(
        startPt.outVal[1],
        startPt.leaveTangent[1],
        startPt.inVal,
        endPt.outVal[1],
        endPt.arriveTangent[1],
        endKey,
        isCubic,
      );
      const [zMin, zMax] = findScalarIntervalBounds(
        startPt.outVal[2],
        startPt.leaveTangent[2],
        startPt.inVal,
        endPt.outVal[2],
        endPt.arriveTangent[2],
        endKey,
        isCubic,
      );
      minX = Math.min(minX, xMin);
      maxX = Math.max(maxX, xMax);
      minY = Math.min(minY, yMin);
      maxY = Math.max(maxY, yMax);
      minZ = Math.min(minZ, zMin);
      maxZ = Math.max(maxZ, zMax);
    }
    return [freezeVec3(minX, minY, minZ), freezeVec3(maxX, maxY, maxZ)];
  }
}

/** Piecewise unit-quaternion SLERP / SQUAD orientation curve. */
export class CubicCurveQuat extends PiecewiseCubicCurveBase<WaterQuat> {
  constructor(points: readonly CubicCurveKey<WaterQuat>[] = []) {
    super(
      points.map((pt) => ({
        inVal: pt.inVal,
        outVal: waterQuaternionNormalize(pt.outVal),
        arriveTangent: waterQuaternionNormalize(pt.arriveTangent),
        leaveTangent: waterQuaternionNormalize(pt.leaveTangent),
        interpMode: pt.interpMode,
      })),
    );
  }

  addPoint(
    inVal: number,
    outVal: WaterQuat,
    interpMode: WaterSplineInterpolationMode = 'curve',
    arriveTangent: WaterQuat = outVal,
    leaveTangent: WaterQuat = outVal,
  ): number {
    return this.insertSortedPoint({
      inVal,
      outVal: waterQuaternionNormalize(outVal),
      arriveTangent: waterQuaternionNormalize(arriveTangent),
      leaveTangent: waterQuaternionNormalize(leaveTangent),
      interpMode,
    });
  }

  autoSetTangents(tension = 0.0, stationaryEndpoints = false): void {
    this.forEachNeighborTriple((pointIndex, lastPoint, prevPoint, thisPoint, nextPoint) => {
      if (thisPoint.interpMode === 'curve' || thisPoint.interpMode === 'curve-clamped') {
        if (
          stationaryEndpoints &&
          (pointIndex === 0 || (pointIndex === lastPoint && !this.isLooped))
        ) {
          thisPoint.arriveTangent = thisPoint.outVal;
          thisPoint.leaveTangent = thisPoint.outVal;
        } else if (isWaterSplineCurveKey(prevPoint.interpMode)) {
          const inner = waterQuaternionCalcTangents(
            prevPoint.outVal,
            thisPoint.outVal,
            nextPoint.outVal,
            tension,
          );
          thisPoint.arriveTangent = inner;
          thisPoint.leaveTangent = inner;
        } else {
          thisPoint.arriveTangent = prevPoint.arriveTangent;
          thisPoint.leaveTangent = prevPoint.leaveTangent;
        }
      } else if (thisPoint.interpMode === 'linear' || thisPoint.interpMode === 'constant') {
        thisPoint.arriveTangent = thisPoint.outVal;
        thisPoint.leaveTangent = thisPoint.outVal;
      }
    });
  }

  eval(inVal: number, defaultVal: WaterQuat = WATER_IDENTITY_QUAT): WaterQuat {
    const res = this.resolveCurveInterval(inVal);
    if (res.kind === 'empty') return waterQuaternionNormalize(defaultVal);
    if (res.kind !== 'segment') return res.point.outVal;
    const { prevPoint, nextPoint, diff } = res;
    if (diff > 0.0 && prevPoint.interpMode !== 'constant') {
      const t = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? waterQuaternionSlerp(prevPoint.outVal, nextPoint.outVal, t)
        : waterQuaternionSquad(
            prevPoint.outVal,
            prevPoint.leaveTangent,
            nextPoint.outVal,
            nextPoint.arriveTangent,
            t,
          );
    }
    return prevPoint.outVal;
  }
}

/** Squared Euclidean distance from a 3D point to a finite line segment [start, end]. */
export function pointDistanceToSegmentSquared(
  point: WaterVec3,
  start: WaterVec3,
  end: WaterVec3,
): number {
  const seg = vec3Sub(end, start);
  const toPoint = vec3Sub(point, start);
  const proj = vec3Dot(toPoint, seg);
  if (proj <= 0.0) {
    return vec3LengthSq(toPoint);
  }
  const segLenSq = vec3LengthSq(seg);
  if (segLenSq <= proj) {
    return vec3LengthSq(vec3Sub(point, end));
  }
  const foot = vec3Add(start, vec3Scale(seg, proj / segLenSq));
  return vec3LengthSq(vec3Sub(point, foot));
}

function resolvePointRotationQuat(point: WaterSplinePointInput): WaterQuat {
  if (point.rotationQuat !== undefined) {
    const sq =
      point.rotationQuat[0] * point.rotationQuat[0] +
      point.rotationQuat[1] * point.rotationQuat[1] +
      point.rotationQuat[2] * point.rotationQuat[2] +
      point.rotationQuat[3] * point.rotationQuat[3];
    if (sq > WATER_EPSILON) {
      return waterQuaternionNormalize(point.rotationQuat);
    }
  }
  if (point.up !== undefined && vec3LengthSq(point.up) > WATER_EPSILON) {
    return waterQuaternionFromUpVector(point.up);
  }
  return WATER_IDENTITY_QUAT;
}

function resolveMetadataCurveMode(
  pointMode: WaterSplineInterpolationMode,
  override: WaterSplineScalarTangentOverride | undefined,
): WaterSplineInterpolationMode {
  if (override !== undefined) {
    return override.interpMode ?? 'curve-custom-tangent';
  }
  if (pointMode === 'linear' || pointMode === 'constant' || pointMode === 'curve-clamped') {
    return pointMode;
  }
  return 'curve';
}

function resolveSplineMetadataDefaults(
  inputDefaults?: Partial<WaterSplineMetadataDefaults>,
): WaterSplineMetadataDefaults {
  return {
    depthM: inputDefaults?.depthM ?? WATER_SPLINE_CURVE_DEFAULTS.depthM,
    widthM: inputDefaults?.widthM ?? WATER_SPLINE_CURVE_DEFAULTS.widthM,
    velocityMPerSec: inputDefaults?.velocityMPerSec ?? WATER_SPLINE_CURVE_DEFAULTS.velocityMPerSec,
    audioIntensity: inputDefaults?.audioIntensity ?? WATER_SPLINE_CURVE_DEFAULTS.audioIntensity,
  };
}

function resolveSplineInputKey(
  rawPoint: WaterSplinePointInput,
  index: number,
  previousKey: number,
): number {
  const candidateKey =
    rawPoint.inputKey !== undefined && Number.isFinite(rawPoint.inputKey)
      ? rawPoint.inputKey
      : index === 0
        ? 0
        : previousKey + 1;
  return candidateKey > previousKey ? candidateKey : previousKey + 1;
}

function appendPositionAndRotationCurves(
  rawPoint: WaterSplinePointInput,
  inputKey: number,
  interpMode: WaterSplineInterpolationMode,
  position: CubicCurveVec3,
  rotation: CubicCurveQuat,
): void {
  const pos = freezeVec3(rawPoint.positionM[0], rawPoint.positionM[1], rawPoint.positionM[2]);
  const rawArrive =
    rawPoint.arriveTangentM ??
    (interpMode === 'curve-custom-tangent' ? rawPoint.leaveTangentM : undefined);
  const rawLeave =
    rawPoint.leaveTangentM ??
    (interpMode === 'curve-custom-tangent' ? rawPoint.arriveTangentM : undefined);
  const arriveTan = rawArrive ? freezeVec3(rawArrive[0], rawArrive[1], rawArrive[2]) : ZERO_VEC3;
  const leaveTan = rawLeave ? freezeVec3(rawLeave[0], rawLeave[1], rawLeave[2]) : ZERO_VEC3;

  const rotQuat = resolvePointRotationQuat(rawPoint);
  const hasCustomRotTangents =
    (interpMode === 'curve-custom-tangent' || interpMode === 'curve-break') &&
    (rawPoint.arriveRotationQuat !== undefined || rawPoint.leaveRotationQuat !== undefined);
  const rotMode: WaterSplineInterpolationMode =
    interpMode === 'linear' || interpMode === 'constant'
      ? interpMode
      : hasCustomRotTangents
        ? interpMode
        : 'curve';
  const arriveRot = rawPoint.arriveRotationQuat
    ? waterQuaternionNormalize(rawPoint.arriveRotationQuat)
    : rotQuat;
  const leaveRot = rawPoint.leaveRotationQuat
    ? waterQuaternionNormalize(rawPoint.leaveRotationQuat)
    : rotQuat;

  position.points.push({
    inVal: inputKey,
    outVal: pos,
    arriveTangent: arriveTan,
    leaveTangent: leaveTan,
    interpMode,
  });
  rotation.points.push({
    inVal: inputKey,
    outVal: rotQuat,
    arriveTangent: arriveRot,
    leaveTangent: leaveRot,
    interpMode: rotMode,
  });
}

function appendScaleAndMetadataCurves(
  rawPoint: WaterSplinePointInput,
  inputKey: number,
  interpMode: WaterSplineInterpolationMode,
  defaults: WaterSplineMetadataDefaults,
  scale: CubicCurveVec3,
  depth: CubicCurveFloat,
  riverWidth: CubicCurveFloat,
  waterVelocityScalar: CubicCurveFloat,
  audioIntensityCurve: CubicCurveFloat,
): void {
  const widthM = rawPoint.widthM ?? defaults.widthM;
  const depthM = rawPoint.depthM ?? defaults.depthM;
  const velocityMPerSec = rawPoint.velocityMPerSec ?? defaults.velocityMPerSec;
  const audioIntensity = rawPoint.audioIntensity ?? defaults.audioIntensity;

  scale.points.push({
    inVal: inputKey,
    outVal: freezeVec3(
      Math.max(widthM, WATER_COARSE_EPSILON),
      Math.max(depthM, WATER_COARSE_EPSILON),
      1.0,
    ),
    arriveTangent: ZERO_VEC3,
    leaveTangent: ZERO_VEC3,
    interpMode: 'curve',
  });

  depth.points.push({
    inVal: inputKey,
    outVal: depthM,
    arriveTangent: rawPoint.depthTangents?.arriveTangent ?? 0.0,
    leaveTangent: rawPoint.depthTangents?.leaveTangent ?? 0.0,
    interpMode: resolveMetadataCurveMode(interpMode, rawPoint.depthTangents),
  });
  riverWidth.points.push({
    inVal: inputKey,
    outVal: widthM,
    arriveTangent: rawPoint.widthTangents?.arriveTangent ?? 0.0,
    leaveTangent: rawPoint.widthTangents?.leaveTangent ?? 0.0,
    interpMode: resolveMetadataCurveMode(interpMode, rawPoint.widthTangents),
  });
  waterVelocityScalar.points.push({
    inVal: inputKey,
    outVal: velocityMPerSec,
    arriveTangent: rawPoint.velocityTangents?.arriveTangent ?? 0.0,
    leaveTangent: rawPoint.velocityTangents?.leaveTangent ?? 0.0,
    interpMode: resolveMetadataCurveMode(interpMode, rawPoint.velocityTangents),
  });
  audioIntensityCurve.points.push({
    inVal: inputKey,
    outVal: audioIntensity,
    arriveTangent: rawPoint.audioIntensityTangents?.arriveTangent ?? 0.0,
    leaveTangent: rawPoint.audioIntensityTangents?.leaveTangent ?? 0.0,
    interpMode: resolveMetadataCurveMode(interpMode, rawPoint.audioIntensityTangents),
  });
}

/**
 * Compiled water spline pairing 3D centerline geometry, SQUAD frame orientation,
 * arc-length reparameterization, and hydraulic metadata curves (depth, width, flow speed, audio).
 */
export class CompiledWaterSpline {
  readonly position: CubicCurveVec3;
  readonly rotation: CubicCurveQuat;
  readonly scale: CubicCurveVec3;
  readonly reparamTable: CubicCurveFloat;

  readonly depth: CubicCurveFloat;
  readonly riverWidth: CubicCurveFloat;
  readonly waterVelocityScalar: CubicCurveFloat;
  readonly audioIntensity: CubicCurveFloat;

  readonly points: readonly WaterSplinePoint[];
  readonly closed: boolean;
  readonly loopKeyOffset: number;
  readonly stationaryEndpoints: boolean;
  readonly reparamStepsPerSegment: number;
  readonly scale3D: Vec3;

  constructor(input: WaterSplineInput) {
    const closed = input.closed === true;
    const stationaryEndpoints = input.stationaryEndpoints === true;
    const reparamSteps = Math.max(
      1,
      Math.trunc(input.reparamStepsPerSegment ?? WATER_SPLINE_DEFAULT_REPARAM_STEPS_PER_SEGMENT),
    );
    const rawLoopOffset = input.loopKeyOffset ?? WATER_SPLINE_DEFAULT_LOOP_KEY_OFFSET;
    const loopKeyOffset =
      Number.isFinite(rawLoopOffset) && rawLoopOffset > 0.0
        ? rawLoopOffset
        : WATER_SPLINE_DEFAULT_LOOP_KEY_OFFSET;
    const scale3D = input.scale3D
      ? freezeVec3(input.scale3D[0], input.scale3D[1], input.scale3D[2])
      : ONE_VEC3;
    const defaults = resolveSplineMetadataDefaults(input.metadataDefaults);

    this.position = new CubicCurveVec3();
    this.rotation = new CubicCurveQuat();
    this.scale = new CubicCurveVec3();
    this.reparamTable = new CubicCurveFloat();
    this.depth = new CubicCurveFloat();
    this.riverWidth = new CubicCurveFloat();
    this.waterVelocityScalar = new CubicCurveFloat();
    this.audioIntensity = new CubicCurveFloat();

    let previousKey = -Infinity;
    for (let i = 0; i < input.points.length; i++) {
      const rawPoint = requireWaterValue(input.points[i]);
      const inputKey = resolveSplineInputKey(rawPoint, i, previousKey);
      previousKey = inputKey;
      const interpMode: WaterSplineInterpolationMode = rawPoint.interpolationMode ?? 'curve';
      appendPositionAndRotationCurves(rawPoint, inputKey, interpMode, this.position, this.rotation);
      appendScaleAndMetadataCurves(
        rawPoint,
        inputKey,
        interpMode,
        defaults,
        this.scale,
        this.depth,
        this.riverWidth,
        this.waterVelocityScalar,
        this.audioIntensity,
      );
    }

    this.finalizeCurves(closed, loopKeyOffset, stationaryEndpoints);

    this.closed = this.position.isLooped;
    this.loopKeyOffset = this.closed ? loopKeyOffset : 0.0;
    this.stationaryEndpoints = stationaryEndpoints;
    this.reparamStepsPerSegment = reparamSteps;
    this.scale3D = scale3D;

    this.buildReparamTable();
    this.points = this.buildResolvedPoints();
  }

  private finalizeCurves(
    closed: boolean,
    loopKeyOffset: number,
    stationaryEndpoints: boolean,
  ): void {
    const count = this.position.points.length;
    if (closed && count > 0) {
      const lastKey = requireWaterValue(this.position.points[count - 1]).inVal;
      const loopKey = lastKey + loopKeyOffset;
      this.position.setLoopKey(loopKey);
      this.rotation.setLoopKey(loopKey);
      this.scale.setLoopKey(loopKey);
      this.depth.setLoopKey(loopKey);
      this.riverWidth.setLoopKey(loopKey);
      this.waterVelocityScalar.setLoopKey(loopKey);
      this.audioIntensity.setLoopKey(loopKey);
    } else {
      this.position.clearLoopKey();
      this.rotation.clearLoopKey();
      this.scale.clearLoopKey();
      this.depth.clearLoopKey();
      this.riverWidth.clearLoopKey();
      this.waterVelocityScalar.clearLoopKey();
      this.audioIntensity.clearLoopKey();
    }

    this.position.autoSetTangents(0.0, stationaryEndpoints);
    this.rotation.autoSetTangents(0.0, stationaryEndpoints);
    this.scale.autoSetTangents(0.0, stationaryEndpoints);
    this.depth.autoSetTangents(0.0, stationaryEndpoints);
    this.riverWidth.autoSetTangents(0.0, stationaryEndpoints);
    this.waterVelocityScalar.autoSetTangents(0.0, stationaryEndpoints);
    this.audioIntensity.autoSetTangents(0.0, stationaryEndpoints);
  }

  private buildResolvedPoints(): readonly WaterSplinePoint[] {
    const count = this.position.points.length;
    const resolved: WaterSplinePoint[] = [];
    for (let i = 0; i < count; i++) {
      const posPt = requireWaterValue(this.position.points[i]);
      const rotPt = requireWaterValue(this.rotation.points[i]);
      resolved.push(
        Object.freeze({
          inputKey: posPt.inVal,
          interpolationMode: posPt.interpMode,
          positionM: posPt.outVal,
          arriveTangentM: posPt.arriveTangent,
          leaveTangentM: posPt.leaveTangent,
          rotationQuat: rotPt.outVal,
          arriveRotationQuat: rotPt.arriveTangent,
          leaveRotationQuat: rotPt.leaveTangent,
          up: waterQuaternionUp(rotPt.outVal),
          widthM: requireWaterValue(this.riverWidth.points[i]).outVal,
          depthM: requireWaterValue(this.depth.points[i]).outVal,
          velocityMPerSec: requireWaterValue(this.waterVelocityScalar.points[i]).outVal,
          audioIntensity: requireWaterValue(this.audioIntensity.points[i]).outVal,
        }),
      );
    }
    return Object.freeze(resolved);
  }

  private buildReparamTable(): void {
    this.reparamTable.reset();
    const count = this.position.points.length;
    const numSegments = this.closed ? count : Math.max(0, count - 1);
    if (count === 0) return;

    let accumulatedLength = 0.0;
    for (let segIdx = 0; segIdx < numSegments; segIdx++) {
      const startPt = requireWaterValue(this.position.points[segIdx]);
      const isClosing = this.closed && segIdx === count - 1;
      const endPt = requireWaterValue(this.position.points[isClosing ? 0 : segIdx + 1]);
      const keySpan = isClosing ? this.loopKeyOffset : endPt.inVal - startPt.inVal;

      for (let step = 0; step < this.reparamStepsPerSegment; step++) {
        const param = step / this.reparamStepsPerSegment;
        const partialLen = step === 0 ? 0.0 : this.getSegmentLength(segIdx, param);
        this.reparamTable.points.push({
          inVal: accumulatedLength + partialLen,
          outVal: startPt.inVal + param * keySpan,
          arriveTangent: 0.0,
          leaveTangent: 0.0,
          interpMode: 'linear',
        });
      }
      accumulatedLength += this.getSegmentLength(segIdx, 1.0);
    }

    const lastPt = requireWaterValue(this.position.points[count - 1]);
    const finalKey = this.closed ? lastPt.inVal + this.loopKeyOffset : lastPt.inVal;
    this.reparamTable.points.push({
      inVal: accumulatedLength,
      outVal: numSegments > 0 ? finalKey : requireWaterValue(this.position.points[0]).inVal,
      arriveTangent: 0.0,
      leaveTangent: 0.0,
      interpMode: 'linear',
    });
  }

  /** Integrates segment arc length over [0, param] via 5-point Gauss-Legendre quadrature. */
  getSegmentLength(segmentIndex: number, param: number): number {
    const count = this.position.points.length;
    const lastIdx = count - 1;
    if (count < 2 || param <= 0.0) return 0.0;
    const tEnd = Math.min(1.0, Math.max(0.0, param));
    const isClosing = this.closed && segmentIndex === lastIdx;
    const startPt = requireWaterValue(this.position.points[segmentIndex]);
    const endPt = requireWaterValue(this.position.points[isClosing ? 0 : segmentIndex + 1]);
    const span = isClosing ? this.loopKeyOffset : endPt.inVal - startPt.inVal;
    if (span <= 0.0) return 0.0;

    const p0 = startPt.outVal;
    const p1 = endPt.outVal;
    if (startPt.interpMode === 'linear') {
      return vec3Length(vec3Mul(vec3Sub(p1, p0), this.scale3D)) * tEnd;
    }
    if (startPt.interpMode === 'constant') {
      return tEnd === 1.0 ? vec3Length(vec3Mul(vec3Sub(p1, p0), this.scale3D)) : 0.0;
    }

    const m0 = vec3Scale(startPt.leaveTangent, span);
    const m1 = vec3Scale(endPt.arriveTangent, span);
    const halfSpan = tEnd * 0.5;
    let arcLength = 0.0;
    for (const quad of GAUSS_LEGENDRE_5) {
      const t = halfSpan * (1.0 + quad.node);
      const deriv = cubicInterpDerivativeVec3(p0, m0, p1, m1, t);
      arcLength += vec3Length(vec3Mul(deriv, this.scale3D)) * quad.weight;
    }
    return arcLength * halfSpan;
  }

  getNumberOfSplinePoints(): number {
    return this.position.points.length;
  }

  getNumberOfSplineSegments(): number {
    const count = this.position.points.length;
    return this.closed ? count : Math.max(0, count - 1);
  }

  getSplineLength(): number {
    const count = this.reparamTable.points.length;
    return count > 0 ? requireWaterValue(this.reparamTable.points[count - 1]).inVal : 0.0;
  }

  getMinInputKey(): number {
    return this.position.points.length > 0 ? requireWaterValue(this.position.points[0]).inVal : 0.0;
  }

  getMaxInputKey(): number {
    const count = this.position.points.length;
    if (count === 0) return 0.0;
    const lastKey = requireWaterValue(this.position.points[count - 1]).inVal;
    return this.closed ? lastKey + this.loopKeyOffset : lastKey;
  }

  getLocationAtSplineInputKey(inKey: number): Vec3 {
    return this.position.eval(inKey, ZERO_VEC3);
  }

  getTangentAtSplineInputKey(inKey: number): Vec3 {
    return this.position.evalDerivative(inKey, ZERO_VEC3);
  }

  private evaluateSegmentLimitDirection(segIdx: number, atEnd: boolean): Vec3 {
    const pts = this.position.points;
    const lastIdx = pts.length - 1;
    const isClosing = this.closed && segIdx === lastIdx;
    const p0 = requireWaterValue(pts[segIdx]);
    const p1 = requireWaterValue(pts[isClosing ? 0 : segIdx + 1]);
    const diff = isClosing ? this.loopKeyOffset : p1.inVal - p0.inVal;
    if (diff > 0.0 && p0.interpMode !== 'constant' && p0.interpMode !== 'linear') {
      const secondDeriv = cubicInterpSecondDerivativeVec3(
        p0.outVal,
        vec3Scale(p0.leaveTangent, diff),
        p1.outVal,
        vec3Scale(p1.arriveTangent, diff),
        atEnd ? 1.0 : 0.0,
      );
      const limitDir = vec3SafeNormal(atEnd ? vec3Scale(secondDeriv, -1.0) : secondDeriv);
      if (vec3LengthSq(limitDir) > WATER_EPSILON) {
        return limitDir;
      }
    }
    return vec3SafeNormal(vec3Sub(p1.outVal, p0.outVal));
  }

  private findSegmentIndexForInputKey(inKey: number): number {
    const pts = this.position.points;
    const count = pts.length;
    const lastIdx = count - 1;
    let segIdx = 0;
    for (let i = 0; i < count; i++) {
      if (requireWaterValue(pts[i]).inVal <= inKey) {
        segIdx = i;
      } else {
        break;
      }
    }
    return !this.closed && segIdx >= lastIdx ? lastIdx - 1 : segIdx;
  }

  private resolveLimitingDirectionAtSplineInputKey(inKey: number): Vec3 {
    const direct = vec3SafeNormal(this.position.evalDerivative(inKey, ZERO_VEC3));
    if (vec3LengthSq(direct) > WATER_EPSILON) {
      return direct;
    }
    const pts = this.position.points;
    const count = pts.length;
    if (count < 2 || Number.isNaN(inKey)) {
      return ZERO_VEC3;
    }
    const lastIdx = count - 1;
    const firstKey = requireWaterValue(pts[0]).inVal;
    const lastKey = requireWaterValue(pts[lastIdx]).inVal;
    if (!this.closed && inKey <= firstKey + WATER_COARSE_EPSILON) {
      for (let i = 0; i < lastIdx; i++) {
        const dir = this.evaluateSegmentLimitDirection(i, false);
        if (vec3LengthSq(dir) > WATER_EPSILON) return dir;
      }
      return ZERO_VEC3;
    }
    if (!this.closed && inKey >= lastKey - WATER_COARSE_EPSILON) {
      for (let i = lastIdx - 1; i >= 0; i--) {
        const dir = this.evaluateSegmentLimitDirection(i, true);
        if (vec3LengthSq(dir) > WATER_EPSILON) return dir;
      }
      return ZERO_VEC3;
    }
    const segIdx = this.findSegmentIndexForInputKey(inKey);
    const atSegEnd =
      !this.closed &&
      Math.abs(inKey - requireWaterValue(pts[Math.min(segIdx + 1, lastIdx)]).inVal) <=
        WATER_COARSE_EPSILON;
    const primary = this.evaluateSegmentLimitDirection(segIdx, atSegEnd);
    if (vec3LengthSq(primary) > WATER_EPSILON) return primary;
    if (segIdx > 0) {
      const prev = this.evaluateSegmentLimitDirection(segIdx - 1, true);
      if (vec3LengthSq(prev) > WATER_EPSILON) return prev;
    }
    if (segIdx + 1 < (this.closed ? count : lastIdx)) {
      const next = this.evaluateSegmentLimitDirection(segIdx + 1, false);
      if (vec3LengthSq(next) > WATER_EPSILON) return next;
    }
    return ZERO_VEC3;
  }

  getDirectionAtSplineInputKey(inKey: number): Vec3 {
    return this.resolveLimitingDirectionAtSplineInputKey(inKey);
  }

  getQuaternionAtSplineInputKey(inKey: number): WaterQuat {
    const curveQuat = waterQuaternionNormalize(this.rotation.eval(inKey, WATER_IDENTITY_QUAT));
    const direction = this.getDirectionAtSplineInputKey(inKey);
    const upHint = rotateWaterSplineVector(curveQuat, WATER_SPLINE_DEFAULT_UP);
    return makeWaterSplineQuaternionFromForwardAndUp(direction, upHint, curveQuat);
  }

  getUpVectorAtSplineInputKey(inKey: number): Vec3 {
    return waterQuaternionUp(this.getQuaternionAtSplineInputKey(inKey));
  }

  getRightVectorAtSplineInputKey(inKey: number): Vec3 {
    return waterQuaternionRight(this.getQuaternionAtSplineInputKey(inKey));
  }

  getScaleAtSplineInputKey(inKey: number): Vec3 {
    return this.scale.eval(inKey, ONE_VEC3);
  }

  getDepthAtSplineInputKey(inKey: number): number {
    return this.depth.eval(inKey, 0.0);
  }

  getRiverWidthAtSplineInputKey(inKey: number): number {
    return this.riverWidth.eval(inKey, 0.0);
  }

  getWaterVelocityScalarAtSplineInputKey(inKey: number): number {
    return this.waterVelocityScalar.eval(inKey, 0.0);
  }

  getAudioIntensityAtSplineInputKey(inKey: number): number {
    return this.audioIntensity.eval(inKey, 0.0);
  }

  evaluateAtSplineInputKey(inKey: number): WaterSplineEvaluation {
    const positionM = this.getLocationAtSplineInputKey(inKey);
    const tangentM = this.getTangentAtSplineInputKey(inKey);
    const direction = this.resolveLimitingDirectionAtSplineInputKey(inKey);
    const curveQuat = waterQuaternionNormalize(this.rotation.eval(inKey, WATER_IDENTITY_QUAT));
    const upHint = rotateWaterSplineVector(curveQuat, WATER_SPLINE_DEFAULT_UP);
    const rotationQuat = makeWaterSplineQuaternionFromForwardAndUp(direction, upHint, curveQuat);
    return Object.freeze({
      inputKey: inKey,
      positionM,
      tangentM,
      direction,
      rotationQuat,
      right: waterQuaternionRight(rotationQuat),
      up: waterQuaternionUp(rotationQuat),
      scale: this.getScaleAtSplineInputKey(inKey),
      depthM: this.getDepthAtSplineInputKey(inKey),
      widthM: this.getRiverWidthAtSplineInputKey(inKey),
      velocityMPerSec: this.getWaterVelocityScalarAtSplineInputKey(inKey),
      audioIntensity: this.getAudioIntensityAtSplineInputKey(inKey),
    });
  }

  getDistanceAlongSplineAtSplinePoint(pointIndex: number): number {
    const numSegments = this.getNumberOfSplineSegments();
    if (pointIndex <= 0 || this.reparamTable.points.length === 0) return 0.0;
    if (pointIndex >= numSegments) return this.getSplineLength();
    return requireWaterValue(this.reparamTable.points[pointIndex * this.reparamStepsPerSegment])
      .inVal;
  }

  getDistanceAlongSplineAtSplineInputKey(inKey: number): number {
    const count = this.position.points.length;
    const numSegments = this.getNumberOfSplineSegments();
    if (count === 0 || numSegments === 0) return 0.0;
    if (inKey <= this.getMinInputKey()) return 0.0;
    if (inKey >= this.getMaxInputKey()) return this.getSplineLength();
    const segIdx = this.position.getPointIndexForInputValue(inKey);
    if (segIdx < 0) return 0.0;
    const isClosing = this.closed && segIdx === count - 1;
    const startPt = requireWaterValue(this.position.points[segIdx]);
    const endPt = requireWaterValue(this.position.points[isClosing ? 0 : segIdx + 1]);
    const span = isClosing ? this.loopKeyOffset : endPt.inVal - startPt.inVal;
    const frac = span > 0.0 ? Math.min(1.0, Math.max(0.0, (inKey - startPt.inVal) / span)) : 0.0;
    const baseDist = requireWaterValue(
      this.reparamTable.points[segIdx * this.reparamStepsPerSegment],
    ).inVal;
    return baseDist + this.getSegmentLength(segIdx, frac);
  }

  getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM: number): number {
    return this.reparamTable.eval(distanceAlongSplineM, 0.0);
  }

  getLocationAtDistanceAlongSpline(distanceAlongSplineM: number): Vec3 {
    return this.getLocationAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  getTangentAtDistanceAlongSpline(distanceAlongSplineM: number): Vec3 {
    return this.getTangentAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  getDirectionAtDistanceAlongSpline(distanceAlongSplineM: number): Vec3 {
    return this.getDirectionAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  getQuaternionAtDistanceAlongSpline(distanceAlongSplineM: number): WaterQuat {
    return this.getQuaternionAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  getUpVectorAtDistanceAlongSpline(distanceAlongSplineM: number): Vec3 {
    return this.getUpVectorAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  getRightVectorAtDistanceAlongSpline(distanceAlongSplineM: number): Vec3 {
    return this.getRightVectorAtSplineInputKey(
      this.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM),
    );
  }

  /** Adaptive recursive chord-deviation subdivision over [startDistM, endDistM]. */
  private subdivideChordRecursive(
    startDistM: number,
    endDistM: number,
    maxErrorSqM2: number,
    outPoints: Vec3[],
    outDistances: number[],
    depth = 0,
  ): boolean {
    if (endDistM - startDistM <= 0.0) return false;
    const midDistM = 0.5 * (startDistM + endDistM);
    const pStart = this.getLocationAtDistanceAlongSpline(startDistM);
    const pMid = this.getLocationAtDistanceAlongSpline(midDistM);
    const pEnd = this.getLocationAtDistanceAlongSpline(endDistM);

    if (
      depth < MAX_POLYLINE_SUBDIVISION_DEPTH &&
      pointDistanceToSegmentSquared(pMid, pStart, pEnd) > maxErrorSqM2
    ) {
      const leftPts: Vec3[] = [];
      const leftDists: number[] = [];
      const rightPts: Vec3[] = [];
      const rightDists: number[] = [];
      this.subdivideChordRecursive(
        startDistM,
        midDistM,
        maxErrorSqM2,
        leftPts,
        leftDists,
        depth + 1,
      );
      this.subdivideChordRecursive(
        midDistM,
        endDistM,
        maxErrorSqM2,
        rightPts,
        rightDists,
        depth + 1,
      );
      if (leftPts.length > 0 && rightPts.length > 0) {
        leftPts.pop();
        leftDists.pop();
      }
      for (let i = 0; i < leftPts.length; i++) {
        outPoints.push(requireWaterValue(leftPts[i]));
        outDistances.push(requireWaterValue(leftDists[i]));
      }
      for (let i = 0; i < rightPts.length; i++) {
        outPoints.push(requireWaterValue(rightPts[i]));
        outDistances.push(requireWaterValue(rightDists[i]));
      }
    } else {
      outPoints.push(pStart);
      outDistances.push(startDistM);
      if (!vec3Equals(pStart, pEnd)) {
        outPoints.push(pEnd);
        outDistances.push(endDistM);
      }
    }
    return outPoints.length > 0;
  }

  /** Adaptively tessellates the spline into a polyline whose chord error stays within threshold. */
  convertSplineToPolyLineWithDistances(maxSquareDistanceM2: number): WaterSplinePolyLineSample {
    const count = this.getNumberOfSplinePoints();
    if (count === 0) {
      return Object.freeze({ pointsM: [], distancesM: [], inputKeys: [] });
    }
    const totalLength = this.getSplineLength();
    if (totalLength <= 0.0) {
      return Object.freeze({
        pointsM: Object.freeze([this.getLocationAtDistanceAlongSpline(0.0)]),
        distancesM: Object.freeze([0.0]),
        inputKeys: Object.freeze([this.getMinInputKey()]),
      });
    }

    const tolSq = Math.max(WATER_EPSILON, maxSquareDistanceM2);
    const numSegments = this.getNumberOfSplineSegments();
    const outPoints: Vec3[] = [];
    const outDistances: number[] = [];

    for (let segIdx = 0; segIdx < numSegments; segIdx++) {
      const startDist = this.getDistanceAlongSplineAtSplinePoint(segIdx);
      const stopDist = this.getDistanceAlongSplineAtSplinePoint(segIdx + 1);
      const isLast = segIdx + 1 === numSegments;
      const initialSubdivisions = 2;
      const subSpan = (stopDist - startDist) / initialSubdivisions;

      if (subSpan === 0.0) {
        if (isLast) {
          outPoints.push(this.getLocationAtDistanceAlongSpline(stopDist));
          outDistances.push(stopDist);
        }
        continue;
      }

      let cursor = startDist;
      for (let half = 0; half < initialSubdivisions; half++) {
        const nextCursor = half + 1 === initialSubdivisions ? stopDist : cursor + subSpan;
        const subPoints: Vec3[] = [];
        const subDistances: number[] = [];
        if (this.subdivideChordRecursive(cursor, nextCursor, tolSq, subPoints, subDistances)) {
          if (outPoints.length > 0) {
            outPoints.pop();
            outDistances.pop();
          }
          for (let k = 0; k < subPoints.length; k++) {
            outPoints.push(requireWaterValue(subPoints[k]));
            outDistances.push(requireWaterValue(subDistances[k]));
          }
        }
        cursor = nextCursor;
      }
    }

    const inputKeys = outDistances.map((d) => this.getInputKeyValueAtDistanceAlongSpline(d));
    return Object.freeze({
      pointsM: Object.freeze(outPoints),
      distancesM: Object.freeze(outDistances),
      inputKeys: Object.freeze(inputKeys),
    });
  }

  convertSplineToPolyLine(maxSquareDistanceM2: number): readonly Vec3[] {
    return this.convertSplineToPolyLineWithDistances(maxSquareDistanceM2).pointsM;
  }

  calcBounds(): WaterSplineBounds {
    const [minM, maxM] = this.position.calcBounds(ZERO_VEC3);
    const [, maxCurveDepthM] = this.depth.calcBounds(0.0);
    let maxDepthM = Math.max(0.0, maxCurveDepthM);
    for (const pt of this.depth.points) {
      if (pt.outVal > maxDepthM) maxDepthM = pt.outVal;
    }
    return Object.freeze({
      minM,
      maxM,
      maxDepthM,
      minFloorYM: minM[1] - maxDepthM,
    });
  }
}

export function compileWaterSpline(input: WaterSplineInput): CompiledWaterSpline {
  return new CompiledWaterSpline(input);
}

export function resolveWaterSplinePoints(input: WaterSplineInput): readonly WaterSplinePoint[] {
  return new CompiledWaterSpline(input).points;
}

export function waterSplineBounds(
  splineOrInput: CompiledWaterSpline | WaterSplineInput,
): WaterSplineBounds {
  const spline =
    splineOrInput instanceof CompiledWaterSpline
      ? splineOrInput
      : new CompiledWaterSpline(splineOrInput);
  return spline.calcBounds();
}

// ForgeaX TypeScript implementation of FInterpCurve, FSplineCurves/USplineComponent,
// WaterSplineMetadata, and WaterSpline (SI metric meters, ForgeaX RH Y-up basis).
//
//   - Engine/Source/Runtime/Core/Public/Math/InterpCurvePoint.h:16-318
//   - Engine/Source/Runtime/Core/Public/Math/InterpCurve.h:24-824
//   - Engine/Source/Runtime/Core/Public/Math/RotationMatrix.h:137-153
//   - Engine/Source/Runtime/Engine/Private/Components/SplineComponent.cpp:334-348,733-920,1031-1245,2964-3257
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterSplineMetadata.h:33-96
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSplineMetadata.cpp:71-321
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSplineComponent.cpp:77-119,189-281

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

/** UE_SMALL_NUMBER (CoreMiscDefines.h). */
export const UE_SMALL_NUMBER = 1e-8;
/** UE_KINDA_SMALL_NUMBER (CoreMiscDefines.h). */
export const UE_KINDA_SMALL_NUMBER = 1e-4;

/** USplineComponent::ReparamStepsPerSegment default (SplineComponent.cpp:339). */
export const WATER_SPLINE_DEFAULT_REPARAM_STEPS_PER_SEGMENT = 10;
/** FSplineCurves::UpdateSpline default closed-loop key offset (SplineComponent.cpp:752). */
export const WATER_SPLINE_DEFAULT_LOOP_KEY_OFFSET = 1.0;

/** CVarWaterSplineResampleMaxDistance = 50.0f cm -> 0.50 m (WaterBodyActor.cpp:36-41). */
export const WATER_SPLINE_RESAMPLE_MAX_DISTANCE_M = 0.5;
/** GenerateWaterBodyMesh river polyline chord error = 5.0f cm -> 0.05 m (WaterBodyRiverComponent.cpp:305). */
export const WATER_RIVER_SPLINE_POLYLINE_MAX_ERROR_M = 0.05;
/** GenerateWaterBodyMesh lake/ocean polyline chord error = 10.0f cm -> 0.10 m (WaterBodyLakeComponent.cpp:65, WaterBodyOceanComponent.cpp:221). */
export const WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M = 0.1;

/** ForgeaX RH Y-up canonical local axes (+X right, +Y up, -Z forward). */
export const WATER_SPLINE_DEFAULT_RIGHT: Vec3 = Object.freeze([1, 0, 0]);
export const WATER_SPLINE_DEFAULT_UP: Vec3 = Object.freeze([0, 1, 0]);
export const WATER_SPLINE_DEFAULT_FORWARD: Vec3 = Object.freeze([0, 0, -1]);
export const WATER_IDENTITY_QUAT: WaterQuat = Object.freeze([0, 0, 0, 1]);

const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0]);
const ONE_VEC3: Vec3 = Object.freeze([1, 1, 1]);
const MAX_POLYLINE_SUBDIVISION_DEPTH = 16;

/**
 *  WaterSplineCurveDefaults converted from cm / cm/s to SI m / m/s (WaterSplineMetadata.h:33-56):
 *   - DefaultDepth = 150.f cm -> 1.50 m
 *   - DefaultWidth = 2048.f cm -> 20.48 m
 *   - DefaultVelocity = 128.f cm/s -> 1.28 m/s
 *   - DefaultAudioIntensity = 1.f -> 1.0
 */
export const WATER_SPLINE_CURVE_DEFAULTS: WaterSplineMetadataDefaults = Object.freeze({
  depthM: 1.5,
  widthM: 20.48,
  velocityMPerSec: 1.28,
  audioIntensity: 1.0,
});

/**
 * Mapping of EInterpCurveMode (InterpCurvePoint.h:16-40):
 *   - 'linear'               -> CIM_Linear
 *   - 'curve'                -> CIM_CurveAuto
 *   - 'constant'             -> CIM_Constant
 *   - 'curve-custom-tangent' -> CIM_CurveUser
 *   - 'curve-break'          -> CIM_CurveBreak
 *   - 'curve-clamped'        -> CIM_CurveAutoClamped
 */
export type WaterSplineInterpolationMode =
  | 'linear'
  | 'curve'
  | 'constant'
  | 'curve-custom-tangent'
  | 'curve-break'
  | 'curve-clamped';

/** FInterpCurvePoint<T>::IsCurveKey() (InterpCurvePoint.h:188-191). */
export function isWaterSplineCurveKey(mode: WaterSplineInterpolationMode): boolean {
  return (
    mode === 'curve' ||
    mode === 'curve-clamped' ||
    mode === 'curve-custom-tangent' ||
    mode === 'curve-break'
  );
}

/** FInterpCurvePoint<T> (InterpCurvePoint.h:55-73). */
export interface InterpCurvePoint<T> {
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
  /** Offset from final point's inputKey to the loop closure key (InterpCurve.h:35-36, SplineComponent.cpp:752). */
  readonly loopKeyOffset?: number;
  /** USplineComponent::bStationaryEndpoints (defaults to false, SplineComponent.cpp:341). */
  readonly stationaryEndpoints?: boolean;
  /** USplineComponent::ReparamStepsPerSegment (defaults to 10, SplineComponent.cpp:339). */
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

/** Legendre-Gauss 5-point quadrature coefficients (SplineComponent.cpp:868-881). */
const LEGENDRE_GAUSS_COEFFICIENTS: readonly Readonly<{ abscissa: number; weight: number }>[] =
  Object.freeze([
    Object.freeze({ abscissa: 0.0, weight: 0.5688889 }),
    Object.freeze({ abscissa: -0.5384693, weight: 0.47862867 }),
    Object.freeze({ abscissa: 0.5384693, weight: 0.47862867 }),
    Object.freeze({ abscissa: -0.90617985, weight: 0.23692688 }),
    Object.freeze({ abscissa: 0.90617985, weight: 0.23692688 }),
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

/** FVector::GetSafeNormal (Vector.h, default Tolerance = UE_SMALL_NUMBER = 1e-8). */
export function vec3SafeNormal(v: WaterVec3, tolerance = UE_SMALL_NUMBER): Vec3 {
  const squareSum = vec3LengthSq(v);
  if (squareSum === 1) {
    return freezeVec3(v[0], v[1], v[2]);
  }
  if (squareSum < tolerance) {
    return ZERO_VEC3;
  }
  const scale = 1 / Math.sqrt(squareSum);
  return freezeVec3(v[0] * scale, v[1] * scale, v[2] * scale);
}

function vec3Equals(a: WaterVec3, b: WaterVec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function lerpScalar(a: number, b: number, alpha: number): number {
  return a + (b - a) * alpha;
}

function lerpVec3(a: WaterVec3, b: WaterVec3, alpha: number): Vec3 {
  return freezeVec3(
    lerpScalar(a[0], b[0], alpha),
    lerpScalar(a[1], b[1], alpha),
    lerpScalar(a[2], b[2], alpha),
  );
}

/**
 * ClampFloatTangent (spline math).
 */
export function clampFloatTangent(
  prevPointVal: number,
  prevTime: number,
  curPointVal: number,
  curTime: number,
  nextPointVal: number,
  nextTime: number,
): number {
  const prevToNextTimeDiff = Math.max(UE_KINDA_SMALL_NUMBER, nextTime - prevTime);
  const prevToCurTimeDiff = Math.max(UE_KINDA_SMALL_NUMBER, curTime - prevTime);
  const curToNextTimeDiff = Math.max(UE_KINDA_SMALL_NUMBER, nextTime - curTime);

  const prevToNextHeightDiff = nextPointVal - prevPointVal;
  const prevToCurHeightDiff = curPointVal - prevPointVal;
  const curToNextHeightDiff = nextPointVal - curPointVal;

  if (
    (prevToCurHeightDiff >= 0.0 && curToNextHeightDiff <= 0.0) ||
    (prevToCurHeightDiff <= 0.0 && curToNextHeightDiff >= 0.0)
  ) {
    return 0.0;
  }

  const clampThreshold = 0.333;
  const curToNextTangent = curToNextHeightDiff / curToNextTimeDiff;
  const prevToCurTangent = prevToCurHeightDiff / prevToCurTimeDiff;
  const prevToNextTangent = prevToNextHeightDiff / prevToNextTimeDiff;

  let clampedTangent = prevToNextTangent;
  const lowerClampThreshold = clampThreshold;
  const upperClampThreshold = 1.0 - clampThreshold;
  const curHeightAlpha = prevToCurHeightDiff / prevToNextHeightDiff;

  if (prevToNextHeightDiff > 0.0) {
    if (curHeightAlpha < lowerClampThreshold) {
      const clampAlpha = 1.0 - curHeightAlpha / clampThreshold;
      const lowerClamp = lerpScalar(prevToNextTangent, prevToCurTangent, clampAlpha);
      clampedTangent = Math.min(clampedTangent, lowerClamp);
    }
    if (curHeightAlpha > upperClampThreshold) {
      const clampAlpha = (curHeightAlpha - upperClampThreshold) / clampThreshold;
      const upperClamp = lerpScalar(prevToNextTangent, curToNextTangent, clampAlpha);
      clampedTangent = Math.min(clampedTangent, upperClamp);
    }
  } else {
    if (curHeightAlpha < lowerClampThreshold) {
      const clampAlpha = 1.0 - curHeightAlpha / clampThreshold;
      const lowerClamp = lerpScalar(prevToNextTangent, prevToCurTangent, clampAlpha);
      clampedTangent = Math.max(clampedTangent, lowerClamp);
    }
    if (curHeightAlpha > upperClampThreshold) {
      const clampAlpha = (curHeightAlpha - upperClampThreshold) / clampThreshold;
      const upperClamp = lerpScalar(prevToNextTangent, curToNextTangent, clampAlpha);
      clampedTangent = Math.max(clampedTangent, upperClamp);
    }
  }

  return clampedTangent;
}

/** ComputeClampableFloatVectorCurveTangent for float (InterpCurvePoint.h:240-301). */
export function computeScalarCurveTangent(
  prevTime: number,
  prevPoint: number,
  curTime: number,
  curPoint: number,
  nextTime: number,
  nextPoint: number,
  tension: number,
  wantClamping: boolean,
): number {
  if (wantClamping) {
    const clamped = clampFloatTangent(prevPoint, prevTime, curPoint, curTime, nextPoint, nextTime);
    return (1.0 - tension) * clamped;
  }
  const autoTan = (1.0 - tension) * (curPoint - prevPoint + (nextPoint - curPoint));
  const prevToNextTimeDiff = Math.max(UE_KINDA_SMALL_NUMBER, nextTime - prevTime);
  return autoTan / prevToNextTimeDiff;
}

/** ComputeClampableFloatVectorCurveTangent for FVector (InterpCurvePoint.h:240-317). */
export function computeVec3CurveTangent(
  prevTime: number,
  prevPoint: WaterVec3,
  curTime: number,
  curPoint: WaterVec3,
  nextTime: number,
  nextPoint: WaterVec3,
  tension: number,
  wantClamping: boolean,
): Vec3 {
  return freezeVec3(
    computeScalarCurveTangent(
      prevTime,
      prevPoint[0],
      curTime,
      curPoint[0],
      nextTime,
      nextPoint[0],
      tension,
      wantClamping,
    ),
    computeScalarCurveTangent(
      prevTime,
      prevPoint[1],
      curTime,
      curPoint[1],
      nextTime,
      nextPoint[1],
      tension,
      wantClamping,
    ),
    computeScalarCurveTangent(
      prevTime,
      prevPoint[2],
      curTime,
      curPoint[2],
      nextTime,
      nextPoint[2],
      tension,
      wantClamping,
    ),
  );
}

/** FMath::CubicInterp for scalar (cubic spline math). */
export function cubicInterpScalar(
  p0: number,
  t0: number,
  p1: number,
  t1: number,
  alpha: number,
): number {
  const a2 = alpha * alpha;
  const a3 = a2 * alpha;
  return (
    (2 * a3 - 3 * a2 + 1) * p0 +
    (a3 - 2 * a2 + alpha) * t0 +
    (a3 - a2) * t1 +
    (-2 * a3 + 3 * a2) * p1
  );
}

/** FMath::CubicInterpDerivative for scalar (cubic spline math). */
export function cubicInterpDerivativeScalar(
  p0: number,
  t0: number,
  p1: number,
  t1: number,
  alpha: number,
): number {
  const a = 6 * p0 + 3 * t0 + 3 * t1 - 6 * p1;
  const b = -6 * p0 - 4 * t0 - 2 * t1 + 6 * p1;
  const c = t0;
  return a * alpha * alpha + b * alpha + c;
}

/** FMath::CubicInterpSecondDerivative for scalar (cubic spline math). */
export function cubicInterpSecondDerivativeScalar(
  p0: number,
  t0: number,
  p1: number,
  t1: number,
  alpha: number,
): number {
  const a = 12 * p0 + 6 * t0 + 6 * t1 - 12 * p1;
  const b = -6 * p0 - 4 * t0 - 2 * t1 + 6 * p1;
  return a * alpha + b;
}

/** FMath::CubicInterp for FVector (cubic spline math). */
export function cubicInterpVec3(
  p0: WaterVec3,
  t0: WaterVec3,
  p1: WaterVec3,
  t1: WaterVec3,
  alpha: number,
): Vec3 {
  return freezeVec3(
    cubicInterpScalar(p0[0], t0[0], p1[0], t1[0], alpha),
    cubicInterpScalar(p0[1], t0[1], p1[1], t1[1], alpha),
    cubicInterpScalar(p0[2], t0[2], p1[2], t1[2], alpha),
  );
}

/** FMath::CubicInterpDerivative for FVector (cubic spline math). */
export function cubicInterpDerivativeVec3(
  p0: WaterVec3,
  t0: WaterVec3,
  p1: WaterVec3,
  t1: WaterVec3,
  alpha: number,
): Vec3 {
  return freezeVec3(
    cubicInterpDerivativeScalar(p0[0], t0[0], p1[0], t1[0], alpha),
    cubicInterpDerivativeScalar(p0[1], t0[1], p1[1], t1[1], alpha),
    cubicInterpDerivativeScalar(p0[2], t0[2], p1[2], t1[2], alpha),
  );
}

/** FMath::CubicInterpSecondDerivative for FVector (cubic spline math). */
export function cubicInterpSecondDerivativeVec3(
  p0: WaterVec3,
  t0: WaterVec3,
  p1: WaterVec3,
  t1: WaterVec3,
  alpha: number,
): Vec3 {
  return freezeVec3(
    cubicInterpSecondDerivativeScalar(p0[0], t0[0], p1[0], t1[0], alpha),
    cubicInterpSecondDerivativeScalar(p0[1], t0[1], p1[1], t1[1], alpha),
    cubicInterpSecondDerivativeScalar(p0[2], t0[2], p1[2], t1[2], alpha),
  );
}

/** FindBounds interval extremum solver (spline math). */
function findScalarIntervalBounds(
  start: number,
  startLeaveTan: number,
  startT: number,
  end: number,
  endArriveTan: number,
  endT: number,
  isCurve: boolean,
): readonly [minVal: number, maxVal: number] {
  let outMin = Math.min(start, end);
  let outMax = Math.max(start, end);
  if (!isCurve) {
    return [outMin, outMax];
  }
  const diff = endT - startT;
  if (diff <= 0) {
    return [outMin, outMax];
  }
  const scaledLeave = startLeaveTan * diff;
  const scaledArrive = endArriveTan * diff;
  const a = 6 * start + 3 * scaledLeave + 3 * scaledArrive - 6 * end;
  const b = -6 * start - 4 * scaledLeave - 2 * scaledArrive + 6 * end;
  const c = scaledLeave;

  const includeAlpha = (alpha: number) => {
    const t = startT + alpha * diff;
    if (t > startT && t < endT) {
      const value = cubicInterpScalar(start, scaledLeave, end, scaledArrive, alpha);
      outMin = Math.min(outMin, value);
      outMax = Math.max(outMax, value);
    }
  };

  if (Math.abs(a) <= UE_SMALL_NUMBER) {
    if (Math.abs(b) > UE_SMALL_NUMBER) {
      includeAlpha(-c / b);
    }
  } else {
    const discriminant = b * b - 4 * a * c;
    if (discriminant >= 0) {
      const sqrtDisc = Math.sqrt(discriminant);
      includeAlpha((-b + sqrtDisc) / (2 * a));
      includeAlpha((-b - sqrtDisc) / (2 * a));
    }
  }
  return [outMin, outMax];
}

/** TQuat::GetNormalized (Quat.h:388-393). */
export function waterQuaternionNormalize(quat: WaterQuat, tolerance = UE_SMALL_NUMBER): WaterQuat {
  const squareSum = quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
  if (squareSum >= tolerance) {
    const scale = 1 / Math.sqrt(squareSum);
    return freezeQuat(quat[0] * scale, quat[1] * scale, quat[2] * scale, quat[3] * scale);
  }
  return WATER_IDENTITY_QUAT;
}

function quatDot(a: WaterQuat, b: WaterQuat): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

function quatNegate(q: WaterQuat): WaterQuat {
  return freezeQuat(-q[0], -q[1], -q[2], -q[3]);
}

/** Hamilton quaternion product A * B (rotates by B first, then A). */
export function waterQuaternionMultiply(a: WaterQuat, b: WaterQuat): WaterQuat {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return freezeQuat(
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  );
}

/** Unit quaternion inverse / conjugate (Quat.h). */
export function waterQuaternionInverse(quat: WaterQuat): WaterQuat {
  const normalized = waterQuaternionNormalize(quat);
  return freezeQuat(-normalized[0], -normalized[1], -normalized[2], normalized[3]);
}

/** TQuat::Log (spline math). */
export function waterQuaternionLog(quat: WaterQuat): WaterQuat {
  if (Math.abs(quat[3]) < 1.0) {
    const angle = Math.acos(Math.max(-1, Math.min(1, quat[3])));
    const sinAngle = Math.sin(angle);
    if (Math.abs(sinAngle) >= UE_SMALL_NUMBER) {
      const scale = angle / sinAngle;
      return freezeQuat(quat[0] * scale, quat[1] * scale, quat[2] * scale, 0.0);
    }
  }
  return freezeQuat(quat[0], quat[1], quat[2], 0.0);
}

/** TQuat::Exp (spline math). */
export function waterQuaternionExp(quat: WaterQuat): WaterQuat {
  const angle = Math.hypot(quat[0], quat[1], quat[2]);
  const sinAngle = Math.sin(angle);
  const w = Math.cos(angle);
  if (Math.abs(sinAngle) >= UE_SMALL_NUMBER) {
    const scale = sinAngle / angle;
    return freezeQuat(quat[0] * scale, quat[1] * scale, quat[2] * scale, w);
  }
  return freezeQuat(quat[0], quat[1], quat[2], w);
}

/** TQuat::Slerp_NotNormalized (spline math). */
function quatSlerpNotNormalized(quat1: WaterQuat, quat2: WaterQuat, slerp: number): WaterQuat {
  let rawCosom = quatDot(quat1, quat2);
  const sign = rawCosom >= 0.0 ? 1.0 : -1.0;
  rawCosom *= sign;

  let scale0 = 1.0 - slerp;
  let scale1 = slerp * sign;
  if (rawCosom < 0.9999) {
    const omega = Math.acos(Math.min(1.0, rawCosom));
    const invSin = 1.0 / Math.sin(omega);
    scale0 = Math.sin(scale0 * omega) * invSin;
    scale1 = Math.sin(scale1 * omega) * invSin;
  }

  return freezeQuat(
    scale0 * quat1[0] + scale1 * quat2[0],
    scale0 * quat1[1] + scale1 * quat2[1],
    scale0 * quat1[2] + scale1 * quat2[2],
    scale0 * quat1[3] + scale1 * quat2[3],
  );
}

/** TQuat::Slerp (Quat.h:658-661). */
export function waterQuaternionSlerp(quat1: WaterQuat, quat2: WaterQuat, alpha: number): WaterQuat {
  return waterQuaternionNormalize(quatSlerpNotNormalized(quat1, quat2, alpha));
}

/** TQuat::SlerpFullPath_NotNormalized (spline math). */
function quatSlerpFullPathNotNormalized(
  quat1: WaterQuat,
  quat2: WaterQuat,
  alpha: number,
): WaterQuat {
  const cosAngle = Math.max(-1.0, Math.min(1.0, quatDot(quat1, quat2)));
  const angle = Math.acos(cosAngle);
  if (Math.abs(angle) < UE_KINDA_SMALL_NUMBER) {
    return quat1;
  }
  const invSinAngle = 1.0 / Math.sin(angle);
  const scale0 = Math.sin((1.0 - alpha) * angle) * invSinAngle;
  const scale1 = Math.sin(alpha * angle) * invSinAngle;
  return freezeQuat(
    quat1[0] * scale0 + quat2[0] * scale1,
    quat1[1] * scale0 + quat2[1] * scale1,
    quat1[2] * scale0 + quat2[2] * scale1,
    quat1[3] * scale0 + quat2[3] * scale1,
  );
}

/** TQuat::Squad (spline math). */
export function waterQuaternionSquad(
  quat1: WaterQuat,
  tang1: WaterQuat,
  quat2: WaterQuat,
  tang2: WaterQuat,
  alpha: number,
): WaterQuat {
  const normQ1 = waterQuaternionNormalize(quat1);
  const normQ2 = waterQuaternionNormalize(quat2);
  let normT1 = waterQuaternionNormalize(tang1);
  let normT2 = waterQuaternionNormalize(tang2);
  if (quatDot(normQ1, normT1) < 0) normT1 = quatNegate(normT1);
  if (quatDot(normQ2, normT2) < 0) normT2 = quatNegate(normT2);
  if (quatDot(normT1, normT2) < 0) normT2 = quatNegate(normT2);

  const q1 = quatSlerpNotNormalized(normQ1, normQ2, alpha);
  const q2 = quatSlerpFullPathNotNormalized(normT1, normT2, alpha);
  return waterQuaternionNormalize(
    quatSlerpFullPathNotNormalized(q1, q2, 2.0 * alpha * (1.0 - alpha)),
  );
}

/** TQuat::CalcTangents (InterpCurvePoint.h:208-214, spline math). */
export function waterQuaternionCalcTangents(
  prevP: WaterQuat,
  p: WaterQuat,
  nextP: WaterQuat,
  tension = 0.0,
): WaterQuat {
  const cur = waterQuaternionNormalize(p);
  const alignedPrev = quatDot(cur, prevP) < 0 ? quatNegate(prevP) : waterQuaternionNormalize(prevP);
  const alignedNext = quatDot(cur, nextP) < 0 ? quatNegate(nextP) : waterQuaternionNormalize(nextP);
  const invP = waterQuaternionInverse(cur);
  const part1 = waterQuaternionLog(waterQuaternionMultiply(invP, alignedPrev));
  const part2 = waterQuaternionLog(waterQuaternionMultiply(invP, alignedNext));
  const scale = -0.5 * (1.0 - tension);
  const preExp = freezeQuat(
    (part1[0] + part2[0]) * scale,
    (part1[1] + part2[1]) * scale,
    (part1[2] + part2[2]) * scale,
    0.0,
  );
  return waterQuaternionNormalize(waterQuaternionMultiply(cur, waterQuaternionExp(preExp)));
}

/** TQuat::RotateVector (Hamilton q * v * q^-1). */
export function rotateWaterSplineVector(quat: WaterQuat, vector: WaterVec3): Vec3 {
  const q = waterQuaternionNormalize(quat);
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const vx = vector[0];
  const vy = vector[1];
  const vz = vector[2];
  const tx = 2.0 * (qy * vz - qz * vy);
  const ty = 2.0 * (qz * vx - qx * vz);
  const tz = 2.0 * (qx * vy - qy * vx);
  return freezeVec3(
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  );
}

/** Local +X right vector rotated by quaternion (packages/math/src/quat.ts:right). */
export function waterQuaternionRight(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_RIGHT);
}

/** Local +Y up vector rotated by quaternion (packages/math/src/quat.ts:up). */
export function waterQuaternionUp(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_UP);
}

/** Local -Z forward vector rotated by quaternion (packages/math/src/quat.ts:forward). */
export function waterQuaternionForward(quat: WaterQuat): Vec3 {
  return rotateWaterSplineVector(quat, WATER_SPLINE_DEFAULT_FORWARD);
}

/** Shortest-arc quaternion rotating WATER_SPLINE_DEFAULT_UP (+Y) onto upVector. */
export function waterQuaternionFromUpVector(upVector: WaterVec3): WaterQuat {
  const targetUp = vec3SafeNormal(upVector);
  if (vec3LengthSq(targetUp) <= UE_SMALL_NUMBER) {
    return WATER_IDENTITY_QUAT;
  }
  const dot = vec3Dot(WATER_SPLINE_DEFAULT_UP, targetUp);
  if (dot >= 1.0 - UE_SMALL_NUMBER) {
    return WATER_IDENTITY_QUAT;
  }
  if (dot <= -1.0 + UE_SMALL_NUMBER) {
    // 180-degree flip around +X (or +Z) rotating +Y to -Y.
    return freezeQuat(0, 0, 1, 0);
  }
  const axis = vec3Cross(WATER_SPLINE_DEFAULT_UP, targetUp);
  return waterQuaternionNormalize([axis[0], axis[1], axis[2], 1.0 + dot]);
}

/** Convert an orthonormal 3x3 basis [right(+X), up(+Y), back(+Z = -forward)] to unit Hamilton quaternion. */
function quaternionFromOrthonormalAxes(right: Vec3, up: Vec3, back: Vec3): WaterQuat {
  const m00 = right[0];
  const m10 = right[1];
  const m20 = right[2];
  const m01 = up[0];
  const m11 = up[1];
  const m21 = up[2];
  const m02 = back[0];
  const m12 = back[1];
  const m22 = back[2];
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
 * ForgeaX RH Y-up 1:1 counterpart of (FRotationMatrix::MakeFromXZ(Direction, UpVector)).ToQuat()
 * inside USplineComponent::GetQuaternionAtSplineInputKey (SplineComponent.cpp:1069-1076, RotationMatrix.h:137-153):
 *   - Local -Z axis aligns with spline forward Direction;
 *   - Local +X right axis = normalize(Direction x UpHint);
 *   - Local +Y up axis = Right x Direction;
 *   - When |Direction . UpHint| ~= 1 (e.g., 90-degree vertical waterfall with default +Y UpHint),
 *     selects non-collinear fallback axis (+Y if |Direction.y| < 1 - 1e-4, else canonical forward -Z)
 *     so Right never degenerates to zero and never flips across 90-degree pitch.
 */
export function makeWaterSplineQuaternionFromForwardAndUp(
  forwardDirection: WaterVec3,
  upHint: WaterVec3,
  fallbackQuat: WaterQuat = WATER_IDENTITY_QUAT,
): WaterQuat {
  const newForward = vec3SafeNormal(forwardDirection);
  if (vec3LengthSq(newForward) <= UE_SMALL_NUMBER) {
    return waterQuaternionNormalize(fallbackQuat);
  }
  let normUp = vec3SafeNormal(upHint);
  if (vec3LengthSq(normUp) <= UE_SMALL_NUMBER) {
    normUp = WATER_SPLINE_DEFAULT_UP;
  }
  if (Math.abs(vec3Dot(newForward, normUp)) >= 1.0 - UE_KINDA_SMALL_NUMBER) {
    const curveForward = rotateWaterSplineVector(fallbackQuat, WATER_SPLINE_DEFAULT_FORWARD);
    if (Math.abs(vec3Dot(newForward, curveForward)) < 1.0 - UE_KINDA_SMALL_NUMBER) {
      normUp = curveForward;
    } else {
      normUp =
        Math.abs(newForward[1]) < 1.0 - UE_KINDA_SMALL_NUMBER
          ? WATER_SPLINE_DEFAULT_UP
          : WATER_SPLINE_DEFAULT_FORWARD;
    }
  }
  const right = vec3SafeNormal(vec3Cross(newForward, normUp));
  const orthoUp = vec3SafeNormal(vec3Cross(right, newForward));
  const back = freezeVec3(-newForward[0], -newForward[1], -newForward[2]);
  return quaternionFromOrthonormalAxes(right, orthoUp, back);
}

/** Shared binary-search lower bound FInterpCurve<T>::GetPointIndexForInputValue (InterpCurve.h:271-306). */
function findCurvePointIndex<T>(points: readonly InterpCurvePoint<T>[], inValue: number): number {
  const numPoints = points.length;
  const lastPoint = numPoints - 1;
  if (numPoints === 0) return -1;
  if (inValue < requireWaterValue(points[0]).inVal) {
    return -1;
  }
  if (inValue >= requireWaterValue(points[lastPoint]).inVal) {
    return lastPoint;
  }
  let minIndex = 0;
  let maxIndex = numPoints;
  while (maxIndex - minIndex > 1) {
    const midIndex = (minIndex + maxIndex) >> 1;
    if (requireWaterValue(points[midIndex]).inVal <= inValue) {
      minIndex = midIndex;
    } else {
      maxIndex = midIndex;
    }
  }
  return minIndex;
}

interface InterpCurveResolvedSegment<T> {
  readonly kind: 'segment';
  readonly prevPoint: InterpCurvePoint<T>;
  readonly nextPoint: InterpCurvePoint<T>;
  readonly diff: number;
}

abstract class InterpCurveBase<T> {
  readonly points: InterpCurvePoint<T>[];
  isLooped = false;
  loopKeyOffset = 0.0;

  protected constructor(points: InterpCurvePoint<T>[]) {
    this.points = points;
  }

  reset(): void {
    this.points.length = 0;
  }

  protected insertSortedPoint(point: InterpCurvePoint<T>): number {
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

  /** FInterpCurve<T>::SetLoopKey (InterpCurve.h:239-260). */
  setLoopKey(inLoopKey: number): void {
    if (this.points.length === 0) {
      this.isLooped = false;
      return;
    }
    const lastInKey = requireWaterValue(this.points[this.points.length - 1]).inVal;
    if (inLoopKey > lastInKey) {
      this.isLooped = true;
      this.loopKeyOffset = inLoopKey - lastInKey;
    } else {
      this.isLooped = false;
    }
  }

  /** FInterpCurve<T>::ClearLoopKey (InterpCurve.h:264-267). */
  clearLoopKey(): void {
    this.isLooped = false;
  }

  /** FInterpCurve<T>::GetPointIndexForInputValue (InterpCurve.h:271-306). */
  getPointIndexForInputValue(inValue: number): number {
    return findCurvePointIndex(this.points, inValue);
  }

  protected resolveCurveInterval(
    inVal: number,
  ):
    | { readonly kind: 'empty' }
    | { readonly kind: 'before-first'; readonly point: InterpCurvePoint<T> }
    | { readonly kind: 'after-last'; readonly point: InterpCurvePoint<T> }
    | InterpCurveResolvedSegment<T> {
    const numPoints = this.points.length;
    const lastPoint = numPoints - 1;
    if (numPoints === 0 || Number.isNaN(inVal)) {
      return { kind: 'empty' };
    }
    const index = this.getPointIndexForInputValue(inVal);
    if (index === -1) {
      return { kind: 'before-first', point: requireWaterValue(this.points[0]) };
    }
    if (index === lastPoint) {
      const last = requireWaterValue(this.points[lastPoint]);
      if (!this.isLooped) {
        return { kind: 'after-last', point: last };
      }
      if (inVal >= last.inVal + this.loopKeyOffset) {
        return { kind: 'after-last', point: requireWaterValue(this.points[0]) };
      }
    }
    const loopSegment = this.isLooped && index === lastPoint;
    const prevPoint = requireWaterValue(this.points[index]);
    const nextPoint = requireWaterValue(this.points[loopSegment ? 0 : index + 1]);
    const diff = loopSegment ? this.loopKeyOffset : nextPoint.inVal - prevPoint.inVal;
    return { kind: 'segment', prevPoint, nextPoint, diff };
  }

  protected forEachNeighborTriple(
    visitor: (
      pointIndex: number,
      lastPoint: number,
      prevPoint: InterpCurvePoint<T>,
      thisPoint: InterpCurvePoint<T>,
      nextPoint: InterpCurvePoint<T>,
      prevTime: number,
      nextTime: number,
    ) => void,
  ): void {
    const numPoints = this.points.length;
    const lastPoint = numPoints - 1;
    for (let pointIndex = 0; pointIndex < numPoints; pointIndex++) {
      const prevIndex = pointIndex === 0 ? (this.isLooped ? lastPoint : 0) : pointIndex - 1;
      const nextIndex = pointIndex === lastPoint ? (this.isLooped ? 0 : lastPoint) : pointIndex + 1;
      const thisPoint = requireWaterValue(this.points[pointIndex]);
      const prevPoint = requireWaterValue(this.points[prevIndex]);
      const nextPoint = requireWaterValue(this.points[nextIndex]);
      const prevTime =
        this.isLooped && pointIndex === 0 ? thisPoint.inVal - this.loopKeyOffset : prevPoint.inVal;
      const nextTime =
        this.isLooped && pointIndex === lastPoint
          ? thisPoint.inVal + this.loopKeyOffset
          : nextPoint.inVal;
      visitor(pointIndex, lastPoint, prevPoint, thisPoint, nextPoint, prevTime, nextTime);
    }
  }
}

/**
 * Implementation of FInterpCurveFloat (InterpCurve.h:24-819).
 */
export class InterpCurveFloat extends InterpCurveBase<number> {
  constructor(points: readonly InterpCurvePoint<number>[] = []) {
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
      (pointIndex, lastPoint, prevPoint, thisPoint, nextPoint, prevTime, nextTime) => {
        if (thisPoint.interpMode === 'curve' || thisPoint.interpMode === 'curve-clamped') {
          if (
            stationaryEndpoints &&
            (pointIndex === 0 || (pointIndex === lastPoint && !this.isLooped))
          ) {
            thisPoint.arriveTangent = 0.0;
            thisPoint.leaveTangent = 0.0;
          } else if (isWaterSplineCurveKey(prevPoint.interpMode)) {
            const tangent = computeScalarCurveTangent(
              prevTime,
              prevPoint.outVal,
              thisPoint.inVal,
              thisPoint.outVal,
              nextTime,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? lerpScalar(prevPoint.outVal, nextPoint.outVal, alpha)
        : cubicInterpScalar(
            prevPoint.outVal,
            prevPoint.leaveTangent * diff,
            nextPoint.outVal,
            nextPoint.arriveTangent * diff,
            alpha,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return (
        cubicInterpDerivativeScalar(
          prevPoint.outVal,
          prevPoint.leaveTangent * diff,
          nextPoint.outVal,
          nextPoint.arriveTangent * diff,
          alpha,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return (
        cubicInterpSecondDerivativeScalar(
          prevPoint.outVal,
          prevPoint.leaveTangent * diff,
          nextPoint.outVal,
          nextPoint.arriveTangent * diff,
          alpha,
        ) /
        (diff * diff)
      );
    }
    return 0.0;
  }

  calcBounds(defaultVal = 0.0): readonly [minVal: number, maxVal: number] {
    const numPoints = this.points.length;
    if (numPoints === 0) return [defaultVal, defaultVal];
    const firstVal = requireWaterValue(this.points[0]).outVal;
    if (numPoints === 1) return [firstVal, firstVal];

    let outMin = firstVal;
    let outMax = firstVal;
    const numSegments = this.isLooped ? numPoints : numPoints - 1;
    for (let index = 0; index < numSegments; index++) {
      const loopSeg = this.isLooped && index === numPoints - 1;
      const startPt = requireWaterValue(this.points[index]);
      const endPt = requireWaterValue(this.points[loopSeg ? 0 : index + 1]);
      const endT = loopSeg ? startPt.inVal + this.loopKeyOffset : endPt.inVal;
      const [segMin, segMax] = findScalarIntervalBounds(
        startPt.outVal,
        startPt.leaveTangent,
        startPt.inVal,
        endPt.outVal,
        endPt.arriveTangent,
        endT,
        isWaterSplineCurveKey(startPt.interpMode),
      );
      outMin = Math.min(outMin, segMin);
      outMax = Math.max(outMax, segMax);
    }
    return [outMin, outMax];
  }
}

/**
 * Implementation of FInterpCurveVector (InterpCurve.h:24-821).
 */
export class InterpCurveVec3 extends InterpCurveBase<Vec3> {
  constructor(points: readonly InterpCurvePoint<Vec3>[] = []) {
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
      (pointIndex, lastPoint, prevPoint, thisPoint, nextPoint, prevTime, nextTime) => {
        if (thisPoint.interpMode === 'curve' || thisPoint.interpMode === 'curve-clamped') {
          if (
            stationaryEndpoints &&
            (pointIndex === 0 || (pointIndex === lastPoint && !this.isLooped))
          ) {
            thisPoint.arriveTangent = ZERO_VEC3;
            thisPoint.leaveTangent = ZERO_VEC3;
          } else if (isWaterSplineCurveKey(prevPoint.interpMode)) {
            const tangent = computeVec3CurveTangent(
              prevTime,
              prevPoint.outVal,
              thisPoint.inVal,
              thisPoint.outVal,
              nextTime,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? lerpVec3(prevPoint.outVal, nextPoint.outVal, alpha)
        : cubicInterpVec3(
            prevPoint.outVal,
            vec3Scale(prevPoint.leaveTangent, diff),
            nextPoint.outVal,
            vec3Scale(nextPoint.arriveTangent, diff),
            alpha,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return vec3Scale(
        cubicInterpDerivativeVec3(
          prevPoint.outVal,
          vec3Scale(prevPoint.leaveTangent, diff),
          nextPoint.outVal,
          vec3Scale(nextPoint.arriveTangent, diff),
          alpha,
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return vec3Scale(
        cubicInterpSecondDerivativeVec3(
          prevPoint.outVal,
          vec3Scale(prevPoint.leaveTangent, diff),
          nextPoint.outVal,
          vec3Scale(nextPoint.arriveTangent, diff),
          alpha,
        ),
        1.0 / (diff * diff),
      );
    }
    return ZERO_VEC3;
  }

  calcBounds(defaultVal: WaterVec3 = ZERO_VEC3): readonly [minM: Vec3, maxM: Vec3] {
    const numPoints = this.points.length;
    if (numPoints === 0) {
      const def = freezeVec3(defaultVal[0], defaultVal[1], defaultVal[2]);
      return [def, def];
    }
    const first = requireWaterValue(this.points[0]).outVal;
    if (numPoints === 1) return [first, first];

    let [minX, minY, minZ] = first;
    let [maxX, maxY, maxZ] = first;
    const numSegments = this.isLooped ? numPoints : numPoints - 1;
    for (let index = 0; index < numSegments; index++) {
      const loopSeg = this.isLooped && index === numPoints - 1;
      const startPt = requireWaterValue(this.points[index]);
      const endPt = requireWaterValue(this.points[loopSeg ? 0 : index + 1]);
      const endT = loopSeg ? startPt.inVal + this.loopKeyOffset : endPt.inVal;
      const curve = isWaterSplineCurveKey(startPt.interpMode);
      const [xMin, xMax] = findScalarIntervalBounds(
        startPt.outVal[0],
        startPt.leaveTangent[0],
        startPt.inVal,
        endPt.outVal[0],
        endPt.arriveTangent[0],
        endT,
        curve,
      );
      const [yMin, yMax] = findScalarIntervalBounds(
        startPt.outVal[1],
        startPt.leaveTangent[1],
        startPt.inVal,
        endPt.outVal[1],
        endPt.arriveTangent[1],
        endT,
        curve,
      );
      const [zMin, zMax] = findScalarIntervalBounds(
        startPt.outVal[2],
        startPt.leaveTangent[2],
        startPt.inVal,
        endPt.outVal[2],
        endPt.arriveTangent[2],
        endT,
        curve,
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

/**
 * Implementation of FInterpCurveQuat (InterpCurve.h:24-822, Quat.h:1474-1505).
 */
export class InterpCurveQuat extends InterpCurveBase<WaterQuat> {
  constructor(points: readonly InterpCurvePoint<WaterQuat>[] = []) {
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
          const tangent = waterQuaternionCalcTangents(
            prevPoint.outVal,
            thisPoint.outVal,
            nextPoint.outVal,
            tension,
          );
          thisPoint.arriveTangent = tangent;
          thisPoint.leaveTangent = tangent;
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
      const alpha = (inVal - prevPoint.inVal) / diff;
      return prevPoint.interpMode === 'linear'
        ? waterQuaternionSlerp(prevPoint.outVal, nextPoint.outVal, alpha)
        : waterQuaternionSquad(
            prevPoint.outVal,
            prevPoint.leaveTangent,
            nextPoint.outVal,
            nextPoint.arriveTangent,
            alpha,
          );
    }
    return prevPoint.outVal;
  }
}
/** FMath::PointDistToSegmentSquared (spline math). */
export function pointDistanceToSegmentSquared(
  point: WaterVec3,
  start: WaterVec3,
  end: WaterVec3,
): number {
  const segment = vec3Sub(end, start);
  const vectToPoint = vec3Sub(point, start);
  const dot1 = vec3Dot(vectToPoint, segment);
  if (dot1 <= 0.0) {
    return vec3LengthSq(vectToPoint);
  }
  const dot2 = vec3LengthSq(segment);
  if (dot2 <= dot1) {
    return vec3LengthSq(vec3Sub(point, end));
  }
  const closest = vec3Add(start, vec3Scale(segment, dot1 / dot2));
  return vec3LengthSq(vec3Sub(point, closest));
}

function resolvePointRotationQuat(point: WaterSplinePointInput): WaterQuat {
  if (point.rotationQuat !== undefined) {
    const sq =
      point.rotationQuat[0] * point.rotationQuat[0] +
      point.rotationQuat[1] * point.rotationQuat[1] +
      point.rotationQuat[2] * point.rotationQuat[2] +
      point.rotationQuat[3] * point.rotationQuat[3];
    if (sq > UE_SMALL_NUMBER) {
      return waterQuaternionNormalize(point.rotationQuat);
    }
  }
  if (point.up !== undefined && vec3LengthSq(point.up) > UE_SMALL_NUMBER) {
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
  // WaterSplineMetadata float curves default to smooth cubic auto-tangents unless
  // explicit scalar arrive/leave tangents are authored (WaterSplineComponent.cpp:206,265).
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
  position: InterpCurveVec3,
  rotation: InterpCurveQuat,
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
  scale: InterpCurveVec3,
  depth: InterpCurveFloat,
  riverWidth: InterpCurveFloat,
  waterVelocityScalar: InterpCurveFloat,
  audioIntensityCurve: InterpCurveFloat,
): void {
  const widthM = rawPoint.widthM ?? defaults.widthM;
  const depthM = rawPoint.depthM ?? defaults.depthM;
  const velocityMPerSec = rawPoint.velocityMPerSec ?? defaults.velocityMPerSec;
  const audioIntensity = rawPoint.audioIntensity ?? defaults.audioIntensity;

  // SynchronizeWaterProperties sets Scale = ( max(Width, 1e-4), max(Depth, 1e-4), 1.0 ) in CIM_CurveAuto (WaterSplineComponent.cpp:206,235,243).
  scale.points.push({
    inVal: inputKey,
    outVal: freezeVec3(
      Math.max(widthM, UE_KINDA_SMALL_NUMBER),
      Math.max(depthM, UE_KINDA_SMALL_NUMBER),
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
 * 1:1 runtime representation of USplineComponent (FSplineCurves) + WaterSpline + WaterSplineMetadata.
 */
export class CompiledWaterSpline {
  readonly position: InterpCurveVec3;
  readonly rotation: InterpCurveQuat;
  readonly scale: InterpCurveVec3;
  readonly reparamTable: InterpCurveFloat;

  readonly depth: InterpCurveFloat;
  readonly riverWidth: InterpCurveFloat;
  readonly waterVelocityScalar: InterpCurveFloat;
  readonly audioIntensity: InterpCurveFloat;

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
      Number.isFinite(rawLoopOffset) && rawLoopOffset > 0
        ? rawLoopOffset
        : WATER_SPLINE_DEFAULT_LOOP_KEY_OFFSET;
    const scale3D = input.scale3D
      ? freezeVec3(input.scale3D[0], input.scale3D[1], input.scale3D[2])
      : ONE_VEC3;
    const defaults = resolveSplineMetadataDefaults(input.metadataDefaults);

    this.position = new InterpCurveVec3();
    this.rotation = new InterpCurveQuat();
    this.scale = new InterpCurveVec3();
    this.reparamTable = new InterpCurveFloat();
    this.depth = new InterpCurveFloat();
    this.riverWidth = new InterpCurveFloat();
    this.waterVelocityScalar = new InterpCurveFloat();
    this.audioIntensity = new InterpCurveFloat();

    let previousKey = -Infinity;
    for (let index = 0; index < input.points.length; index++) {
      const rawPoint = requireWaterValue(input.points[index]);
      const inputKey = resolveSplineInputKey(rawPoint, index, previousKey);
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
    const numPoints = this.position.points.length;
    if (closed && numPoints > 0) {
      const lastKey = requireWaterValue(this.position.points[numPoints - 1]).inVal;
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

    // FSplineCurves::UpdateSpline (SplineComponent.cpp:764-767) + metadata cubic auto-tangents.
    this.position.autoSetTangents(0.0, stationaryEndpoints);
    this.rotation.autoSetTangents(0.0, stationaryEndpoints);
    this.scale.autoSetTangents(0.0, stationaryEndpoints);
    this.depth.autoSetTangents(0.0, stationaryEndpoints);
    this.riverWidth.autoSetTangents(0.0, stationaryEndpoints);
    this.waterVelocityScalar.autoSetTangents(0.0, stationaryEndpoints);
    this.audioIntensity.autoSetTangents(0.0, stationaryEndpoints);
  }

  private buildResolvedPoints(): readonly WaterSplinePoint[] {
    const numPoints = this.position.points.length;
    const resolvedPoints: WaterSplinePoint[] = [];
    for (let index = 0; index < numPoints; index++) {
      const posPt = requireWaterValue(this.position.points[index]);
      const rotPt = requireWaterValue(this.rotation.points[index]);
      resolvedPoints.push(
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
          widthM: requireWaterValue(this.riverWidth.points[index]).outVal,
          depthM: requireWaterValue(this.depth.points[index]).outVal,
          velocityMPerSec: requireWaterValue(this.waterVelocityScalar.points[index]).outVal,
          audioIntensity: requireWaterValue(this.audioIntensity.points[index]).outVal,
        }),
      );
    }
    return Object.freeze(resolvedPoints);
  }

  /** FSplineCurves::UpdateSpline ReparamTable construction (SplineComponent.cpp:770-788). */
  private buildReparamTable(): void {
    this.reparamTable.reset();
    const numPoints = this.position.points.length;
    const numSegments = this.closed ? numPoints : Math.max(0, numPoints - 1);
    if (numPoints === 0) {
      return;
    }

    let accumulatedLength = 0.0;
    for (let segmentIndex = 0; segmentIndex < numSegments; segmentIndex++) {
      const startPt = requireWaterValue(this.position.points[segmentIndex]);
      const isLoopSeg = this.closed && segmentIndex === numPoints - 1;
      const endPt = requireWaterValue(this.position.points[isLoopSeg ? 0 : segmentIndex + 1]);
      const keySpan = isLoopSeg ? this.loopKeyOffset : endPt.inVal - startPt.inVal;

      for (let step = 0; step < this.reparamStepsPerSegment; step++) {
        const param = step / this.reparamStepsPerSegment;
        const segmentLength = step === 0 ? 0.0 : this.getSegmentLength(segmentIndex, param);
        this.reparamTable.points.push({
          inVal: segmentLength + accumulatedLength,
          outVal: startPt.inVal + param * keySpan,
          arriveTangent: 0.0,
          leaveTangent: 0.0,
          interpMode: 'linear',
        });
      }
      accumulatedLength += this.getSegmentLength(segmentIndex, 1.0);
    }

    const lastPt = requireWaterValue(this.position.points[numPoints - 1]);
    const finalKey = this.closed ? lastPt.inVal + this.loopKeyOffset : lastPt.inVal;
    this.reparamTable.points.push({
      inVal: accumulatedLength,
      outVal: numSegments > 0 ? finalKey : requireWaterValue(this.position.points[0]).inVal,
      arriveTangent: 0.0,
      leaveTangent: 0.0,
      interpMode: 'linear',
    });
  }

  /** FSplineCurves::GetSegmentLength (SplineComponent.cpp:854-920). */
  getSegmentLength(segmentIndex: number, param: number): number {
    const numPoints = this.position.points.length;
    const lastPoint = numPoints - 1;
    if (numPoints < 2 || param <= 0.0) {
      return 0.0;
    }
    const clampedParam = Math.min(1.0, Math.max(0.0, param));
    const isLoopSegment = this.closed && segmentIndex === lastPoint;
    const startPoint = requireWaterValue(this.position.points[segmentIndex]);
    const endPoint = requireWaterValue(this.position.points[isLoopSegment ? 0 : segmentIndex + 1]);
    const diff = isLoopSegment ? this.loopKeyOffset : endPoint.inVal - startPoint.inVal;
    if (diff <= 0.0) {
      return 0.0;
    }

    const p0 = startPoint.outVal;
    const p1 = endPoint.outVal;
    if (startPoint.interpMode === 'linear') {
      return vec3Length(vec3Mul(vec3Sub(p1, p0), this.scale3D)) * clampedParam;
    }
    if (startPoint.interpMode === 'constant') {
      return clampedParam === 1.0 ? vec3Length(vec3Mul(vec3Sub(p1, p0), this.scale3D)) : 0.0;
    }

    const t0 = vec3Scale(startPoint.leaveTangent, diff);
    const t1 = vec3Scale(endPoint.arriveTangent, diff);
    const coeff1 = vec3Scale(vec3Add(vec3Scale(vec3Sub(p0, p1), 2.0), vec3Add(t0, t1)), 3.0);
    const coeff2 = vec3Sub(
      vec3Sub(vec3Scale(vec3Sub(p1, p0), 6.0), vec3Scale(t0, 4.0)),
      vec3Scale(t1, 2.0),
    );
    const coeff3 = t0;

    const halfParam = clampedParam * 0.5;
    let length = 0.0;
    for (const sample of LEGENDRE_GAUSS_COEFFICIENTS) {
      const alpha = halfParam * (1.0 + sample.abscissa);
      const poly = vec3Add(vec3Scale(vec3Add(vec3Scale(coeff1, alpha), coeff2), alpha), coeff3);
      const derivative = vec3Mul(poly, this.scale3D);
      length += vec3Length(derivative) * sample.weight;
    }
    return length * halfParam;
  }

  getNumberOfSplinePoints(): number {
    return this.position.points.length;
  }

  getNumberOfSplineSegments(): number {
    const numPoints = this.position.points.length;
    return this.closed ? numPoints : Math.max(0, numPoints - 1);
  }

  /** USplineComponent::GetSplineLength (SplineComponent.cpp:1201-1215). */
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
    const loopSeg = this.closed && segIdx === lastIdx;
    const p0 = requireWaterValue(pts[segIdx]);
    const p1 = requireWaterValue(pts[loopSeg ? 0 : segIdx + 1]);
    const diff = loopSeg ? this.loopKeyOffset : p1.inVal - p0.inVal;
    if (diff > 0.0 && p0.interpMode !== 'constant' && p0.interpMode !== 'linear') {
      const secondDeriv = cubicInterpSecondDerivativeVec3(
        p0.outVal,
        vec3Scale(p0.leaveTangent, diff),
        p1.outVal,
        vec3Scale(p1.arriveTangent, diff),
        atEnd ? 1.0 : 0.0,
      );
      const signedLimit = atEnd ? vec3Scale(secondDeriv, -1.0) : secondDeriv;
      const limitDir = vec3SafeNormal(signedLimit);
      if (vec3LengthSq(limitDir) > UE_SMALL_NUMBER) {
        return limitDir;
      }
    }
    const chord = freezeVec3(
      p1.outVal[0] - p0.outVal[0],
      p1.outVal[1] - p0.outVal[1],
      p1.outVal[2] - p0.outVal[2],
    );
    return vec3SafeNormal(chord);
  }

  private findSegmentIndexForInputKey(inKey: number): number {
    const pts = this.position.points;
    const numPoints = pts.length;
    const lastIdx = numPoints - 1;
    let segIdx = 0;
    for (let i = 0; i < numPoints; i++) {
      if (requireWaterValue(pts[i]).inVal <= inKey) {
        segIdx = i;
      } else {
        break;
      }
    }
    return !this.closed && segIdx >= lastIdx ? lastIdx - 1 : segIdx;
  }

  /** USplineComponent::GetDirectionAtSplineInputKey (SplineComponent.cpp:1031-1044). */
  private resolveLimitingDirectionAtSplineInputKey(inKey: number): Vec3 {
    const direct = vec3SafeNormal(this.position.evalDerivative(inKey, ZERO_VEC3));
    if (vec3LengthSq(direct) > UE_SMALL_NUMBER) {
      return direct;
    }
    const pts = this.position.points;
    const numPoints = pts.length;
    if (numPoints < 2 || Number.isNaN(inKey)) {
      return ZERO_VEC3;
    }
    const lastIdx = numPoints - 1;
    const firstKey = requireWaterValue(pts[0]).inVal;
    const lastKey = requireWaterValue(pts[lastIdx]).inVal;
    if (!this.closed && inKey <= firstKey + UE_KINDA_SMALL_NUMBER) {
      for (let i = 0; i < lastIdx; i++) {
        const dir = this.evaluateSegmentLimitDirection(i, false);
        if (vec3LengthSq(dir) > UE_SMALL_NUMBER) return dir;
      }
      return ZERO_VEC3;
    }
    if (!this.closed && inKey >= lastKey - UE_KINDA_SMALL_NUMBER) {
      for (let i = lastIdx - 1; i >= 0; i--) {
        const dir = this.evaluateSegmentLimitDirection(i, true);
        if (vec3LengthSq(dir) > UE_SMALL_NUMBER) return dir;
      }
      return ZERO_VEC3;
    }
    const segIdx = this.findSegmentIndexForInputKey(inKey);
    const atSegEnd =
      !this.closed &&
      Math.abs(inKey - requireWaterValue(pts[Math.min(segIdx + 1, lastIdx)]).inVal) <=
        UE_KINDA_SMALL_NUMBER;
    const primary = this.evaluateSegmentLimitDirection(segIdx, atSegEnd);
    if (vec3LengthSq(primary) > UE_SMALL_NUMBER) {
      return primary;
    }
    if (segIdx > 0) {
      const prev = this.evaluateSegmentLimitDirection(segIdx - 1, true);
      if (vec3LengthSq(prev) > UE_SMALL_NUMBER) return prev;
    }
    if (segIdx + 1 < (this.closed ? numPoints : lastIdx)) {
      const next = this.evaluateSegmentLimitDirection(segIdx + 1, false);
      if (vec3LengthSq(next) > UE_SMALL_NUMBER) return next;
    }
    return ZERO_VEC3;
  }

  getDirectionAtSplineInputKey(inKey: number): Vec3 {
    return this.resolveLimitingDirectionAtSplineInputKey(inKey);
  }

  /**
   * USplineComponent::GetQuaternionAtSplineInputKey (SplineComponent.cpp:1051-1083).
   * Evaluates Rotation curve to rotate DefaultUpVector (+Y) and constructs an orthonormal
   * quaternion frame aligned with the spline tangent direction (preventing 90-degree vertical
   * waterfall zero cross-product collapse while preserving authored point.up roll).
   */
  getQuaternionAtSplineInputKey(inKey: number): WaterQuat {
    const curveQuat = waterQuaternionNormalize(this.rotation.eval(inKey, WATER_IDENTITY_QUAT));
    const direction = this.getDirectionAtSplineInputKey(inKey);
    const upVector = rotateWaterSplineVector(curveQuat, WATER_SPLINE_DEFAULT_UP);
    return makeWaterSplineQuaternionFromForwardAndUp(direction, upVector, curveQuat);
  }

  /** USplineComponent::GetUpVectorAtSplineInputKey (SplineComponent.cpp:1085-1096). */
  getUpVectorAtSplineInputKey(inKey: number): Vec3 {
    return waterQuaternionUp(this.getQuaternionAtSplineInputKey(inKey));
  }

  /** USplineComponent::GetRightVectorAtSplineInputKey (SplineComponent.cpp:1098-1109). */
  getRightVectorAtSplineInputKey(inKey: number): Vec3 {
    return waterQuaternionRight(this.getQuaternionAtSplineInputKey(inKey));
  }

  /** USplineComponent::GetScaleAtSplineInputKey (SplineComponent.cpp:1133-1151). */
  getScaleAtSplineInputKey(inKey: number): Vec3 {
    return this.scale.eval(inKey, ONE_VEC3);
  }

  /** WaterBody (river)::GetRiverDepthAtSplineInputKey (WaterBodyRiverComponent.cpp:384-387). */
  getDepthAtSplineInputKey(inKey: number): number {
    return this.depth.eval(inKey, 0.0);
  }

  /** WaterBody (river)::GetRiverWidthAtSplineInputKey (WaterBodyRiverComponent.cpp:379-382). */
  getRiverWidthAtSplineInputKey(inKey: number): number {
    return this.riverWidth.eval(inKey, 0.0);
  }

  /** WaterBodyData::GetWaterVelocityAtSplineInputKey (WaterBodyTypes.cpp:358). */
  getWaterVelocityScalarAtSplineInputKey(inKey: number): number {
    return this.waterVelocityScalar.eval(inKey, 0.0);
  }

  /** WaterBody::GetAudioIntensityAtSplineInputKey (WaterBodyComponent.h:324). */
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

  /** USplineComponent::GetDistanceAlongSplineAtSplinePoint (SplineComponent.cpp:1148-1152). */
  getDistanceAlongSplineAtSplinePoint(pointIndex: number): number {
    const numSegments = this.getNumberOfSplineSegments();
    if (pointIndex <= 0 || this.reparamTable.points.length === 0) {
      return 0.0;
    }
    if (pointIndex >= numSegments) {
      return this.getSplineLength();
    }
    const reparamIndex = pointIndex * this.reparamStepsPerSegment;
    return requireWaterValue(this.reparamTable.points[reparamIndex]).inVal;
  }

  /** USplineComponent::GetDistanceAlongSplineAtSplineInputKey (SplineComponent.cpp:1153-1199). */
  getDistanceAlongSplineAtSplineInputKey(inKey: number): number {
    const numPoints = this.position.points.length;
    const numSegments = this.getNumberOfSplineSegments();
    if (numPoints === 0 || numSegments === 0) {
      return 0.0;
    }
    const minKey = this.getMinInputKey();
    const maxKey = this.getMaxInputKey();
    if (inKey <= minKey) {
      return 0.0;
    }
    if (inKey >= maxKey) {
      return this.getSplineLength();
    }
    const segIndex = this.position.getPointIndexForInputValue(inKey);
    if (segIndex < 0) return 0.0;
    const isLoopSeg = this.closed && segIndex === numPoints - 1;
    const startPt = requireWaterValue(this.position.points[segIndex]);
    const endPt = requireWaterValue(this.position.points[isLoopSeg ? 0 : segIndex + 1]);
    const diff = isLoopSeg ? this.loopKeyOffset : endPt.inVal - startPt.inVal;
    const fraction = diff > 0 ? Math.min(1, Math.max(0, (inKey - startPt.inVal) / diff)) : 0;
    const reparamPointIndex = segIndex * this.reparamStepsPerSegment;
    return (
      requireWaterValue(this.reparamTable.points[reparamPointIndex]).inVal +
      this.getSegmentLength(segIndex, fraction)
    );
  }

  /** USplineComponent::GetInputKeyValueAtDistanceAlongSpline (SplineComponent.cpp:1218-1245). */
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

  /** DivideSplineIntoPolylineRecursiveWithDistancesHelper (SplineComponent.cpp:2964-3011). */
  private divideIntoPolylineRecursive(
    startDistM: number,
    endDistM: number,
    maxSquareDistanceM2: number,
    outPoints: Vec3[],
    outDistances: number[],
    depth = 0,
  ): boolean {
    const dist = endDistM - startDistM;
    if (dist <= 0.0) {
      return false;
    }
    const middleDistM = startDistM + dist * 0.5;
    const sample0 = this.getLocationAtDistanceAlongSpline(startDistM);
    const sample1 = this.getLocationAtDistanceAlongSpline(middleDistM);
    const sample2 = this.getLocationAtDistanceAlongSpline(endDistM);

    if (
      depth < MAX_POLYLINE_SUBDIVISION_DEPTH &&
      pointDistanceToSegmentSquared(sample1, sample0, sample2) > maxSquareDistanceM2
    ) {
      const leftPoints: Vec3[] = [];
      const leftDistances: number[] = [];
      const rightPoints: Vec3[] = [];
      const rightDistances: number[] = [];
      this.divideIntoPolylineRecursive(
        startDistM,
        middleDistM,
        maxSquareDistanceM2,
        leftPoints,
        leftDistances,
        depth + 1,
      );
      this.divideIntoPolylineRecursive(
        middleDistM,
        endDistM,
        maxSquareDistanceM2,
        rightPoints,
        rightDistances,
        depth + 1,
      );
      if (leftPoints.length > 0 && rightPoints.length > 0) {
        leftPoints.pop();
        leftDistances.pop();
      }
      for (let i = 0; i < leftPoints.length; i++) {
        outPoints.push(requireWaterValue(leftPoints[i]));
        outDistances.push(requireWaterValue(leftDistances[i]));
      }
      for (let i = 0; i < rightPoints.length; i++) {
        outPoints.push(requireWaterValue(rightPoints[i]));
        outDistances.push(requireWaterValue(rightDistances[i]));
      }
    } else {
      outPoints.push(sample0);
      outDistances.push(startDistM);
      if (!vec3Equals(sample0, sample2)) {
        outPoints.push(sample2);
        outDistances.push(endDistM);
      }
    }
    return outPoints.length > 0;
  }

  /**
   * USplineComponent::ConvertSplineToPolyLineWithDistances (SplineComponent.cpp:3087-3257).
   */
  convertSplineToPolyLineWithDistances(
    inMaxSquareDistanceFromSplineM2: number,
  ): WaterSplinePolyLineSample {
    const numPoints = this.getNumberOfSplinePoints();
    if (numPoints === 0) {
      return Object.freeze({ pointsM: [], distancesM: [], inputKeys: [] });
    }
    const splineLength = this.getSplineLength();
    if (splineLength <= 0.0) {
      const origin = this.getLocationAtDistanceAlongSpline(0.0);
      const key = this.getMinInputKey();
      return Object.freeze({
        pointsM: Object.freeze([origin]),
        distancesM: Object.freeze([0.0]),
        inputKeys: Object.freeze([key]),
      });
    }

    const maxSquareDistanceM2 = Math.max(UE_SMALL_NUMBER, inMaxSquareDistanceFromSplineM2);
    const numSegments = this.getNumberOfSplineSegments();
    const outPoints: Vec3[] = [];
    const outDistances: number[] = [];

    for (let segmentIndex = 0; segmentIndex < numSegments; segmentIndex++) {
      const startDist = this.getDistanceAlongSplineAtSplinePoint(segmentIndex);
      const stopDist = this.getDistanceAlongSplineAtSplinePoint(segmentIndex + 1);
      const isLast = segmentIndex + 1 === numSegments;
      const numLines = 2; // Dichotomic subdivision (SplineComponent.cpp:3032,3219)
      const dist = stopDist - startDist;
      const substepSize = dist / numLines;

      if (substepSize === 0.0) {
        if (isLast) {
          outPoints.push(this.getLocationAtDistanceAlongSpline(stopDist));
          outDistances.push(stopDist);
        }
        continue;
      }

      let substepStartDist = startDist;
      for (let lineIdx = 0; lineIdx < numLines; lineIdx++) {
        const substepEndDist = lineIdx + 1 === numLines ? stopDist : substepStartDist + substepSize;
        const subPoints: Vec3[] = [];
        const subDistances: number[] = [];
        if (
          this.divideIntoPolylineRecursive(
            substepStartDist,
            substepEndDist,
            maxSquareDistanceM2,
            subPoints,
            subDistances,
          )
        ) {
          if (outPoints.length > 0) {
            outPoints.pop();
            outDistances.pop();
          }
          for (let k = 0; k < subPoints.length; k++) {
            outPoints.push(requireWaterValue(subPoints[k]));
            outDistances.push(requireWaterValue(subDistances[k]));
          }
        }
        substepStartDist = substepEndDist;
      }
    }

    const inputKeys = outDistances.map((distanceM) =>
      this.getInputKeyValueAtDistanceAlongSpline(distanceM),
    );
    return Object.freeze({
      pointsM: Object.freeze(outPoints),
      distancesM: Object.freeze(outDistances),
      inputKeys: Object.freeze(inputKeys),
    });
  }

  /** USplineComponent::ConvertSplineToPolyLine (SplineComponent.cpp:3064-3085). */
  convertSplineToPolyLine(maxSquareDistanceFromSplineM2: number): readonly Vec3[] {
    return this.convertSplineToPolyLineWithDistances(maxSquareDistanceFromSplineM2).pointsM;
  }

  /** WaterSpline::CalcBounds (WaterSplineComponent.cpp:95-119) + cubic Position/Depth bounds. */
  calcBounds(): WaterSplineBounds {
    const [minM, maxM] = this.position.calcBounds(ZERO_VEC3);
    const [, maxDepthCurveM] = this.depth.calcBounds(0.0);
    let maxPointDepthM = Math.max(0.0, maxDepthCurveM);
    for (const pt of this.depth.points) {
      maxPointDepthM = Math.max(maxPointDepthM, pt.outVal);
    }
    return Object.freeze({
      minM,
      maxM,
      maxDepthM: maxPointDepthM,
      minFloorYM: minM[1] - maxPointDepthM,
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

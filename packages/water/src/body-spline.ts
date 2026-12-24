// Single source of truth for WaterBody cubic Hermite / Fritsch-Carlson spline tangents,
// Squad quaternion orientation, analytic cubic extremum bounds, and Gauss-Legendre arc-length sampling
// aligned with UE 5.8 USplineComponent & UWaterSplineMetadata.

import type { Vec3, WaterBodyAsset } from './contracts.js';
import { requireWaterValue } from './contracts.js';
import { vecNormalize, vecSub } from './mesh-transforms.js';

export type WaterSplinePoint = WaterBodyAsset['spline']['points'][number];
export type WaterSplineInterpolationMode = NonNullable<WaterSplinePoint['interpolationMode']>;
type WaterSplineQuaternion = NonNullable<WaterSplinePoint['rotationQuat']>;
type WaterSplineAsset = WaterBodyAsset['spline'];
type WaterSplineVersion = WaterSplineAsset['interpolationVersion'];

const RESOLVED_SPLINE_CACHE = new WeakMap<WaterSplineAsset, readonly WaterSplinePoint[]>();
const AXES = [0, 1, 2] as const;
const GAUSS_5_ABSCISSAE = [0, -0.5384693, 0.5384693, -0.90617985, 0.90617985] as const;
const GAUSS_5_WEIGHTS = [0.5688889, 0.47862867, 0.47862867, 0.23692688, 0.23692688] as const;

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

function pointMode(
  point: WaterSplinePoint,
  version?: WaterSplineVersion,
): WaterSplineInterpolationMode {
  return (
    point.interpolationMode ?? (version === 'water-spline/2' ? 'curve' : 'curve-custom-tangent')
  );
}

export function closingWaterSplinePoint(
  points: readonly WaterSplinePoint[],
  explicitKeyStep?: number,
): WaterSplinePoint {
  const firstPoint = requireWaterValue(points[0]);
  const lastPoint = requireWaterValue(points.at(-1));
  const defaultStep =
    points.length > 1 ? requireWaterValue(points[1]).inputKey - firstPoint.inputKey || 1 : 1;
  return {
    ...firstPoint,
    inputKey: lastPoint.inputKey + (explicitKeyStep ?? defaultStep),
  };
}

/** Cubic Hermite coefficients `P(t) = p0 + ((c3*t + c2)*t + c1)*t` on `t in [0, 1]`. */
export function waterSplineAxisCubic(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
  axis: 0 | 1 | 2,
): readonly [p0: number, c1: number, c2: number, c3: number] {
  const p0 = start.positionM[axis];
  const deltaPos = end.positionM[axis] - p0;
  if (start.interpolationMode === 'linear') return [p0, deltaPos, 0, 0];
  const keySpan = end.inputKey - start.inputKey;
  const leaveScaled = start.leaveTangentM[axis] * keySpan;
  const arriveScaled = end.arriveTangentM[axis] * keySpan;
  return [
    p0,
    leaveScaled,
    3 * deltaPos - 2 * leaveScaled - arriveScaled,
    -2 * deltaPos + leaveScaled + arriveScaled,
  ];
}

export function waterQuaternionUp([qx, qy, qz, qw]: WaterSplineQuaternion): Vec3 {
  return [2 * (qx * qy - qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qw * qx)];
}

function quaternionMultiply(
  a: WaterSplineQuaternion,
  b: WaterSplineQuaternion,
): WaterSplineQuaternion {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quaternionNormalize(quat: WaterSplineQuaternion): WaterSplineQuaternion {
  const length = Math.hypot(...quat);
  return length > 1e-12
    ? [quat[0] / length, quat[1] / length, quat[2] / length, quat[3] / length]
    : [0, 0, 0, 1];
}

function quaternionLogVector(quat: WaterSplineQuaternion): Vec3 {
  const norm = Math.hypot(...quat);
  const vecNorm = Math.hypot(quat[0], quat[1], quat[2]);
  if (norm < 1e-12 || vecNorm < 1e-12) return [0, 0, 0];
  const scale = Math.acos(clamp(quat[3] / norm, -1, 1)) / vecNorm;
  return [quat[0] * scale, quat[1] * scale, quat[2] * scale];
}

function quaternionSlerp(
  start: WaterSplineQuaternion,
  end: WaterSplineQuaternion,
  t: number,
  shortestPath: boolean,
): WaterSplineQuaternion {
  const rawDot = start[0] * end[0] + start[1] * end[1] + start[2] * end[2] + start[3] * end[3];
  const sign = shortestPath && rawDot < 0 ? -1 : 1;
  const cosine = clamp(rawDot * sign, -1, 1);
  const nearParallel = shortestPath ? cosine >= 0.9999 : Math.abs(Math.acos(cosine)) < 1e-4;
  if (nearParallel) {
    if (!shortestPath) return start;
    const w0 = 1 - t;
    const w1 = t * sign;
    return [
      start[0] * w0 + end[0] * w1,
      start[1] * w0 + end[1] * w1,
      start[2] * w0 + end[2] * w1,
      start[3] * w0 + end[3] * w1,
    ];
  }
  const angle = Math.acos(cosine);
  const invSin = 1 / Math.sin(angle);
  const w0 = Math.sin((1 - t) * angle) * invSin;
  const w1 = Math.sin(t * angle) * invSin * sign;
  return [
    start[0] * w0 + end[0] * w1,
    start[1] * w0 + end[1] * w1,
    start[2] * w0 + end[2] * w1,
    start[3] * w0 + end[3] * w1,
  ];
}

function autoQuaternionTangent(
  previous: WaterSplineQuaternion,
  current: WaterSplineQuaternion,
  next: WaterSplineQuaternion,
): WaterSplineQuaternion {
  const normSq = current[0] ** 2 + current[1] ** 2 + current[2] ** 2 + current[3] ** 2;
  const inv: WaterSplineQuaternion = [
    -current[0] / normSq,
    -current[1] / normSq,
    -current[2] / normSq,
    current[3] / normSq,
  ];
  const logPrev = quaternionLogVector(quaternionMultiply(inv, previous));
  const logNext = quaternionLogVector(quaternionMultiply(inv, next));
  const halfX = -0.5 * (logPrev[0] + logNext[0]);
  const halfY = -0.5 * (logPrev[1] + logNext[1]);
  const halfZ = -0.5 * (logPrev[2] + logNext[2]);
  const angle = Math.hypot(halfX, halfY, halfZ);
  const scale = angle < 1e-12 ? 0 : Math.sin(angle) / angle;
  return quaternionMultiply(current, [
    halfX * scale,
    halfY * scale,
    halfZ * scale,
    Math.cos(angle),
  ]);
}

export function interpolateWaterSplineRotation(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
  t: number,
): WaterSplineQuaternion | undefined {
  if (!start.rotationQuat || !end.rotationQuat) return undefined;
  const baseArc = quaternionSlerp(start.rotationQuat, end.rotationQuat, t, true);
  if (start.interpolationMode === 'linear' || !start.leaveRotationQuat || !end.arriveRotationQuat) {
    return quaternionNormalize(baseArc);
  }
  const tangentArc = quaternionSlerp(start.leaveRotationQuat, end.arriveRotationQuat, t, false);
  return quaternionNormalize(quaternionSlerp(baseArc, tangentArc, 2 * t * (1 - t), false));
}

/** UE `ComputeCurveTangent` clamped auto-tangent rule preventing overshoot at monotone extrema. */
function clampedAutoTangent(
  deltaPrev: number,
  deltaNext: number,
  keySpanPrev: number,
  keySpanNext: number,
): number {
  if (deltaPrev * deltaNext <= 0) return 0;
  const totalDelta = deltaPrev + deltaNext;
  const slopePrev = deltaPrev / Math.max(1e-4, keySpanPrev);
  const slopeNext = deltaNext / Math.max(1e-4, keySpanNext);
  const slopeOverall = totalDelta / Math.max(1e-4, keySpanPrev + keySpanNext);
  const ratio = deltaPrev / totalDelta;
  let blendedSlope = slopeOverall;
  if (ratio < 0.333) {
    blendedSlope = slopeOverall + (slopePrev - slopeOverall) * (1 - ratio / 0.333);
  } else if (ratio > 0.667) {
    blendedSlope = slopeOverall + (slopeNext - slopeOverall) * ((ratio - 0.667) / 0.333);
  }
  return totalDelta > 0
    ? Math.min(slopeOverall, blendedSlope)
    : Math.max(slopeOverall, blendedSlope);
}

function enforceFritschCarlsonMonotonicity(
  points: WaterSplinePoint[],
  version?: WaterSplineVersion,
): void {
  for (let i = 0; i + 1 < points.length; i++) {
    const start = requireWaterValue(points[i]);
    const end = requireWaterValue(points[i + 1]);
    if (
      pointMode(start, version) !== 'curve-clamped' &&
      pointMode(end, version) !== 'curve-clamped'
    ) {
      continue;
    }
    const keySpan = Math.max(1e-6, end.inputKey - start.inputKey);
    const leave: [number, number, number] = [...start.leaveTangentM];
    const arrive: [number, number, number] = [...end.arriveTangentM];
    for (const axis of AXES) {
      const secant = (end.positionM[axis] - start.positionM[axis]) / keySpan;
      if (Math.abs(secant) <= 1e-12) {
        leave[axis] = 0;
        arrive[axis] = 0;
        continue;
      }
      if (leave[axis] * secant < 0) leave[axis] = 0;
      if (arrive[axis] * secant < 0) arrive[axis] = 0;
      const radius = Math.hypot(leave[axis] / secant, arrive[axis] / secant);
      if (radius > 3) {
        leave[axis] *= 3 / radius;
        arrive[axis] *= 3 / radius;
      }
    }
    points[i] = { ...start, leaveTangentM: leave };
    points[i + 1] = { ...end, arriveTangentM: arrive };
  }
}

function resolveSplineRotations(
  resolved: WaterSplinePoint[],
  sourcePoints: readonly WaterSplinePoint[],
  pointAt: (index: number) => WaterSplinePoint,
  version?: WaterSplineVersion,
): void {
  if (version !== 'water-spline/2' || sourcePoints.some((point) => !point.rotationQuat)) return;
  for (let i = 0; i < resolved.length; i++) {
    const point = requireWaterValue(resolved[i]);
    const mode = pointMode(point, version);
    if (mode === 'curve-custom-tangent') continue;
    if (mode === 'linear' && point.rotationQuat) {
      resolved[i] = {
        ...point,
        arriveRotationQuat: point.rotationQuat,
        leaveRotationQuat: point.rotationQuat,
      };
      continue;
    }
    const previous = pointAt(i - 1);
    const previousQuat = requireWaterValue(previous.rotationQuat);
    const previousMode = pointMode(previous, version);
    const tangentQuat =
      previousMode !== 'linear'
        ? autoQuaternionTangent(
            previousQuat,
            requireWaterValue(point.rotationQuat),
            requireWaterValue(pointAt(i + 1).rotationQuat),
          )
        : previousQuat;
    resolved[i] = { ...point, arriveRotationQuat: tangentQuat, leaveRotationQuat: tangentQuat };
  }
}

export function resolveWaterSplinePoints(spline: WaterSplineAsset): readonly WaterSplinePoint[] {
  const cached = RESOLVED_SPLINE_CACHE.get(spline);
  if (cached) return cached;
  const { points, closed, interpolationVersion: version } = spline;
  const count = points.length;
  if (count < 2) return points;
  const keyStep = requireWaterValue(points[1]).inputKey - requireWaterValue(points[0]).inputKey;
  const pointAt = (index: number): WaterSplinePoint => {
    const wrapped =
      index < 0 ? (closed ? count - 1 : 0) : index >= count ? (closed ? 0 : count - 1) : index;
    return requireWaterValue(points[wrapped]);
  };
  const linearArriveTangent = (index: number): Vec3 => {
    const point = pointAt(index);
    const previous = pointAt(index - 1);
    if (pointMode(point, version) !== 'linear') return point.arriveTangentM;
    return pointMode(previous, version) !== 'linear'
      ? vecSub(pointAt(index + 1).positionM, point.positionM)
      : vecSub(point.positionM, previous.positionM);
  };
  const resolved = points.map((point, index) => {
    const mode = pointMode(point, version);
    const previous = pointAt(index - 1);
    const next = pointAt(index + 1);
    if (mode === 'linear') {
      return {
        ...point,
        arriveTangentM: linearArriveTangent(index),
        leaveTangentM: vecSub(next.positionM, point.positionM),
      };
    }
    if (mode !== 'curve' && mode !== 'curve-clamped') return point;
    if (pointMode(previous, version) === 'linear') {
      const shared = linearArriveTangent(index - 1);
      return { ...point, arriveTangentM: shared, leaveTangentM: shared };
    }
    const prevKey =
      index === 0 ? (closed ? point.inputKey - keyStep : point.inputKey) : previous.inputKey;
    const nextKey =
      index + 1 >= count ? (closed ? point.inputKey + keyStep : point.inputKey) : next.inputKey;
    const spanPrev = point.inputKey - prevKey;
    const spanNext = nextKey - point.inputKey;
    const tangent: [number, number, number] = [0, 0, 0];
    for (const axis of AXES) {
      tangent[axis] =
        mode === 'curve-clamped'
          ? clampedAutoTangent(
              point.positionM[axis] - previous.positionM[axis],
              next.positionM[axis] - point.positionM[axis],
              spanPrev,
              spanNext,
            )
          : (next.positionM[axis] - previous.positionM[axis]) / Math.max(1e-4, spanPrev + spanNext);
    }
    return { ...point, arriveTangentM: tangent, leaveTangentM: tangent };
  });
  enforceFritschCarlsonMonotonicity(resolved, version);
  resolveSplineRotations(resolved, points, pointAt, version);
  const frozen = Object.freeze(resolved);
  RESOLVED_SPLINE_CACHE.set(spline, frozen);
  return frozen;
}

export function evaluateWaterSplinePoint(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
  t: number,
): WaterSplinePoint {
  const keySpan = end.inputKey - start.inputKey;
  const positionM: [number, number, number] = [0, 0, 0];
  const derivativeM: [number, number, number] = [0, 0, 0];
  for (const axis of AXES) {
    const [p0, c1, c2, c3] = waterSplineAxisCubic(start, end, axis);
    positionM[axis] = p0 + ((c3 * t + c2) * t + c1) * t;
    derivativeM[axis] = ((3 * c3 * t + 2 * c2) * t + c1) / keySpan;
  }
  const rotationQuat = interpolateWaterSplineRotation(start, end, t);
  let upVector: Vec3;
  if (rotationQuat) {
    upVector = vecNormalize(waterQuaternionUp(rotationQuat));
  } else {
    const upArc = quaternionSlerp(
      [...vecNormalize(start.up), 0],
      [...vecNormalize(end.up), 0],
      t,
      false,
    );
    upVector = vecNormalize([upArc[0], upArc[1], upArc[2]]);
  }
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const rollDelta = ((end.rollAngle - start.rollAngle + 540) % 360) - 180;
  return {
    ...start,
    inputKey: start.inputKey + keySpan * t,
    positionM,
    arriveTangentM: derivativeM,
    leaveTangentM: derivativeM,
    ...(rotationQuat ? { rotationQuat } : {}),
    widthM: lerp(start.widthM, end.widthM),
    depthM: lerp(start.depthM, end.depthM),
    velocityMPerSec: lerp(start.velocityMPerSec, end.velocityMPerSec),
    audioIntensity: lerp(start.audioIntensity, end.audioIntensity),
    up: Math.hypot(...upVector) > 1e-9 ? upVector : start.up,
    rollAngle: rotationQuat ? 0 : start.rollAngle + rollDelta * t,
  };
}

/** UE 5.8 USplineComponent + UWaterSplineMetadata combined evaluation at an input key. */
export function evaluateWaterSplineAtKey(
  closed: boolean,
  key: number,
  points: readonly WaterSplinePoint[],
): WaterSplinePoint | undefined {
  if (points.length === 0) return undefined;
  const first = requireWaterValue(points[0]);
  if (points.length === 1) return key === first.inputKey ? { ...first, inputKey: key } : undefined;
  const last = requireWaterValue(points.at(-1));
  const closingStep = requireWaterValue(points[1]).inputKey - first.inputKey || 1;
  const maxKey = closed ? last.inputKey + closingStep : last.inputKey;
  if (key < first.inputKey || key > maxKey) return undefined;

  let start = first;
  let end = requireWaterValue(points[1]);
  if (closed && key >= last.inputKey) {
    start = last;
    end = closingWaterSplinePoint(points, closingStep);
  } else if (key === last.inputKey && key > first.inputKey) {
    start = requireWaterValue(points.at(-2));
    end = last;
  } else {
    for (let i = 0; i + 1 < points.length; i++) {
      const next = requireWaterValue(points[i + 1]);
      if (key <= next.inputKey) {
        start = requireWaterValue(points[i]);
        end = next;
        break;
      }
    }
  }
  const keySpan = end.inputKey - start.inputKey;
  if (keySpan <= 0) return { ...start, inputKey: key };
  return {
    ...evaluateWaterSplinePoint(start, end, clamp((key - start.inputKey) / keySpan, 0, 1)),
    inputKey: key,
  };
}

function forEachWaterSplineSegment(
  spline: WaterSplineAsset,
  visit: (start: WaterSplinePoint, end: WaterSplinePoint) => void,
): void {
  const points = resolveWaterSplinePoints(spline);
  for (let i = 1; i < points.length; i++) {
    visit(requireWaterValue(points[i - 1]), requireWaterValue(points[i]));
  }
  if (spline.closed && points.length > 0) {
    visit(requireWaterValue(points.at(-1)), closingWaterSplinePoint(points));
  }
}

function cubicExtremaRoots(c3: number, c2: number, c1: number): readonly number[] {
  if (Math.abs(c3) <= 1e-14) return Math.abs(c2) > 1e-14 ? [-c1 / (2 * c2)] : [];
  const disc = 4 * c2 * c2 - 12 * c3 * c1;
  if (disc < 0) return [];
  const rootDisc = Math.sqrt(disc);
  return [(-2 * c2 - rootDisc) / (6 * c3), (-2 * c2 + rootDisc) / (6 * c3)];
}

/** Shared analytic cubic Hermite extremum bounds (3D position box + River bed floor). */
export function waterSplineBounds(
  spline: WaterSplineAsset,
): Readonly<{ minM: Vec3; maxM: Vec3; minFloorYM: number }> {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let minFloorYM = Infinity;
  forEachWaterSplineSegment(spline, (start, end) => {
    for (const axis of AXES) {
      min[axis] = Math.min(min[axis], start.positionM[axis], end.positionM[axis]);
      max[axis] = Math.max(max[axis], start.positionM[axis], end.positionM[axis]);
    }
    minFloorYM = Math.min(
      minFloorYM,
      start.positionM[1] - start.depthM,
      end.positionM[1] - end.depthM,
    );
    if (start.interpolationMode === 'linear') return;
    for (const axis of AXES) {
      const [p0, c1, c2, c3] = waterSplineAxisCubic(start, end, axis);
      for (const root of cubicExtremaRoots(c3, c2, c1)) {
        if (root > 0 && root < 1) {
          const val = p0 + ((c3 * root + c2) * root + c1) * root;
          min[axis] = Math.min(min[axis], val);
          max[axis] = Math.max(max[axis], val);
        }
      }
      if (axis === 1) {
        const floorC1 = c1 - (end.depthM - start.depthM);
        for (const root of cubicExtremaRoots(c3, c2, floorC1)) {
          if (root > 0 && root < 1) {
            minFloorYM = Math.min(
              minFloorYM,
              p0 - start.depthM + ((c3 * root + c2) * root + floorC1) * root,
            );
          }
        }
      }
    }
  });
  return { minM: min, maxM: max, minFloorYM };
}

function transformLinear3x3(
  matrix: readonly number[] | undefined,
  dx: number,
  dy: number,
  dz: number,
): Vec3 {
  if (!matrix) return [dx, dy, dz];
  return [
    requireWaterValue(matrix[0]) * dx +
      requireWaterValue(matrix[4]) * dy +
      requireWaterValue(matrix[8]) * dz,
    requireWaterValue(matrix[1]) * dx +
      requireWaterValue(matrix[5]) * dy +
      requireWaterValue(matrix[9]) * dz,
    requireWaterValue(matrix[2]) * dx +
      requireWaterValue(matrix[6]) * dy +
      requireWaterValue(matrix[10]) * dz,
  ];
}

function buildSegmentDistanceTable(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
  matrix?: readonly number[],
): readonly number[] {
  const [, x1, x2, x3] = waterSplineAxisCubic(start, end, 0);
  const [, y1, y2, y3] = waterSplineAxisCubic(start, end, 1);
  const [, z1, z2, z3] = waterSplineAxisCubic(start, end, 2);
  const distances = [0];
  for (let step = 1; step <= 10; step++) {
    const halfParam = step * 0.05;
    let integral = 0;
    for (let g = 0; g < GAUSS_5_ABSCISSAE.length; g++) {
      const u = halfParam * (1 + requireWaterValue(GAUSS_5_ABSCISSAE[g]));
      const dx = (3 * x3 * u + 2 * x2) * u + x1;
      const dy = (3 * y3 * u + 2 * y2) * u + y1;
      const dz = (3 * z3 * u + 2 * z2) * u + z1;
      const [wx, wy, wz] = transformLinear3x3(matrix, dx, dy, dz);
      integral += Math.hypot(wx, wy, wz) * requireWaterValue(GAUSS_5_WEIGHTS[g]);
    }
    distances.push(integral * halfParam);
  }
  return distances;
}

function sampleSingleSplineSegment(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
  toleranceSqM: number,
  matrix?: readonly number[],
): WaterSplinePoint[] {
  const distanceTable = buildSegmentDistanceTable(start, end, matrix);
  const totalLength = requireWaterValue(distanceTable[10]);
  if (totalLength <= 0) return [evaluateWaterSplinePoint(start, end, 0)];
  const evaluateAtDistance = (distanceM: number): WaterSplinePoint => {
    let upper = 1;
    while (upper < 10 && requireWaterValue(distanceTable[upper]) < distanceM) upper++;
    const lowerDist = requireWaterValue(distanceTable[upper - 1]);
    const span = requireWaterValue(distanceTable[upper]) - lowerDist;
    const fraction = span === 0 ? 0 : clamp((distanceM - lowerDist) / span, 0, 1);
    return evaluateWaterSplinePoint(start, end, (upper - 1 + fraction) / 10);
  };
  const samples: WaterSplinePoint[] = [evaluateAtDistance(0)];
  const subdivide = (
    dist0: number,
    dist1: number,
    point0: WaterSplinePoint,
    point1: WaterSplinePoint,
    depth: number,
  ): void => {
    const midDist = (dist0 + dist1) * 0.5;
    const midPoint = evaluateAtDistance(midDist);
    const [cx, cy, cz] = transformLinear3x3(
      matrix,
      point1.positionM[0] - point0.positionM[0],
      point1.positionM[1] - point0.positionM[1],
      point1.positionM[2] - point0.positionM[2],
    );
    const [mx, my, mz] = transformLinear3x3(
      matrix,
      midPoint.positionM[0] - point0.positionM[0],
      midPoint.positionM[1] - point0.positionM[1],
      midPoint.positionM[2] - point0.positionM[2],
    );
    const chordSq = cx * cx + cy * cy + cz * cz;
    const proj = chordSq > 0 ? clamp((mx * cx + my * cy + mz * cz) / chordSq, 0, 1) : 0;
    const errSq = (mx - cx * proj) ** 2 + (my - cy * proj) ** 2 + (mz - cz * proj) ** 2;
    if (depth < 0 || (depth < 24 && errSq > toleranceSqM)) {
      subdivide(dist0, midDist, point0, midPoint, depth + 1);
      subdivide(midDist, dist1, midPoint, point1, depth + 1);
      return;
    }
    const prev = requireWaterValue(samples.at(-1));
    if (!prev.positionM.every((coord, axis) => coord === point1.positionM[axis])) {
      samples.push(point1);
    }
  };
  subdivide(0, totalLength, requireWaterValue(samples[0]), evaluateAtDistance(totalLength), -1);
  return samples;
}

export function sampleSplineSegments(
  body: WaterBodyAsset,
  toleranceM: number,
  matrix?: readonly number[],
): WaterSplinePoint[][] {
  const segments: WaterSplinePoint[][] = [];
  const toleranceSqM = toleranceM * toleranceM;
  forEachWaterSplineSegment(body.spline, (start, end) => {
    segments.push(sampleSingleSplineSegment(start, end, toleranceSqM, matrix));
  });
  return segments;
}

export function flattenSplineSegments(
  segments: readonly (readonly WaterSplinePoint[])[],
  closed: boolean,
): WaterSplinePoint[] {
  const flattened: WaterSplinePoint[] = [];
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const segment = requireWaterValue(segments[segIdx]);
    for (let i = segIdx === 0 ? 0 : 1; i < segment.length; i++) {
      flattened.push(requireWaterValue(segment[i]));
    }
  }
  const last = flattened.at(-1);
  if (
    closed &&
    flattened.length > 1 &&
    last &&
    requireWaterValue(flattened[0]).positionM.every(
      (coord, axis) => Math.abs(coord - requireWaterValue(last.positionM[axis])) <= 1e-10,
    )
  ) {
    flattened.pop();
  }
  return flattened;
}

import type { WaterBodyAsset } from './contracts.js';
import { requireWaterValue } from './required-value.js';

export type WaterSplinePoint = WaterBodyAsset['spline']['points'][number];
export type WaterSplineInterpolationMode = NonNullable<WaterSplinePoint['interpolationMode']>;
type WaterQuat = NonNullable<WaterSplinePoint['rotationQuat']>;

function splineMode(
  point: WaterSplinePoint,
  interpolationVersion?: WaterBodyAsset['spline']['interpolationVersion'],
): WaterSplineInterpolationMode {
  return (
    point.interpolationMode ??
    (interpolationVersion === 'water-spline/2' ? 'curve' : 'curve-custom-tangent')
  );
}

function isCurveMode(mode: WaterSplineInterpolationMode): boolean {
  return mode === 'curve' || mode === 'curve-clamped' || mode === 'curve-custom-tangent';
}

function quaternionLog(value: WaterQuat): WaterQuat {
  const magnitude = Math.hypot(...value);
  if (magnitude < 1e-12) return [0, 0, 0, 0];
  const x = value[0] / magnitude,
    y = value[1] / magnitude,
    z = value[2] / magnitude,
    w = Math.max(-1, Math.min(1, value[3] / magnitude));
  const angle = Math.acos(w),
    vectorLength = Math.hypot(x, y, z);
  if (vectorLength < 1e-12) return [0, 0, 0, 0];
  const scale = angle / vectorLength;
  return [x * scale, y * scale, z * scale, 0];
}

function quaternionExp(value: WaterQuat): WaterQuat {
  const angle = Math.hypot(value[0], value[1], value[2]);
  if (angle < 1e-12) return [0, 0, 0, 1];
  const scale = Math.sin(angle) / angle;
  return [value[0] * scale, value[1] * scale, value[2] * scale, Math.cos(angle)];
}

function quaternionMultiply(a: WaterQuat, b: WaterQuat): WaterQuat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quaternionNormalize(value: WaterQuat): WaterQuat {
  const magnitude = Math.hypot(...value);
  return magnitude > 1e-12
    ? (value.map((component) => component / magnitude) as unknown as WaterQuat)
    : [0, 0, 0, 1];
}

function quaternionSlerpShortest(a: WaterQuat, b: WaterQuat, t: number): WaterQuat {
  const rawCosine = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = rawCosine >= 0 ? 1 : -1;
  const cosine = rawCosine * sign;
  let scaleA = 1 - t,
    scaleB = t * sign;
  if (cosine < 0.9999) {
    const angle = Math.acos(cosine),
      inverseSin = 1 / Math.sin(angle);
    scaleA = Math.sin((1 - t) * angle) * inverseSin;
    scaleB = Math.sin(t * angle) * inverseSin * sign;
  }
  return ([0, 1, 2, 3] as const).map(
    (index) => a[index] * scaleA + b[index] * scaleB,
  ) as unknown as WaterQuat;
}

function quaternionSlerpFullPath(a: WaterQuat, b: WaterQuat, t: number): WaterQuat {
  const cosine = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]));
  const angle = Math.acos(cosine);
  if (Math.abs(angle) < 1e-4) return a;
  const inverseSin = 1 / Math.sin(angle);
  const scaleA = Math.sin((1 - t) * angle) * inverseSin;
  const scaleB = Math.sin(t * angle) * inverseSin;
  return ([0, 1, 2, 3] as const).map(
    (index) => a[index] * scaleA + b[index] * scaleB,
  ) as unknown as WaterQuat;
}

function autoQuaternionTangent(
  previous: WaterQuat,
  current: WaterQuat,
  next: WaterQuat,
): WaterQuat {
  const normSquared = current.reduce((sum, value) => sum + value * value, 0);
  const inverse: WaterQuat = [
    -current[0] / normSquared,
    -current[1] / normSquared,
    -current[2] / normSquared,
    current[3] / normSquared,
  ];
  const first = quaternionLog(quaternionMultiply(inverse, previous));
  const second = quaternionLog(quaternionMultiply(inverse, next));
  const control = quaternionExp([
    -0.5 * (first[0] + second[0]),
    -0.5 * (first[1] + second[1]),
    -0.5 * (first[2] + second[2]),
    0,
  ]);
  return quaternionMultiply(current, control);
}

export function interpolateWaterSplineRotation(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
  t: number,
): WaterQuat | undefined {
  if (!a.rotationQuat || !b.rotationQuat) return undefined;
  const first = quaternionSlerpShortest(a.rotationQuat, b.rotationQuat, t);
  if (a.interpolationMode === 'linear' || !a.leaveRotationQuat || !b.arriveRotationQuat)
    return quaternionNormalize(first);
  const second = quaternionSlerpFullPath(a.leaveRotationQuat, b.arriveRotationQuat, t);
  return quaternionNormalize(quaternionSlerpFullPath(first, second, 2 * t * (1 - t)));
}

function clampedAutoTangent(
  previous: number,
  previousTime: number,
  current: number,
  currentTime: number,
  next: number,
  nextTime: number,
): number {
  const span = Math.max(1e-4, nextTime - previousTime);
  const previousSpan = Math.max(1e-4, currentTime - previousTime);
  const nextSpan = Math.max(1e-4, nextTime - currentTime);
  const before = current - previous;
  const after = next - current;
  if ((before >= 0 && after <= 0) || (before <= 0 && after >= 0)) return 0;
  const overall = next - previous;
  const previousSlope = before / previousSpan;
  const nextSlope = after / nextSpan;
  const overallSlope = overall / span;
  const alpha = before / overall;
  const lower = 0.333;
  const upper = 1 - lower;
  let clamped = overallSlope;
  if (overall > 0) {
    if (alpha < lower)
      clamped = Math.min(
        clamped,
        overallSlope + (previousSlope - overallSlope) * (1 - alpha / lower),
      );
    if (alpha > upper)
      clamped = Math.min(
        clamped,
        overallSlope + (nextSlope - overallSlope) * ((alpha - upper) / lower),
      );
  } else {
    if (alpha < lower)
      clamped = Math.max(
        clamped,
        overallSlope + (previousSlope - overallSlope) * (1 - alpha / lower),
      );
    if (alpha > upper)
      clamped = Math.max(
        clamped,
        overallSlope + (nextSlope - overallSlope) * ((alpha - upper) / lower),
      );
  }
  return clamped;
}

/** Versioned splines default to curve mode; unversioned Packs retain authored Hermite tangents. */
export function resolveWaterSplinePoints(
  spline: WaterBodyAsset['spline'],
): readonly WaterSplinePoint[] {
  const points = spline.points;
  if (points.length < 2) return points;
  const closed = spline.closed;
  const step =
    points.length > 1
      ? requireWaterValue(points[1]).inputKey - requireWaterValue(points[0]).inputKey
      : 1;
  const linearResolved = points.map((point, index) => {
    if (splineMode(point, spline.interpolationVersion) !== 'linear') return point;
    const previous = requireWaterValue(
      points[index > 0 ? index - 1 : closed ? points.length - 1 : index],
    );
    const next = requireWaterValue(
      points[index + 1 < points.length ? index + 1 : closed ? 0 : index],
    );
    const leave = next.positionM.map(
      (value, axis) => value - requireWaterValue(point.positionM[axis]),
    ) as [number, number, number];
    const arrive = isCurveMode(splineMode(previous, spline.interpolationVersion))
      ? leave
      : (point.positionM.map(
          (value, axis) => value - requireWaterValue(previous.positionM[axis]),
        ) as [number, number, number]);
    return { ...point, arriveTangentM: arrive, leaveTangentM: leave };
  });
  const positionResolved = points.map((point, index) => {
    const mode = splineMode(point, spline.interpolationVersion);
    if (mode !== 'curve' && mode !== 'curve-clamped')
      return requireWaterValue(linearResolved[index]);
    const previousIndex = index > 0 ? index - 1 : closed ? points.length - 1 : index;
    const nextIndex = index + 1 < points.length ? index + 1 : closed ? 0 : index;
    const previous = requireWaterValue(points[previousIndex]),
      next = requireWaterValue(points[nextIndex]);
    const previousTime =
      index > 0 ? previous.inputKey : closed ? point.inputKey - step : point.inputKey;
    const nextTime =
      index + 1 < points.length ? next.inputKey : closed ? point.inputKey + step : point.inputKey;
    let arriveTangentM: [number, number, number];
    if (!isCurveMode(splineMode(previous, spline.interpolationVersion))) {
      arriveTangentM = Array.from(
        requireWaterValue(linearResolved[previousIndex]).arriveTangentM,
      ) as [number, number, number];
    } else {
      arriveTangentM = ([0, 1, 2] as const).map((axis) =>
        mode === 'curve-clamped'
          ? clampedAutoTangent(
              previous.positionM[axis],
              previousTime,
              point.positionM[axis],
              point.inputKey,
              next.positionM[axis],
              nextTime,
            )
          : (next.positionM[axis] - previous.positionM[axis]) /
            Math.max(1e-4, nextTime - previousTime),
      ) as [number, number, number];
    }
    return {
      ...point,
      arriveTangentM,
      leaveTangentM: Array.from(arriveTangentM) as [number, number, number],
    };
  });
  if (
    spline.interpolationVersion !== 'water-spline/2' ||
    points.some((point) => !point.rotationQuat)
  )
    return positionResolved;
  return positionResolved.map((point, index) => {
    const mode = splineMode(point, spline.interpolationVersion);
    if (mode === 'linear')
      return point.rotationQuat === undefined
        ? point
        : {
            ...point,
            arriveRotationQuat: point.rotationQuat,
            leaveRotationQuat: point.rotationQuat,
          };
    if (mode === 'curve-custom-tangent') return point;
    const previous = requireWaterValue(
      points[index > 0 ? index - 1 : closed ? points.length - 1 : index],
    );
    const next = requireWaterValue(
      points[index + 1 < points.length ? index + 1 : closed ? 0 : index],
    );
    const previousMode = splineMode(previous, spline.interpolationVersion);
    const tangent = !isCurveMode(previousMode)
      ? (requireWaterValue(
          linearResolved[index > 0 ? index - 1 : closed ? points.length - 1 : index],
        ).leaveRotationQuat ?? requireWaterValue(previous.rotationQuat))
      : autoQuaternionTangent(
          requireWaterValue(previous.rotationQuat),
          requireWaterValue(point.rotationQuat),
          requireWaterValue(next.rotationQuat),
        );
    return { ...point, arriveRotationQuat: tangent, leaveRotationQuat: tangent };
  });
}

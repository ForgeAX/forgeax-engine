import { resolveWaterSplinePoints, type WaterSplinePoint } from './body-spline.js';
import type { Vec3, WaterBodyAsset } from './contracts.js';
import { requireWaterValue } from './required-value.js';

type SplineQuerySegment = Readonly<{
  inputKey: number;
  keyDelta: number;
  linear: boolean;
  vectors: readonly [Vec3, Vec3, Vec3, Vec3];
  distanceDerivative: readonly number[];
}>;

export type WaterQuerySplinePreparation = Readonly<{
  points: readonly WaterSplinePoint[];
  segments: readonly SplineQuerySegment[];
}>;

export function closingWaterSplinePoint(points: readonly WaterSplinePoint[], step: number) {
  return {
    ...requireWaterValue(points[0]),
    inputKey: requireWaterValue(points.at(-1)).inputKey + step,
  };
}

const ZERO: Vec3 = Object.freeze([0, 0, 0]);
const NO_DERIVATIVE: readonly number[] = Object.freeze([]);

function segmentOf(a: WaterSplinePoint, b: WaterSplinePoint, probe?: Vec3): SplineQuerySegment {
  const keyDelta = b.inputKey - a.inputKey;
  const start = a.positionM;
  const origin: Vec3 = probe
    ? [start[0] - probe[0], start[1] - probe[1], start[2] - probe[2]]
    : start;
  const end = b.positionM;
  if (a.interpolationMode === 'linear') {
    const direction: Vec3 = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
    return {
      inputKey: a.inputKey,
      keyDelta,
      linear: true,
      vectors: [origin, direction, ZERO, ZERO],
      distanceDerivative: NO_DERIVATIVE,
    };
  }
  const first: [number, number, number] = [0, 0, 0];
  const second: [number, number, number] = [0, 0, 0];
  const third: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const delta = requireWaterValue(end[axis]) - requireWaterValue(start[axis]);
    const leave = requireWaterValue(a.leaveTangentM[axis]) * keyDelta;
    const arrive = requireWaterValue(b.arriveTangentM[axis]) * keyDelta;
    first[axis] = leave;
    if (probe) {
      // Borrowed queries evaluate relative endpoints directly. Keep the same
      // rounding for coincident closed endpoints and their distinct public keys.
      const p = requireWaterValue(origin[axis]);
      const q = requireWaterValue(end[axis]) - requireWaterValue(probe[axis]);
      second[axis] =
        -3 * p - 2 * requireWaterValue(a.leaveTangentM[axis]) * keyDelta - arrive + 3 * q;
      third[axis] = 2 * p + leave + arrive - 2 * q;
    } else {
      second[axis] = 3 * delta - 2 * requireWaterValue(a.leaveTangentM[axis]) * keyDelta - arrive;
      third[axis] = -2 * delta + leave + arrive;
    }
  }
  const vectors = [origin, first, second, third] as const;
  return {
    inputKey: a.inputKey,
    keyDelta,
    linear: false,
    vectors,
    distanceDerivative: derivativeTerms(vectors, probe ? 0 : 1),
  };
}
/** Terms independent of the query position in dot(curve - point, curve'). */
function derivativeTerms(vectors: SplineQuerySegment['vectors'], firstTerm: 0 | 1): number[] {
  const terms = [0, 0, 0, 0, 0, 0];
  for (let axis = 0; axis < 3; axis++)
    for (let left: number = firstTerm; left < 4; left++)
      for (let right = 1; right < 4; right++) {
        const degree = left + right - 1;
        terms[degree] =
          requireWaterValue(terms[degree]) +
          requireWaterValue(requireWaterValue(vectors[left])[axis]) *
            right *
            requireWaterValue(requireWaterValue(vectors[right])[axis]);
      }
  return terms;
}
function segmentCount(points: readonly WaterSplinePoint[], closed: boolean): number {
  return points.length < 2 ? 0 : closed ? points.length : points.length - 1;
}
function segmentAt(
  points: readonly WaterSplinePoint[],
  index: number,
  probe?: Vec3,
): SplineQuerySegment {
  let next = points[index + 1];
  if (!next) {
    const step = requireWaterValue(points[1]).inputKey - requireWaterValue(points[0]).inputKey || 1;
    next = closingWaterSplinePoint(points, step);
  }
  return segmentOf(requireWaterValue(points[index]), next, probe);
}
/** Admitted bodies retain coefficients; borrowed splines build one live segment at a time. */
export function prepareWaterQuerySpline(
  spline: WaterBodyAsset['spline'],
): WaterQuerySplinePreparation {
  const points = resolveWaterSplinePoints(spline);
  const count = segmentCount(points, spline.closed);
  const segments: SplineQuerySegment[] = [];
  for (let i = 0; i < count; i++) segments.push(segmentAt(points, i));
  return { points, segments };
}

function polynomialValue(coefficients: readonly number[], x: number): number {
  let value = 0;
  for (let index = coefficients.length - 1; index >= 0; index--)
    value = value * x + requireWaterValue(coefficients[index]);
  return value;
}

export function waterSplinePolynomialRoots(coefficients: readonly number[]): number[] {
  let degree = coefficients.length - 1;
  while (degree > 0 && Math.abs(requireWaterValue(coefficients[degree])) < 1e-14) degree--;
  if (degree === 0) return [];
  if (degree === 1) {
    const root = -requireWaterValue(coefficients[0]) / requireWaterValue(coefficients[1]);
    return root > 0 && root < 1 ? [root] : [];
  }
  const derivative = Array.from(
    { length: degree },
    (_, index) => requireWaterValue(coefficients[index + 1]) * (index + 1),
  );
  const cuts = [0, ...waterSplinePolynomialRoots(derivative), 1];
  const roots: number[] = [];
  const addRoot = (root: number) => {
    if (root > 0 && root < 1 && !roots.some((existing) => Math.abs(existing - root) < 1e-9))
      roots.push(root);
  };
  const scale =
    coefficients.slice(0, degree + 1).reduce((sum, value) => sum + Math.abs(value), 0) || 1;
  for (const cut of cuts.slice(1, -1))
    if (Math.abs(polynomialValue(coefficients, cut)) <= scale * 1e-12) addRoot(cut);
  for (let index = 0; index + 1 < cuts.length; index++) {
    let low = requireWaterValue(cuts[index]),
      high = requireWaterValue(cuts[index + 1]);
    let lowValue = polynomialValue(coefficients, low),
      highValue = polynomialValue(coefficients, high);
    if (lowValue === 0 || highValue === 0 || Math.sign(lowValue) === Math.sign(highValue)) continue;
    for (let iteration = 0; iteration < 60; iteration++) {
      const middle = (low + high) * 0.5;
      const middleValue = polynomialValue(coefficients, middle);
      if (middleValue === 0) {
        low = middle;
        high = middle;
        break;
      }
      if (Math.sign(middleValue) === Math.sign(lowValue)) {
        low = middle;
        lowValue = middleValue;
      } else {
        high = middle;
        highValue = middleValue;
      }
    }
    addRoot((low + high) * 0.5);
  }
  return roots.sort((a, b) => a - b);
}

export function nearestPreparedWaterSplineKey(
  preparation: WaterQuerySplinePreparation,
  positionM: Vec3,
): number {
  return nearestKey(
    preparation.points,
    positionM,
    preparation.segments.length,
    preparation.segments,
  );
}
export function nearestLiveWaterSplineKey(
  points: readonly WaterSplinePoint[],
  closed: boolean,
  positionM: Vec3,
): number {
  return nearestKey(points, positionM, segmentCount(points, closed));
}
function cubicCandidates(
  segment: SplineQuerySegment,
  position: Vec3,
  relative: boolean,
): readonly number[] {
  if (relative) return waterSplinePolynomialRoots(segment.distanceDerivative);
  const coefficients = Array.from(segment.distanceDerivative);
  const origin = segment.vectors[0];
  for (let degree = 0; degree < 3; degree++) {
    const vector = requireWaterValue(segment.vectors[degree + 1]);
    const offset =
      (origin[0] - position[0]) * vector[0] +
      (origin[1] - position[1]) * vector[1] +
      (origin[2] - position[2]) * vector[2];
    coefficients[degree] = requireWaterValue(coefficients[degree]) + (degree + 1) * offset;
  }
  return waterSplinePolynomialRoots(coefficients);
}
function zeroTerms(v: Vec3): boolean {
  return v === ZERO || (v[0] === 0 && v[1] === 0 && v[2] === 0);
}
function nearestKey(
  points: readonly WaterSplinePoint[],
  probe: Vec3,
  count: number,
  prepared?: readonly SplineQuerySegment[],
): number {
  let bestKey = points[0]?.inputKey ?? 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  const position = prepared ? probe : ZERO;
  for (let i = 0; i < count; i++) {
    const segment = prepared ? requireWaterValue(prepared[i]) : segmentAt(points, i, probe);
    const [origin, first, second, third] = segment.vectors;
    const x0 = origin[0] - position[0],
      y0 = origin[1] - position[1],
      z0 = origin[2] - position[2];
    const dx = first[0],
      dy = first[1],
      dz = first[2];
    let interior: readonly number[];
    if (segment.linear) {
      const lengthSquared = dx * dx + dy * dy + dz * dz;
      const projected =
        lengthSquared > 0
          ? Math.max(0, Math.min(1, -(x0 * dx + y0 * dy + z0 * dz) / lengthSquared))
          : 0;
      if (zeroTerms(second) && zeroTerms(third)) {
        for (let n = 0; n < 3; n++) {
          const t = n === 0 ? 0 : n === 1 ? 1 : projected;
          const x = x0 + dx * t,
            y = y0 + dy * t,
            z = z0 + dz * t;
          const distance = x * x + y * y + z * z;
          if (distance < bestDistance) {
            bestDistance = distance;
            bestKey = segment.inputKey + segment.keyDelta * t;
          }
        }
        continue;
      }
      // Borrowed preparations can mark a segment linear while supplying cubic terms.
      interior = [projected];
    } else interior = cubicCandidates(segment, position, prepared === undefined);
    for (let n = 0; n < 2 + interior.length; n++) {
      const t = n < 2 ? n : requireWaterValue(interior[n - 2]);
      const t2 = t ** 2,
        t3 = t ** 3;
      const x = x0 + dx * t + second[0] * t2 + third[0] * t3;
      const y = y0 + dy * t + second[1] * t2 + third[1] * t3;
      const z = z0 + dz * t + second[2] * t2 + third[2] * t3;
      const distance = x * x + y * y + z * z;
      if (distance < bestDistance) {
        bestDistance = distance;
        bestKey = segment.inputKey + segment.keyDelta * t;
      }
    }
  }
  return bestKey;
}

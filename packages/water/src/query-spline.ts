// UE 5.8 FSplineKeyCacheGrid 3.0 m 3D spatial voxel cache with local guarded 1D Newton-Raphson
// refinement and Bernstein AABB-pruned exact polynomial fallback.

import {
  closingWaterSplinePoint,
  resolveWaterSplinePoints,
  type WaterSplinePoint,
  waterSplineAxisCubic,
} from './body-spline.js';
import type { Vec3, WaterBodyAsset } from './contracts.js';
import { requireWaterValue } from './contracts.js';

export { closingWaterSplinePoint };

// Contiguous per-segment Float64Array layout (20 f64s per segment):
// [0]: inputKey, [1]: keyDelta, [2..4]: p0, [5..7]: c1, [8..10]: c2, [11..13]: c3,
// [14..16]: aabbMin (Bernstein hull), [17..19]: aabbMax (Bernstein hull).
export const WATER_SPLINE_SEGMENT_STRIDE = 20;
export const WATER_SPLINE_VOXEL_CELL_SIZE_M = 3.0;
const VOXEL_CACHE_SLOTS = 256;
const EMPTY_VOXEL_COORD = 0x7fffffff;
const MAX_SAFE_VOXEL_COORD = 0x3fffffff;
const MAX_POLYNOMIAL_DEGREE = 6;

const POLYNOMIAL_SCRATCH = Array.from(
  { length: MAX_POLYNOMIAL_DEGREE + 1 },
  () => new Float64Array(MAX_POLYNOMIAL_DEGREE + 1),
);
const ROOT_SCRATCH = Array.from(
  { length: MAX_POLYNOMIAL_DEGREE + 1 },
  () => new Float64Array(MAX_POLYNOMIAL_DEGREE + 3),
);
const SEGMENT_EVAL_RESULT = new Float64Array(2);

export type WaterQuerySplinePreparation = Readonly<{
  closed: boolean;
  originM: Vec3;
  points: readonly WaterSplinePoint[];
  segmentCount: number;
  segmentData: Float64Array;
  cellCoords: Int32Array;
  cellSeg: Int32Array;
  cellT: Float32Array;
  cellSafeDist: Float32Array;
}>;

const clampUnit = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

export function prepareWaterQuerySpline(
  spline: WaterBodyAsset['spline'],
): WaterQuerySplinePreparation {
  const points = resolveWaterSplinePoints(spline);
  const { closed } = spline;
  const segmentCount = points.length >= 2 ? (closed ? points.length : points.length - 1) : 0;
  const segmentData = new Float64Array(segmentCount * WATER_SPLINE_SEGMENT_STRIDE);
  const closingStep =
    points.length >= 2
      ? requireWaterValue(points[1]).inputKey - requireWaterValue(points[0]).inputKey || 1
      : 1;

  for (let segIndex = 0; segIndex < segmentCount; segIndex++) {
    const start = requireWaterValue(points[segIndex]);
    const end = points[segIndex + 1] ?? closingWaterSplinePoint(points, closingStep);
    const offset = segIndex * WATER_SPLINE_SEGMENT_STRIDE;
    segmentData[offset] = start.inputKey;
    segmentData[offset + 1] = end.inputKey - start.inputKey;
    for (const axis of [0, 1, 2] as const) {
      const [p0, c1, c2, c3] = waterSplineAxisCubic(start, end, axis);
      const b1 = p0 + c1 / 3;
      const b2 = p0 + (2 * c1 + c2) / 3;
      const b3 = p0 + c1 + c2 + c3;
      segmentData[offset + 2 + axis] = p0;
      segmentData[offset + 5 + axis] = c1;
      segmentData[offset + 8 + axis] = c2;
      segmentData[offset + 11 + axis] = c3;
      segmentData[offset + 14 + axis] = Math.min(p0, b1, b2, b3);
      segmentData[offset + 17 + axis] = Math.max(p0, b1, b2, b3);
    }
  }

  return {
    closed,
    originM: points[0]?.positionM ?? [0, 0, 0],
    points,
    segmentCount,
    segmentData,
    cellCoords: new Int32Array(VOXEL_CACHE_SLOTS * 3).fill(EMPTY_VOXEL_COORD),
    cellSeg: new Int32Array(VOXEL_CACHE_SLOTS),
    cellT: new Float32Array(VOXEL_CACHE_SLOTS),
    cellSafeDist: new Float32Array(VOXEL_CACHE_SLOTS),
  };
}

function evaluatePolynomialHorner(coefficients: Float64Array, degree: number, x: number): number {
  let acc = 0;
  for (let i = degree; i >= 0; i--) {
    acc = acc * x + (coefficients[i] as number);
  }
  return acc;
}

function appendUniqueUnitRoot(output: Float64Array, count: number, candidate: number): number {
  if (candidate <= 0 || candidate >= 1) return count;
  for (let i = 0; i < count; i++) {
    if (Math.abs((output[i] as number) - candidate) < 1e-9) return count;
  }
  output[count] = candidate;
  return count + 1;
}

function bisectPolynomialRoot(
  polynomial: Float64Array,
  degree: number,
  tolerance: number,
  initialLow: number,
  initialHigh: number,
  initialLowValue: number,
): number {
  let low = initialLow;
  let high = initialHigh;
  let lowValue = initialLowValue;
  for (let iter = 0; iter < 52 && high - low > 1e-13; iter++) {
    const mid = 0.5 * (low + high);
    const midValue = evaluatePolynomialHorner(polynomial, degree, mid);
    if (Math.abs(midValue) <= tolerance) return mid;
    if (lowValue < 0 === midValue < 0) {
      low = mid;
      lowValue = midValue;
    } else {
      high = mid;
    }
  }
  return 0.5 * (low + high);
}

function solveRootsInto(level: number, degreeInput: number): number {
  const polynomial = requireWaterValue(POLYNOMIAL_SCRATCH[level]);
  const output = requireWaterValue(ROOT_SCRATCH[level]);
  let degree = degreeInput;
  while (degree > 0 && Math.abs(polynomial[degree] as number) < 1e-14) degree--;
  if (degree <= 0) return 0;
  if (degree === 1) {
    return appendUniqueUnitRoot(output, 0, -(polynomial[0] as number) / (polynomial[1] as number));
  }

  const derivative = requireWaterValue(POLYNOMIAL_SCRATCH[level + 1]);
  let scale = Math.abs(polynomial[0] as number);
  for (let i = 1; i <= degree; i++) {
    const coeff = polynomial[i] as number;
    derivative[i - 1] = coeff * i;
    scale += Math.abs(coeff);
  }
  const tolerance = (scale || 1) * 1e-14;
  const subCount = solveRootsInto(level + 1, degree - 1);
  const subRoots = requireWaterValue(ROOT_SCRATCH[level + 1]);

  let count = 0;
  for (let i = 0; i <= subCount; i++) {
    const low = i === 0 ? 0 : (subRoots[i - 1] as number);
    const high = i === subCount ? 1 : (subRoots[i] as number);
    const lowVal = evaluatePolynomialHorner(polynomial, degree, low);
    const highVal = evaluatePolynomialHorner(polynomial, degree, high);
    if (i > 0 && Math.abs(lowVal) <= tolerance * 100) {
      count = appendUniqueUnitRoot(output, count, low);
    }
    if (lowVal !== 0 && highVal !== 0 && lowVal > 0 !== highVal > 0) {
      count = appendUniqueUnitRoot(
        output,
        count,
        bisectPolynomialRoot(polynomial, degree, tolerance, low, high, lowVal),
      );
    }
  }
  output.subarray(0, count).sort();
  return count;
}

function segmentAabbDistanceSq(
  segmentData: Float64Array,
  baseOffset: number,
  px: number,
  py: number,
  pz: number,
): number {
  const ex = Math.max(
    0,
    (segmentData[baseOffset + 14] as number) - px,
    px - (segmentData[baseOffset + 17] as number),
  );
  const ey = Math.max(
    0,
    (segmentData[baseOffset + 15] as number) - py,
    py - (segmentData[baseOffset + 18] as number),
  );
  const ez = Math.max(
    0,
    (segmentData[baseOffset + 16] as number) - pz,
    pz - (segmentData[baseOffset + 19] as number),
  );
  return ex * ex + ey * ey + ez * ez;
}

function segmentPointDistanceSq(
  segmentData: Float64Array,
  baseOffset: number,
  probe: Vec3,
  t: number,
): number {
  let distSq = 0;
  for (let axis = 0; axis < 3; axis++) {
    const c0 = (segmentData[baseOffset + 2 + axis] as number) - (probe[axis] as number);
    const c1 = segmentData[baseOffset + 5 + axis] as number;
    const c2 = segmentData[baseOffset + 8 + axis] as number;
    const c3 = segmentData[baseOffset + 11 + axis] as number;
    const delta = ((c3 * t + c2) * t + c1) * t + c0;
    distSq += delta * delta;
  }
  return distSq;
}

function refineNewtonOnPolynomial(
  segmentData: Float64Array,
  baseOffset: number,
  probe: Vec3,
  polynomial: Float64Array,
  c1LengthSq: number,
  initialT: number,
): number {
  let t = initialT;
  for (let step = 0; step < 5; step++) {
    let fVal = polynomial[5] as number;
    let dfVal = 0;
    for (let k = 4; k >= 0; k--) {
      dfVal = dfVal * t + fVal;
      fVal = fVal * t + (polynomial[k] as number);
    }
    if (dfVal <= 1e-12 * Math.max(1, c1LengthSq)) return -1;
    const newtonStep = fVal / dfVal;
    const candidateT = clampUnit(t - newtonStep);
    const curDistSq = segmentPointDistanceSq(segmentData, baseOffset, probe, t);
    const nextDistSq = segmentPointDistanceSq(segmentData, baseOffset, probe, candidateT);
    t = nextDistSq <= curDistSq ? candidateT : clampUnit(t - 0.5 * newtonStep);
    if (
      Math.abs(newtonStep) <= 1e-10 ||
      (t === 0 && candidateT === 0 && fVal >= 0) ||
      (t === 1 && candidateT === 1 && fVal <= 0)
    ) {
      return t;
    }
  }
  return -1;
}

function evaluateSegmentNearest(
  segmentData: Float64Array,
  baseOffset: number,
  probe: Vec3,
  seedT: number,
): void {
  const polynomial = requireWaterValue(POLYNOMIAL_SCRATCH[0]);
  polynomial.fill(0, 0, 6);
  let v0Sq = 0;
  let v2Sq = 0;
  let v0DotV1 = 0;
  let v1DotV2 = 0;
  let v0DotV2 = 0;
  let curvatureBoundSq = 0;
  let chordLengthSq = 0;
  let originDotChord = 0;

  for (let axis = 0; axis < 3; axis++) {
    const c0 = (segmentData[baseOffset + 2 + axis] as number) - (probe[axis] as number);
    const c1 = segmentData[baseOffset + 5 + axis] as number;
    const c2 = segmentData[baseOffset + 8 + axis] as number;
    const c3 = segmentData[baseOffset + 11 + axis] as number;
    const chord = c1 + c2 + c3;
    const v1 = c1 + c2;
    const v2 = c1 + 2 * c2 + 3 * c3;
    v0Sq += c1 * c1;
    v2Sq += v2 * v2;
    v0DotV1 += c1 * v1;
    v1DotV2 += v1 * v2;
    v0DotV2 += c1 * v2;
    curvatureBoundSq += c2 * c2 + 9 * c3 * c3;
    chordLengthSq += chord * chord;
    originDotChord += c0 * chord;
    polynomial[0] = (polynomial[0] as number) + c0 * c1;
    polynomial[1] = (polynomial[1] as number) + 2 * c0 * c2 + c1 * c1;
    polynomial[2] = (polynomial[2] as number) + 3 * c0 * c3 + 3 * c1 * c2;
    polynomial[3] = (polynomial[3] as number) + 4 * c1 * c3 + 2 * c2 * c2;
    polynomial[4] = (polynomial[4] as number) + 5 * c2 * c3;
    polynomial[5] = (polynomial[5] as number) + 3 * c3 * c3;
  }

  let bestDistSq = segmentPointDistanceSq(segmentData, baseOffset, probe, 0);
  let bestT = 0;
  const consider = (candidateT: number) => {
    const candidateDistSq = segmentPointDistanceSq(segmentData, baseOffset, probe, candidateT);
    if (candidateDistSq < bestDistSq) {
      bestDistSq = candidateDistSq;
      bestT = candidateT;
    }
  };
  consider(1);

  const minSpeedSq = Math.max(0, Math.min(v0Sq, v2Sq, v0DotV1, v1DotV2, v0DotV2));
  if (seedT >= -1 && minSpeedSq > 0) {
    const guess =
      seedT >= 0 ? seedT : chordLengthSq > 0 ? clampUnit(-originDotChord / chordLengthSq) : 0.5;
    const refinedT = refineNewtonOnPolynomial(
      segmentData,
      baseOffset,
      probe,
      polynomial,
      minSpeedSq,
      guess,
    );
    if (refinedT >= 0) {
      consider(refinedT);
      if (8 * curvatureBoundSq * bestDistSq < 0.2 * minSpeedSq * minSpeedSq) {
        SEGMENT_EVAL_RESULT[0] = bestDistSq;
        SEGMENT_EVAL_RESULT[1] = bestT;
        return;
      }
    }
  }

  const rootCount = solveRootsInto(0, 5);
  const roots = requireWaterValue(ROOT_SCRATCH[0]);
  for (let i = 0; i < rootCount; i++) consider(roots[i] as number);
  SEGMENT_EVAL_RESULT[0] = bestDistSq;
  SEGMENT_EVAL_RESULT[1] = bestT;
}

function solveExactAcrossAllSegments(
  preparation: WaterQuerySplinePreparation,
  probe: Vec3,
  populateCacheSlot = -1,
): number {
  const { segmentCount, segmentData, closed } = preparation;
  const [px, py, pz] = probe;
  let bestDistSq = Infinity;
  let bestSegment = 0;
  let bestT = 0;

  for (let segIndex = 0; segIndex < segmentCount; segIndex++) {
    const baseOffset = segIndex * WATER_SPLINE_SEGMENT_STRIDE;
    if (segmentAabbDistanceSq(segmentData, baseOffset, px, py, pz) > bestDistSq) continue;
    evaluateSegmentNearest(segmentData, baseOffset, probe, -2);
    const segDistSq = SEGMENT_EVAL_RESULT[0] as number;
    if (segDistSq < bestDistSq) {
      bestDistSq = segDistSq;
      bestT = SEGMENT_EVAL_RESULT[1] as number;
      bestSegment = segIndex;
    }
  }

  if (populateCacheSlot >= 0) {
    let minExteriorAabbDistSq = Infinity;
    for (let segIndex = 0; segIndex < segmentCount; segIndex++) {
      const delta = Math.abs(segIndex - bestSegment);
      if (delta > 1 && (!closed || delta < segmentCount - 1)) {
        minExteriorAabbDistSq = Math.min(
          minExteriorAabbDistSq,
          segmentAabbDistanceSq(segmentData, segIndex * WATER_SPLINE_SEGMENT_STRIDE, px, py, pz),
        );
      }
    }
    preparation.cellSeg[populateCacheSlot] = bestSegment;
    preparation.cellT[populateCacheSlot] = bestT;
    preparation.cellSafeDist[populateCacheSlot] = Math.sqrt(minExteriorAabbDistSq);
  }

  const bestOffset = bestSegment * WATER_SPLINE_SEGMENT_STRIDE;
  return (segmentData[bestOffset] as number) + bestT * (segmentData[bestOffset + 1] as number);
}

function evaluateVoxelNeighborhood(
  preparation: WaterQuerySplinePreparation,
  localProbe: Vec3,
  seedSegment: number,
  seedT: number,
): void {
  const { segmentCount, segmentData, closed } = preparation;
  let bestDistSq = Infinity;
  let bestSegment = segmentCount;
  let bestKey = preparation.points[0]?.inputKey ?? 0;

  for (let offset = -1; offset <= 1; offset++) {
    const rawIndex = seedSegment + offset;
    const segIndex = closed ? (rawIndex + segmentCount) % segmentCount : rawIndex;
    if (segIndex < 0 || segIndex >= segmentCount) continue;
    const baseOffset = segIndex * WATER_SPLINE_SEGMENT_STRIDE;
    evaluateSegmentNearest(
      segmentData,
      baseOffset,
      localProbe,
      segIndex === seedSegment ? seedT : -1,
    );
    const segDistSq = SEGMENT_EVAL_RESULT[0] as number;
    if (segDistSq < bestDistSq || (segDistSq === bestDistSq && segIndex < bestSegment)) {
      bestDistSq = segDistSq;
      bestSegment = segIndex;
      bestKey =
        (segmentData[baseOffset] as number) +
        (SEGMENT_EVAL_RESULT[1] as number) * (segmentData[baseOffset + 1] as number);
    }
  }
  SEGMENT_EVAL_RESULT[0] = bestDistSq;
  SEGMENT_EVAL_RESULT[1] = bestKey;
}

export function nearestPreparedWaterSplineKey(
  preparation: WaterQuerySplinePreparation,
  localProbe: Vec3,
): number {
  const { segmentCount, originM } = preparation;
  if (segmentCount === 0) return preparation.points[0]?.inputKey ?? 0;

  const cellX = Math.floor((localProbe[0] - originM[0]) / WATER_SPLINE_VOXEL_CELL_SIZE_M);
  const cellY = Math.floor((localProbe[1] - originM[1]) / WATER_SPLINE_VOXEL_CELL_SIZE_M);
  const cellZ = Math.floor((localProbe[2] - originM[2]) / WATER_SPLINE_VOXEL_CELL_SIZE_M);
  if (
    !Number.isFinite(cellX + cellY + cellZ) ||
    Math.max(Math.abs(cellX), Math.abs(cellY), Math.abs(cellZ)) >= MAX_SAFE_VOXEL_COORD
  ) {
    return solveExactAcrossAllSegments(preparation, localProbe);
  }

  const hash = Math.imul(cellX, 73856093) ^ Math.imul(cellY, 19349663) ^ Math.imul(cellZ, 83492791);
  const slot = (hash >>> 0) & (VOXEL_CACHE_SLOTS - 1);
  const coordOffset = slot * 3;
  const centerX = originM[0] + (cellX + 0.5) * WATER_SPLINE_VOXEL_CELL_SIZE_M;
  const centerY = originM[1] + (cellY + 0.5) * WATER_SPLINE_VOXEL_CELL_SIZE_M;
  const centerZ = originM[2] + (cellZ + 0.5) * WATER_SPLINE_VOXEL_CELL_SIZE_M;

  if (
    preparation.cellCoords[coordOffset] !== cellX ||
    preparation.cellCoords[coordOffset + 1] !== cellY ||
    preparation.cellCoords[coordOffset + 2] !== cellZ
  ) {
    solveExactAcrossAllSegments(preparation, [centerX, centerY, centerZ], slot);
    preparation.cellCoords[coordOffset] = cellX;
    preparation.cellCoords[coordOffset + 1] = cellY;
    preparation.cellCoords[coordOffset + 2] = cellZ;
  }

  evaluateVoxelNeighborhood(
    preparation,
    localProbe,
    preparation.cellSeg[slot] as number,
    preparation.cellT[slot] as number,
  );
  const bestDistSq = SEGMENT_EVAL_RESULT[0] as number;
  const bestKey = SEGMENT_EVAL_RESULT[1] as number;
  const probeToCenterM = Math.hypot(
    localProbe[0] - centerX,
    localProbe[1] - centerY,
    localProbe[2] - centerZ,
  );
  return Math.sqrt(bestDistSq) + probeToCenterM >= (preparation.cellSafeDist[slot] as number) - 1e-9
    ? solveExactAcrossAllSegments(preparation, localProbe)
    : bestKey;
}

export function nearestLiveWaterSplineKey(
  points: readonly WaterSplinePoint[],
  closed: boolean,
  localProbe: Vec3,
): number {
  return solveExactAcrossAllSegments(prepareWaterQuerySpline({ points, closed }), localProbe);
}

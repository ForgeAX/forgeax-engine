import { requireWaterValue } from './required-value.js';

export function waterInfoZoneTransformSupported(matrix: readonly number[]): boolean {
  const epsilon = 1e-5;
  return (
    Array.isArray(matrix) &&
    matrix.length === 16 &&
    Array.from(matrix).every(Number.isFinite) &&
    Math.abs(requireWaterValue(matrix[1])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[2])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[4])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[6])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[8])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[9])) <= epsilon
  );
}
export function waterMeshZoneTransformSupported(matrix: readonly number[]): boolean {
  if (!waterInfoZoneTransformSupported(matrix)) return false;
  const scaleX = Math.hypot(
    requireWaterValue(matrix[0]),
    requireWaterValue(matrix[1]),
    requireWaterValue(matrix[2]),
  );
  const scaleZ = Math.hypot(
    requireWaterValue(matrix[8]),
    requireWaterValue(matrix[9]),
    requireWaterValue(matrix[10]),
  );
  return (
    scaleX > 1e-6 &&
    scaleZ > 1e-6 &&
    Math.abs(scaleX - scaleZ) <= Math.max(1, scaleX, scaleZ) * 1e-5
  );
}
export function waterMeshBodyTransformSupported(matrix: readonly number[]): boolean {
  const verticalScale = matrix[5] ?? 0;
  const epsilon = Math.max(1, verticalScale) * 1e-5;
  return (
    matrix.length === 16 &&
    matrix.every(Number.isFinite) &&
    verticalScale > 1e-6 &&
    Math.abs(requireWaterValue(matrix[1])) <= epsilon &&
    Math.abs(requireWaterValue(matrix[9])) <= epsilon
  );
}
export function pointBoundsXZ(
  points: readonly (readonly number[])[],
  zAxis: 1 | 2,
): [minX: number, minZ: number, maxX: number, maxZ: number] {
  let minX = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxZ = -Infinity;
  for (const point of points) {
    const x = requireWaterValue(point[0]),
      z = requireWaterValue(point[zAxis]);
    minX = Math.min(minX, x);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
  }
  return [minX, minZ, maxX, maxZ];
}

export function transformPoint(
  matrix: readonly number[],
  point: readonly [number, number, number],
): [number, number, number] {
  return [
    requireWaterValue(matrix[0]) * point[0] +
      requireWaterValue(matrix[4]) * point[1] +
      requireWaterValue(matrix[8]) * point[2] +
      requireWaterValue(matrix[12]),
    requireWaterValue(matrix[1]) * point[0] +
      requireWaterValue(matrix[5]) * point[1] +
      requireWaterValue(matrix[9]) * point[2] +
      requireWaterValue(matrix[13]),
    requireWaterValue(matrix[2]) * point[0] +
      requireWaterValue(matrix[6]) * point[1] +
      requireWaterValue(matrix[10]) * point[2] +
      requireWaterValue(matrix[14]),
  ];
}

/** Cramer's rule for an affine body transform, retaining the water singularity threshold. */
export function inverseTransformPoint(
  matrix: readonly number[],
  point: readonly number[],
): readonly [number, number, number] | undefined {
  const a = requireWaterValue(matrix[0]),
    d = requireWaterValue(matrix[1]),
    g = requireWaterValue(matrix[2]);
  const b = requireWaterValue(matrix[4]),
    e = requireWaterValue(matrix[5]),
    h = requireWaterValue(matrix[6]);
  const c = requireWaterValue(matrix[8]),
    f = requireWaterValue(matrix[9]),
    i = requireWaterValue(matrix[10]);
  const cofactorX = e * i - h * f,
    cofactorY = h * c - b * i,
    cofactorZ = b * f - e * c;
  const determinant = a * cofactorX + d * cofactorY + g * cofactorZ;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return undefined;
  const x = requireWaterValue(point[0]) - requireWaterValue(matrix[12]);
  const y = requireWaterValue(point[1]) - requireWaterValue(matrix[13]);
  const z = requireWaterValue(point[2]) - requireWaterValue(matrix[14]);
  return [
    (x * cofactorX + y * cofactorY + z * cofactorZ) / determinant,
    (x * (f * g - i * d) + y * (i * a - c * g) + z * (c * d - f * a)) / determinant,
    (x * (d * h - g * e) + y * (g * b - a * h) + z * (a * e - d * b)) / determinant,
  ];
}

export type Vec3Tuple = readonly [number, number, number];

export const vecAdd = (a: Vec3Tuple, b: Vec3Tuple): [number, number, number] => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];
export const vecSub = (a: Vec3Tuple, b: Vec3Tuple): [number, number, number] => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
export const vecScale = (v: Vec3Tuple, s: number): [number, number, number] => [
  v[0] * s,
  v[1] * s,
  v[2] * s,
];
export const vecDot = (a: Vec3Tuple, b: Vec3Tuple): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vecCross = (a: Vec3Tuple, b: Vec3Tuple): [number, number, number] => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const vecNormalize = (v: Vec3Tuple, eps = 1e-12): [number, number, number] => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > eps ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
};
export const rectRingXZ = (
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): readonly (readonly [number, number])[] => [
  [minX, minZ],
  [maxX, minZ],
  [maxX, maxZ],
  [minX, maxZ],
];

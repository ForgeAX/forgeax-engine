import { requireWaterValue } from './contracts.js';

export function waterInfoZoneTransformSupported(matrix: readonly number[]): boolean {
  const epsilon = 1e-5;
  if (
    !Array.isArray(matrix) ||
    matrix.length !== 16 ||
    !Array.from(matrix).every(Number.isFinite)
  ) {
    return false;
  }
  const m0 = requireWaterValue(matrix[0]);
  const m1 = requireWaterValue(matrix[1]);
  const m2 = requireWaterValue(matrix[2]);
  const m4 = requireWaterValue(matrix[4]);
  const m5 = requireWaterValue(matrix[5]);
  const m6 = requireWaterValue(matrix[6]);
  const m8 = requireWaterValue(matrix[8]);
  const m9 = requireWaterValue(matrix[9]);
  const m10 = requireWaterValue(matrix[10]);
  const scaleX = Math.hypot(m0, m2);
  const scaleZ = Math.hypot(m8, m10);
  if (scaleX <= 1e-6 || scaleZ <= 1e-6 || m5 <= 1e-6) {
    return false;
  }
  return (
    Math.abs(m1) <= epsilon &&
    Math.abs(m4) <= epsilon &&
    Math.abs(m6) <= epsilon &&
    Math.abs(m9) <= epsilon &&
    Math.abs(m0 * m8 + m2 * m10) <= epsilon * Math.max(1, scaleX * scaleZ)
  );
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

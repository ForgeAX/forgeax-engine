import type { Vec2, Vec3 } from './contracts.js';
import { transformPoint } from './mesh-transforms.js';

export const IDENTITY_MATRIX_M: readonly number[] = Object.freeze([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);

export function clampScalar(value: number, minVal: number, maxVal: number): number {
  return value < minVal ? minVal : value > maxVal ? maxVal : value;
}

export function freezeVec2(coordX: number, coordZ: number): Vec2 {
  return Object.freeze([Object.is(coordX, -0) ? 0 : coordX, Object.is(coordZ, -0) ? 0 : coordZ]);
}

export function freezeVec3(coordX: number, coordY: number, coordZ: number): Vec3 {
  return Object.freeze([
    Object.is(coordX, -0) ? 0 : coordX,
    Object.is(coordY, -0) ? 0 : coordY,
    Object.is(coordZ, -0) ? 0 : coordZ,
  ]);
}

export type ReadonlyVec3Like = readonly [number, number, number];

export function vec3Add(left: ReadonlyVec3Like, right: ReadonlyVec3Like): Vec3 {
  return freezeVec3(left[0] + right[0], left[1] + right[1], left[2] + right[2]);
}

export function vec3Sub(left: ReadonlyVec3Like, right: ReadonlyVec3Like): Vec3 {
  return freezeVec3(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
}

export function vec3Scale(vec: ReadonlyVec3Like, scalar: number): Vec3 {
  return freezeVec3(vec[0] * scalar, vec[1] * scalar, vec[2] * scalar);
}

export function vec3Dot(left: ReadonlyVec3Like, right: ReadonlyVec3Like): number {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

export function vec3Cross(left: ReadonlyVec3Like, right: ReadonlyVec3Like): Vec3 {
  return freezeVec3(
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  );
}

export function vec3LengthSq(vec: ReadonlyVec3Like): number {
  return vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2];
}

export function vec3Lerp(start: ReadonlyVec3Like, end: ReadonlyVec3Like, alpha: number): Vec3 {
  return freezeVec3(
    start[0] + (end[0] - start[0]) * alpha,
    start[1] + (end[1] - start[1]) * alpha,
    start[2] + (end[2] - start[2]) * alpha,
  );
}

export interface WorldBoxAabb3D {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

/** Projects a local 3D box across all 8 corners into a world-space AABB. */
export function projectWorldBox8Corners(
  matrix: readonly number[],
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): WorldBoxAabb3D | undefined {
  if (matrix.length !== 16 || !matrix.every(Number.isFinite)) return undefined;
  let loX = Number.POSITIVE_INFINITY;
  let loY = Number.POSITIVE_INFINITY;
  let loZ = Number.POSITIVE_INFINITY;
  let hiX = Number.NEGATIVE_INFINITY;
  let hiY = Number.NEGATIVE_INFINITY;
  let hiZ = Number.NEGATIVE_INFINITY;
  for (let corner = 0; corner < 8; corner++) {
    const pt = transformPoint(matrix, [
      corner & 1 ? maxX : minX,
      corner & 2 ? maxY : minY,
      corner & 4 ? maxZ : minZ,
    ]);
    if (!Number.isFinite(pt[0] + pt[1] + pt[2])) return undefined;
    loX = Math.min(loX, pt[0]);
    loY = Math.min(loY, pt[1]);
    loZ = Math.min(loZ, pt[2]);
    hiX = Math.max(hiX, pt[0]);
    hiY = Math.max(hiY, pt[1]);
    hiZ = Math.max(hiZ, pt[2]);
  }
  return { minX: loX, minY: loY, minZ: loZ, maxX: hiX, maxY: hiY, maxZ: hiZ };
}

// Conservative IEEE-754 f32 bounding sphere construction for cluster visibility
// bounds (enclosing decoded vertices) and monotonic group LOD spheres (enclosing
// child LOD spheres).

import type { BoundingSphere } from './types.js';

const F32_RELATIVE_PAD = 1 + 2e-5;
const F32_ABSOLUTE_PAD = 1e-6;

function inflateRadiusF32(rawRadius: number): number {
  if (rawRadius <= 0) return 0;
  return Math.fround(rawRadius * F32_RELATIVE_PAD + F32_ABSOLUTE_PAD);
}

function findExtremalPair(positions: ArrayLike<number>, ids: readonly number[]): [number, number] {
  const first = ids[0] as number;
  let minX = first;
  let maxX = first;
  let minY = first;
  let maxY = first;
  let minZ = first;
  let maxZ = first;

  for (const id of ids) {
    const x = positions[id * 3] as number;
    const y = positions[id * 3 + 1] as number;
    const z = positions[id * 3 + 2] as number;
    if (x < (positions[minX * 3] as number)) minX = id;
    if (x > (positions[maxX * 3] as number)) maxX = id;
    if (y < (positions[minY * 3 + 1] as number)) minY = id;
    if (y > (positions[maxY * 3 + 1] as number)) maxY = id;
    if (z < (positions[minZ * 3 + 2] as number)) minZ = id;
    if (z > (positions[maxZ * 3 + 2] as number)) maxZ = id;
  }

  const pairs: [number, number][] = [
    [minX, maxX],
    [minY, maxY],
    [minZ, maxZ],
  ];
  let bestPair: [number, number] = [minX, maxX];
  let bestDistSq = -1;
  for (const [a, b] of pairs) {
    const dx = (positions[b * 3] as number) - (positions[a * 3] as number);
    const dy = (positions[b * 3 + 1] as number) - (positions[a * 3 + 1] as number);
    const dz = (positions[b * 3 + 2] as number) - (positions[a * 3 + 2] as number);
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > bestDistSq) {
      bestDistSq = d2;
      bestPair = [a, b];
    }
  }
  return bestPair;
}

/**
 * Computes a tight deterministic bounding sphere whose `f32`-rounded center and radius
 * conservatively enclose every referenced vertex in `positions`.
 */
export function computeVertexBoundingSphere(
  positions: ArrayLike<number>,
  vertexIds: Iterable<number>,
): BoundingSphere {
  const ids = [...vertexIds];
  if (ids.length === 0) return [0, 0, 0, 0];

  const [a, b] = findExtremalPair(positions, ids);
  let cx = 0.5 * ((positions[a * 3] as number) + (positions[b * 3] as number));
  let cy = 0.5 * ((positions[a * 3 + 1] as number) + (positions[b * 3 + 1] as number));
  let cz = 0.5 * ((positions[a * 3 + 2] as number) + (positions[b * 3 + 2] as number));
  let radius = Math.hypot(
    (positions[b * 3] as number) - cx,
    (positions[b * 3 + 1] as number) - cy,
    (positions[b * 3 + 2] as number) - cz,
  );

  for (const id of ids) {
    const px = positions[id * 3] as number;
    const py = positions[id * 3 + 1] as number;
    const pz = positions[id * 3 + 2] as number;
    const dist = Math.hypot(px - cx, py - cy, pz - cz);
    if (dist > radius) {
      const nextRadius = 0.5 * (radius + dist);
      const shift = (dist - nextRadius) / dist;
      cx += (px - cx) * shift;
      cy += (py - cy) * shift;
      cz += (pz - cz) * shift;
      radius = nextRadius;
    }
  }

  const fx = Math.fround(cx);
  const fy = Math.fround(cy);
  const fz = Math.fround(cz);
  let maxDistF32 = 0;
  for (const id of ids) {
    const dx = Math.fround(positions[id * 3] as number) - fx;
    const dy = Math.fround(positions[id * 3 + 1] as number) - fy;
    const dz = Math.fround(positions[id * 3 + 2] as number) - fz;
    const d = Math.hypot(dx, dy, dz);
    if (d > maxDistF32) maxDistF32 = d;
  }
  return [fx, fy, fz, inflateRadiusF32(maxDistF32)];
}

function mergeTwoSpheres(a: BoundingSphere, b: BoundingSphere): BoundingSphere {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist + b[3] <= a[3]) return a;
  if (dist + a[3] <= b[3]) return b;

  const nextRadius = 0.5 * (dist + a[3] + b[3]);
  const t = dist > 1e-12 ? (nextRadius - a[3]) / dist : 0.5;
  return [a[0] + dx * t, a[1] + dy * t, a[2] + dz * t, nextRadius];
}

/**
 * Computes a conservative `f32` bounding sphere enclosing every sphere in `spheres`
 * (`R_parent >= max(R_child)` and `dist(c_parent, c_child) + r_child <= R_parent`).
 */
export function encloseBoundingSpheres(spheres: readonly BoundingSphere[]): BoundingSphere {
  if (spheres.length === 0) return [0, 0, 0, 0];
  let acc = spheres[0] as BoundingSphere;
  for (let i = 1; i < spheres.length; i++) {
    acc = mergeTwoSpheres(acc, spheres[i] as BoundingSphere);
  }

  const fx = Math.fround(acc[0]);
  const fy = Math.fround(acc[1]);
  const fz = Math.fround(acc[2]);
  let requiredRadius = 0;
  for (const s of spheres) {
    const d = Math.hypot(s[0] - fx, s[1] - fy, s[2] - fz) + s[3];
    if (d > requiredRadius) requiredRadius = d;
  }
  return [fx, fy, fz, inflateRadiusF32(requiredRadius)];
}

export function computePositionAabb(
  positions: Float32Array,
  vertexCount: number,
): {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly diagonal: number;
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let v = 0; v < vertexCount; v++) {
    const x = Math.fround(positions[v * 3] as number);
    const y = Math.fround(positions[v * 3 + 1] as number);
    const z = Math.fround(positions[v * 3 + 2] as number);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const diagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  return {
    min: [Math.fround(minX), Math.fround(minY), Math.fround(minZ)],
    max: [Math.fround(maxX), Math.fround(maxY), Math.fround(maxZ)],
    diagonal,
  };
}

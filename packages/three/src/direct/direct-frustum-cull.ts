// Zero-allocation WebGPU [0, 1] frustum plane extraction and world bounding-sphere intersection
// aligned with Three.js `Frustum.intersectsObject()` semantics.

import type { BufferGeometry, Object3D, Sphere } from 'three/src/Three.Core.js';

interface SphereBearer {
  boundingSphere?: Sphere | null | undefined;
  computeBoundingSphere?: () => void;
}

const POS_ZERO_SCRATCH = { length: 0 };

/** Extracts 6 normalized frustum planes into a flat 24-float buffer (Gribb-Hartmann, WebGPU [0, 1]). */
export function extractWebGpuFrustumPlanes(m: ArrayLike<number>, out: Float64Array): void {
  const m0 = m[0] as number;
  const m1 = m[1] as number;
  const m2 = m[2] as number;
  const m3 = m[3] as number;
  const m4 = m[4] as number;
  const m5 = m[5] as number;
  const m6 = m[6] as number;
  const m7 = m[7] as number;
  const m8 = m[8] as number;
  const m9 = m[9] as number;
  const m10 = m[10] as number;
  const m11 = m[11] as number;
  const m12 = m[12] as number;
  const m13 = m[13] as number;
  const m14 = m[14] as number;
  const m15 = m[15] as number;

  writeNormalizedPlane(out, 0, m3 + m0, m7 + m4, m11 + m8, m15 + m12); // Left
  writeNormalizedPlane(out, 4, m3 - m0, m7 - m4, m11 - m8, m15 - m12); // Right
  writeNormalizedPlane(out, 8, m3 + m1, m7 + m5, m11 + m9, m15 + m13); // Bottom
  writeNormalizedPlane(out, 12, m3 - m1, m7 - m5, m11 - m9, m15 - m13); // Top
  writeNormalizedPlane(out, 16, m2, m6, m10, m14); // Near (z >= 0)
  writeNormalizedPlane(out, 20, m3 - m2, m7 - m6, m11 - m10, m15 - m14); // Far
}

function writeNormalizedPlane(
  out: Float64Array,
  off: number,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  const len = Math.hypot(a, b, c);
  if (len > 1e-12) {
    const inv = 1 / len;
    out[off] = a * inv;
    out[off + 1] = b * inv;
    out[off + 2] = c * inv;
    out[off + 3] = d * inv;
  } else {
    out[off] = a;
    out[off + 1] = b;
    out[off + 2] = c;
    out[off + 3] = d;
  }
}

/**
 * Computes world bounding sphere `(cx, cy, cz, r)` into `out[0..3]` without heap allocation.
 * Returns `false` if the object lacks cullable geometry/bounds (treat as visible).
 */
export function computeWorldBoundingSphere(
  obj: Object3D,
  geometry: BufferGeometry,
  world: ArrayLike<number>,
  out: Float64Array,
): boolean {
  let sphere: Sphere | null | undefined;
  const bearer = obj as unknown as SphereBearer;
  if (bearer.boundingSphere !== undefined) {
    if (bearer.boundingSphere === null && typeof bearer.computeBoundingSphere === 'function') {
      bearer.computeBoundingSphere();
    }
    sphere = bearer.boundingSphere;
  } else {
    if (geometry.boundingSphere === null) {
      const attrs = geometry.attributes as { readonly position?: unknown };
      if (attrs.position === undefined) return false;
      if (((attrs.position as { readonly count?: number }).count ?? POS_ZERO_SCRATCH.length) <= 0) {
        return false;
      }
      geometry.computeBoundingSphere();
    }
    sphere = geometry.boundingSphere;
  }
  if (sphere === null || sphere === undefined) return false;
  const localRadius = sphere.radius;
  if (!Number.isFinite(localRadius) || localRadius < 0) return false;

  const center = sphere.center;
  const lx = center.x;
  const ly = center.y;
  const lz = center.z;

  const m0 = world[0] as number;
  const m1 = world[1] as number;
  const m2 = world[2] as number;
  const m4 = world[4] as number;
  const m5 = world[5] as number;
  const m6 = world[6] as number;
  const m8 = world[8] as number;
  const m9 = world[9] as number;
  const m10 = world[10] as number;

  out[0] = m0 * lx + m4 * ly + m8 * lz + (world[12] as number);
  out[1] = m1 * lx + m5 * ly + m9 * lz + (world[13] as number);
  out[2] = m2 * lx + m6 * ly + m10 * lz + (world[14] as number);

  const sx = m0 * m0 + m1 * m1 + m2 * m2;
  const sy = m4 * m4 + m5 * m5 + m6 * m6;
  const sz = m8 * m8 + m9 * m9 + m10 * m10;
  const maxScaleSq = sx > sy ? (sx > sz ? sx : sz) : sy > sz ? sy : sz;
  out[3] = localRadius * Math.sqrt(maxScaleSq);
  return true;
}

/** Tests world sphere `(cx, cy, cz, r)` against 6 normalized frustum planes in `planes[0..23]`. */
export function worldSphereIntersectsFrustum(
  cx: number,
  cy: number,
  cz: number,
  r: number,
  planes: Float64Array,
): boolean {
  const negR = -r;
  if (
    (planes[0] as number) * cx +
      (planes[1] as number) * cy +
      (planes[2] as number) * cz +
      (planes[3] as number) <
    negR
  ) {
    return false;
  }
  if (
    (planes[4] as number) * cx +
      (planes[5] as number) * cy +
      (planes[6] as number) * cz +
      (planes[7] as number) <
    negR
  ) {
    return false;
  }
  if (
    (planes[8] as number) * cx +
      (planes[9] as number) * cy +
      (planes[10] as number) * cz +
      (planes[11] as number) <
    negR
  ) {
    return false;
  }
  if (
    (planes[12] as number) * cx +
      (planes[13] as number) * cy +
      (planes[14] as number) * cz +
      (planes[15] as number) <
    negR
  ) {
    return false;
  }
  if (
    (planes[16] as number) * cx +
      (planes[17] as number) * cy +
      (planes[18] as number) * cz +
      (planes[19] as number) <
    negR
  ) {
    return false;
  }
  if (
    (planes[20] as number) * cx +
      (planes[21] as number) * cy +
      (planes[22] as number) * cz +
      (planes[23] as number) <
    negR
  ) {
    return false;
  }
  return true;
}

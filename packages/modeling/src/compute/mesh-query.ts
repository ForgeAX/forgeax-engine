import { rustSoupSurfaceDeviation } from '@forgeax/modeling-kernel';

/**
 * Minimal geometric queries retained in TypeScript: point-to-segment squared distance
 * (used by 2D/3D drawing clearance) and one-sided signed surface deviation (delegated
 * to the Rust/WASM modeling kernel).
 */

/** Squared distance from p to segment ef; `out` receives the closest point and weights [1 - t, t, 0]. */
export function segmentDistance2(
  px: number,
  py: number,
  pz: number,
  ex: number,
  ey: number,
  ez: number,
  fx: number,
  fy: number,
  fz: number,
  out?: Float64Array,
): number {
  const d0 = fx - ex;
  const d1 = fy - ey;
  const d2 = fz - ez;
  const len2 = d0 * d0 + d1 * d1 + d2 * d2;
  let t = len2 > 0 ? ((px - ex) * d0 + (py - ey) * d1 + (pz - ez) * d2) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const u = 1 - t;
  const qx = ex * u + fx * t;
  const qy = ey * u + fy * t;
  const qz = ez * u + fz * t;
  if (out !== undefined) {
    out[0] = qx;
    out[1] = qy;
    out[2] = qz;
    out[3] = u;
    out[4] = t;
    out[5] = 0;
  }
  const dx = px - qx;
  const dy = py - qy;
  const dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

export interface Soup {
  readonly points: Float64Array;
  readonly corners: Int32Array;
}

export interface SideDeviation {
  /** Largest distance of a sample on this side. */
  readonly max: number;
  /** Area-weighted 95th percentile over all samples, zero for those on the other side. */
  readonly p95: number;
}

/**
 * One-sided deviation of the surface `from` from the closed, outward-oriented surface `to`,
 * split by side: `inside` measures samples below `to`, `outside` above it. Delegated to
 * the Rust modeling kernel (`rustSoupSurfaceDeviation`).
 */
export function signedDeviation(
  from: Soup,
  to: Soup,
): { readonly inside: SideDeviation; readonly outside: SideDeviation } {
  const res = rustSoupSurfaceDeviation(
    { pos: to.points, tris: to.corners },
    { pos: from.points, tris: from.corners },
  );
  if (!res.ok) throw new Error(res.error.reason);
  return res.value.signed;
}

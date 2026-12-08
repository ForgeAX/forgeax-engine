import type { Vec2 } from './contracts.js';
import { requireWaterValue } from './required-value.js';

export const orientXZ = (a: Vec2, b: Vec2, p: Vec2) =>
  (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

function inEdgeBounds(a: Vec2, b: Vec2, p: Vec2, padding: number): boolean {
  return (
    p[0] >= Math.min(a[0], b[0]) - padding &&
    p[0] <= Math.max(a[0], b[0]) + padding &&
    p[1] >= Math.min(a[1], b[1]) - padding &&
    p[1] <= Math.max(a[1], b[1]) + padding
  );
}

/** Raster tile admission pads collinear endpoints. Authored contours use exact bounds. */
export function edgesIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2, padding = 0): boolean {
  const abC = orientXZ(a, b, c),
    abD = orientXZ(a, b, d),
    cdA = orientXZ(c, d, a),
    cdB = orientXZ(c, d, b);
  return (
    (abC > 0 !== abD > 0 && cdA > 0 !== cdB > 0) ||
    (abC === 0 && inEdgeBounds(a, b, c, padding)) ||
    (abD === 0 && inEdgeBounds(a, b, d, padding)) ||
    (cdA === 0 && inEdgeBounds(c, d, a, padding)) ||
    (cdB === 0 && inEdgeBounds(c, d, b, padding))
  );
}

export function ringContainsPoint(
  ring: readonly Vec2[],
  p: Vec2,
  excludeBoundary = false,
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = requireWaterValue(ring[i]),
      b = requireWaterValue(ring[j]);
    if (excludeBoundary && orientXZ(a, b, p) === 0 && inEdgeBounds(a, b, p, 0)) return false;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}

export function firstRingCrossing(ring: readonly Vec2[]): readonly [number, number] | undefined {
  for (let i = 0; i < ring.length; i++) {
    const a = requireWaterValue(ring[i]),
      b = requireWaterValue(ring[(i + 1) % ring.length]);
    const minX = Math.min(a[0], b[0]),
      maxX = Math.max(a[0], b[0]);
    const minZ = Math.min(a[1], b[1]),
      maxZ = Math.max(a[1], b[1]);
    const end = i === 0 ? ring.length - 1 : ring.length;
    let c = ring[i + 2];
    for (let j = i + 2; j < end; j++) {
      const start = requireWaterValue(c);
      const next = requireWaterValue(ring[(j + 1) % ring.length]);
      c = next;
      if (
        (start[0] < minX && next[0] < minX) ||
        (start[0] > maxX && next[0] > maxX) ||
        (start[1] < minZ && next[1] < minZ) ||
        (start[1] > maxZ && next[1] > maxZ)
      )
        continue;
      if (edgesIntersect(a, b, start, next)) return [i, j];
    }
  }
  return undefined;
}

export const twiceSignedRingArea = (ring: readonly Vec2[]) =>
  ring.reduce((sum, p, i) => {
    const q = requireWaterValue(ring[(i + 1) % ring.length]);
    return sum + p[0] * q[1] - q[0] * p[1];
  }, 0);

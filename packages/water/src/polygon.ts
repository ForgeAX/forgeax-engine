import type { Vec2 } from './contracts.js';
import { requireWaterValue } from './contracts.js';

export function orientXZ(a: Vec2, b: Vec2, point: Vec2): number {
  return (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]);
}

function inEdgeBounds(a: Vec2, b: Vec2, point: Vec2, padding: number): boolean {
  return (
    point[0] >= Math.min(a[0], b[0]) - padding &&
    point[0] <= Math.max(a[0], b[0]) + padding &&
    point[1] >= Math.min(a[1], b[1]) - padding &&
    point[1] <= Math.max(a[1], b[1]) + padding
  );
}

/** Raster tile admission pads collinear endpoints. Authored contours use exact bounds. */
export function edgesIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2, padding = 0): boolean {
  const abC = orientXZ(a, b, c);
  const abD = orientXZ(a, b, d);
  const cdA = orientXZ(c, d, a);
  const cdB = orientXZ(c, d, b);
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
  point: Vec2,
  excludeBoundary = false,
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const start = requireWaterValue(ring[i]);
    const end = requireWaterValue(ring[j]);
    if (
      excludeBoundary &&
      orientXZ(start, end, point) === 0 &&
      inEdgeBounds(start, end, point, 0)
    ) {
      return false;
    }
    const crossesScanline = start[1] > point[1] !== end[1] > point[1];
    if (
      crossesScanline &&
      point[0] < ((end[0] - start[0]) * (point[1] - start[1])) / (end[1] - start[1]) + start[0]
    ) {
      inside = !inside;
    }
  }
  return inside;
}

export function firstRingCrossing(ring: readonly Vec2[]): readonly [number, number] | undefined {
  for (let i = 0; i < ring.length; i++) {
    const firstStart = requireWaterValue(ring[i]);
    const firstEnd = requireWaterValue(ring[(i + 1) % ring.length]);
    const minX = Math.min(firstStart[0], firstEnd[0]);
    const maxX = Math.max(firstStart[0], firstEnd[0]);
    const minZ = Math.min(firstStart[1], firstEnd[1]);
    const maxZ = Math.max(firstStart[1], firstEnd[1]);
    const limit = i === 0 ? ring.length - 1 : ring.length;
    let cursor = ring[i + 2];
    for (let j = i + 2; j < limit; j++) {
      const secondStart = requireWaterValue(cursor);
      const secondEnd = requireWaterValue(ring[(j + 1) % ring.length]);
      cursor = secondEnd;
      if (
        (secondStart[0] < minX && secondEnd[0] < minX) ||
        (secondStart[0] > maxX && secondEnd[0] > maxX) ||
        (secondStart[1] < minZ && secondEnd[1] < minZ) ||
        (secondStart[1] > maxZ && secondEnd[1] > maxZ)
      ) {
        continue;
      }
      if (edgesIntersect(firstStart, firstEnd, secondStart, secondEnd)) return [i, j];
    }
  }
  return undefined;
}

export function twiceSignedRingArea(ring: readonly Vec2[]): number {
  let areaSum = 0;
  for (let i = 0; i < ring.length; i++) {
    const current = requireWaterValue(ring[i]);
    const next = requireWaterValue(ring[(i + 1) % ring.length]);
    areaSum += current[0] * next[1] - next[0] * current[1];
  }
  return areaSum;
}

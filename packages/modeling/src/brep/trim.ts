import type { P2 } from './vec';

/**
 * Winding number of the closed polyline `poly` around `p` (signed crossing count; D. Sunday's
 * rule, which counts upward and downward crossings of the ray through `p`).
 */
export function windingNumber(poly: readonly P2[], p: P2): number {
  let w = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i] as P2;
    const b = poly[(i + 1) % n] as P2;
    w += windingCrossing(a, b, p);
  }
  return w;
}

/** Signed contribution of one directed edge to the horizontal ray through p. */
export function windingCrossing(a: P2, b: P2, p: P2): number {
  if (a[1] <= p[1] === b[1] <= p[1]) return 0;
  const side = (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]);
  return a[1] <= p[1] ? Number(side > 0) : -Number(side < 0);
}

/** One closed trim loop in (u, v), in the periodic cover; `outer` loops bound, holes exclude. */
export interface TrimLoop {
  readonly points: readonly P2[];
  readonly outer: boolean;
}

/** Whole periods of the surface (0 = not periodic), as in `SurfaceDomain`. */
export interface TrimPeriods {
  readonly u: number;
  readonly v: number;
}

/**
 * Point-in-trim classification over the periodic cover. A point is inside when some integer
 * shift of it by the periods lies inside an outer loop (nonzero winding) and inside no hole.
 * Only shifts that can meet the loops' bounding box are tested.
 */
export function inTrim(loops: readonly TrimLoop[], p: P2, periods: TrimPeriods): boolean {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const l of loops) {
    for (const q of l.points) {
      minU = Math.min(minU, q[0]);
      maxU = Math.max(maxU, q[0]);
      minV = Math.min(minV, q[1]);
      maxV = Math.max(maxV, q[1]);
    }
  }
  return inTrimCover(p, periods, [minU, minV], [maxU, maxV], (q) => {
    let outer = false;
    for (const loop of loops) {
      if (windingNumber(loop.points, q) === 0) continue;
      if (!loop.outer) return false;
      outer = true;
    }
    return outer;
  });
}

/** Classify each periodic image that meets the known bounds of the trim loops. */
export function inTrimCover(
  p: P2,
  periods: TrimPeriods,
  lo: P2,
  hi: P2,
  contains: (q: P2) => boolean,
): boolean {
  const range = (x: number, lo: number, hi: number, period: number): number[] => {
    if (period <= 0) return [0];
    const ks: number[] = [];
    for (let k = Math.ceil((lo - x) / period); x + k * period <= hi; k++) ks.push(k);
    return ks;
  };
  for (const ku of range(p[0], lo[0], hi[0], periods.u)) {
    for (const kv of range(p[1], lo[1], hi[1], periods.v)) {
      const q: P2 = [p[0] + ku * periods.u, p[1] + kv * periods.v];
      if (contains(q)) return true;
    }
  }
  return false;
}

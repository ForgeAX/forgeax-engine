import { describe, expect, it } from 'vitest';
import type { Soup } from '../compute/boolean-ts';
import { TriangleBvh } from '../compute/bvh';
import type { Tuple3 } from '../geom';
import { signedDeviation } from './helpers/test-only-kernel-wrappers';

function maxUnsignedDistance(from: Soup, to: Soup): number {
  const bvh = new TriangleBvh(to.points, to.corners);
  const at = (i: number): Tuple3 => [
    from.points[i * 3] as number,
    from.points[i * 3 + 1] as number,
    from.points[i * 3 + 2] as number,
  ];
  let worst = 0;
  const check = (p: Tuple3) => {
    const hit = bvh.nearest(p);
    if (hit !== undefined) worst = Math.max(worst, Math.sqrt(hit.distanceSquared));
  };
  const seen = new Set<number>();
  for (let t = 0; t < from.corners.length; t += 3) {
    const ia = from.corners[t] as number;
    const ib = from.corners[t + 1] as number;
    const ic = from.corners[t + 2] as number;
    for (const v of [ia, ib, ic]) {
      if (!seen.has(v)) {
        seen.add(v);
        check(at(v));
      }
    }
    const a = at(ia);
    const b = at(ib);
    const c = at(ic);
    check([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3]);
    check([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
    check([(b[0] + c[0]) / 2, (b[1] + c[1]) / 2, (b[2] + c[2]) / 2]);
    check([(c[0] + a[0]) / 2, (c[1] + a[1]) / 2, (c[2] + a[2]) / 2]);
  }
  return worst;
}

/** Welded, outward-oriented box soup over [lo, hi]. */
function box(lo: Tuple3, hi: Tuple3): Soup {
  const points: number[] = [];
  for (let i = 0; i < 8; i++)
    points.push(i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]);
  const quads = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const corners = quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d] as number[]);
  return { points: Float64Array.from(points), corners: Int32Array.from(corners) };
}

describe('signedDeviation', () => {
  it('splits a shrunken and a grown box into inside and outside', () => {
    const cube = box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
    const shrunk = signedDeviation(box([-0.45, -0.45, -0.45], [0.45, 0.45, 0.45]), cube);
    expect(shrunk.inside.max).toBeCloseTo(0.05, 12);
    expect(shrunk.inside.p95).toBeCloseTo(0.05, 12);
    expect(shrunk.outside).toEqual({ max: 0, p95: 0 });
    // The grown corners sit off the cube's vertices: the vertex pseudo-normal signs them.
    const grown = signedDeviation(box([-0.55, -0.55, -0.55], [0.55, 0.55, 0.55]), cube);
    expect(grown.outside.max).toBeCloseTo(0.05 * Math.sqrt(3), 12);
    expect(grown.inside).toEqual({ max: 0, p95: 0 });
  });

  it('reports both sides of a box with one face pushed out and one pushed in', () => {
    const cube = box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
    const from = box([-0.5, -0.48, -0.5], [0.53, 0.5, 0.5]);
    const r = signedDeviation(from, cube);
    expect(r.outside.max).toBeCloseTo(0.03, 12);
    expect(r.inside.max).toBeCloseTo(0.02, 12);
    const unsigned = maxUnsignedDistance(from, cube);
    expect(Math.max(r.inside.max, r.outside.max)).toBe(unsigned);
  });

  it('keeps a sample off a sharp edge outside where the closest face normal says inside', () => {
    // A 30 degree wedge prism along z with its sharp edge on the z axis, the upper face first.
    const t = Math.tan((15 * Math.PI) / 180);
    const pts: Tuple3[] = [
      [0, 0, -1],
      [-1, t, -1],
      [-1, -t, -1],
      [0, 0, 1],
      [-1, t, 1],
      [-1, -t, 1],
    ];
    const corners = [0, 1, 4, 0, 4, 3, 0, 3, 5, 0, 5, 2, 1, 2, 5, 1, 5, 4, 0, 2, 1, 3, 4, 5];
    const wedge: Soup = {
      points: Float64Array.from(pts.flat()),
      corners: Int32Array.from(corners),
    };
    const upper: Tuple3 = [Math.sin((15 * Math.PI) / 180), Math.cos((15 * Math.PI) / 180), 0];
    const lower: Tuple3 = [upper[0], -upper[1], 0];
    const dir = [0, 1, 2].map(
      (k) => 0.9 * (lower[k] as number) + 0.1 * (upper[k] as number),
    ) as Tuple3;
    const len = Math.hypot(...dir);
    const p = dir.map((x) => (0.01 * x) / len) as Tuple3;
    const e = 1e-6;
    const from: Soup = {
      points: Float64Array.from([...p, p[0], p[1], p[2] + e, p[0], p[1] + e, p[2]]),
      corners: Int32Array.from([0, 1, 2]),
    };
    // Falsifier: the fixture's closest triangle is the upper face, whose normal points away.
    const tri = new TriangleBvh(wedge.points, wedge.corners).nearest(p)?.triangle as number;
    expect(tri).toBeLessThan(2);
    expect(p[0] * upper[0] + p[1] * upper[1]).toBeLessThan(0);
    const r = signedDeviation(from, wedge);
    expect(r.inside.max).toBe(0);
    expect(r.outside.max).toBeCloseTo(0.01, 5);
  });
});

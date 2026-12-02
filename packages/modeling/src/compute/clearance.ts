import type { Tuple3 } from '../geom';
import { pointTriangleDistance, triangleContact } from '../intersect';

type P = readonly [number, number, number];

/** Squared distance between segments pq and rs (closest points clamped to both). */
function segmentSeparation2(p: P, q: P, r: P, s: P): number {
  const d1x = q[0] - p[0];
  const d1y = q[1] - p[1];
  const d1z = q[2] - p[2];
  const d2x = s[0] - r[0];
  const d2y = s[1] - r[1];
  const d2z = s[2] - r[2];
  const wx = p[0] - r[0];
  const wy = p[1] - r[1];
  const wz = p[2] - r[2];
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * wx + d2y * wy + d2z * wz;
  let t1 = 0;
  let t2 = 0;
  if (a <= 0 && e <= 0) {
    t1 = 0;
    t2 = 0;
  } else if (a <= 0) {
    t2 = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * wx + d1y * wy + d1z * wz;
    if (e <= 0) {
      t1 = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      t1 = denom > 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t2 = (b * t1 + f) / e;
      if (t2 < 0) {
        t2 = 0;
        t1 = Math.min(1, Math.max(0, -c / a));
      } else if (t2 > 1) {
        t2 = 1;
        t1 = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const x = wx + d1x * t1 - d2x * t2;
  const y = wy + d1y * t1 - d2y * t2;
  const z = wz + d1z * t1 - d2z * t2;
  return x * x + y * y + z * z;
}

/** Minimum squared edge-to-edge separation. The caller owns contact classification and vertex projection. */
export function closestTriangleEdges2(t1: readonly P[], t2: readonly P[]): number {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const a = t1[i] as P,
      b = t1[(i + 1) % 3] as P;
    for (let j = 0; j < 3; j++)
      best = Math.min(best, segmentSeparation2(a, b, t2[j] as P, t2[(j + 1) % 3] as P));
  }
  return best;
}

/** Clearance of unconnected triangles; the projected plane distance keeps coplanar shell constraints exact. */
export function triangleDistance(t1: readonly P[], t2: readonly P[]): number {
  if (triangleContact(t1, t2) !== 'none') return 0;
  let distance = Math.sqrt(closestTriangleEdges2(t1, t2));
  for (let i = 0; i < 3; i++)
    distance = Math.min(
      distance,
      pointTriangleDistance(t1[i] as P, t2),
      pointTriangleDistance(t2[i] as P, t1),
    );
  return distance;
}

/**
 * Triangles over shared vertex positions in a uniform grid, kept current as a
 * simplification moves them: the clearance guard of `simplify` (no collapse brings a
 * triangle closer than `clearance` to one it shares no vertex with, unless the pair was
 * already that close).
 */
export class ClearanceGrid {
  private readonly cells = new Map<number, Set<number>>();
  private readonly entries = new Map<number, { keys: number[]; lo: Tuple3; hi: Tuple3 }>();
  blocked = 0;

  private readonly position: (v: number) => Tuple3;
  /** Corners of triangle id, or undefined once it is gone. */
  private readonly corners: (id: number) => readonly [number, number, number] | undefined;
  private readonly cell: number;
  readonly clearance: number;

  constructor(
    position: (v: number) => Tuple3,
    corners: (id: number) => readonly [number, number, number] | undefined,
    cell: number,
    clearance: number,
  ) {
    this.position = position;
    this.corners = corners;
    this.cell = cell;
    this.clearance = clearance;
  }

  /** Cell keys over a box: cell indices packed into one exact integer (2^17 cells per axis). */
  private keys(lo: Tuple3, hi: Tuple3): number[] {
    const out: number[] = [];
    const [i0, j0, k0] = lo.map((x) => Math.floor(x / this.cell)) as Tuple3;
    const [i1, j1, k1] = hi.map((x) => Math.floor(x / this.cell)) as Tuple3;
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++)
        for (let k = k0; k <= k1; k++)
          out.push(((i & 0x1ffff) * 0x20000 + (j & 0x1ffff)) * 0x20000 + (k & 0x1ffff));
    return out;
  }

  private bounds(points: readonly Tuple3[], grow: number): [Tuple3, Tuple3] {
    const lo: Tuple3 = [Infinity, Infinity, Infinity];
    const hi: Tuple3 = [-Infinity, -Infinity, -Infinity];
    for (const p of points) {
      for (let d = 0; d < 3; d++) {
        lo[d] = Math.min(lo[d] as number, (p[d] as number) - grow);
        hi[d] = Math.max(hi[d] as number, (p[d] as number) + grow);
      }
    }
    return [lo, hi];
  }

  insert(id: number): void {
    const c = this.corners(id);
    if (c === undefined) return;
    const [lo, hi] = this.bounds(
      c.map((v) => this.position(v)),
      0,
    );
    const keys = this.keys(lo, hi);
    this.entries.set(id, { keys, lo, hi });
    for (const key of keys) {
      const set = this.cells.get(key);
      if (set === undefined) this.cells.set(key, new Set([id]));
      else set.add(id);
    }
  }

  remove(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    for (const key of entry.keys) {
      const members = this.cells.get(key);
      if (members?.delete(id) && members.size === 0) this.cells.delete(key);
    }
    this.entries.delete(id);
  }

  refresh(before: readonly number[], after: Iterable<number>): void {
    for (const id of before) this.remove(id);
    for (const id of after) this.insert(id);
  }

  rejects(
    before: readonly number[],
    after: readonly (readonly number[])[],
    position: (id: number) => Tuple3,
  ): boolean {
    return !this.allows(
      before,
      after.map((corners) => ({ corners, points: corners.map(position) })),
    );
  }

  /**
   * Whether moving the triangles `before` (ids) to `after` (corner and position lists)
   * keeps every other triangle at least `clearance` away, or no closer than before.
   */
  allows(
    before: readonly number[],
    after: readonly { readonly corners: readonly number[]; readonly points: readonly Tuple3[] }[],
  ): boolean {
    const own = new Set(before);
    const old = before.map((id) => {
      const corners = this.corners(id) as readonly number[];
      return { corners, points: corners.map((v) => this.position(v)) };
    });
    const [lo, hi] = this.bounds(
      after.flatMap((t) => t.points),
      this.clearance,
    );
    const seen = new Set<number>();
    for (const key of this.keys(lo, hi)) {
      for (const id of this.cells.get(key) ?? []) {
        if (own.has(id) || seen.has(id)) continue;
        seen.add(id);
        const box = this.entries.get(id);
        if (
          box === undefined ||
          [0, 1, 2].some(
            (d) =>
              (box.lo[d] as number) > (hi[d] as number) ||
              (box.hi[d] as number) < (lo[d] as number),
          )
        )
          continue;
        const corners = this.corners(id);
        if (corners === undefined) continue;
        const points = corners.map((v) => this.position(v));
        const apart = (t: { readonly corners: readonly number[] }) =>
          !t.corners.some((v) => corners.includes(v));
        let next = Infinity;
        for (const t of after)
          if (apart(t)) next = Math.min(next, triangleDistance(t.points, points));
        if (next >= this.clearance) continue;
        let prev = Infinity;
        for (const t of old)
          if (apart(t)) prev = Math.min(prev, triangleDistance(t.points, points));
        if (next < prev) {
          this.blocked++;
          return false;
        }
      }
    }
    return true;
  }
}

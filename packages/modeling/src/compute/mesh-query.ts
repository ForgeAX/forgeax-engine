import { atan2 } from '../dmath';
import { cross, sub as sub3, type Tuple3 } from '../geom';

const AXES = [0, 1, 2] as const;

/**
 * Geometric queries shared by the voxel and remesh jobs: closest points on
 * triangles, a uniform-grid triangle index, Hausdorff sampling and a truncated
 * symmetric pseudo-inverse solve. Pure IEEE arithmetic (+ - * / sqrt) and `dmath` only.
 */

export interface MedianTriangleBvh {
  /** Per node: min xyz, max xyz. */
  readonly bounds: Float64Array;
  /** Per node: right child (inner; the left child is the next node) or first triangle slot (leaf). */
  readonly start: Int32Array;
  /** Per node: 0 for inner nodes, else the leaf's triangle count. */
  readonly count: Int32Array;
  /** Triangle ids in leaf order. */
  readonly order: Int32Array;
}

/** Tight, unpadded median bounds for exact part clearance and surface deviation queries. */
export function buildMedianTriangleBvh(
  positions: ArrayLike<number>,
  indices: ArrayLike<number> | undefined,
  leafSize: number,
  splitCenter: 'centroid' | 'box',
): MedianTriangleBvh {
  const size = indices === undefined ? positions.length / 9 : indices.length / 3;
  const order = new Int32Array(size);
  const centers = new Float64Array(3 * size);
  const vertex = (corner: number) =>
    3 * (indices === undefined ? corner : (indices[corner] as number));
  for (let t = 0; t < size; t++) {
    order[t] = t;
    const a = vertex(3 * t),
      b = vertex(3 * t + 1),
      c = vertex(3 * t + 2);
    for (let k = 0; k < 3; k++) {
      const x = positions[a + k] as number,
        y = positions[b + k] as number,
        z = positions[c + k] as number;
      centers[3 * t + k] =
        splitCenter === 'centroid' ? (x + y + z) / 3 : (Math.min(x, y, z) + Math.max(x, y, z)) / 2;
    }
  }
  const bounds: number[] = [],
    start: number[] = [],
    count: number[] = [];
  function build(lo: number, hi: number): number {
    const node = start.length,
      offset = 6 * node;
    start.push(lo);
    count.push(hi - lo);
    bounds.push(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
    const centerBox = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = lo; i < hi; i++) {
      const t = order[i] as number,
        a = vertex(3 * t),
        b = vertex(3 * t + 1),
        c = vertex(3 * t + 2);
      for (let k = 0; k < 3; k++) {
        const x = positions[a + k] as number,
          y = positions[b + k] as number,
          z = positions[c + k] as number;
        bounds[offset + k] = Math.min(bounds[offset + k] as number, x, y, z);
        bounds[offset + 3 + k] = Math.max(bounds[offset + 3 + k] as number, x, y, z);
        const center = centers[t * 3 + k] as number;
        centerBox[k] = Math.min(centerBox[k] as number, center);
        centerBox[k + 3] = Math.max(centerBox[k + 3] as number, center);
      }
    }
    if (hi - lo > leafSize) {
      const dx = (centerBox[3] as number) - (centerBox[0] as number),
        dy = (centerBox[4] as number) - (centerBox[1] as number),
        dz = (centerBox[5] as number) - (centerBox[2] as number);
      const axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
      order
        .subarray(lo, hi)
        .sort(
          (a, b) => (centers[3 * a + axis] as number) - (centers[3 * b + axis] as number) || a - b,
        );
      const middle = Math.floor((lo + hi) / 2);
      count[node] = 0;
      build(lo, middle);
      start[node] = build(middle, hi);
    }
    return node;
  }
  if (size > 0) build(0, size);
  return {
    bounds: Float64Array.from(bounds),
    start: Int32Array.from(start),
    count: Int32Array.from(count),
    order,
  };
}

export function nodeDistance2(
  bvh: MedianTriangleBvh,
  node: number,
  point: Readonly<[number, number, number]>,
): number {
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    const lo = bvh.bounds[6 * node + k] as number,
      hi = bvh.bounds[6 * node + 3 + k] as number,
      v = point[k] as number;
    const delta = v < lo ? lo - v : v > hi ? v - hi : 0;
    sum += delta * delta;
  }
  return sum;
}

/** Equal-distance subtrees keep the first hit. Visit the nearer child first and break its tie to the left. */
export function nearestMedianDistance2(
  bvh: MedianTriangleBvh,
  p: Readonly<[number, number, number]>,
  distance2: (triangle: number, best: number) => number,
): number {
  const stack = bvh.order.length === 0 ? [] : [0];
  let best = Infinity;
  while (stack.length > 0) {
    const node = stack.pop() as number;
    if (nodeDistance2(bvh, node, p) >= best) continue;
    const count = bvh.count[node] as number,
      start = bvh.start[node] as number;
    if (count > 0) {
      for (let i = start; i < start + count; i++) {
        const d = distance2(bvh.order[i] as number, best);
        if (d < best) best = d;
      }
    } else if (nodeDistance2(bvh, start, p) < nodeDistance2(bvh, node + 1, p))
      stack.push(node + 1, start);
    else stack.push(start, node + 1);
  }
  return best;
}

export interface ClosestPoint {
  /** Squared distance from the query point. */
  readonly distance2: number;
  readonly point: Tuple3;
  /** Barycentric weights of the closest point for the triangle corners a, b, c. */
  readonly weights: Tuple3;
}

// Surface and clearance measurements resolve the local displacement from a triangle
// corner. Compute jobs retain their original weighted position and associated tie order.
function anchoredCoordinate(
  a: number,
  b: number,
  c: number,
  u: number,
  v: number,
  w: number,
): number {
  if (w === 1) return c;
  return u === 0 ? b + w * (c - b) : a + v * (b - a) + w * (c - a);
}

function settle(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  u: number,
  v: number,
  w: number,
  out: Float64Array | undefined,
  anchored = false,
): number {
  const qx = anchored ? anchoredCoordinate(ax, bx, cx, u, v, w) : ax * u + bx * v + cx * w;
  const qy = anchored ? anchoredCoordinate(ay, by, cy, u, v, w) : ay * u + by * v + cy * w;
  const qz = anchored ? anchoredCoordinate(az, bz, cz, u, v, w) : az * u + bz * v + cz * w;
  if (out !== undefined) {
    out[0] = qx;
    out[1] = qy;
    out[2] = qz;
    out[3] = u;
    out[4] = v;
    out[5] = w;
  }
  const dx = px - qx;
  const dy = py - qy;
  const dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Squared distance from p to triangle abc (Ericson, Real-Time Collision Detection
 * 5.1.5); `out` receives the closest point and its barycentric weights. A
 * zero-area triangle answers with its closest corner or edge.
 */
export function triangleDistance2(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  out?: Float64Array,
  anchored = false,
): number {
  const ab0 = bx - ax;
  const ab1 = by - ay;
  const ab2 = bz - az;
  const ac0 = cx - ax;
  const ac1 = cy - ay;
  const ac2 = cz - az;
  const ap0 = px - ax;
  const ap1 = py - ay;
  const ap2 = pz - az;
  const d1 = ab0 * ap0 + ab1 * ap1 + ab2 * ap2;
  const d2 = ac0 * ap0 + ac1 * ap1 + ac2 * ap2;
  if (d1 <= 0 && d2 <= 0)
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 1, 0, 0, out, anchored);
  const bp0 = px - bx;
  const bp1 = py - by;
  const bp2 = pz - bz;
  const d3 = ab0 * bp0 + ab1 * bp1 + ab2 * bp2;
  const d4 = ac0 * bp0 + ac1 * bp1 + ac2 * bp2;
  if (d3 >= 0 && d4 <= d3)
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 0, 1, 0, out, anchored);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0 && d1 !== d3) {
    const v = d1 / (d1 - d3);
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 1 - v, v, 0, out, anchored);
  }
  const cp0 = px - cx;
  const cp1 = py - cy;
  const cp2 = pz - cz;
  const d5 = ab0 * cp0 + ab1 * cp1 + ab2 * cp2;
  const d6 = ac0 * cp0 + ac1 * cp1 + ac2 * cp2;
  if (d6 >= 0 && d5 <= d6)
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 0, 0, 1, out, anchored);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0 && d2 !== d6) {
    const w = d2 / (d2 - d6);
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 1 - w, 0, w, out, anchored);
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0 && (d4 !== d3 || d5 !== d6)) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 0, 1 - w, w, out, anchored);
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  if (Number.isFinite(v) && Number.isFinite(w)) {
    return settle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, 1 - v - w, v, w, out, anchored);
  }
  // Zero-area triangle: the closest of its edges.
  const scratch = new Float64Array(6);
  let best = Infinity;
  for (const [ex, ey, ez, fx, fy, fz, k] of [
    [ax, ay, az, bx, by, bz, 0],
    [bx, by, bz, cx, cy, cz, 1],
    [cx, cy, cz, ax, ay, az, 2],
  ] as const) {
    const d = segmentDistance2(px, py, pz, ex, ey, ez, fx, fy, fz, scratch);
    if (d < best) {
      best = d;
      if (out !== undefined) {
        const t = scratch[4] as number;
        const weights = [0, 0, 0];
        weights[k] = 1 - t;
        weights[(k + 1) % 3] = t;
        out.set([scratch[0] as number, scratch[1] as number, scratch[2] as number, ...weights]);
      }
    }
  }
  return best;
}

/** Starts of three packed xyz vertices, already resolved by the caller's index or triangle soup. */
export function packedTriangleDistance2(
  pts: ArrayLike<number>,
  a: number,
  b: number,
  c: number,
  px: number,
  py: number,
  pz: number,
  out?: Float64Array,
  anchored = false,
): number {
  return triangleDistance2(
    px,
    py,
    pz,
    pts[a] as number,
    pts[a + 1] as number,
    pts[a + 2] as number,
    pts[b] as number,
    pts[b + 1] as number,
    pts[b + 2] as number,
    pts[c] as number,
    pts[c + 1] as number,
    pts[c + 2] as number,
    out,
    anchored,
  );
}

/** The same query on the tuples used by editable surfaces and assembly audits. */
export function pointTriangleDistance2(
  p: readonly [number, number, number],
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  c: readonly [number, number, number],
  out?: Float64Array,
): number {
  return triangleDistance2(
    p[0],
    p[1],
    p[2],
    a[0],
    a[1],
    a[2],
    b[0],
    b[1],
    b[2],
    c[0],
    c[1],
    c[2],
    out,
    true,
  );
}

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
  return settle(px, py, pz, ex, ey, ez, fx, fy, fz, 0, 0, 0, 1 - t, t, 0, out);
}

export interface IndexHit extends ClosestPoint {
  /** Index of the primitive (triangle or segment) in the index's order. */
  readonly index: number;
}

/**
 * Uniform grid over triangles (or segments: repeat the second point as the third),
 * each stored in every cell its bounding box overlaps. `closest` searches rings of
 * cells outward, skipping cells farther than the best hit, until no closer
 * primitive can exist; ties keep the lower index.
 */
export class PrimitiveGrid {
  private readonly cells = new Map<number, number[]>();
  private readonly min: Tuple3;
  private readonly cell: number;
  private readonly dims: Tuple3;
  private readonly mark: Int32Array;
  private query = 0;
  private readonly scratch = new Float64Array(6);
  private readonly best = new Float64Array(6);
  readonly count: number;

  private readonly points: Float64Array;
  /** Three point indices per primitive; a segment repeats its second point. */
  private readonly corners: Int32Array;

  constructor(points: Float64Array, corners: Int32Array, cellSize?: number) {
    this.points = points;
    this.corners = corners;
    this.count = corners.length / 3;
    this.mark = new Int32Array(this.count);
    const min: Tuple3 = [Infinity, Infinity, Infinity];
    const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
    let extent = 0;
    for (let t = 0; t < this.count; t++) {
      const lo: Tuple3 = [Infinity, Infinity, Infinity];
      const hi: Tuple3 = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) {
        const v = corners[t * 3 + k] as number;
        for (const d of AXES) {
          const x = points[v * 3 + d] as number;
          if (x < lo[d]) lo[d] = x;
          if (x > hi[d]) hi[d] = x;
        }
      }
      extent += Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
      for (const d of AXES) {
        if (lo[d] < min[d]) min[d] = lo[d];
        if (hi[d] > max[d]) max[d] = hi[d];
      }
    }
    if (this.count === 0) {
      this.min = [0, 0, 0];
      this.cell = 1;
      this.dims = [1, 1, 1];
      return;
    }
    const span = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-12);
    // About one primitive across a cell, at most 160 cells per axis.
    this.cell = Math.max(cellSize ?? extent / this.count, span / 160, 1e-12);
    this.min = min;
    this.dims = AXES.map((d) =>
      Math.max(1, Math.floor((max[d] - min[d]) / this.cell) + 1),
    ) as Tuple3;
    for (let t = 0; t < this.count; t++) {
      const lo: Tuple3 = [0, 0, 0];
      const hi: Tuple3 = [0, 0, 0];
      for (const d of AXES) {
        let a = Infinity;
        let b = -Infinity;
        for (let k = 0; k < 3; k++) {
          const x = points[(corners[t * 3 + k] as number) * 3 + d] as number;
          if (x < a) a = x;
          if (x > b) b = x;
        }
        lo[d] = this.clampCell(d, Math.floor((a - min[d]) / this.cell));
        hi[d] = this.clampCell(d, Math.floor((b - min[d]) / this.cell));
      }
      for (let z = lo[2]; z <= hi[2]; z++) {
        for (let y = lo[1]; y <= hi[1]; y++) {
          for (let x = lo[0]; x <= hi[0]; x++) {
            const key = this.key(x, y, z);
            const list = this.cells.get(key);
            if (list === undefined) this.cells.set(key, [t]);
            else list.push(t);
          }
        }
      }
    }
  }

  private clampCell(d: 0 | 1 | 2, i: number): number {
    const n = this.dims[d];
    return i < 0 ? 0 : i >= n ? n - 1 : i;
  }

  private key(x: number, y: number, z: number): number {
    return x + this.dims[0] * (y + this.dims[1] * z);
  }

  /** Corner point indices of primitive t. */
  primitive(t: number): [number, number, number] {
    return [
      this.corners[t * 3] as number,
      this.corners[t * 3 + 1] as number,
      this.corners[t * 3 + 2] as number,
    ];
  }

  private distance2(t: number, px: number, py: number, pz: number, out: Float64Array): number {
    const pts = this.points;
    const a = (this.corners[t * 3] as number) * 3;
    const b = (this.corners[t * 3 + 1] as number) * 3;
    const c = (this.corners[t * 3 + 2] as number) * 3;
    if (b === c) {
      return segmentDistance2(
        px,
        py,
        pz,
        pts[a] as number,
        pts[a + 1] as number,
        pts[a + 2] as number,
        pts[b] as number,
        pts[b + 1] as number,
        pts[b + 2] as number,
        out,
      );
    }
    return packedTriangleDistance2(pts, a, b, c, px, py, pz, out);
  }

  /** Primitives in the cells that the box around p with half-size `radius` overlaps, ascending. */
  near(p: Tuple3, radius: number): number[] {
    if (this.count === 0) return [];
    this.query++;
    const query = this.query;
    const lo = AXES.map((d) =>
      this.clampCell(d, Math.floor((p[d] - radius - this.min[d]) / this.cell)),
    ) as Tuple3;
    const hi = AXES.map((d) =>
      this.clampCell(d, Math.floor((p[d] + radius - this.min[d]) / this.cell)),
    ) as Tuple3;
    const out: number[] = [];
    for (let z = lo[2]; z <= hi[2]; z++) {
      for (let y = lo[1]; y <= hi[1]; y++) {
        for (let x = lo[0]; x <= hi[0]; x++) {
          for (const t of this.cells.get(this.key(x, y, z)) ?? []) {
            if (this.mark[t] === query) continue;
            this.mark[t] = query;
            out.push(t);
          }
        }
      }
    }
    return out.sort((a, b) => a - b);
  }

  /**
   * Closest primitive to p among those `accept` admits, or undefined when none is
   * admitted; `visit` counts the primitives tested (work units).
   */
  closest(
    p: Tuple3,
    accept?: (t: number) => boolean,
    visit?: (n: number) => void,
  ): IndexHit | undefined {
    if (this.count === 0) return undefined;
    this.query++;
    const query = this.query;
    const h = this.cell;
    // Project an unobserved search onto the finite grid. Distance to the projected point
    // bounds distance to every unseen cell. Query the original point inside each cell.
    const observed = visit !== undefined || accept !== undefined;
    const c: Tuple3 = [0, 0, 0];
    let inner = Infinity;
    let reach = 0;
    for (const d of AXES) {
      const cell = Math.floor((p[d] - this.min[d]) / h);
      c[d] = observed ? cell : this.clampCell(d, cell);
      const f = p[d] - (this.min[d] + c[d] * h);
      inner = Math.min(inner, f, h - f);
      reach = Math.max(reach, Math.abs(c[d]), Math.abs(this.dims[d] - 1 - c[d]));
    }
    if (!observed) inner = Math.max(0, inner);
    let bestD2 = Infinity;
    let bestT = -1;
    const scratch = this.scratch;
    const best = this.best;
    for (let r = 0; r <= reach; r++) {
      if (r > 0 && bestT >= 0) {
        const bound = (r - 1) * h + inner;
        if (bound * bound > bestD2) break;
      }
      let tested = 0;
      for (let z = Math.max(0, c[2] - r); z <= Math.min(this.dims[2] - 1, c[2] + r); z++) {
        const dz = Math.max(0, this.min[2] + z * h - p[2], p[2] - (this.min[2] + (z + 1) * h));
        for (let y = Math.max(0, c[1] - r); y <= Math.min(this.dims[1] - 1, c[1] + r); y++) {
          const dy = Math.max(0, this.min[1] + y * h - p[1], p[1] - (this.min[1] + (y + 1) * h));
          const shellYZ = Math.abs(z - c[2]) === r || Math.abs(y - c[1]) === r;
          for (let x = Math.max(0, c[0] - r); x <= Math.min(this.dims[0] - 1, c[0] + r); x++) {
            if (!shellYZ && Math.abs(x - c[0]) !== r) continue;
            const list = this.cells.get(this.key(x, y, z));
            if (list === undefined) continue;
            const dx = Math.max(0, this.min[0] + x * h - p[0], p[0] - (this.min[0] + (x + 1) * h));
            if (dx * dx + dy * dy + dz * dz > bestD2) continue;
            for (const t of list) {
              if (this.mark[t] === query) continue;
              this.mark[t] = query;
              if (accept !== undefined && !accept(t)) continue;
              tested++;
              const d2 = this.distance2(t, p[0], p[1], p[2], scratch);
              if (d2 < bestD2 || (d2 === bestD2 && t < bestT)) {
                bestD2 = d2;
                bestT = t;
                best.set(scratch);
              }
            }
          }
        }
      }
      visit?.(tested + 1);
    }
    if (bestT < 0) return undefined;
    return {
      distance2: bestD2,
      point: [best[0] as number, best[1] as number, best[2] as number],
      weights: [best[3] as number, best[4] as number, best[5] as number],
      index: bestT,
    };
  }
}

/**
 * Parameter t in [0, 1] where segment ab crosses triangle pqr (Moller-Trumbore), or
 * undefined when it misses or runs parallel to it.
 */
export function segmentTriangle(
  a: Tuple3,
  b: Tuple3,
  p: Tuple3,
  q: Tuple3,
  r: Tuple3,
): number | undefined {
  const d: Tuple3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e1: Tuple3 = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const e2: Tuple3 = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
  const h: Tuple3 = [
    d[1] * e2[2] - d[2] * e2[1],
    d[2] * e2[0] - d[0] * e2[2],
    d[0] * e2[1] - d[1] * e2[0],
  ];
  const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
  if (det === 0) return undefined;
  const inv = 1 / det;
  const s: Tuple3 = [a[0] - p[0], a[1] - p[1], a[2] - p[2]];
  const u = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) * inv;
  if (u < 0 || u > 1) return undefined;
  const k: Tuple3 = [
    s[1] * e1[2] - s[2] * e1[1],
    s[2] * e1[0] - s[0] * e1[2],
    s[0] * e1[1] - s[1] * e1[0],
  ];
  const v = (d[0] * k[0] + d[1] * k[1] + d[2] * k[2]) * inv;
  if (v < 0 || u + v > 1) return undefined;
  const t = (e2[0] * k[0] + e2[1] * k[1] + e2[2] * k[2]) * inv;
  return t >= 0 && t <= 1 ? t : undefined;
}

/** Both the distance and area streams enumerate each vertex once, then four sites per triangle. */
function visitSurfaceSites(
  corners: Int32Array,
  vertex: (id: number) => void,
  triangle: (a: number, b: number, c: number) => void,
): void {
  const seen = new Set<number>();
  for (let t = 0; t < corners.length; t += 3) {
    for (let k = t; k < t + 3; k++) {
      const v = corners[k] as number;
      if (!seen.has(v)) {
        seen.add(v);
        vertex(v);
      }
    }
    triangle(corners[t] as number, corners[t + 1] as number, corners[t + 2] as number);
  }
}

function visitSurfacePoints(points: Float64Array, corners: Int32Array, emit: (p: Tuple3) => void) {
  const at = (i: number): Tuple3 => [
    points[i * 3] as number,
    points[i * 3 + 1] as number,
    points[i * 3 + 2] as number,
  ];
  const midpoint = (a: Tuple3, b: Tuple3) =>
    emit([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
  visitSurfaceSites(
    corners,
    (i) => emit(at(i)),
    (i, j, k) => {
      const a = at(i),
        b = at(j),
        c = at(k);
      emit([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3]);
      midpoint(a, b);
      midpoint(b, c);
      midpoint(c, a);
    },
  );
}

/** Area-weighted samples of a triangle soup: corners, edge midpoints and centroids. */
export function surfaceSamples(points: Float64Array, corners: Int32Array): Tuple3[] {
  const out: Tuple3[] = [];
  visitSurfacePoints(points, corners, (p) => out.push(p));
  return out;
}

/** Each centroid and edge midpoint stands for a quarter of the triangle's area. Vertices carry zero. */
export function surfaceSampleAreas(points: Float64Array, corners: Int32Array): Float64Array {
  const out: number[] = [];
  visitSurfaceSites(
    corners,
    () => out.push(0),
    (a, b, c) => {
      const edge = (v: number): Tuple3 => [
        (points[v * 3] as number) - (points[a * 3] as number),
        (points[v * 3 + 1] as number) - (points[a * 3 + 1] as number),
        (points[v * 3 + 2] as number) - (points[a * 3 + 2] as number),
      ];
      const n = cross(edge(b), edge(c));
      const quarter = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) / 8;
      out.push(quarter, quarter, quarter, quarter);
    },
  );
  return Float64Array.from(out);
}

/**
 * The soup with every triangle split into n x n similar triangles on a lattice of its own
 * points, n = ceil(longest edge / spacing): samples of the result lie at most about
 * spacing / 2 apart.
 */
export function refineSoup(soup: Soup, spacing: number): Soup {
  const points: number[] = [];
  const corners: number[] = [];
  const p = soup.points;
  for (let t = 0; t < soup.corners.length / 3; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => soup.corners[t * 3 + k] as number) as [
      number,
      number,
      number,
    ];
    const at = (v: number, k: number) => p[v * 3 + k] as number;
    const edge = (u: number, v: number) => {
      const d = [0, 1, 2].map((k) => at(v, k) - at(u, k)) as Tuple3;
      return Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    };
    const n = Math.max(1, Math.ceil(Math.max(edge(a, b), edge(b, c), edge(c, a)) / spacing));
    const base = points.length / 3;
    const index = (i: number, j: number) => base + (i * (2 * n + 3 - i)) / 2 + j;
    for (let i = 0; i <= n; i++)
      for (let j = 0; j <= n - i; j++)
        for (let k = 0; k < 3; k++)
          points.push(at(a, k) + ((at(b, k) - at(a, k)) * i) / n + ((at(c, k) - at(a, k)) * j) / n);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n - i; j++) {
        corners.push(index(i, j), index(i + 1, j), index(i, j + 1));
        if (j + 1 < n - i) corners.push(index(i + 1, j), index(i + 1, j + 1), index(i, j + 1));
      }
  }
  return { points: Float64Array.from(points), corners: Int32Array.from(corners) };
}

export interface Soup {
  readonly points: Float64Array;
  readonly corners: Int32Array;
}

export interface SampledDistances {
  /** `surfaceSamples(from)`, in its order. */
  readonly samples: Tuple3[];
  /** Unsigned distance from each sample to `to`; NaN when no triangle of `to` is found. */
  readonly distance: Float64Array;
  /** Triangle of `to` holding the closest point; -1 when none. */
  readonly closest: Int32Array;
  /** Closest point on `to`, 3 per sample (NaN when none). */
  readonly point: Float64Array;
  /** Barycentric weights of the closest point on its triangle, 3 per sample (NaN when none). */
  readonly weights: Float64Array;
}

/**
 * One-sided sampled distance from the surface `from` to the surface `to`: every
 * sample of `from` (corners, edge midpoints, centroids) with its closest point on
 * `to`. The single distance owner for Hausdorff, coverage and signed deviation.
 */
export function sampleDistances(
  from: Soup,
  to: Soup,
  visit?: (n: number) => void,
): SampledDistances {
  const grid = new PrimitiveGrid(to.points, to.corners);
  const samples = surfaceSamples(from.points, from.corners);
  const distance = new Float64Array(samples.length).fill(Number.NaN);
  const closest = new Int32Array(samples.length).fill(-1);
  const point = new Float64Array(samples.length * 3).fill(Number.NaN);
  const weights = new Float64Array(samples.length * 3).fill(Number.NaN);
  for (let i = 0; i < samples.length; i++) {
    const hit = grid.closest(samples[i] as Tuple3, undefined, visit);
    if (hit === undefined) continue;
    distance[i] = Math.sqrt(hit.distance2);
    closest[i] = hit.index;
    point[i * 3] = hit.point[0];
    point[i * 3 + 1] = hit.point[1];
    point[i * 3 + 2] = hit.point[2];
    weights.set(hit.weights, i * 3);
  }
  return { samples, distance, closest, point, weights };
}

/**
 * Two-sided sampled Hausdorff distance between two triangle soups: the largest
 * distance from a sample of either surface to the other surface, plus the mean of
 * both directions.
 */
export function hausdorff(
  a: Soup,
  b: Soup,
  visit?: (n: number) => void,
): { readonly max: number; readonly mean: number } {
  const summary = new DistanceSummary();
  summary.sample(a, b, visit);
  summary.sample(b, a, visit);
  return summary.result();
}

class DistanceSummary {
  private max = 0;
  private sum = 0;
  private count = 0;

  add(d: number): void {
    if (Number.isNaN(d)) return;
    this.max = Math.max(this.max, d);
    this.sum += d;
    this.count++;
  }

  sample(from: Soup, to: Soup, visit?: (n: number) => void): void {
    const grid = new PrimitiveGrid(to.points, to.corners);
    visitSurfacePoints(from.points, from.corners, (p) => {
      const hit = grid.closest(p, undefined, visit);
      if (hit) this.add(Math.sqrt(hit.distance2));
    });
  }

  result() {
    return { max: this.max, mean: this.count === 0 ? 0 : this.sum / this.count };
  }
}

export interface SideDeviation {
  /** Largest distance of a sample on this side. */
  readonly max: number;
  /** Area-weighted 95th percentile over all samples, zero for those on the other side. */
  readonly p95: number;
}

/**
 * One-sided deviation of the surface `from` from the closed, outward-oriented surface `to`,
 * split by side: `inside` measures samples below `to`, `outside` above it. The side is the
 * sign along the angle-weighted pseudo-normal of the closest feature (face, edge or vertex),
 * so a sample off a sharp edge or corner keeps its true side.
 * Edges and vertices are shared through `to`'s point indices; an unwelded soup signs by
 * the closest face alone.
 */
export function signedDeviation(
  from: Soup,
  to: Soup,
  summary?: DistanceSummary,
): { readonly inside: SideDeviation; readonly outside: SideDeviation } {
  const normals = new PseudoNormals(to);
  const area = surfaceSampleAreas(from.points, from.corners);
  const n = area.length;
  const inside = new Float64Array(n);
  const outside = new Float64Array(n);
  const max = [0, 0];
  const grid = new PrimitiveGrid(to.points, to.corners);
  let next = 0;
  visitSurfacePoints(from.points, from.corners, (s) => {
    const i = next++;
    const hit = grid.closest(s);
    if (!hit) return;
    const d = Math.sqrt(hit.distance2);
    summary?.add(d);
    if (!(d > 0)) return;
    const q = hit.point;
    const m = normals.at(hit.index, hit.weights);
    const side = (s[0] - q[0]) * m[0] + (s[1] - q[1]) * m[1] + (s[2] - q[2]) * m[2] < 0 ? 0 : 1;
    (side === 0 ? inside : outside)[i] = d;
    if (d > (max[side] as number)) max[side] = d;
  });
  let total = 0;
  for (const a of area) total += a;
  const p95 = (values: Float64Array) => {
    const order = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => (values[a] as number) - (values[b] as number) || a - b,
    );
    let acc = 0;
    for (const i of order) {
      acc += area[i] as number;
      if (acc >= 0.95 * total) return values[i] as number;
    }
    return 0;
  };
  return {
    inside: { max: max[0] as number, p95: p95(inside) },
    outside: { max: max[1] as number, p95: p95(outside) },
  };
}

/** Low-poly quality uses the same subject-to-reference samples for unsigned and signed errors. */
export function surfaceDeviation(reference: Soup, subject: Soup) {
  const summary = new DistanceSummary();
  summary.sample(reference, subject);
  const signed = signedDeviation(subject, reference, summary);
  return { distance: summary.result(), signed };
}

/** A barycentric weight at most this is zero: the closest point lies on the opposite edge. */
const ON_FEATURE = 1e-9;

/** Angle-weighted pseudo-normals of a soup's faces, edges and vertices. */
class PseudoNormals {
  private readonly face: Float64Array;
  private readonly vertex: Float64Array;
  private readonly edge = new Map<number, Tuple3>();
  private readonly corners: Int32Array;
  private readonly count: number;

  constructor(soup: Soup) {
    const { points, corners } = soup;
    this.corners = corners;
    this.count = points.length / 3;
    const triangles = corners.length / 3;
    this.face = new Float64Array(triangles * 3);
    this.vertex = new Float64Array(points.length);
    const at = (v: number): Tuple3 => [
      points[v * 3] as number,
      points[v * 3 + 1] as number,
      points[v * 3 + 2] as number,
    ];
    for (let t = 0; t < triangles; t++) {
      const v = [0, 1, 2].map((k) => corners[t * 3 + k] as number);
      const p = v.map(at);
      const nrm = unit(
        cross(sub3(p[1] as Tuple3, p[0] as Tuple3), sub3(p[2] as Tuple3, p[0] as Tuple3)),
      );
      this.face.set(nrm, t * 3);
      for (let k = 0; k < 3; k++) {
        const o = p[k] as Tuple3;
        const e1 = sub3(p[(k + 1) % 3] as Tuple3, o);
        const e2 = sub3(p[(k + 2) % 3] as Tuple3, o);
        const c = cross(e1, e2);
        const angle = atan2(
          Math.sqrt(c[0] * c[0] + c[1] * c[1] + c[2] * c[2]),
          e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2],
        );
        const vi = v[k] as number;
        for (let d = 0; d < 3; d++)
          this.vertex[vi * 3 + d] =
            (this.vertex[vi * 3 + d] as number) + angle * (nrm[d] as number);
        const key = this.key(v[(k + 1) % 3] as number, v[(k + 2) % 3] as number);
        const sum = this.edge.get(key) ?? [0, 0, 0];
        this.edge.set(key, [sum[0] + nrm[0], sum[1] + nrm[1], sum[2] + nrm[2]]);
      }
    }
  }

  /** Pseudo-normal (unnormalized) at the point of triangle t with barycentric weights w. */
  at(t: number, w: Tuple3): Tuple3 {
    const zero = w.map((x) => x <= ON_FEATURE);
    const zeros = zero.filter(Boolean).length;
    const v = (k: number) => this.corners[t * 3 + k] as number;
    if (zeros >= 2) {
      const k = zero.indexOf(false);
      const vi = v(k < 0 ? 0 : k);
      return [
        this.vertex[vi * 3] as number,
        this.vertex[vi * 3 + 1] as number,
        this.vertex[vi * 3 + 2] as number,
      ];
    }
    if (zeros === 1) {
      const k = zero.indexOf(true);
      const e = this.edge.get(this.key(v((k + 1) % 3), v((k + 2) % 3)));
      if (e !== undefined) return e;
    }
    return [
      this.face[t * 3] as number,
      this.face[t * 3 + 1] as number,
      this.face[t * 3 + 2] as number,
    ];
  }

  private key(a: number, b: number): number {
    return a < b ? a * this.count + b : b * this.count + a;
  }
}

function unit(a: Tuple3): Tuple3 {
  const l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}

/** Signed volume of a closed triangle soup with outward orientation. */
export function soupVolume(points: Float64Array, corners: Int32Array): number {
  let volume = 0;
  for (let t = 0; t < corners.length / 3; t++) {
    const a = (corners[t * 3] as number) * 3;
    const b = (corners[t * 3 + 1] as number) * 3;
    const c = (corners[t * 3 + 2] as number) * 3;
    const ax = points[a] as number;
    const ay = points[a + 1] as number;
    const az = points[a + 2] as number;
    const bx = points[b] as number;
    const by = points[b + 1] as number;
    const bz = points[b + 2] as number;
    const cx = points[c] as number;
    const cy = points[c + 1] as number;
    const cz = points[c + 2] as number;
    volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return volume;
}

/**
 * Solve the symmetric system A x = b (n x n, row-major) in the least-squares sense
 * with a truncated eigen-decomposition (cyclic Jacobi): eigenvalues below
 * `relativeCutoff` times the largest are dropped, so rank-deficient systems return
 * the minimum-norm solution. Returns the solution and the rank kept.
 */
export function solveSymmetric(
  n: number,
  matrix: ArrayLike<number>,
  rhs: ArrayLike<number>,
  relativeCutoff: number,
): { readonly x: number[]; readonly rank: number } {
  const a = Array.from(matrix, (v) => v as number);
  const v: number[] = new Array(n * n).fill(0);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 64; sweep++) {
    let off = 0;
    let diag = 0;
    for (let p = 0; p < n; p++) {
      diag += Math.abs(a[p * n + p] as number);
      for (let q = p + 1; q < n; q++) off += Math.abs(a[p * n + q] as number);
    }
    if (off <= 1e-15 * diag || off < 1e-300) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q] as number;
        if (Math.abs(apq) < 1e-300) continue;
        const theta = ((a[q * n + q] as number) - (a[p * n + p] as number)) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p] as number;
          const akq = a[k * n + q] as number;
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k] as number;
          const aqk = a[q * n + k] as number;
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p] as number;
          const vkq = v[k * n + q] as number;
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  let largest = 0;
  for (let k = 0; k < n; k++) largest = Math.max(largest, Math.abs(a[k * n + k] as number));
  const cutoff = largest * relativeCutoff;
  const x: number[] = new Array(n).fill(0);
  let rank = 0;
  for (let k = 0; k < n; k++) {
    const lambda = a[k * n + k] as number;
    if (Math.abs(lambda) <= cutoff || lambda === 0) continue;
    rank++;
    let proj = 0;
    for (let i = 0; i < n; i++) proj += (v[i * n + k] as number) * (rhs[i] as number);
    const coefficient = proj / lambda;
    for (let i = 0; i < n; i++) x[i] = (x[i] as number) + coefficient * (v[i * n + k] as number);
  }
  return { x, rank };
}

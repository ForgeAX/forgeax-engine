/**
 * Triangle bounding volume hierarchy of the bake job (design 4.1 `bake` baseline):
 * binned surface area heuristic splits (16 bins per axis), at most
 * four triangles per leaf,
 * closest and any hit ray queries (both triangle sides) and nearest-point queries.
 * Closest hits and nearest points break ties by triangle index, so query results do not
 * depend on the tree. Arithmetic is plain float64, so queries are deterministic in every
 * realm.
 */
const LEAF = 4;
/**
 * @internal Build option: `median` uses equal-count median splits instead of SAH (used by SAH benchmarks).
 */
export interface BvhOptions {
  readonly median?: boolean;
}

/** Box growth over the root diagonal (plus one meter): far above `EDGE_SLACK` times an edge. */
const BOX_PAD = 1e-8;
/** Relative and absolute slack of node pruning against rounding (see `slab`). */
const PRUNE_SLACK = 1e-9;
const boxLimit = (distance: number) =>
  Number.isFinite(distance) ? distance + distance * PRUNE_SLACK + PRUNE_SLACK : distance;
/** SAH bins per axis. */
const BINS = 16;
/** Tree depth past which splits are median splits. */
const SAH_DEPTH = 48;

/** Barycentric slack so rays through a shared edge or vertex hit one of its triangles. */
const EDGE_SLACK = 1e-9;

export interface RayHit {
  readonly triangle: number;
  readonly t: number;
  /** Barycentric weights of the triangle's second and third vertex. */
  readonly u: number;
  readonly v: number;
}

export interface NearestPoint {
  readonly triangle: number;
  readonly u: number;
  readonly v: number;
  readonly distanceSquared: number;
}

const finite3 = (v: readonly number[]) =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

/** Record offsets shared by all roots in one device buffer. */
interface GpuTreeCursor {
  node: number;
  triangle: number;
}

/** Numeric lists retain integer patches; typed views share the final upload buffer. */
function writeGpuInteger(
  words: number[] | Int32Array | Uint32Array,
  offset: number,
  value: number,
) {
  if (Array.isArray(words)) words.push(offset, value);
  else words[offset] = value;
}

/** Use the source indices for an identity subset and preserve local triangle order otherwise. */
export function subsetBvh(
  surface: { readonly position: ArrayLike<number>; readonly indices: ArrayLike<number> },
  triangles: ArrayLike<number>,
): TriangleBvh {
  if (surface.indices instanceof Uint32Array && triangles.length * 3 === surface.indices.length) {
    let t = 0;
    while (t < triangles.length && triangles[t] === t) t++;
    if (t === triangles.length) return new TriangleBvh(surface.position, surface.indices);
  }
  const local = new Uint32Array(triangles.length * 3);
  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i] as number;
    for (let k = 0; k < 3; k++) local[i * 3 + k] = surface.indices[t * 3 + k] as number;
  }
  return new TriangleBvh(surface.position, local);
}

export class TriangleBvh {
  /** Node boxes: six values per node (min xyz, max xyz). */
  private readonly box: Float64Array;
  /** Inner nodes: left child (right = left + 1) ; leaves: -1 - first triangle slot. */
  private readonly child: Int32Array;
  private readonly count: Uint8Array;
  private readonly order: Int32Array;
  /** Margin the boxes grow by; hits must lie within it of their triangle's box. */
  private readonly pad: number = 0;
  /** Node visits since construction, for the job's work meter. */
  visits = 0;

  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;

  constructor(
    positions: ArrayLike<number>,
    indices: ArrayLike<number>,
    /** @internal Tree build options (see `BvhOptions`). */
    options: BvhOptions = {},
  ) {
    this.positions = positions;
    this.indices = indices;
    const median = options.median === true;
    const triangles = indices.length / 3;
    const vertices = positions.length / 3;
    for (let i = 0; i < indices.length; i++) {
      const v = indices[i] as number;
      if (!(Number.isInteger(v) && v >= 0 && v < vertices)) {
        throw new RangeError(`triangle index ${i} is ${v}, outside the ${vertices} positions`);
      }
    }
    for (let i = 0; i < positions.length; i++) {
      if (!Number.isFinite(positions[i])) {
        throw new RangeError(`position value ${i} is not finite`);
      }
    }
    const centroid = new Float64Array(triangles * 3);
    const lo = new Float64Array(triangles * 3);
    const hi = new Float64Array(triangles * 3);
    for (let t = 0; t < triangles; t++) {
      for (let c = 0; c < 3; c++) {
        let a = Infinity;
        let b = -Infinity;
        for (let k = 0; k < 3; k++) {
          const x = positions[(indices[t * 3 + k] as number) * 3 + c] as number;
          a = Math.min(a, x);
          b = Math.max(b, x);
        }
        lo[t * 3 + c] = a;
        hi[t * 3 + c] = b;
        centroid[t * 3 + c] = (a + b) / 2;
      }
    }
    const order = new Int32Array(triangles);
    for (let t = 0; t < order.length; t++) order[t] = t;
    const binCounts = new Int32Array(BINS);
    const binBoxes = new Float64Array(BINS * 6);
    const rightArea = new Float64Array(BINS);
    const rightCount = new Int32Array(BINS);
    const partScratch = new Int32Array(triangles);
    const cb = new Float64Array(6);
    const scan = new Float64Array(6);
    function resetBox(box: Float64Array, at = 0) {
      for (let c = 0; c < 3; c++) {
        box[at + c] = Infinity;
        box[at + c + 3] = -Infinity;
      }
    }
    function includeBin(bin: number) {
      const at = bin * 6;
      for (let c = 0; c < 3; c++) {
        const min = binBoxes[at + c] as number;
        const max = binBoxes[at + c + 3] as number;
        if (min < (scan[c] as number)) scan[c] = min;
        if (max > (scan[c + 3] as number)) scan[c + 3] = max;
      }
    }
    function scanArea() {
      const x = (scan[3] as number) - (scan[0] as number);
      const y = (scan[4] as number) - (scan[1] as number);
      const z = (scan[5] as number) - (scan[2] as number);
      return x * y + y * z + z * x;
    }
    /**
     * Best binned SAH split of order[start, end): partitions the slice in place (stable,
     * so ties keep triangle order) and returns the first right index, or undefined when
     * no bin boundary separates the centroids.
     */
    const sahSplit = (start: number, end: number): number | undefined => {
      let bestCost = Infinity;
      let bestAxis = -1;
      let bestBin = -1;
      let bestLeftCount = 0;
      for (let axis = 0; axis < 3; axis++) {
        const cLo = cb[axis] as number;
        const extent = (cb[axis + 3] as number) - cLo;
        if (!(extent > 0)) continue;
        const invExtent = BINS / extent;
        binCounts.fill(0);
        for (let b = 0; b < BINS; b++) resetBox(binBoxes, b * 6);
        for (let i = start; i < end; i++) {
          const t = order[i] as number;
          const b = Math.min(
            BINS - 1,
            Math.floor(((centroid[t * 3 + axis] as number) - cLo) * invExtent),
          );
          binCounts[b] = (binCounts[b] as number) + 1;
          const o = b * 6;
          const t3 = t * 3;
          for (let c = 0; c < 3; c++) {
            const min = lo[t3 + c] as number;
            const max = hi[t3 + c] as number;
            if (min < (binBoxes[o + c] as number)) binBoxes[o + c] = min;
            if (max > (binBoxes[o + c + 3] as number)) binBoxes[o + c + 3] = max;
          }
        }
        resetBox(scan);
        let n = 0;
        for (let b = BINS - 1; b > 0; b--) {
          includeBin(b);
          n += binCounts[b] as number;
          rightArea[b] = n > 0 ? scanArea() : 0;
          rightCount[b] = n;
        }
        resetBox(scan);
        let m = 0;
        for (let b = 1; b < BINS; b++) {
          includeBin(b - 1);
          m += binCounts[b - 1] as number;
          const r = rightCount[b] as number;
          if (m === 0 || r === 0) continue;
          const cost = scanArea() * m + (rightArea[b] as number) * r;
          if (cost < bestCost) {
            bestCost = cost;
            bestAxis = axis;
            bestBin = b;
            bestLeftCount = m;
          }
        }
      }
      if (bestAxis < 0) return undefined;
      const cLo = cb[bestAxis] as number;
      const invExtent = BINS / ((cb[bestAxis + 3] as number) - cLo);
      let left = 0;
      let right = bestLeftCount;
      for (let i = start; i < end; i++) {
        const t = order[i] as number;
        const b = Math.min(
          BINS - 1,
          Math.floor(((centroid[t * 3 + bestAxis] as number) - cLo) * invExtent),
        );
        if (b < bestBin) partScratch[left++] = t;
        else if (b >= bestBin) partScratch[right++] = t;
      }
      order.set(partScratch.subarray(0, end - start), start);
      return start + bestLeftCount;
    };
    const children: number[] = [];
    const counts: number[] = [];
    const build = (node: number, start: number, end: number, depth: number) => {
      if (end - start <= LEAF) {
        children[node] = -1 - start;
        counts[node] = end - start;
        return;
      }
      resetBox(cb);
      for (let i = start; i < end; i++) {
        const t = order[i] as number;
        for (let c = 0; c < 3; c++) {
          const x = centroid[t * 3 + c] as number;
          cb[c] = Math.min(cb[c] as number, x);
          cb[c + 3] = Math.max(cb[c + 3] as number, x);
        }
      }
      // Deep chains fall back to median splits, which bound the depth by log2 of the count.
      const at = !median && depth < SAH_DEPTH ? sahSplit(start, end) : undefined;
      let mid: number;
      if (at === undefined) {
        let axis = 0;
        for (let c = 1; c < 3; c++) {
          if (
            (cb[c + 3] as number) - (cb[c] as number) >
            (cb[axis + 3] as number) - (cb[axis] as number)
          )
            axis = c;
        }
        order
          .subarray(start, end)
          .sort(
            (x, y) =>
              (centroid[x * 3 + axis] as number) - (centroid[y * 3 + axis] as number) || x - y,
          );
        mid = (start + end) >> 1;
      } else {
        mid = at;
      }
      const left = children.length;
      children[node] = left;
      counts[node] = 0;
      children.push(0, 0);
      counts.push(0, 0);
      build(left, start, mid, depth + 1);
      build(left + 1, mid, end, depth + 1);
    };
    children.push(0);
    counts.push(0);
    if (triangles > 0) build(0, 0, triangles, 0);
    // Children always follow their parent. Fit each leaf once, then union its bounds upward.
    const boxes = new Float64Array(triangles > 0 ? children.length * 6 : 0);
    for (let node = boxes.length / 6 - 1; node >= 0; node--) {
      const child = children[node] as number;
      const at = node * 6;
      for (let c = 0; c < 3; c++) {
        if (child >= 0) {
          const left = child * 6 + c;
          boxes[at + c] = Math.min(boxes[left] as number, boxes[left + 6] as number);
          boxes[at + c + 3] = Math.max(boxes[left + 3] as number, boxes[left + 9] as number);
        } else {
          let min = Infinity;
          let max = -Infinity;
          const first = -1 - child;
          const end = first + (counts[node] as number);
          for (let i = first; i < end; i++) {
            const offset = (order[i] as number) * 3 + c;
            min = Math.min(min, lo[offset] as number);
            max = Math.max(max, hi[offset] as number);
          }
          boxes[at + c] = min;
          boxes[at + c + 3] = max;
        }
      }
    }
    // Boxes grow by a margin above the triangle test's edge slack: a hit the slack admits just
    // outside a triangle is never culled by its (tighter or looser) box, so no tree loses it.
    const pad =
      BOX_PAD *
      Math.sqrt(
        [0, 1, 2].reduce((sum, c) => {
          const d = (boxes[c + 3] as number) - (boxes[c] as number) || 0;
          return sum + d * d;
        }, 0) + 1,
      );
    for (let i = 0; i < boxes.length; i += 6) {
      for (let c = 0; c < 3; c++) {
        boxes[i + c] = (boxes[i + c] as number) - pad;
        boxes[i + c + 3] = (boxes[i + c + 3] as number) + pad;
      }
    }
    this.box = boxes;
    this.pad = pad;
    this.child = Int32Array.from(children);
    this.count = Uint8Array.from(counts);
    this.order = order;
  }

  get nodes(): number {
    return this.child.length;
  }

  /** All device trees use an eight-word preorder node and a contiguous triangle span per leaf. */
  private writeGpuTree(
    nodes: number[] | Float32Array,
    integer: (at: number, word: number) => void,
    triangle: (id: number, slot: number) => void,
    cursor: GpuTreeCursor,
  ): number {
    if (this.order.length === 0) return -1;
    const visit = (node: number) => {
      const at = cursor.node++ * 8;
      for (let c = 0; c < 3; c++) {
        nodes[at + c] = this.box[node * 6 + c] as number;
        nodes[at + 4 + c] = this.box[node * 6 + 3 + c] as number;
      }
      nodes[at + 3] = 0;
      nodes[at + 7] = 0;
      const child = this.child[node] as number;
      const count = this.count[node] as number;
      if (child < 0) {
        integer(at + 3, -cursor.triangle - 1);
        const first = -1 - child;
        for (let i = first; i < first + count; i++)
          triangle(this.order[i] as number, cursor.triangle++);
      } else {
        visit(child);
        visit(child + 1);
      }
      integer(at + 7, cursor.node * 16 + count);
    };
    const root = cursor.node;
    visit(0);
    return root;
  }

  /** @internal Stackless preorder for a device-side occlusion query. */
  _appendOcclusionTree(
    nodes: number[] | Float32Array,
    triangles: number[] | Float32Array,
    cursor = { node: nodes.length / 8, triangle: triangles.length / 12 },
  ): number {
    const links = Array.isArray(nodes)
      ? nodes
      : new Int32Array(nodes.buffer, nodes.byteOffset, nodes.length);
    return this.writeGpuTree(
      nodes,
      (at, word) => {
        links[at] = word;
      },
      (t, slot) => {
        const at = slot * 12;
        for (let c = 0; c < 3; c++) {
          const a = this.corner(t, 0, c);
          triangles[at + c] = a;
          triangles[at + 4 + c] = this.corner(t, 1, c) - a;
          triangles[at + 8 + c] = this.corner(t, 2, c) - a;
        }
        triangles[at + 3] = triangles[at + 7] = triangles[at + 11] = 0;
      },
      cursor,
    );
  }

  /**
   * @internal Stackless preorder for GPU correspondence + AO raycasting.
   * Node layout (32 bytes): low(f32x3), first(i32), high(f32x3), endAndCount(u32).
   * Tri layout (64 bytes): a(f32x3), triId(u32), e1(f32x3), flags(u32), e2(f32x3), slot(u32), faceN(f32x3), pad(u32).
   * Normal layout (48 bytes): n0(f32x3), 0, n1(f32x3), 0, n2(f32x3), 0.
   */
  _appendBakeTree(
    nodesF32: number[] | Float32Array,
    nodesI32: number[] | Int32Array,
    trisF32: number[] | Float32Array,
    trisU32: number[] | Uint32Array,
    triNormals: number[] | Float32Array,
    globalMap: ArrayLike<number>,
    detail: {
      readonly normal: Float32Array;
      readonly indices: Uint32Array;
      readonly triangleSlot: Int32Array;
    },
    faceNormal: Float64Array,
    floater: Uint8Array,
    stray: Uint8Array,
    cursor = { node: nodesF32.length / 8, triangle: trisF32.length / 16 },
  ): number {
    let normalAt = Array.isArray(triNormals) ? triNormals.length : cursor.triangle * 12;
    return this.writeGpuTree(
      nodesF32,
      (at, word) => writeGpuInteger(nodesI32, at, word),
      (t, slot) => {
        const gt = globalMap[t] as number;
        const at = slot * 16;
        for (let c = 0; c < 3; c++) {
          const a = this.corner(t, 0, c);
          trisF32[at + c] = a;
          trisF32[at + 4 + c] = this.corner(t, 1, c) - a;
          trisF32[at + 8 + c] = this.corner(t, 2, c) - a;
          trisF32[at + 12 + c] = faceNormal[gt * 3 + c] as number;
        }
        trisF32[at + 3] = trisF32[at + 7] = trisF32[at + 11] = trisF32[at + 15] = 0;
        writeGpuInteger(trisU32, at + 3, gt >>> 0);
        writeGpuInteger(trisU32, at + 7, ((floater[gt] ?? 0) & 1) | (((stray[gt] ?? 0) & 1) << 1));
        writeGpuInteger(trisU32, at + 11, (detail.triangleSlot[gt] ?? 0) >>> 0);
        for (let k = 0; k < 3; k++) {
          const v = (detail.indices[gt * 3 + k] as number) * 3;
          for (let c = 0; c < 3; c++) triNormals[normalAt++] = detail.normal[v + c] as number;
          triNormals[normalAt++] = 0;
        }
      },
      cursor,
    );
  }

  private corner(t: number, k: number, c: number): number {
    return this.positions[(this.indices[t * 3 + k] as number) * 3 + c] as number;
  }

  /** Entry distance of a ray into a node box, or Infinity. */
  private slab(node: number, o: readonly number[], inv: readonly number[], tmax: number): number {
    let near = 0;
    let far = tmax;
    for (let c = 0; c < 3; c++) {
      const lo = this.box[node * 6 + c] as number;
      const hi = this.box[node * 6 + c + 3] as number;
      const x = o[c] as number;
      if (!Number.isFinite(inv[c] as number)) {
        if (x < lo || x > hi) return Infinity;
        continue;
      }
      const a = (lo - x) * (inv[c] as number);
      const b = (hi - x) * (inv[c] as number);
      near = Math.max(near, Math.min(a, b));
      far = Math.min(far, Math.max(a, b));
      if (near > far) return Infinity;
    }
    return near <= far ? near : Infinity;
  }

  /** Moller-Trumbore, both sides; t in [0, tmax] (or (minT, tmax] when minT is set). */
  private intersect(
    t: number,
    o: readonly number[],
    d: readonly number[],
    tmax: number,
    minT?: number,
  ) {
    const a = (this.indices[t * 3] as number) * 3;
    const b = (this.indices[t * 3 + 1] as number) * 3;
    const c = (this.indices[t * 3 + 2] as number) * 3;
    const positions = this.positions;
    const ax = positions[a] as number,
      ay = positions[a + 1] as number,
      az = positions[a + 2] as number;
    const e1x = (positions[b] as number) - ax,
      e1y = (positions[b + 1] as number) - ay,
      e1z = (positions[b + 2] as number) - az;
    const e2x = (positions[c] as number) - ax,
      e2y = (positions[c + 1] as number) - ay,
      e2z = (positions[c + 2] as number) - az;
    const [dx, dy, dz] = d as [number, number, number];
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det === 0) return undefined;
    const inv = 1 / det;
    const sx = (o[0] as number) - ax;
    const sy = (o[1] as number) - ay;
    const sz = (o[2] as number) - az;
    const u = (sx * px + sy * py + sz * pz) * inv;
    if (u < -EDGE_SLACK || u > 1 + EDGE_SLACK) return undefined;
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < -EDGE_SLACK || u + v > 1 + EDGE_SLACK) return undefined;
    const hit = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (!(hit <= tmax && (minT === undefined ? hit >= 0 : hit > minT))) return undefined;
    // A ray almost in the triangle's plane gets a hit distance from round-off; a hit point
    // outside the triangle's box is that, and dropping it keeps every result inside every
    // box that holds the triangle, so the tree never decides it.
    for (let axis = 0; axis < 3; axis++) {
      const x = (o[axis] as number) + (d[axis] as number) * hit;
      const v0 = positions[a + axis] as number,
        v1 = positions[b + axis] as number,
        v2 = positions[c + axis] as number;
      if (x < Math.min(v0, v1, v2) - this.pad || x > Math.max(v0, v1, v2) + this.pad)
        return undefined;
    }
    const cu = Math.min(1, Math.max(0, u));
    const cv = Math.min(1 - cu, Math.max(0, v));
    return { t: hit === 0 ? 0 : hit, u: cu, v: cv };
  }

  /** Closest hit within [0, tmax] (or (minT, tmax]) among accepted triangles, or the first hit found when `any` is set. */
  raycast(
    o: readonly number[],
    d: readonly number[],
    tmax: number,
    any = false,
    accept?: (triangle: number) => boolean,
    minT?: number,
    scratch?: { inverse: number[]; stack: number[] },
  ): RayHit | undefined {
    if (this.order.length === 0) return undefined;
    const inv = scratch?.inverse ?? [];
    for (let k = 0; k < 3; k++) inv[k] = 1 / (d[k] as number);
    let best: RayHit | undefined;
    let limit = tmax;
    let far = boxLimit(limit);
    const stack = scratch?.stack ?? [0];
    stack[0] = 0;
    let depth = 1;
    while (depth > 0) {
      const node = stack[--depth] as number;
      this.visits++;
      // Children passed their box test when enqueued. Only a closer hit can invalidate it.
      if ((node === 0 || best !== undefined) && this.slab(node, o, inv, far) === Infinity) continue;
      const c = this.child[node] as number;
      if (c < 0) {
        const start = -1 - c;
        for (let i = start; i < start + (this.count[node] as number); i++) {
          const t = this.order[i] as number;
          if (accept !== undefined && !accept(t)) continue;
          const hit = this.intersect(t, o, d, limit, minT);
          if (hit === undefined) continue;
          if (best === undefined || hit.t < best.t || (hit.t === best.t && t < best.triangle)) {
            best = { triangle: t, ...hit };
            limit = hit.t;
            far = boxLimit(limit);
          }
          if (any) return best;
        }
        continue;
      }
      const a = this.slab(c, o, inv, far);
      const b = this.slab(c + 1, o, inv, far);
      if (a <= b) {
        if (b !== Infinity) stack[depth++] = c + 1;
        if (a !== Infinity) stack[depth++] = c;
      } else {
        if (a !== Infinity) stack[depth++] = c;
        stack[depth++] = c + 1;
      }
    }
    return best;
  }

  private boxDistance(node: number, p: readonly number[]): number {
    let s = 0;
    for (let c = 0; c < 3; c++) {
      const x = p[c] as number;
      const a = this.box[node * 6 + c] as number;
      const b = this.box[node * 6 + c + 3] as number;
      const d = x < a ? a - x : x > b ? x - b : 0;
      s += d * d;
    }
    return s;
  }

  /** Closest point of one triangle to p (Ericson, Real-Time Collision Detection 5.1.5). */
  private closest(t: number, px: number, py: number, pz: number): NearestPoint {
    const pos = this.positions;
    const idx = this.indices;
    const i0 = (idx[t * 3] as number) * 3;
    const i1 = (idx[t * 3 + 1] as number) * 3;
    const i2 = (idx[t * 3 + 2] as number) * 3;
    const ax = pos[i0] as number;
    const ay = pos[i0 + 1] as number;
    const az = pos[i0 + 2] as number;
    const abx = (pos[i1] as number) - ax;
    const aby = (pos[i1 + 1] as number) - ay;
    const abz = (pos[i1 + 2] as number) - az;
    const acx = (pos[i2] as number) - ax;
    const acy = (pos[i2 + 1] as number) - ay;
    const acz = (pos[i2 + 2] as number) - az;
    const apx = px - ax;
    const apy = py - ay;
    const apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let u = 0;
    let v = 0;
    if (d1 <= 0 && d2 <= 0) {
      u = 0;
      v = 0;
    } else {
      const bpx = px - (ax + abx);
      const bpy = py - (ay + aby);
      const bpz = pz - (az + abz);
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) {
        u = 1;
        v = 0;
      } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          u = d1 / (d1 - d3);
          v = 0;
        } else {
          const cpx = px - (ax + acx);
          const cpy = py - (ay + acy);
          const cpz = pz - (az + acz);
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) {
            u = 0;
            v = 1;
          } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              u = 0;
              v = d2 / (d2 - d6);
            } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                u = 1 - w;
                v = w;
              } else {
                const denom = va + vb + vc;
                if (denom > 0) {
                  u = vb / denom;
                  v = vc / denom;
                }
              }
            }
          }
        }
      }
    }
    const qx = ax + u * abx + v * acx - px;
    const qy = ay + u * aby + v * acy - py;
    const qz = az + u * abz + v * acz - pz;
    return { triangle: t, u, v, distanceSquared: qx * qx + qy * qy + qz * qz };
  }

  /** The nearest surface point to p among accepted triangles. */
  nearest(p: readonly number[], accept?: (triangle: number) => boolean): NearestPoint | undefined {
    if (this.order.length === 0 || !finite3(p)) return undefined;
    const px = p[0] as number;
    const py = p[1] as number;
    const pz = p[2] as number;
    let best: NearestPoint | undefined;
    let bestD2 = Infinity;
    let bestTri = -1;
    const stackNode = new Int32Array(128);
    const stackDist = new Float64Array(128);
    let sp = 1;
    stackNode[0] = 0;
    stackDist[0] = this.boxDistance(0, p);
    const slack = PRUNE_SLACK;
    while (sp > 0) {
      sp--;
      const node = stackNode[sp] as number;
      const distance = stackDist[sp] as number;
      this.visits++;
      if (best !== undefined && distance > bestD2 + bestD2 * slack + slack) continue;
      const c = this.child[node] as number;
      if (c < 0) {
        const start = -1 - c;
        const end = start + (this.count[node] as number);
        for (let i = start; i < end; i++) {
          const t = this.order[i] as number;
          if (accept !== undefined && !accept(t)) continue;
          const q = this.closest(t, px, py, pz);
          if (
            best === undefined ||
            q.distanceSquared < bestD2 ||
            (q.distanceSquared === bestD2 && t < bestTri)
          ) {
            best = q;
            bestD2 = q.distanceSquared;
            bestTri = t;
          }
        }
        continue;
      }
      const a = this.boxDistance(c, p);
      const b = this.boxDistance(c + 1, p);
      if (a <= b) {
        stackNode[sp] = c + 1;
        stackDist[sp] = b;
        sp++;
        stackNode[sp] = c;
        stackDist[sp] = a;
        sp++;
      } else {
        stackNode[sp] = c;
        stackDist[sp] = a;
        sp++;
        stackNode[sp] = c + 1;
        stackDist[sp] = b;
        sp++;
      }
    }
    return best;
  }
}

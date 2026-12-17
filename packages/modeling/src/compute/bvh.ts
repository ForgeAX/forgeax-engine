import {
  createRustTriangleBvh,
  type RustBvhVec3,
  type RustTriangleBvh,
  type RustTriBvhRayHit,
} from '@forgeax/modeling-kernel/poly';

/**
 * Triangle bounding volume hierarchy of the bake job (design 4.1 `bake` baseline):
 * binned surface area heuristic splits (16 bins per axis), at most four triangles
 * per leaf, closest and any hit ray queries (both triangle sides) and nearest-point
 * queries. Closest hits and nearest points break ties by triangle index, so query
 * results do not depend on the tree. Delegated to the Rust/WASM `RustTriangleBvh`.
 */

/**
 * @internal Build option: `median` uses equal-count median splits instead of SAH (used by SAH benchmarks).
 */
export interface BvhOptions {
  readonly median?: boolean;
}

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

function validateBvhInputs(positions: ArrayLike<number>, indices: ArrayLike<number>): void {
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
}

function toPositionBuffer(
  positions: ArrayLike<number>,
): Float64Array | Float32Array | readonly number[] {
  if (
    positions instanceof Float64Array ||
    positions instanceof Float32Array ||
    Array.isArray(positions)
  ) {
    return positions;
  }
  return Float64Array.from(positions);
}

function toIndexBuffer(indices: ArrayLike<number>): Uint32Array | Int32Array | readonly number[] {
  if (indices instanceof Uint32Array || indices instanceof Int32Array || Array.isArray(indices)) {
    return indices;
  }
  return Uint32Array.from(indices);
}

function toRayHit(hit: RustTriBvhRayHit): RayHit {
  return { triangle: hit.triIndex, t: hit.t, u: hit.u, v: hit.v };
}

function toVec3(v: readonly number[]): RustBvhVec3 {
  return [v[0] as number, v[1] as number, v[2] as number];
}

/** Barycentric `(u, v)` of the closest point on triangle `(ab, ac)` to `ap` (Ericson 5.1.5). */
function closestBarycentric(
  abx: number,
  aby: number,
  abz: number,
  acx: number,
  acy: number,
  acz: number,
  apx: number,
  apy: number,
  apz: number,
): readonly [number, number] {
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [0, 0];

  const bpx = apx - abx;
  const bpy = apy - aby;
  const bpz = apz - abz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [1, 0];

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return [d1 / (d1 - d3), 0];

  const cpx = apx - acx;
  const cpy = apy - acy;
  const cpz = apz - acz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [0, 1];

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return [0, d2 / (d2 - d6)];

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [1 - w, w];
  }
  const denom = va + vb + vc;
  return denom > 0 ? [vb / denom, vc / denom] : [0, 0];
}

function closestTriangle(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  t: number,
  px: number,
  py: number,
  pz: number,
): NearestPoint {
  const i0 = (indices[t * 3] as number) * 3;
  const i1 = (indices[t * 3 + 1] as number) * 3;
  const i2 = (indices[t * 3 + 2] as number) * 3;
  const ax = positions[i0] as number;
  const ay = positions[i0 + 1] as number;
  const az = positions[i0 + 2] as number;
  const abx = (positions[i1] as number) - ax;
  const aby = (positions[i1 + 1] as number) - ay;
  const abz = (positions[i1 + 2] as number) - az;
  const acx = (positions[i2] as number) - ax;
  const acy = (positions[i2 + 1] as number) - ay;
  const acz = (positions[i2 + 2] as number) - az;
  const [u, v] = closestBarycentric(abx, aby, abz, acx, acy, acz, px - ax, py - ay, pz - az);
  const qx = ax + u * abx + v * acx - px;
  const qy = ay + u * aby + v * acy - py;
  const qz = az + u * abz + v * acz - pz;
  return { triangle: t, u, v, distanceSquared: qx * qx + qy * qy + qz * qz };
}

export class TriangleBvh {
  private readonly rust: RustTriangleBvh;
  private readonly nodeCount: number;
  private readonly triCount: number;
  private visitOffset = 0;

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
    validateBvhInputs(positions, indices);
    const created = createRustTriangleBvh(toPositionBuffer(positions), toIndexBuffer(indices), {
      median: options.median === true,
    });
    if (!created.ok) {
      if (created.error.code === 'kernel-invalid-value') {
        throw new RangeError(created.error.reason);
      }
      throw new Error(created.error.reason);
    }
    this.rust = created.value;
    const info = this.rust.info();
    if (!info.ok) {
      this.rust.dispose();
      throw new Error(info.error.reason);
    }
    this.nodeCount = info.value.nodes;
    this.triCount = info.value.triangles;
  }

  get nodes(): number {
    return this.nodeCount;
  }

  get triangles(): number {
    return this.triCount;
  }

  /** Node visits since construction or last reset, for the job's work meter. */
  get visits(): number {
    if (this.rust.isDisposed) return this.visitOffset;
    const info = this.rust.info();
    return info.ok ? info.value.visits + this.visitOffset : this.visitOffset;
  }

  set visits(value: number) {
    if (!this.rust.isDisposed) {
      this.rust.resetVisits();
    }
    this.visitOffset = value;
  }

  resetVisits(): void {
    this.visitOffset = 0;
    if (!this.rust.isDisposed) {
      this.rust.resetVisits();
    }
  }

  dispose(): void {
    this.rust.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Closest hit within [0, tmax] (or (minT, tmax]) among accepted triangles, or the first hit found when `any` is set. */
  raycast(
    o: readonly number[],
    d: readonly number[],
    tmax: number,
    any = false,
    accept?: (triangle: number) => boolean,
    minT?: number,
    _scratch?: { inverse: number[]; stack: number[] },
  ): RayHit | undefined {
    if (this.triCount === 0 || this.rust.isDisposed) return undefined;
    const origin = toVec3(o);
    const dir = toVec3(d);
    if (accept === undefined) {
      const res = this.rust.raycast(origin, dir, tmax, {
        anyHit: any,
        ...(minT === undefined ? {} : { minT }),
      });
      if (!res.ok) throw new Error(res.error.reason);
      return res.value === undefined ? undefined : toRayHit(res.value);
    }
    let curMinT = minT;
    for (;;) {
      const res = this.rust.raycast(origin, dir, tmax, {
        anyHit: false,
        ...(curMinT === undefined ? {} : { minT: curMinT }),
      });
      if (!res.ok) throw new Error(res.error.reason);
      const hit = res.value;
      if (hit === undefined) return undefined;
      if (accept(hit.triIndex)) return toRayHit(hit);
      if (hit.t >= tmax) return undefined;
      curMinT = hit.t;
    }
  }

  /** The nearest surface point to p among accepted triangles. */
  nearest(p: readonly number[], accept?: (triangle: number) => boolean): NearestPoint | undefined {
    if (this.triCount === 0 || this.rust.isDisposed) return undefined;
    const res = this.rust.nearest(toVec3(p));
    if (!res.ok) throw new Error(res.error.reason);
    const first = res.value;
    if (first === undefined) return undefined;
    if (accept === undefined || accept(first.triIndex)) {
      return {
        triangle: first.triIndex,
        u: first.u,
        v: first.v,
        distanceSquared: first.dist2,
      };
    }
    return this.nearestFiltered(p, accept);
  }

  private nearestFiltered(
    p: readonly number[],
    accept: (triangle: number) => boolean,
  ): NearestPoint | undefined {
    const px = p[0] as number;
    const py = p[1] as number;
    const pz = p[2] as number;
    let best: NearestPoint | undefined;
    let bestD2 = Number.POSITIVE_INFINITY;
    let bestTri = -1;
    for (let t = 0; t < this.triCount; t++) {
      if (!accept(t)) continue;
      const q = closestTriangle(this.positions, this.indices, t, px, py, pz);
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
    return best;
  }
}

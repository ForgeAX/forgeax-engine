import { err, ok, type Result } from '@forgeax/engine-types';
import { rustUvOverlapPairs, rustUvSlimEnergy, rustUvSlimFull } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import type { ModelingError } from '../errors';
import { cross, dot, length, normalize, sub, type Tuple3 } from '../geom';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { WorkMeter } from './job';

/** One island in element space: 3D point per element and element triples. */
export interface SlimIsland {
  readonly points: readonly Tuple3[];
  readonly triangles: readonly number[];
  /** The one boundary loop of a disk island (Tutte start); undefined for other topologies. */
  readonly disk: readonly number[] | undefined;
}

export interface SlimResult {
  /** Interleaved per-element UVs, every triangle positively oriented. */
  readonly uv: Float64Array;
  readonly iterations: number;
  /** Symmetric Dirichlet energy over 3D area: 4 is isometric. */
  readonly energy: number;
  /** The start folded, so SLIM ran from a Tutte embedding of the disk. */
  readonly tutte: boolean;
}

export interface SlimOptions {
  readonly fixed?: Uint8Array;
  readonly iterations?: number;
}

const STEP_MARGIN = 0.8;
const BACKTRACKS = 30;
const DENSITY_SLACK = 1e-9;

/** Per-triangle rest facts: 3D area and the UV-to-Jacobian gradient coefficients. */
export interface Rest {
  readonly area: Float64Array;
  /** Six per triangle: d/dx of corners 0..2, then d/dy. */
  readonly g: Float64Array;
}

/** @internal Rest facts of an island; undefined when it has a degenerate triangle. */
export function restOf(island: SlimIsland): Rest | undefined {
  const tris = island.triangles;
  const count = tris.length / 3;
  if (island.points.length === 0) return undefined;
  const area = new Float64Array(count);
  const g = new Float64Array(6 * count);
  let reach = 0;
  for (const p of island.points)
    reach = Math.max(reach, length(sub(p, island.points[0] as Tuple3)));
  for (let t = 0; t < count; t++) {
    const [p0, p1, p2] = [0, 1, 2].map((j) => island.points[tris[3 * t + j] as number]) as [
      Tuple3,
      Tuple3,
      Tuple3,
    ];
    const e1 = sub(p1, p0);
    const e2 = sub(p2, p0);
    const normal = cross(e1, e2);
    const doubled = length(normal);
    if (!(doubled > 1e-12 * reach * reach)) return undefined;
    const x = normalize(e1);
    const y = normalize(cross(normal, x));
    const [x1, x2, y2] = [length(e1), dot(e2, x), dot(e2, y)];
    const det = x1 * y2;
    const [d00, d01, d10, d11] = [y2 / det, -x2 / det, 0, x1 / det];
    area[t] = doubled / 2;
    g.set([-d00 - d10, d00, d10, -d01 - d11, d01, d11], 6 * t);
  }
  return { area, g };
}

function jacobian(
  rest: Rest,
  tris: readonly number[],
  x: Float64Array,
  t: number,
): [number, number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  for (let k = 0; k < 3; k++) {
    const e = tris[3 * t + k] as number;
    const gx = rest.g[6 * t + k] as number;
    const gy = rest.g[6 * t + 3 + k] as number;
    const u = x[2 * e] as number;
    const v = x[2 * e + 1] as number;
    a += u * gx;
    b += u * gy;
    c += v * gx;
    d += v * gy;
  }
  return [a, b, c, d];
}

function energyOf(rest: Rest, tris: readonly number[], x: Float64Array): number {
  let total = 0;
  for (let t = 0; t < rest.area.length; t++) {
    const [a, b, c, d] = jacobian(rest, tris, x, t);
    const det = a * d - b * c;
    if (!(det > 0)) return Infinity;
    const f = a * a + b * b + c * c + d * d;
    total += (rest.area[t] as number) * (f + f / (det * det));
  }
  return total;
}

/**
 * Symmetric Dirichlet energy per 3D area of a layout (4 is isometric, Infinity when folded).
 */
export function slimEnergy(island: SlimIsland, uv: Float64Array): number {
  const res = rustUvSlimEnergy(island.points, island.triangles, uv);
  return res.ok ? res.value : Infinity;
}

/** @internal Largest step along `dir` before some triangle's Jacobian determinant reaches zero. */
export function flipFreeStep(
  rest: Rest,
  tris: readonly number[],
  x: Float64Array,
  dir: Float64Array,
): number {
  let step = Infinity;
  for (let t = 0; t < rest.area.length; t++) {
    const [a, b, c, d] = jacobian(rest, tris, x, t);
    const [p, q, r, s] = jacobian(rest, tris, dir, t);
    const c0 = a * d - b * c;
    const c1 = a * s + p * d - b * r - q * c;
    const c2 = p * s - q * r;
    let root = Infinity;
    if (Math.abs(c2) <= 1e-14 * (Math.abs(c1) + Math.abs(c0))) {
      if (c1 < 0) root = -c0 / c1;
    } else {
      const disc = c1 * c1 - 4 * c2 * c0;
      if (disc >= 0) {
        const h = -(c1 + Math.sign(c1 === 0 ? 1 : c1) * Math.sqrt(disc)) / 2;
        for (const candidate of [h / c2, c0 / h]) {
          if (candidate > 0 && candidate < root) root = candidate;
        }
      }
    }
    step = Math.min(step, root);
  }
  return step;
}

/** @internal One SLIM backtracking line search inside the flip-free step bound. */
export function lineSearch(
  rest: Rest,
  tris: readonly number[],
  x: Float64Array,
  dir: Float64Array,
  energy: number,
): { readonly x: Float64Array; readonly energy: number } | undefined {
  let step = Math.min(1, STEP_MARGIN * flipFreeStep(rest, tris, x, dir));
  for (let b = 0; b < BACKTRACKS && step > 0; b++, step /= 2) {
    const candidate = x.map((v, i) => v + step * (dir[i] as number));
    const value = energyOf(rest, tris, candidate);
    if (value < energy) return { x: candidate, energy: value };
  }
  return undefined;
}

/**
 * SLIM: flip-free minimization of the symmetric Dirichlet energy, executed in Rust WASM.
 */
export function slim(
  island: SlimIsland,
  start: Float64Array,
  work: WorkMeter,
  options: SlimOptions = {},
): Result<SlimResult | undefined, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const res = rustUvSlimFull(island.points, island.triangles, start, {
    ...(island.disk === undefined ? {} : { disk: island.disk }),
    ...(options.fixed === undefined ? {} : { fixed: options.fixed }),
    ...(options.iterations === undefined ? {} : { iterations: options.iterations }),
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if ('unavailable' in res.value.value) {
    if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
    return ok(undefined);
  }
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    uv: res.value.value.uv,
    iterations: res.value.value.iterations,
    energy: res.value.value.energy,
    tutte: res.value.value.tutte,
  });
}

/**
 * Pairs of triangles (element triples over interleaved `uv`) that overlap with positive area,
 * using exact 2D predicates in the Rust WASM kernel.
 */
export function overlapPairs(triangles: readonly number[], uv: Float64Array): number {
  const res = rustUvOverlapPairs(triangles, uv);
  return res.ok ? res.value : 0;
}

/** What the gate looks at in one layout of an island. */
export interface LayoutFacts {
  /** Symmetric Dirichlet energy per 3D area (Infinity when folded). */
  readonly energy: number;
  /** Flipped plus zero-area triangles. */
  readonly flipped: number;
  /** Overlapping triangle pairs. */
  readonly overlaps: number;
  /** Largest per-triangle relative-area distortion (the texel density spread, >= 1). */
  readonly areaDistortion: number;
}

export type RefineVerdict = 'accepted' | 'flipped' | 'no-gain' | 'overlap' | 'density';

export function acceptRefinement(before: LayoutFacts, after: LayoutFacts): RefineVerdict {
  if (after.flipped > 0) return 'flipped';
  if (!(after.energy < before.energy)) return 'no-gain';
  if (after.overlaps > before.overlaps) return 'overlap';
  if (after.areaDistortion > before.areaDistortion * (1 + DENSITY_SLACK)) return 'density';
  return 'accepted';
}

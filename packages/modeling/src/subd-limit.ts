import { ok, type Result } from '@forgeax/engine-types';
import type { SubdivisionBoundary } from './compute/job';
import type { ModelingError } from './errors';
import { type EditMesh, NONE } from './mesh';
import { syncTsToRust } from './mesh-store-rust';
import { rustSubdivisionLimit } from './model-rust-ops';

/**
 * Limit class of a vertex under the Catmull-Clark rules `subdivide` applies, after every
 * half-sharp crease has decayed: `smooth` has no infinite crease edge, `crease` two (a cubic
 * B-spline curve along them), `corner` three or more or a pinned boundary corner (stays
 * put). A vertex with exactly one infinite crease edge (a dart) has no closed-form limit and
 * is reported as `model-precondition`; a dart of finite sharpness decays to `smooth`.
 */
export type LimitKind = 'smooth' | 'crease' | 'corner';

export interface LimitOptions {
  /** Vertex ids to evaluate (ascending order of the result); default every used vertex. */
  readonly vertices?: readonly number[];
  /** Open-boundary rule, as for `subdivide` (default `edgeAndCorner`). */
  readonly boundary?: SubdivisionBoundary;
  /** Work units for this query (one per face corner, times 24); default unbounded. */
  readonly budget?: number;
  /** Sharpness of flagged edges that store no level (as for `subdivide`; default infinite). */
  readonly creaseSharpness?: number;
}

/**
 * Limit positions and normals of a Catmull-Clark cage, parallel arrays in ascending vertex id
 * order. `normal` is the unit surface normal (right-hand rule on the face winding) of
 * `smooth` vertices; a `crease` or `corner` vertex has two or more tangent
 * planes, so its three components are zero.
 */
export interface LimitSurface {
  readonly vertices: Int32Array;
  readonly position: Float64Array;
  readonly normal: Float64Array;
  readonly kind: readonly LimitKind[];
  /** Edges at the vertex (faces + 1 on an open fan). */
  readonly valence: Int32Array;
}

/** Correctly rounded sum of the terms, independent of their order (Shewchuk partials). */
export function exactSum(terms: readonly number[]): number {
  const partials: number[] = [];
  for (const term of terms) {
    let x = term;
    let used = 0;
    for (const p of partials) {
      let y = p;
      if (Math.abs(x) < Math.abs(y)) {
        const t = x;
        x = y;
        y = t;
      }
      const hi = x + y;
      const lo = y - (hi - x);
      if (lo !== 0) partials[used++] = lo;
      x = hi;
    }
    partials.length = used;
    partials.push(x);
  }
  let n = partials.length;
  if (n === 0) return 0;
  n--;
  let hi = partials[n] as number;
  let lo = 0;
  while (n > 0) {
    const x = hi;
    n--;
    const y = partials[n] as number;
    hi = x + y;
    lo = y - (hi - x);
    if (lo !== 0) break;
  }
  const below = n > 0 ? (partials[n - 1] as number) : 0;
  if (n > 0 && ((lo < 0 && below < 0) || (lo > 0 && below > 0))) {
    const y = lo * 2;
    const x = hi + y;
    if (y === x - hi) hi = x;
  }
  return hi + 0;
}

/**
 * Closed-form Catmull-Clark limit positions and normals at the requested vertices (or every
 * vertex used by a face), backed by the Rust modeling kernel.
 */
export function subdivisionLimit(
  mesh: EditMesh,
  options: LimitOptions = {},
): Result<LimitSurface, ModelingError> {
  const vertMap = new Array<number>(mesh.vertexHighWater).fill(NONE);
  const synced = syncTsToRust(mesh, { domain: 'vert', ids: vertMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const rustToTs = new Map<number, number>();
    for (let tv = 0; tv < vertMap.length; tv++) {
      const rv = vertMap[tv];
      if (rv !== undefined && rv !== NONE) rustToTs.set(rv, tv);
    }
    const mappedOptions: LimitOptions =
      options.vertices === undefined
        ? options
        : {
            ...options,
            vertices: options.vertices.map((tv) => vertMap[tv] ?? -1),
          };
    const res = rustSubdivisionLimit(store, mappedOptions);
    if (!res.ok) return res;
    const s = res.value;
    const mappedVerts = Int32Array.from(s.vertices, (rv) => rustToTs.get(rv) ?? rv);
    return ok({
      vertices: mappedVerts,
      position: s.position,
      normal: s.normal,
      kind: s.kind,
      valence: s.valence,
    });
  } finally {
    store.dispose();
  }
}

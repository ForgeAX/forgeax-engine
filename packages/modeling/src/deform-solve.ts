import { err, ok, type Result } from '@forgeax/engine-types';
import type { ComputeOptions, ComputePolicy } from './compute/job';
import { type ModelingError, modelingError } from './errors';
import { cross, dot, length, sub, type Tuple3, triangulateLoop } from './geom';
import { type EditMesh, edgeKey } from './mesh';
import { Selector } from './selectors';

/**
 * Vertices a solve keeps in place: mesh-boundary vertices, vertices on sharp edges, or
 * the vertices of a face, edge or vertex selection.
 */
export type PinRule = 'boundary' | 'sharp' | Selector<'face' | 'edge' | 'vert'>;

/** The linear solves (solve.sparse jobs) of an assembled deformer. */
export interface DeformSolverOptions {
  /** Relative residual of each solve (default 1e-10). */
  readonly tolerance?: number;
  /** Conjugate-gradient iteration cap per solve (default max(100, 4 x unknowns)). */
  readonly maxIterations?: number;
  readonly compute?: ComputePolicy;
  /** Work units per solve job (default: the session budget). */
  readonly budget?: number;
}

export interface ImplicitSmoothOptions {
  /**
   * Diffusion time of each backward-Euler step, in units of the mean vertex area of the
   * smoothed region (so it does not depend on the model scale); 0.1 is a moderate step,
   * 1 a strong one that also flattens curved patches.
   */
  readonly lambda: number;
  /** Backward-Euler steps, each re-assembled on the current shape (default 1, at most 100). */
  readonly iterations?: number;
  /** Vertices that stay in place (default ['boundary', 'sharp']; [] pins nothing). */
  readonly pin?: PinRule | readonly PinRule[];
  /** Restore the enclosed volume after each step (closed meshes only). */
  readonly preserveVolume?: boolean;
  readonly solver?: DeformSolverOptions;
}

/** A rotation about `axis` through `origin` (default: the handle's centroid). */
export interface HandleRotation {
  readonly axis: Tuple3;
  /** Degrees, right-handed about axis. */
  readonly angle: number;
  readonly origin?: Tuple3;
}

/**
 * Vertices moved rigidly to a target: rotated about the rotation origin, then shifted
 * by `translate`, or so the centroid lands on `to`.
 */
export interface ArapHandle {
  readonly selector: Selector<'face' | 'edge' | 'vert'>;
  readonly translate?: Tuple3;
  readonly to?: Tuple3;
  readonly rotate?: HandleRotation;
}

export interface ArapOptions {
  readonly handles: readonly ArapHandle[];
  /** Local/global iterations (default 10, at most 200). */
  readonly iterations?: number;
  /** Vertices that stay in place besides the handles (default none). */
  readonly pin?: PinRule | readonly PinRule[];
  readonly solver?: DeformSolverOptions;
}

/** Session facts an assembled deformer needs: tolerance and the compute context of its jobs. */
export interface SolveContext extends ComputeOptions {
  readonly tolerance: number;
  readonly policy: ComputePolicy;
}

const W_MIN = 1e-3;
const W_MAX = 1e3;

/** JSON form of pin rules and handles for the journal (selectors become their descriptions). */
export function describePins(pin: PinRule | readonly PinRule[] | undefined): unknown {
  if (pin === undefined) return undefined;
  const one = (rule: PinRule) => (rule instanceof Selector ? rule.description : rule);
  return Array.isArray(pin) ? pin.map(one) : one(pin as PinRule);
}

export function describeHandles(handles: readonly ArapHandle[] | undefined): unknown {
  if (!Array.isArray(handles)) return handles;
  return handles.map((h) => ({
    ...h,
    selector: h?.selector instanceof Selector ? h.selector.description : h?.selector,
  }));
}

// ---- cotangent stencil ------------------------------------------------------------------

/** One undirected edge of the stencil with its clamped cotangent weight. */
interface StencilEdge {
  readonly a: number;
  readonly b: number;
  readonly w: number;
}

/**
 * Cotangent Laplacian of the faces around the free vertices (each face in its export
 * triangulation, so n-gons gain their diagonals): clamped edge weights and lumped
 * (one third of each triangle) vertex areas.
 */
interface Stencil {
  readonly edges: readonly StencilEdge[];
  readonly neighbours: ReadonlyMap<number, readonly { readonly j: number; readonly w: number }[]>;
  readonly area: ReadonlyMap<number, number>;
  readonly faces: readonly number[];
  readonly clamped: number;
}

function lowestPoint(points: readonly Tuple3[]): number {
  let best = 0;
  for (let i = 1; i < points.length; i++) {
    const p = points[i] as Tuple3;
    const q = points[best] as Tuple3;
    if (p[0] < q[0] || (p[0] === q[0] && (p[1] < q[1] || (p[1] === q[1] && p[2] < q[2])))) best = i;
  }
  return best;
}

function cotanStencil(
  mesh: EditMesh,
  free: ReadonlySet<number>,
  position: (v: number) => Tuple3,
  op: string,
): Result<Stencil, ModelingError> {
  const weight = new Map<number, { a: number; b: number; w: number }>();
  const area = new Map<number, number>();
  const faces: number[] = [];
  const key = edgeKey;
  for (const f of mesh.faces()) {
    const loop = mesh.faceVertices(f);
    if (!loop.some((v) => free.has(v))) continue;
    faces.push(f);
    // Start each loop at its lexicographically smallest point, so the triangulation (and
    // with it the weights of non-planar faces) depends on the geometry, not on ids.
    const start = lowestPoint(loop.map(position));
    const vs = [...loop.slice(start), ...loop.slice(0, start)];
    const points = vs.map(position);
    const triangles = triangulateLoop(points);
    if (triangles === undefined) {
      return err(
        modelingError(
          'model-degenerate',
          `${op}: every face around the solved vertices can be triangulated`,
          {
            face: f,
          },
        ),
      );
    }
    for (let t = 0; t < triangles.length; t += 3) {
      const ids = [0, 1, 2].map((k) => triangles[t + k] as number);
      const p = ids.map((i) => points[i] as Tuple3);
      const doubled = length(
        cross(sub(p[1] as Tuple3, p[0] as Tuple3), sub(p[2] as Tuple3, p[0] as Tuple3)),
      );
      if (!(doubled > 0)) {
        return err(
          modelingError(
            'model-degenerate',
            `${op}: the faces around the solved vertices have no zero-area triangles`,
            { face: f },
            'weld or dissolve collapsed faces before solving',
          ),
        );
      }
      for (let k = 0; k < 3; k++) {
        const vk = vs[ids[k] as number] as number;
        area.set(vk, (area.get(vk) ?? 0) + doubled / 6);
        const pk = p[k] as Tuple3;
        const u = sub(p[(k + 1) % 3] as Tuple3, pk);
        const w = sub(p[(k + 2) % 3] as Tuple3, pk);
        const cot = dot(u, w) / doubled;
        const a = vs[ids[(k + 1) % 3] as number] as number;
        const b = vs[ids[(k + 2) % 3] as number] as number;
        const id = key(a, b);
        const entry = weight.get(id);
        if (entry === undefined)
          weight.set(id, { a: Math.min(a, b), b: Math.max(a, b), w: cot / 2 });
        else entry.w += cot / 2;
      }
    }
  }
  let clamped = 0;
  const edges: StencilEdge[] = [];
  const neighbours = new Map<number, { j: number; w: number }[]>();
  const link = (x: number, y: number, w: number) => {
    const list = neighbours.get(x);
    if (list === undefined) neighbours.set(x, [{ j: y, w }]);
    else list.push({ j: y, w });
  };
  for (const entry of weight.values()) {
    if (!free.has(entry.a) && !free.has(entry.b)) continue;
    // Right-angle diagonals of planar quads weigh zero; only obtuse or needle triangles count as clamped.
    const w = Math.min(W_MAX, Math.max(W_MIN, entry.w));
    if (entry.w < 0 || entry.w > W_MAX) clamped++;
    edges.push({ a: entry.a, b: entry.b, w });
    link(entry.a, entry.b, w);
    link(entry.b, entry.a, w);
  }
  return ok({ edges, neighbours, area, faces, clamped });
}

/** Mean curvature |H| at each vertex: the cotangent Laplacian over twice the lumped area. */
function curvatures(
  stencil: Stencil,
  vertices: readonly number[],
  position: (v: number) => Tuple3,
): number[] {
  return vertices.map((v) => {
    const p = position(v);
    const sum: Tuple3 = [0, 0, 0];
    for (const { j, w } of stencil.neighbours.get(v) ?? []) {
      const q = position(j);
      for (let k = 0; k < 3; k++)
        sum[k] = (sum[k] as number) + w * ((p[k] as number) - (q[k] as number));
    }
    return length(sum) / (2 * (stencil.area.get(v) ?? 1));
  });
}

/**
 * Mean curvature |H| of vertices (cotangent Laplacian over twice the lumped area of
 * the surrounding triangles); used by smooth.implicit's report and its tests.
 */
export function meanCurvatures(
  mesh: EditMesh,
  vertices: readonly number[],
): Result<number[], ModelingError> {
  const position = (v: number) => mesh.position(v);
  const stencil = cotanStencil(mesh, new Set(vertices), position, 'meanCurvatures');
  if (!stencil.ok) return stencil;
  return ok(curvatures(stencil.value, vertices, position));
}

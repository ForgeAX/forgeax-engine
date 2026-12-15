import { err, ok, type Result } from '@forgeax/engine-types';
import { atan2, sin } from '../../dmath';
import { type ModelingError, modelingError } from '../../errors';
import { cross, dot, length, scale, sub, type Tuple3, triangulateLoop } from '../../geom';
import { type EditMesh, edgeKey } from '../../mesh';

// ---- cage (mean value coordinates) ---------------------------------------------------

function asin(x: number): number {
  const c = Math.min(1, Math.max(-1, x));
  return atan2(c, Math.sqrt(Math.max(0, 1 - c * c)));
}

/**
 * Mean value coordinates of `x` against a closed triangle cage; undefined when every triangle degenerates.
 */
export function meanValueWeights(
  x: Tuple3,
  points: readonly Tuple3[],
  triangles: readonly (readonly [number, number, number])[],
  epsilon: number,
): Float64Array | undefined {
  const weights = new Float64Array(points.length);
  const d = new Float64Array(points.length);
  const u: Tuple3[] = [];
  for (const [j, p] of points.entries()) {
    const r = sub(p, x);
    d[j] = length(r);
    if ((d[j] as number) < epsilon) {
      weights[j] = 1;
      return weights;
    }
    u.push(scale(r, 1 / (d[j] as number)));
  }
  let total = 0;
  for (const tri of triangles) {
    const uu = tri.map((j) => u[j] as Tuple3);
    const theta = [0, 1, 2].map(
      (i) => 2 * asin(length(sub(uu[(i + 1) % 3] as Tuple3, uu[(i + 2) % 3] as Tuple3)) / 2),
    );
    const h = ((theta[0] as number) + (theta[1] as number) + (theta[2] as number)) / 2;
    if (Math.PI - h < epsilon) {
      weights.fill(0);
      let sum = 0;
      for (let i = 0; i < 3; i++) {
        const w =
          sin(theta[i] as number) *
          (d[tri[(i + 2) % 3] as number] as number) *
          (d[tri[(i + 1) % 3] as number] as number);
        weights[tri[i] as number] = (weights[tri[i] as number] as number) + w;
        sum += w;
      }
      if (sum <= 0) return undefined;
      for (let j = 0; j < weights.length; j++) weights[j] = (weights[j] as number) / sum;
      return weights;
    }
    const c = [0, 1, 2].map(
      (i) =>
        (2 * sin(h) * sin(h - (theta[i] as number))) /
          (sin(theta[(i + 1) % 3] as number) * sin(theta[(i + 2) % 3] as number)) -
        1,
    );
    const det = dot(uu[0] as Tuple3, cross(uu[1] as Tuple3, uu[2] as Tuple3));
    const sign = det < 0 ? -1 : 1;
    const s = c.map((ci) => sign * Math.sqrt(Math.max(0, 1 - ci * ci)));
    if (s.some((si) => Math.abs(si) <= epsilon)) continue;
    for (let i = 0; i < 3; i++) {
      const prev = (i + 2) % 3;
      const next = (i + 1) % 3;
      const w =
        ((theta[i] as number) -
          (c[next] as number) * (theta[prev] as number) -
          (c[prev] as number) * (theta[next] as number)) /
        ((d[tri[i] as number] as number) * sin(theta[next] as number) * (s[prev] as number));
      weights[tri[i] as number] = (weights[tri[i] as number] as number) + w;
      total += w;
    }
  }
  if (!(Math.abs(total) > 0)) return undefined;
  for (let j = 0; j < weights.length; j++) weights[j] = (weights[j] as number) / total;
  return weights;
}

// ---- Taubin smoothing settings ------------------------------------------------------------

const W_MIN = 1e-3;
const W_MAX = 1e3;

/** JSON form of pin rules and handles for the journal (selectors become their descriptions). */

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

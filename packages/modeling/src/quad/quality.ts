import { cross3, dot3, len3, type P3, scale3, sub3, unit3 } from '../brep/vec';
import { normalize as unit } from '../geom';
import type { EditMesh } from '../mesh';

export interface QuadQuality {
  /** Quad faces over the measured faces. */
  readonly quadRatio: number;
  /** L4 scaled Jacobian summary over triangles and quads only. */
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  /** Interior vertices whose valence is not 4 in the measured face region. */
  readonly interiorNon4Valence: number;
  /** Edges with exactly one incident measured face. */
  readonly boundaryEdges: number;
  /** Measured faces that are not quads. */
  readonly nonQuadFaces: number;
}

/** Quality of `faces`, defaulting to the whole mesh. */
export function qualityOf(
  mesh: EditMesh,
  faceIds: Iterable<number> | undefined = undefined,
): QuadQuality {
  const faces =
    faceIds === undefined ? mesh.faces() : [...faceIds].filter((f) => mesh.isFaceAlive(f));
  const diag = meshDiagonal(mesh, true);
  let quads = 0,
    count = 0,
    min = Infinity,
    sum = 0;
  for (const f of faces) {
    const n = mesh.fLen[f] as number;
    if (n === 4) quads++;
    if (n > 4) continue;
    const vertices = mesh.faceVertices(f);
    const score = scaledJacobian(
      vertices.map((v) => mesh.position(v)),
      vertices,
      diag,
    );
    min = Math.min(min, score);
    sum += score;
    count++;
  }
  const { boundaryEdges, interiorNon4Valence } = quadTopology(
    mesh,
    faceIds === undefined ? undefined : faces,
  );
  return {
    quadRatio: faces.length === 0 ? 0 : quads / faces.length,
    scaledJacobian: { min: count ? min : 0, mean: count ? sum / count : 0 },
    interiorNon4Valence,
    boundaryEdges,
    nonQuadFaces: faces.length - quads,
  };
}

/** Count each undirected edge once, and count its endpoints toward interior valence.
 * A subset can repeat a face, so its incidence counts follow the supplied sequence. */
export function quadTopology(mesh: EditMesh, faces?: readonly number[]) {
  let boundaryEdges = 0,
    nonManifoldEdges = 0,
    interiorNon4Valence = 0;
  const degree = new Map<number, number>();
  const observe = (edge: number, incidence: number) => {
    if (incidence === 1) boundaryEdges++;
    if (incidence > 2) nonManifoldEdges++;
    for (let h = edge * 2; h <= edge * 2 + 1; h++) {
      const v = mesh.hVert[h] as number;
      const n = degree.get(v) ?? 0;
      if (n >= 0) degree.set(v, incidence === 1 ? -1 : n + 1);
    }
  };
  if (faces === undefined) {
    for (let h = 0; h < mesh.halfHighWater; h += 2) {
      const incidence =
        Number((mesh.hFace[h] as number) >= 0) + Number((mesh.hFace[h + 1] as number) >= 0);
      if (incidence > 0) observe(h >> 1, incidence);
    }
  } else {
    const seen = new Map<number, number>();
    for (const f of faces) {
      const start = mesh.fHalf[f] as number;
      let h = start;
      do {
        const edge = h >> 1;
        seen.set(edge, (seen.get(edge) ?? 0) + 1);
        h = mesh.hNext[h] as number;
      } while (h !== start);
    }
    for (const [edge, incidence] of seen) observe(edge, incidence);
  }
  for (const n of degree.values()) if (n >= 0 && n !== 4) interiorNon4Valence++;
  return { boundaryEdges, nonManifoldEdges, interiorNon4Valence };
}

/** Bounds of all live vertices, or only the vertices referenced by a face. */
export function meshDiagonal(mesh: EditMesh, includeLoose: boolean): number {
  if (includeLoose ? mesh.vertexCount === 0 : mesh.faceCount === 0) return 0;
  const n = includeLoose ? mesh.vertexHighWater : mesh.halfHighWater;
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const v = includeLoose ? i : (mesh.hVert[i] as number);
    if (includeLoose ? !mesh.isVertexAlive(v) : v < 0) continue;
    for (let k = 0; k < 3; k++) {
      const x = mesh.pos[v * 3 + k] as number;
      lo[k] = Math.min(lo[k] as number, x);
      hi[k] = Math.max(hi[k] as number, x);
    }
  }
  const dx = (hi[0] as number) - (lo[0] as number),
    dy = (hi[1] as number) - (lo[1] as number),
    dz = (hi[2] as number) - (lo[2] as number);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** L4 corner scaled Jacobian: min corner sine, zero for a degenerate element. */
export function scaledJacobian(
  points: readonly [number, number, number][],
  vertices: readonly number[],
  diag: number,
): number {
  const n = points.length;
  if (new Set(vertices).size !== n) return 0;
  let newellX = 0;
  let newellY = 0;
  let newellZ = 0;
  const edgeLengths: number[] = [];
  for (let i = 0; i < n; i++) {
    if (vertices[i] === vertices[(i + 1) % n]) return 0;
    const p = points[i] as [number, number, number];
    const q = points[(i + 1) % n] as [number, number, number];
    newellX += p[1] * q[2] - p[2] * q[1];
    newellY += p[2] * q[0] - p[0] * q[2];
    newellZ += p[0] * q[1] - p[1] * q[0];
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const dz = q[2] - p[2];
    edgeLengths.push(Math.sqrt(dx * dx + dy * dy + dz * dz));
  }
  const area2 = Math.sqrt(newellX * newellX + newellY * newellY + newellZ * newellZ);
  if (edgeLengths.some((length) => length <= 1e-12 * diag) || area2 <= 2e-12 * diag * diag)
    return 0;
  const normal: [number, number, number] = [newellX / area2, newellY / area2, newellZ / area2];
  let min = Infinity;
  for (let i = 0; i < n; i++) {
    const at = points[i] as [number, number, number];
    const next = points[(i + 1) % n] as [number, number, number];
    const previous = points[(i + n - 1) % n] as [number, number, number];
    const a = unit([next[0] - at[0], next[1] - at[1], next[2] - at[2]]);
    const b = unit([previous[0] - at[0], previous[1] - at[1], previous[2] - at[2]]);
    const cross: [number, number, number] = [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    min = Math.min(min, cross[0] * normal[0] + cross[1] * normal[1] + cross[2] * normal[2]);
  }
  return Number.isFinite(min) ? min : 0;
}

/** Scaled Jacobian of one quad: min over corners of dot(cross(a, b), N) with unit edges and N from the diagonals. */
export function diagonalJacobian(p: readonly P3[]): number {
  const n = cross3(sub3(p[2] as P3, p[0] as P3), sub3(p[3] as P3, p[1] as P3));
  const length = len3(n);
  if (length === 0) return 0;
  const normal = scale3(n, 1 / length);
  let min = Infinity;
  for (let i = 0; i < 4; i++) {
    const here = p[i] as P3;
    const d1 = sub3(p[(i + 1) % 4] as P3, here);
    const d2 = sub3(p[(i + 3) % 4] as P3, here);
    if (len3(d1) === 0 || len3(d2) === 0) return 0;
    min = Math.min(min, dot3(cross3(unit3(d1), unit3(d2)), normal));
  }
  return min;
}

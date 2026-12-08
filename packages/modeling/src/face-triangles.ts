import { type Tuple3, triangulateLoop } from './geom';
import { type EditMesh, type PartRole, partRole } from './mesh';

const TRIANGLE = [0, 1, 2] as const;

/** Local corner indices in export order. Triangular source faces need no position projection. */
export function localFaceTriangles(
  mesh: EditMesh,
  loop: readonly number[],
  domain: 'vertex' | 'half-edge',
): readonly number[] | undefined {
  return loop.length === 3
    ? TRIANGLE
    : triangulateLoop(
        loop.map((id) => mesh.position(domain === 'vertex' ? id : (mesh.hVert[id] as number))),
      );
}

/** Flat half-edge triples. Voxel and remesh use the original fan for self-overlapping loops. */
export function faceTriangleHalves(mesh: EditMesh, face: number, fan: true): number[];
export function faceTriangleHalves(mesh: EditMesh, face: number, fan?: false): number[] | undefined;
export function faceTriangleHalves(
  mesh: EditMesh,
  face: number,
  fan = false,
): number[] | undefined {
  const halves = mesh.faceHalves(face);
  if (halves.length === 3) return halves;
  const local = triangulateLoop(halves.map((h) => mesh.position(mesh.hVert[h] as number)));
  if (local !== undefined) {
    for (let i = 0; i < local.length; i++) local[i] = halves[local[i] as number] as number;
    return local;
  }
  if (!fan) return undefined;
  const result: number[] = [];
  for (let i = 1; i + 1 < halves.length; i++)
    result.push(halves[0] as number, halves[i] as number, halves[i + 1] as number);
  return result;
}

/** Nested triples for the public compute contract and boolean output provenance. */
export function faceTriangleRecords(mesh: EditMesh, face: number): number[][] | undefined {
  const halves = faceTriangleHalves(mesh, face);
  if (halves === undefined) return undefined;
  const records: number[][] = [];
  for (let i = 0; i < halves.length; i += 3)
    records.push([halves[i] as number, halves[i + 1] as number, halves[i + 2] as number]);
  return records;
}

/** Compact source vertices in first-used order and retain the owning face of each output triangle. */
export class IndexedFaceTriangles {
  readonly vertexOf = new Map<number, number>();
  readonly positions: number[] = [];
  readonly indices: number[] = [];
  readonly faceOf: number[] = [];

  append(mesh: EditMesh, face: number, owner = face): boolean {
    const vertices = mesh.faceVertices(face);
    const triangles = localFaceTriangles(mesh, vertices, 'vertex');
    if (triangles === undefined) return false;
    for (const local of triangles) {
      const v = vertices[local] as number;
      let index = this.vertexOf.get(v);
      if (index === undefined) {
        index = this.vertexOf.size;
        this.vertexOf.set(v, index);
        const offset = 3 * v;
        this.positions.push(
          mesh.pos[offset] as number,
          mesh.pos[offset + 1] as number,
          mesh.pos[offset + 2] as number,
        );
      }
      this.indices.push(index);
    }
    for (let i = 0; i < triangles.length; i += 3) this.faceOf.push(owner);
    return true;
  }
}

/** Face-ordered occlusion snapshot. With role filtering, all source faces still set the view bounds. */
export function occlusionFaces(
  mesh: EditMesh,
  faces: readonly number[],
  blocking?: readonly PartRole[],
) {
  const positions: number[] = [],
    indices: number[] = [],
    triangleFace: number[] = [];
  const lo: Tuple3 = [Infinity, Infinity, Infinity],
    hi: Tuple3 = [-Infinity, -Infinity, -Infinity];
  // Dense shared meshes retain one position per referenced vertex. Sparse face sets append directly.
  const shared =
    blocking?.length !== 0 && mesh.vertexHighWater <= faces.length * 2
      ? new Int32Array(mesh.vertexHighWater)
      : undefined;
  let admittedCorners = 0;
  for (const f of faces) {
    const vertices = mesh.faceVertices(f);
    const tri =
      blocking === undefined || blocking.includes(partRole(mesh, f))
        ? localFaceTriangles(mesh, vertices, 'vertex')
        : undefined;
    if (!tri && blocking === undefined) continue;
    const base = positions.length / 3;
    for (let k = 0; k < vertices.length; k++) {
      const v = vertices[k] as number;
      const offset = 3 * v;
      const x = mesh.pos[offset] as number,
        y = mesh.pos[offset + 1] as number,
        z = mesh.pos[offset + 2] as number;
      lo[0] = Math.min(lo[0], x);
      lo[1] = Math.min(lo[1], y);
      lo[2] = Math.min(lo[2], z);
      hi[0] = Math.max(hi[0], x);
      hi[1] = Math.max(hi[1], y);
      hi[2] = Math.max(hi[2], z);
      if (!tri) continue;
      if (shared) {
        const index = shared[v] as number;
        if (index > 0) {
          vertices[k] = index - 1;
          continue;
        }
        // Diagnostics identify the position in the original face stream before compaction.
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          const axis = !Number.isFinite(x) ? 0 : !Number.isFinite(y) ? 1 : 2;
          throw new RangeError(`position value ${3 * (admittedCorners + k) + axis} is not finite`);
        }
        vertices[k] = positions.length / 3;
        shared[v] = (vertices[k] as number) + 1;
      }
      positions.push(x, y, z);
    }
    if (!tri) continue;
    admittedCorners += vertices.length;
    for (const i of tri) indices.push(shared ? (vertices[i] as number) : base + i);
    if (blocking !== undefined) for (let i = 0; i < tri.length; i += 3) triangleFace.push(f);
  }
  return { positions, indices, triangleFace, lo, hi };
}

/** Number of triangles in polygon fans, independent of cut and corner data. */
export function triangleCount(mesh: EditMesh, faces: readonly number[] = mesh.faces()): number {
  let count = 0;
  for (const f of faces) count += (mesh.fLen[f] as number) - 2;
  return count;
}

/** Remesh quality compares the first-corner fans on both sides of the simplification. */
export function triangleSoup(mesh: EditMesh, faces: readonly number[] = mesh.faces()) {
  const corners = new Int32Array(3 * triangleCount(mesh, faces));
  let i = 0;
  for (const f of faces) {
    const first = mesh.fHalf[f] as number;
    const anchor = mesh.hVert[first] as number;
    let h = mesh.hNext[first] as number;
    for (let next = mesh.hNext[h] as number; next !== first; next = mesh.hNext[h] as number) {
      corners[i++] = anchor;
      corners[i++] = mesh.hVert[h] as number;
      corners[i++] = mesh.hVert[next] as number;
      h = next;
    }
  }
  return { points: mesh.pos, corners };
}

/** Export triangles with their source faces, using the polygon fan for untriangulable faces.
 * Synchronous consumers borrow positions; a query that outlives the mesh edit supplies its own snapshot.
 */
export function sourceTriangles(
  mesh: EditMesh,
  faces: readonly number[],
  points: Float64Array = mesh.pos,
) {
  const capacity = triangleCount(mesh, faces);
  const corners = new Int32Array(3 * capacity),
    face = new Int32Array(capacity);
  let offset = 0;
  for (const f of faces) {
    const halves = faceTriangleHalves(mesh, f, true);
    for (let k = 0; k < halves.length; k += 3) {
      face[offset / 3] = f;
      corners[offset++] = mesh.hVert[halves[k] as number] as number;
      corners[offset++] = mesh.hVert[halves[k + 1] as number] as number;
      corners[offset++] = mesh.hVert[halves[k + 2] as number] as number;
    }
  }
  return {
    points,
    corners: offset === corners.length ? corners : corners.subarray(0, offset),
    face: offset === corners.length ? face : face.subarray(0, offset / 3),
  };
}

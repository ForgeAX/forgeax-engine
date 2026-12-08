import {
  type RustEditMesh,
  rustCornerContact,
  rustEdgeContact,
  rustMeshContactPairs,
  rustMeshEdgeComponents,
  rustMeshFaceContacts,
  rustMeshHandleContactPairs,
  rustMeshHandleEdgeComponents,
  rustMeshHandleFaceContacts,
  rustPointTriangleDistance,
  rustTriangleContact,
} from '@forgeax/modeling-kernel';
import { encodeDenseSnapshotWithMaps } from './fxem';
import { faceCentroid, type Tuple3, windingNumber } from './geom';
import { EditMesh } from './mesh';
import { kernelErrorToModelingError } from './mesh-store-rust';

/** `cross`: the triangles properly pierce each other; `touch`: they only meet in contact. */
export type Contact = 'none' | 'touch' | 'cross';

type P = readonly [number, number, number];

export interface FaceContact {
  readonly faces: readonly [number, number];
  readonly contact: 'touch' | 'cross';
}

function buildInverseFaceMap(faceMap: Int32Array, faceCount: number): Int32Array {
  const inv = new Int32Array(faceCount).fill(-1);
  for (let orig = 0; orig < faceMap.length; orig++) {
    const fxemId = faceMap[orig] as number;
    if (fxemId >= 0) inv[fxemId] = orig;
  }
  return inv;
}

function mapFacesForward(
  faces: ReadonlySet<number> | readonly number[],
  faceMap: Int32Array,
): number[] {
  const out: number[] = [];
  for (const f of faces) {
    const mapped = faceMap[f];
    if (mapped !== undefined && mapped >= 0) out.push(mapped);
  }
  return out;
}

/** Rebuild a valid half-edge snapshot from face loops when validating an intentionally corrupted EditMesh. */
function rebuildCleanSnapshot(mesh: EditMesh): {
  bytes: Uint8Array;
  faceMap: Int32Array;
  faceCount: number;
} {
  const clean = new EditMesh();
  const vMap = new Int32Array(mesh.vertexHighWater).fill(-1);
  for (let v = 0; v < mesh.vertexHighWater; v++) {
    const o = v * 3;
    const x = mesh.pos[o] as number;
    const y = mesh.pos[o + 1] as number;
    const z = mesh.pos[o + 2] as number;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      vMap[v] = clean.addVertex(x, y, z);
    }
  }
  const faceMap = new Int32Array(mesh.faceHighWater).fill(-1);
  for (const f of mesh.faces()) {
    const verts = mesh.faceVertices(f);
    if (verts.length < 3) continue;
    const mapped = verts.map((v) => vMap[v] ?? -1);
    if (mapped.some((v) => v < 0)) continue;
    const added = clean.addFace(mapped);
    if (added.ok) faceMap[f] = added.value;
  }
  return {
    bytes: encodeDenseSnapshotWithMaps(clean).bytes,
    faceMap,
    faceCount: clean.faceCount,
  };
}

/** Exact contact class of two triangles that share no vertex. */
export function triangleContact(t1: readonly P[], t2: readonly P[], tolerance = 0): Contact {
  const res = rustTriangleContact(t1, t2, tolerance);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/**
 * Contact beyond the shared corner of two triangles that share exactly one vertex,
 * each given with that vertex first.
 */
export function cornerContact(t1: readonly P[], t2: readonly P[], tolerance = 0): Contact {
  const res = rustCornerContact(t1, t2, tolerance);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/** Two triangles that share an edge only meet beyond it when folded flat onto each other. */
export function edgeContact(t1: readonly P[], t2: readonly P[], tolerance = 0): Contact {
  const res = rustEdgeContact(t1, t2, tolerance);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/** @internal Edge-connected components of the mesh faces and whether each is closed. */
export function components(mesh: EditMesh): {
  of: Map<number, number>;
  faces: number[][];
  closed: boolean[];
} {
  if (mesh.faceCount === 0) return { of: new Map(), faces: [], closed: [] };
  let { bytes, faceMap } = encodeDenseSnapshotWithMaps(mesh);
  let faceCount = mesh.faceCount;
  let res = rustMeshEdgeComponents(bytes);
  if (!res.ok && res.error.field === 'fxem') {
    const rebuilt = rebuildCleanSnapshot(mesh);
    if (rebuilt.faceCount === 0) return { of: new Map(), faces: [], closed: [] };
    ({ bytes, faceMap, faceCount } = rebuilt);
    res = rustMeshEdgeComponents(bytes);
  }
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  if (faceMap === undefined) return res.value;
  const inv = buildInverseFaceMap(faceMap, faceCount);
  const of = new Map<number, number>();
  const faces = res.value.faces.map((comp, c) =>
    comp.map((fxemF) => {
      const orig = inv[fxemF] as number;
      of.set(orig, c);
      return orig;
    }),
  );
  return { of, faces, closed: res.value.closed };
}

/** @internal Distance from `p` to the closed triangle `t`. */
export function pointTriangleDistance(p: P, t: readonly P[]): number {
  const res = rustPointTriangleDistance(p, t);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

interface Box {
  readonly lo: P;
  readonly hi: P;
}

function triangleBox(t: readonly P[]): Box {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of t) {
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a] as number, p[a] as number);
      hi[a] = Math.max(hi[a] as number, p[a] as number);
    }
  }
  return { lo, hi };
}

/** Largest per-axis distance from `p` to `box`; a lower bound on the Euclidean distance. */
function gapOf(p: P, box: Box): number {
  let gap = 0;
  for (let a = 0; a < 3; a++) {
    const g = Math.max(
      (box.lo[a] as number) - (p[a] as number),
      (p[a] as number) - (box.hi[a] as number),
    );
    if (g > gap) gap = g;
  }
  return gap;
}

function maxAbs(boxes: readonly Box[]): number {
  let m = 0;
  for (const b of boxes)
    for (let a = 0; a < 3; a++) {
      m = Math.max(m, Math.abs(b.lo[a] as number), Math.abs(b.hi[a] as number));
    }
  return m;
}

function vertexBox(mesh: EditMesh, faces: readonly number[]): Box {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const f of faces) {
    for (const v of mesh.faceVertices(f)) {
      const p = mesh.position(v);
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a] as number, p[a] as number);
        hi[a] = Math.max(hi[a] as number, p[a] as number);
      }
    }
  }
  return { lo, hi };
}

/** Closed box test: a point on the box boundary may still lie on the surface. */
function insideBox(p: P, box: Box): boolean {
  return (
    p[0] >= box.lo[0] &&
    p[0] <= box.hi[0] &&
    p[1] >= box.lo[1] &&
    p[1] <= box.hi[1] &&
    p[2] >= box.lo[2] &&
    p[2] <= box.hi[2]
  );
}

/**
 * Whether closed part `inner` reaches deeper than `tolerance` into closed part
 * `outer`: one of its vertices or face centroids lies inside `outer` (winding number
 * above 1/2) and farther than `tolerance` from every triangle of it.
 */
/** @internal */
export function reachesInto(
  mesh: EditMesh,
  inner: readonly number[],
  outer: readonly number[],
  triangles: readonly (readonly P[])[],
  tolerance: number,
): boolean {
  const samples: P[] = [];
  const seen = new Set<number>();
  for (const f of inner) {
    samples.push(faceCentroid(mesh, f));
    for (const v of mesh.faceVertices(f)) {
      if (seen.has(v)) continue;
      seen.add(v);
      samples.push(mesh.position(v));
    }
  }
  const box = vertexBox(mesh, outer);
  const boxes = triangles.map(triangleBox);
  const slack = 1e-12 * (1 + maxAbs(boxes));
  return samples.some(
    (p) =>
      insideBox(p, box) &&
      windingNumber(mesh, outer, p as Tuple3) > 0.5 &&
      triangles.every(
        (t, i) =>
          gapOf(p, boxes[i] as Box) > tolerance + slack || pointTriangleDistance(p, t) > tolerance,
      ),
  );
}

function isEmptyFaces(faces: ReadonlySet<number> | readonly number[]): boolean {
  return 'size' in faces ? faces.size === 0 : faces.length === 0;
}

function queryFaceContacts(
  bytes: Uint8Array,
  limit: number,
  tolerance: number,
  only: ReadonlySet<number> | undefined,
  faceMap: Int32Array | undefined,
) {
  const mappedOnly =
    only === undefined ? undefined : faceMap === undefined ? only : mapFacesForward(only, faceMap);
  if (mappedOnly !== undefined && isEmptyFaces(mappedOnly)) {
    return undefined;
  }
  return rustMeshFaceContacts(bytes, {
    limit,
    tolerance,
    ...(mappedOnly === undefined ? {} : { only: mappedOnly }),
  });
}

/**
 * Exact contacts between triangles of different faces (delegated to Rust/WASM).
 * Remaps face IDs transparently when `mesh` contains non-canonical face slots.
 */
export function faceContacts(
  mesh: EditMesh,
  limit: number,
  tolerance: number,
  /** Only pairs with at least one of these faces (an operation's written faces). */
  only?: ReadonlySet<number>,
  _shellParts?: ReturnType<typeof components>,
): { contacts: FaceContact[]; total: number } {
  if (mesh.faceCount === 0) return { contacts: [], total: 0 };
  let { bytes, faceMap } = encodeDenseSnapshotWithMaps(mesh);
  let faceCount = mesh.faceCount;
  let res = queryFaceContacts(bytes, limit, tolerance, only, faceMap);
  if (res === undefined) return { contacts: [], total: 0 };
  if (!res.ok && res.error.field === 'fxem') {
    const rebuilt = rebuildCleanSnapshot(mesh);
    if (rebuilt.faceCount === 0) return { contacts: [], total: 0 };
    ({ bytes, faceMap, faceCount } = rebuilt);
    res = queryFaceContacts(bytes, limit, tolerance, only, faceMap);
    if (res === undefined) return { contacts: [], total: 0 };
  }
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  if (faceMap === undefined) return res.value;
  const inv = buildInverseFaceMap(faceMap, faceCount);
  const contacts = res.value.contacts.map((c): FaceContact => {
    const a = inv[c.faces[0]] as number;
    const b = inv[c.faces[1]] as number;
    return { faces: a < b ? [a, b] : [b, a], contact: c.contact };
  });
  return { contacts, total: res.value.total };
}

/** Deterministic sorted face contact pairs touching at least one face in `faces`. */
export function contactPairs(
  mesh: EditMesh,
  faces: ReadonlySet<number> | readonly number[],
  tolerance: number,
): [number, number][] {
  if (mesh.faceCount === 0) return [];
  const { bytes, faceMap } = encodeDenseSnapshotWithMaps(mesh);
  const mapped = faceMap === undefined ? faces : mapFacesForward(faces, faceMap);
  if (isEmptyFaces(mapped)) return [];
  const res = rustMeshContactPairs(bytes, mapped, tolerance);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  if (faceMap === undefined) return res.value;
  const inv = buildInverseFaceMap(faceMap, mesh.faceCount);
  const pairs = res.value.map(([fa, fb]): [number, number] => {
    const a = inv[fa] as number;
    const b = inv[fb] as number;
    return a < b ? [a, b] : [b, a];
  });
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return pairs;
}

/** @internal Edge-connected components directly on a live `RustEditMesh` handle. */
export function componentsOnRustMesh(mesh: RustEditMesh): {
  of: Map<number, number>;
  faces: number[][];
  closed: boolean[];
} {
  if (mesh.counts().faceCount === 0) return { of: new Map(), faces: [], closed: [] };
  const res = rustMeshHandleEdgeComponents(mesh);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/** @internal Exact face contacts directly on a live `RustEditMesh` handle. */
export function faceContactsOnRustMesh(
  mesh: RustEditMesh,
  limit: number,
  tolerance: number,
  only?: ReadonlySet<number>,
): { contacts: FaceContact[]; total: number } {
  if (mesh.counts().faceCount === 0) return { contacts: [], total: 0 };
  if (only !== undefined && only.size === 0) return { contacts: [], total: 0 };
  const res = rustMeshHandleFaceContacts(mesh, {
    limit,
    tolerance,
    ...(only === undefined ? {} : { only }),
  });
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/** @internal Deterministic sorted face contact pairs directly on a live `RustEditMesh` handle. */
export function contactPairsOnRustMesh(
  mesh: RustEditMesh,
  faces: ReadonlySet<number> | readonly number[],
  tolerance: number,
): [number, number][] {
  if (mesh.counts().faceCount === 0 || isEmptyFaces(faces)) return [];
  const res = rustMeshHandleContactPairs(mesh, { faces, tolerance });
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/** @internal Order-free key of a face pair. */
export const pairKey = (a: number, b: number): string => (a < b ? `${a},${b}` : `${b},${a}`);

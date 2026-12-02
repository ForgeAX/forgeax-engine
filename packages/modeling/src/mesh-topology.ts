import { type CornerChannelName, type EditMesh, NONE } from './mesh';
import type { EditMeshSoaViews } from './mesh-store';

type VertexIncidence = Pick<EditMeshSoaViews, 'fHalf' | 'hVert' | 'hNext'>;

/** Vertices touching the selected faces, in first-corner order, on either mesh store. */
export function faceVertexSet(
  mesh: VertexIncidence,
  faces: Iterable<number>,
  out = new Set<number>(),
) {
  for (const f of faces) {
    const first = mesh.fHalf[f] ?? NONE;
    let h = first;
    if (h === NONE) continue;
    do {
      out.add(mesh.hVert[h] as number);
      h = mesh.hNext[h] ?? NONE;
    } while (h !== first && h !== NONE);
  }
  return out;
}

/** Stable deformation order for the endpoints or corners of a resolved selection. */
export function selectedVertices(
  mesh: VertexIncidence,
  domain: 'edge' | 'face',
  ids: Iterable<number>,
) {
  const vertices = domain === 'face' ? faceVertexSet(mesh, ids) : new Set<number>();
  if (domain === 'edge') {
    for (const e of ids) {
      vertices.add(mesh.hVert[2 * e] as number);
      vertices.add(mesh.hVert[2 * e + 1] as number);
    }
  }
  return [...vertices].sort((a, b) => a - b);
}

type Parents = number[] | Int32Array | Uint32Array;

/** Resolve a dense or growing parent array, shortening the traversed path. */
export function indexRoot(parents: Parents, index: number): number {
  for (;;) {
    const next = parents[index] as number;
    if (next === index) return index;
    const above = parents[next] as number;
    if (above === next) return next;
    parents[index] = above;
    index = above;
  }
}

/** Components of observed IDs. Unjoined IDs can be queried without retaining them. */
export class SparseGroups {
  private readonly parents = new Map<number, number>();
  count = 0;

  find(id: number): number {
    return sparseRoot(this.parents, id);
  }

  private include(id: number): number {
    if (this.parents.has(id)) return this.find(id);
    this.parents.set(id, id);
    this.count++;
    return id;
  }

  union(a: number, b: number): void {
    const left = this.include(a);
    const right = this.include(b);
    if (left === right) return;
    this.parents.set(Math.max(left, right), Math.min(left, right));
    this.count--;
  }
}

/** A missing sparse key represents a singleton. Only merged elements need a map entry. */
export function sparseRoot<K extends number | string>(parents: Map<K, K>, key: K): K {
  let root = key;
  let next = parents.get(root);
  while (next !== undefined && next !== root) {
    root = next;
    next = parents.get(root);
  }
  while (key !== root) {
    next = parents.get(key) as K;
    if (next === root) break;
    parents.set(key, root);
    key = next;
  }
  return root;
}

export class UnionFind {
  readonly parent: Int32Array;
  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  find(i: number): number {
    return indexRoot(this.parent, i);
  }
  union(a: number, b: number): void {
    const ra = this.find(a),
      rb = this.find(b);
    if (ra < rb) this.parent[rb] = ra;
    else if (rb < ra) this.parent[ra] = rb;
  }
}

/** Compare authored channel coordinates on both ends of a paired half edge. */
export function joinedCornerEdge(
  mesh: EditMesh,
  channel: CornerChannelName,
  coordinates?: 2,
): (h: number) => boolean {
  const data = mesh.channels.get(channel);
  const width = coordinates ?? data?.dim ?? 0;
  const same = (a: number, b: number) => {
    if (!data?.set[a] || !data.set[b]) return false;
    const x = a * data.dim,
      y = b * data.dim;
    for (let k = 0; k < width; k++) if (data.values[x + k] !== data.values[y + k]) return false;
    return true;
  };
  return (h) => same(h, mesh.hNext[h ^ 1] as number) && same(mesh.hNext[h] as number, h ^ 1);
}

/** Connected components across admitted shared edges, retaining input order unless ascending order is requested. */
export function edgeConnectedFaces(
  mesh: EditMesh,
  faces: readonly number[],
  joined: (h: number, face: number, other: number) => boolean,
  order: 'input' | 'ascending' = 'input',
): number[][] {
  const local = new Map<number, number>();
  let ascending = true;
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i] as number;
    local.set(f, i);
    if (i > 0 && f < (faces[i - 1] as number)) ascending = false;
  }
  const sets = new UnionFind(faces.length);
  for (const f of faces) {
    const first = mesh.fHalf[f] as number;
    let h = first;
    do {
      const other = mesh.hFace[h ^ 1] as number;
      const neighbor = other > f ? local.get(other) : undefined;
      if (neighbor !== undefined && joined(h, f, other))
        sets.union(local.get(f) as number, neighbor);
      h = mesh.hNext[h] as number;
    } while (h !== first);
  }
  const groups = new Map<number, number[]>();
  const ordered = order === 'ascending' && !ascending ? [...faces].sort((a, b) => a - b) : faces;
  for (let i = 0; i < ordered.length; i++) {
    const f = ordered[i] as number;
    const root = sets.find(order === 'input' ? i : (local.get(f) as number));
    const group = groups.get(root);
    if (group) group.push(f);
    else groups.set(root, [f]);
  }
  return [...groups.values()];
}

/** Depth-first mesh shells, retaining face visitation order for winding-number reductions. */
export function meshShells(
  mesh: EditMesh,
  closed?: boolean[],
  selection?: ReadonlySet<number>,
): { of: Map<number, number>; faces: number[][] } {
  const of = new Map<number, number>();
  const faces: number[][] = [];
  const stack: number[] = [];
  for (const seed of selection ?? mesh.faces()) {
    if (of.has(seed)) continue;
    const id = faces.length;
    const list: number[] = [];
    let isClosed = true;
    stack.push(seed);
    of.set(seed, id);
    while (stack.length > 0) {
      const f = stack.pop() as number;
      list.push(f);
      const first = mesh.fHalf[f] as number;
      let h = first;
      do {
        const g = mesh.hFace[h ^ 1] as number;
        if (g === NONE || (selection && !selection.has(g))) isClosed = false;
        else if (!of.has(g)) {
          of.set(g, id);
          stack.push(g);
        }
        h = mesh.hNext[h] as number;
      } while (h !== first);
    }
    faces.push(list);
    closed?.push(isClosed);
  }
  return { of, faces };
}

/** Vertex-connected face groups, ordered by first face. Voxel fields retain the input face order within each group. */
export function vertexComponents(
  mesh: EditMesh,
  faces: readonly number[],
  order: 'ascending' | 'input' = 'ascending',
): number[][] {
  if (faces.length === 0) return [];
  // A single sparse edit can retain only its touched vertices. Medium and dense selections use four-byte parent slots.
  const parents =
    mesh.vertexHighWater <= 32 * faces.length
      ? new UnionFind(mesh.vertexHighWater)
      : new Map<number, number>();
  const root =
    parents instanceof Map ? (v: number) => sparseRoot(parents, v) : (v: number) => parents.find(v);
  let ascending = true;
  let previous = -1;
  for (const f of faces) {
    if (f < previous) ascending = false;
    previous = f;
    const first = mesh.fHalf[f] as number;
    if (parents instanceof Map) {
      const owner = sparseRoot(parents, mesh.hVert[first] as number);
      for (let h = mesh.hNext[first] as number; h !== first; h = mesh.hNext[h] as number) {
        const other = sparseRoot(parents, mesh.hVert[h] as number);
        if (owner !== other) parents.set(other, owner);
      }
    } else {
      const table = parents.parent;
      let owner = indexRoot(table, mesh.hVert[first] as number);
      for (let h = mesh.hNext[first] as number; h !== first; h = mesh.hNext[h] as number) {
        const other = indexRoot(table, mesh.hVert[h] as number);
        if (owner < other) table[other] = owner;
        else if (other < owner) {
          table[owner] = other;
          owner = other;
        }
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const f of !ascending && order === 'ascending' ? [...faces].sort((a, b) => a - b) : faces) {
    const id = root(mesh.hVert[mesh.fHalf[f] as number] as number);
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [f]);
    else group.push(f);
  }
  const result = [...groups.values()];
  if (!ascending && order === 'input') result.sort((a, b) => (a[0] as number) - (b[0] as number));
  return result;
}

/** Edge and shell counts of a mesh after welding positions at distance 0. */
export interface ExportTopology {
  /** Welded edges used by exactly one face. */
  readonly freeEdges: number;
  /** Welded edges used by more than two faces. */
  readonly nonManifoldEdges: number;
  /** Groups of faces connected through welded vertices. */
  readonly components: number;
}

/**
 * Topology of `faces` with vertices merged when their f32 positions are bitwise equal (-0
 * equals 0): the identity a renderer-side re-weld of the exported buffer sees, whatever
 * vertex ids the source used. Edges collapsed to a point by the weld are ignored.
 */
export function weldedTopology(mesh: EditMesh, faces: readonly number[]): ExportTopology {
  const ids = new Map<string, number>();
  const weldedOf = new Map<number, number>();
  const parent: number[] = [];
  let components = 0;
  const weld = (v: number): number => {
    let id = weldedOf.get(v);
    if (id !== undefined) return id;
    const offset = 3 * v;
    const key = `${Math.fround(mesh.pos[offset] as number)},${Math.fround(mesh.pos[offset + 1] as number)},${Math.fround(mesh.pos[offset + 2] as number)}`;
    id = ids.get(key);
    if (id === undefined) {
      id = parent.length;
      parent.push(id);
      components++;
      ids.set(key, id);
    }
    weldedOf.set(v, id);
    return id;
  };
  const uses = new Map<string, number>();
  for (const f of faces) {
    const first = mesh.fHalf[f] as number;
    const start = weld(mesh.hVert[first] as number);
    let a = start,
      h = first;
    do {
      h = mesh.hNext[h] as number;
      const b = h === first ? start : weld(mesh.hVert[h] as number);
      if (a !== b) {
        const ra = indexRoot(parent, a),
          rb = indexRoot(parent, b);
        if (ra !== rb) {
          parent[ra] = rb;
          components--;
        }
        const key = a < b ? `${a}:${b}` : `${b}:${a}`;
        uses.set(key, (uses.get(key) ?? 0) + 1);
      }
      a = b;
    } while (h !== first);
  }
  let freeEdges = 0;
  let nonManifoldEdges = 0;
  for (const count of uses.values()) {
    if (count === 1) freeEdges++;
    else if (count > 2) nonManifoldEdges++;
  }
  return {
    freeEdges,
    nonManifoldEdges,
    components,
  };
}

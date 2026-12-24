import { ok, type Result } from '@forgeax/engine-types';
import { pushAll, replaceAll } from './arrays';
import { degenerateGeometry, failedPrecondition, type ModelingError } from './errors';
import type { CornerChannelView, EditMeshSoaViews } from './mesh-store-rust';

/** Absent element reference in every topology array. */
export const NONE = -1;

/** Edge intent flags. They record author intent and are never written by derivation. */
export const EDGE_SHARP = 1;
export const EDGE_SEAM = 2;

/** Face flags. */
export const FACE_MIRRORED = 1;
/** Edge treatment (a bevel's round or chamfer, a surface blend band): not panel skin. */
export const FACE_EDGE_ROUND = 2;
/** Part role bits (2-3): what the face's part is for. Old snapshots decode as `form` (0). */
export const FACE_ROLE_SHIFT = 2;
export const FACE_ROLE_MASK = 0b1100;
/** A floating detail shell: booleans carry it untouched, the bake reads it as a floater. */
export const FACE_FLOAT = 16;
/**
 * A cell `m.surface` cut along a trim loop. The surface-cut fact lives in this flag; the 'trim' tag
 * is author vocabulary (any author may tag faces 'trim') and says nothing about how a face was made.
 */
export const FACE_SURFACE_TRIM = 32;

/**
 * What a part is for: `form` makes up the body the low keeps, `detail` (bolts, vents,
 * recesses) is left to the bake, `tool` (cutters, blank profiles) shapes a form.
 */
export type PartRole = 'form' | 'detail' | 'tool';
export const PART_ROLES: readonly PartRole[] = ['form', 'detail', 'tool'];

export function partRole(mesh: EditMesh, f: number): PartRole {
  return PART_ROLES[((mesh.fFlags[f] as number) & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT] ?? 'form';
}

export function setPartRole(mesh: EditMesh, f: number, role: PartRole): void {
  const flags = (mesh.fFlags[f] as number) & ~FACE_ROLE_MASK;
  mesh.fFlags[f] = flags | (PART_ROLES.indexOf(role) << FACE_ROLE_SHIFT);
}

/** Corner channels share one closed vocabulary that maps onto runtime vertex slots. */
export type CornerChannelName =
  | 'uv0'
  | 'uv1'
  | 'uv2'
  | 'uv3'
  | 'uv4'
  | 'uv5'
  | 'uv6'
  | 'uv7'
  | 'color'
  | 'domain';

export const CORNER_CHANNEL_DIMENSIONS: Readonly<Record<CornerChannelName, number>> = {
  uv0: 2,
  uv1: 2,
  uv2: 2,
  uv3: 2,
  uv4: 2,
  uv5: 2,
  uv6: 2,
  uv7: 2,
  color: 4,
  domain: 3,
};

type FaceAttributes = Pick<
  EditMeshSoaViews,
  'fMaterial' | 'fLabel' | 'fRole' | 'fFlags' | 'tagWords' | 'fTags'
>;

export function copyFaceAttributes(
  source: FaceAttributes,
  from: number,
  target: FaceAttributes,
  to: number,
) {
  target.fMaterial[to] = source.fMaterial[from] as number;
  target.fLabel[to] = source.fLabel[from] as number;
  target.fRole[to] = source.fRole[from] as number;
  target.fFlags[to] = source.fFlags[from] as number;
  const words = Math.min(source.tagWords, target.tagWords);
  for (let w = 0; w < words; w++) {
    target.fTags[to * target.tagWords + w] = source.fTags[from * source.tagWords + w] as number;
  }
}

/** Copy an authored corner between channel arrays after both stores have allocated them. */
export function copyCornerValue(
  source: CornerChannelView,
  from: number,
  target: CornerChannelView,
  to: number,
): void {
  for (let i = 0; i < source.dim; i++) {
    target.values[to * source.dim + i] = source.values[from * source.dim + i] as number;
  }
  target.set[to] = 1;
}

interface CornerChannel {
  readonly dim: number;
  values: Float32Array;
  set: Uint8Array;
}

/** The next unused surface id follows the largest id present, including noncontiguous ids. */
export function nextPatchId(domain: CornerChannel | undefined, halfHighWater: number): number {
  if (domain === undefined) return 0;
  let next = 0;
  for (let h = 0; h < halfHighWater; h++) {
    if (domain.set[h]) next = Math.max(next, Math.round(domain.values[h * domain.dim] ?? 0) + 1);
  }
  return next;
}

const ALIVE = 0x80000000;
const MAX_VERTICES = 1 << 26;

function grow<T extends Float64Array | Float32Array | Int32Array | Uint32Array | Uint8Array>(
  array: T,
  length: number,
  fill?: number,
): T {
  if (array.length >= length) return array;
  let capacity = Math.max(16, array.length);
  while (capacity < length) capacity *= 2;
  const next = new (array.constructor as new (n: number) => T)(capacity);
  next.set(array);
  if (fill !== undefined) next.fill(fill, array.length);
  return next;
}

function comparePositions(mesh: EditMesh, ha: number, hb: number): number {
  const a = (mesh.hVert[ha] as number) * 3;
  const b = (mesh.hVert[hb] as number) * 3;
  for (let i = 0; i < 3; i++) {
    const d = (mesh.pos[a + i] as number) - (mesh.pos[b + i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

function remapUsedTagNames(
  names: readonly string[],
  used: Uint32Array,
  target: string[],
): Int32Array {
  for (let t = 0; t < names.length; t++)
    if (((used[t >>> 5] as number) & (1 << (t & 31))) !== 0) target.push(names[t] as string);
  target.sort();
  const rank = new Map<string, number>();
  for (let i = 0; i < target.length; i++) rank.set(target[i] as string, i);
  const remap = new Int32Array(names.length);
  for (let t = 0; t < names.length; t++) remap[t] = rank.get(names[t] as string) ?? 0;
  return remap;
}

export function edgeKey(a: number, b: number): number {
  return a < b ? a * MAX_VERTICES + b : b * MAX_VERTICES + a;
}

/** The two vertices of an `edgeKey`, smaller first. */
export function edgeEnds(key: number): [number, number] {
  const b = key % MAX_VERTICES;
  return [(key - b) / MAX_VERTICES, b];
}

/**
 * Editable manifold polygon mesh: paired half-edges (twin = h ^ 1, edge = h >> 1),
 * n-gon faces and per-corner channels. A corner is a face half-edge; its value
 * belongs to face hFace[h] at vertex hVert[h]. Arrays are struct-of-arrays and
 * grow by doubling so a compacted mesh transfers as plain buffers.
 */
export class EditMesh {
  vertexHighWater = 0;
  halfHighWater = 0;
  faceHighWater = 0;

  pos = new Float64Array(0);
  vGen = new Uint32Array(0);

  hVert = new Int32Array(0);
  hNext = new Int32Array(0);
  hPrev = new Int32Array(0);
  hFace = new Int32Array(0);
  eFlags = new Uint8Array(0);

  fHalf = new Int32Array(0);
  fLen = new Int32Array(0);
  fGen = new Uint32Array(0);
  fMaterial = new Int32Array(0);
  fLabel = new Int32Array(0);
  fRole = new Int32Array(0);
  fFlags = new Uint8Array(0);
  fTags = new Uint32Array(0);
  tagWords = 1;
  patchCount = 0;

  readonly channels = new Map<CornerChannelName, CornerChannel>();
  readonly tagNames: string[] = [];
  readonly labelNames: string[] = [''];
  readonly roleNames: string[] = [''];
  readonly materialNames: string[] = ['Default'];

  topologyStamp = 0;
  shapeStamp = 0;
  replaceEpoch = 0;

  private readonly edgeIndex = new Map<number, number>();
  private readonly freeVertices: number[] = [];
  private readonly freeEdges: number[] = [];
  private readonly freeFaces: number[] = [];

  /** Pre-allocate SoA capacities when counts are known up front (e.g. FXEM decode). */
  reserve(vertices: number, halves: number, faces: number, tagWords = this.tagWords): void {
    this.pos = grow(this.pos, vertices * 3);
    this.vGen = grow(this.vGen, vertices);
    this.hVert = grow(this.hVert, halves, NONE);
    this.hNext = grow(this.hNext, halves, NONE);
    this.hPrev = grow(this.hPrev, halves, NONE);
    this.hFace = grow(this.hFace, halves, NONE);
    this.eFlags = grow(this.eFlags, halves >> 1);
    this.fHalf = grow(this.fHalf, faces, NONE);
    this.fLen = grow(this.fLen, faces);
    this.fGen = grow(this.fGen, faces);
    this.fMaterial = grow(this.fMaterial, faces);
    this.fLabel = grow(this.fLabel, faces);
    this.fRole = grow(this.fRole, faces);
    this.fFlags = grow(this.fFlags, faces);
    this.tagWords = Math.max(this.tagWords, tagWords);
    this.fTags = grow(this.fTags, faces * this.tagWords);
  }

  get vertexCount(): number {
    return this.vertexHighWater - this.freeVertices.length;
  }

  get faceCount(): number {
    return this.faceHighWater - this.freeFaces.length;
  }

  get edgeCount(): number {
    return this.halfHighWater / 2 - this.freeEdges.length;
  }

  isVertexAlive(v: number): boolean {
    return v >= 0 && v < this.vertexHighWater && ((this.vGen[v] as number) & ALIVE) !== 0;
  }

  isFaceAlive(f: number): boolean {
    return f >= 0 && f < this.faceHighWater && ((this.fGen[f] as number) & ALIVE) !== 0;
  }

  isEdgeAlive(e: number): boolean {
    return e >= 0 && e * 2 < this.halfHighWater && (this.hVert[e * 2] as number) !== NONE;
  }

  addVertex(x: number, y: number, z: number): number {
    const reused = this.freeVertices.pop();
    if (reused === undefined && this.vertexHighWater >= MAX_VERTICES) {
      throw new RangeError(
        `EditMesh holds at most ${MAX_VERTICES} vertices (edge keys pack two ids)`,
      );
    }
    const v = reused ?? this.vertexHighWater++;
    this.pos = grow(this.pos, (v + 1) * 3);
    this.vGen = grow(this.vGen, v + 1);
    this.pos[v * 3] = x;
    this.pos[v * 3 + 1] = y;
    this.pos[v * 3 + 2] = z;
    this.vGen[v] = (((this.vGen[v] as number) & ~ALIVE) + 1) | ALIVE;
    this.shapeStamp++;
    return v;
  }

  /** Remove a vertex that no face references. */
  removeVertex(v: number): void {
    if (!this.isVertexAlive(v)) return;
    this.vGen[v] = (this.vGen[v] as number) & ~ALIVE;
    this.freeVertices.push(v);
  }

  setPosition(v: number, x: number, y: number, z: number): void {
    this.pos[v * 3] = x;
    this.pos[v * 3 + 1] = y;
    this.pos[v * 3 + 2] = z;
    this.shapeStamp++;
  }

  /** Half-edge from a to b, or NONE. */
  findHalf(a: number, b: number): number {
    const e = this.edgeIndex.get(edgeKey(a, b));
    if (e === undefined) return NONE;
    return (this.hVert[e * 2] as number) === a ? e * 2 : e * 2 + 1;
  }

  /** Check whether a loop can become a face without violating the manifold rules. */
  canAddFace(loop: readonly number[]): Result<void, ModelingError> {
    const checked = this.faceHalvesForAdd(loop);
    return checked.ok ? ok(undefined) : checked;
  }

  private faceHalvesForAdd(loop: readonly number[]): Result<number[], ModelingError> {
    if (loop.length < 3) {
      return degenerateGeometry('a face needs at least 3 vertices', { loop });
    }
    const seen = loop.length > 8 ? new Set<number>() : undefined;
    for (let i = 0; i < loop.length; i++) {
      const v = loop[i] as number;
      if (!this.isVertexAlive(v)) {
        return failedPrecondition('face vertices must exist', { vertex: v });
      }
      if (seen === undefined ? loop.indexOf(v) < i : seen.has(v)) {
        return degenerateGeometry('a face must not repeat a vertex', { loop });
      }
      seen?.add(v);
    }
    const halves = new Array<number>(loop.length);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i] as number;
      const b = loop[(i + 1) % loop.length] as number;
      const h = this.findHalf(a, b);
      halves[i] = h;
      if (h !== NONE && (this.hFace[h] as number) !== NONE) {
        return failedPrecondition(
          'each directed edge is used by at most one face (manifold, consistently oriented)',
          { edge: [a, b], face: this.hFace[h] },
          'the new face would overlap an existing face or disagree with its orientation',
        );
      }
    }
    return ok(halves);
  }

  addFace(loop: readonly number[], material = 0): Result<number, ModelingError> {
    const allowed = this.faceHalvesForAdd(loop);
    if (!allowed.ok) return allowed;
    const reused = this.freeFaces.pop();
    const f = reused ?? this.faceHighWater++;
    this.ensureFaceCapacity(f + 1);
    const halves = allowed.value;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i] as number;
      const b = loop[(i + 1) % loop.length] as number;
      if (halves[i] === NONE) halves[i] = this.createEdge(a, b);
    }
    for (let i = 0; i < halves.length; i++) {
      const h = halves[i] as number;
      this.hFace[h] = f;
      this.hNext[h] = halves[(i + 1) % halves.length] as number;
      this.hPrev[h] = halves[(i + halves.length - 1) % halves.length] as number;
      for (const channel of this.channels.values()) channel.set[h] = 0;
    }
    this.fHalf[f] = halves[0] as number;
    this.fLen[f] = loop.length;
    this.fGen[f] = (((this.fGen[f] as number) & ~ALIVE) + 1) | ALIVE;
    this.fMaterial[f] = material;
    this.fLabel[f] = 0;
    this.fRole[f] = 0;
    this.fFlags[f] = 0;
    this.fTags.fill(0, f * this.tagWords, (f + 1) * this.tagWords);
    this.topologyStamp++;
    return ok(f);
  }

  removeFace(f: number): void {
    if (!this.isFaceAlive(f)) return;
    const start = this.fHalf[f] as number;
    let half = start;
    do {
      const next = this.hNext[half] as number;
      this.hFace[half] = NONE;
      this.hNext[half] = NONE;
      this.hPrev[half] = NONE;
      if ((this.hFace[half ^ 1] as number) === NONE) this.releaseEdge(half >> 1);
      half = next;
    } while (half !== start);
    this.fGen[f] = (this.fGen[f] as number) & ~ALIVE;
    this.freeFaces.push(f);
    this.topologyStamp++;
  }

  faceHalves(f: number): number[] {
    const start = this.fHalf[f] as number;
    const out: number[] = [];
    let h = start;
    do {
      out.push(h);
      h = this.hNext[h] as number;
    } while (h !== start);
    return out;
  }

  faceVertices(f: number): number[] {
    const vertices = this.faceHalves(f);
    for (let i = 0; i < vertices.length; i++)
      vertices[i] = this.hVert[vertices[i] as number] as number;
    return vertices;
  }

  /** Alive faces in ascending id order. */
  faces(): number[] {
    const out: number[] = [];
    for (let f = 0; f < this.faceHighWater; f++) if (this.isFaceAlive(f)) out.push(f);
    return out;
  }

  /** Alive edges in ascending id order. */
  edges(): number[] {
    const out: number[] = [];
    for (let e = 0; e * 2 < this.halfHighWater; e++) if (this.isEdgeAlive(e)) out.push(e);
    return out;
  }

  vertices(): number[] {
    const out: number[] = [];
    for (let v = 0; v < this.vertexHighWater; v++) if (this.isVertexAlive(v)) out.push(v);
    return out;
  }

  edgeVertices(e: number): [number, number] {
    return [this.hVert[e * 2] as number, this.hVert[e * 2 + 1] as number];
  }

  isBoundaryEdge(e: number): boolean {
    return (this.hFace[e * 2] as number) === NONE || (this.hFace[e * 2 + 1] as number) === NONE;
  }

  position(v: number): [number, number, number] {
    return [
      this.pos[v * 3] as number,
      this.pos[v * 3 + 1] as number,
      this.pos[v * 3 + 2] as number,
    ];
  }

  /**
   * Read-only view of the index and free lists, for `debugValidate`.
   * @internal
   */
  _bookkeeping(): {
    readonly edgeIndex: ReadonlyMap<number, number>;
    readonly freeVertices: readonly number[];
    readonly freeEdges: readonly number[];
    readonly freeFaces: readonly number[];
  } {
    return {
      edgeIndex: this.edgeIndex,
      freeVertices: this.freeVertices,
      freeEdges: this.freeEdges,
      freeFaces: this.freeFaces,
    };
  }

  /** Allocation count of a vertex slot (increments on every reuse). */
  vertexGeneration(v: number): number {
    return (this.vGen[v] as number) & ~ALIVE;
  }

  /** Allocation count of a face slot (increments on every reuse). */
  faceGeneration(f: number): number {
    return (this.fGen[f] as number) & ~ALIVE;
  }

  // ---- names -------------------------------------------------------------

  tagIndex(name: string, create: boolean): number {
    let index = this.tagNames.indexOf(name);
    if (index >= 0 || !create) return index;
    index = this.tagNames.length;
    this.tagNames.push(name);
    if (index >= this.tagWords * 32) this.reserveTagWords(this.tagWords + 1);
    return index;
  }

  hasTag(f: number, tag: number): boolean {
    const word = this.fTags[f * this.tagWords + (tag >> 5)] as number;
    return (word & (1 << (tag & 31))) !== 0;
  }

  addTag(f: number, tag: number): void {
    const slot = f * this.tagWords + (tag >> 5);
    this.fTags[slot] = (this.fTags[slot] as number) | (1 << (tag & 31));
  }

  /** Copy face attributes from this mesh's face to a face of `target` (same name tables). */
  copyFaceAttributesTo(from: number, target: EditMesh, to: number): void {
    copyFaceAttributes(this, from, target, to);
  }

  nameIndex(names: string[], name: string): number {
    let index = names.indexOf(name);
    if (index < 0) {
      index = names.length;
      names.push(name);
    }
    return index;
  }

  // ---- corner channels -----------------------------------------------------

  channel(name: CornerChannelName): CornerChannel {
    let channel = this.channels.get(name);
    if (channel === undefined) {
      const dim = CORNER_CHANNEL_DIMENSIONS[name];
      channel = {
        dim,
        values: new Float32Array(this.hVert.length * dim),
        set: new Uint8Array(this.hVert.length),
      };
      this.channels.set(name, channel);
    }
    return channel;
  }

  setCorner(name: CornerChannelName, h: number, value: ArrayLike<number>): void {
    const channel = this.channel(name);
    for (let i = 0; i < channel.dim; i++) channel.values[h * channel.dim + i] = value[i] as number;
    channel.set[h] = 1;
  }

  /** Copy the authored channels of one corner, including when both corners belong to this mesh. */
  copyCornerTo(from: number, target: EditMesh, to: number): void {
    for (const [name, source] of this.channels) {
      if (source.set[from] === 0) continue;
      const dest = target === this ? source : target.channel(name);
      copyCornerValue(source, from, dest, to);
    }
  }

  /** Corner value, or undefined when the corner has no value in the channel. */
  corner(name: CornerChannelName, h: number): Float32Array | undefined {
    const channel = this.channels.get(name);
    if (channel === undefined || (channel.set[h] as number) === 0) return undefined;
    return channel.values.subarray(h * channel.dim, (h + 1) * channel.dim);
  }

  // ---- whole-mesh copies -----------------------------------------------------

  clone(): EditMesh {
    const copy = new EditMesh();
    copy.vertexHighWater = this.vertexHighWater;
    copy.halfHighWater = this.halfHighWater;
    copy.faceHighWater = this.faceHighWater;
    copy.pos = this.pos.slice();
    copy.vGen = this.vGen.slice();
    copy.hVert = this.hVert.slice();
    copy.hNext = this.hNext.slice();
    copy.hPrev = this.hPrev.slice();
    copy.hFace = this.hFace.slice();
    copy.eFlags = this.eFlags.slice();
    copy.fHalf = this.fHalf.slice();
    copy.fLen = this.fLen.slice();
    copy.fGen = this.fGen.slice();
    copy.fMaterial = this.fMaterial.slice();
    copy.fLabel = this.fLabel.slice();
    copy.fRole = this.fRole.slice();
    copy.fFlags = this.fFlags.slice();
    copy.fTags = this.fTags.slice();
    copy.tagWords = this.tagWords;
    copy.patchCount = this.patchCount;
    for (const [name, channel] of this.channels) {
      copy.channels.set(name, {
        dim: channel.dim,
        values: channel.values.slice(),
        set: channel.set.slice(),
      });
    }
    pushAll(copy.tagNames, this.tagNames);
    replaceAll(copy.labelNames, this.labelNames);
    replaceAll(copy.roleNames, this.roleNames);
    replaceAll(copy.materialNames, this.materialNames);
    copy.topologyStamp = this.topologyStamp;
    copy.shapeStamp = this.shapeStamp;
    for (const [key, value] of this.edgeIndex) copy.edgeIndex.set(key, value);
    // Loops, not spreads: a large edit frees more ids than a call can take as arguments.
    for (const v of this.freeVertices) copy.freeVertices.push(v);
    for (const e of this.freeEdges) copy.freeEdges.push(e);
    for (const f of this.freeFaces) copy.freeFaces.push(f);
    return copy;
  }

  /** Replace this mesh's state with another mesh (used to restore snapshots). */
  assign(source: EditMesh): void {
    takeMeshState(this, source.clone());
  }

  /**
   * Canonical dense copy: faces sort by their vertex coordinates, tags by name, vertices by
   * first use, edges by creation during the rebuild and unreferenced vertices are
   * dropped. The result is independent of edit history.
   */
  compact(): { mesh: EditMesh; vertexMap: Int32Array; faceMap: Int32Array } {
    return this._compactFaces(this.faces());
  }

  /** @internal Canonicalize resolved live faces. UV jobs supply their own edge and corner data. */
  _compactFaces(
    alive: readonly number[],
    keepEdgesAndCorners = true,
  ): { mesh: EditMesh; vertexMap: Int32Array; faceMap: Int32Array } {
    const out = new EditMesh();
    out.patchCount = this.patchCount;
    const labels = new Int32Array(this.labelNames.length);
    const roles = new Int32Array(this.roleNames.length);
    const materials = new Int32Array(this.materialNames.length);
    const tagCount = this.tagNames.length;
    const usedTags = new Uint32Array(Math.ceil(tagCount / 32));
    for (const f of alive) {
      labels[this.fLabel[f] as number] = 1;
      roles[this.fRole[f] as number] = 1;
      materials[this.fMaterial[f] as number] = 1;
      for (let w = 0; w < usedTags.length; w++)
        usedTags[w] = (usedTags[w] as number) | (this.fTags[f * this.tagWords + w] as number);
    }
    const pruneNames = (names: readonly string[], remap: Int32Array, target: string[]) => {
      target.length = 0;
      for (let i = 0; i < names.length; i++) {
        if (i !== 0 && remap[i] === 0) continue;
        remap[i] = target.length;
        target.push(names[i] as string);
      }
    };
    pruneNames(this.labelNames, labels, out.labelNames);
    pruneNames(this.roleNames, roles, out.roleNames);
    pruneNames(this.materialNames, materials, out.materialNames);
    const tagRemap = remapUsedTagNames(this.tagNames, usedTags, out.tagNames);
    out.reserveTagWords(Math.max(1, Math.ceil(out.tagNames.length / 32)));
    const vertexMap = new Int32Array(this.vertexHighWater).fill(NONE);
    const faceMap = new Int32Array(this.faceHighWater).fill(NONE);
    const ordered = this.canonicalLoops(alive);
    for (const { face: f, start } of ordered) {
      const loop: number[] = [];
      let h = start;
      do {
        const v = this.hVert[h] as number;
        let mapped = vertexMap[v] as number;
        if (mapped === NONE) {
          mapped = out.addVertex(
            this.pos[3 * v] as number,
            this.pos[3 * v + 1] as number,
            this.pos[3 * v + 2] as number,
          );
          vertexMap[v] = mapped;
        }
        loop.push(mapped);
        h = this.hNext[h] as number;
      } while (h !== start);
      const added = out.addFace(loop);
      if (!added.ok) continue;
      const g = added.value;
      faceMap[f] = g;
      out.fMaterial[g] = materials[this.fMaterial[f] as number] as number;
      out.fLabel[g] = labels[this.fLabel[f] as number] as number;
      out.fRole[g] = roles[this.fRole[f] as number] as number;
      out.fFlags[g] = this.fFlags[f] as number;
      for (let w = 0; w < usedTags.length; w++) {
        let bits = this.fTags[f * this.tagWords + w] as number;
        while (bits !== 0) {
          const t = 32 * w + 31 - Math.clz32(bits & -bits);
          if (t < tagCount) out.addTag(g, tagRemap[t] as number);
          bits &= bits - 1;
        }
      }
      if (!keepEdgesAndCorners || this.channels.size === 0) continue;
      let from = start;
      let to = out.fHalf[g] as number;
      do {
        for (const [name, channel] of this.channels) {
          if (channel.set[from] !== 0)
            out.setCorner(
              name,
              to,
              channel.values.subarray(from * channel.dim, (from + 1) * channel.dim),
            );
        }
        from = this.hNext[from] as number;
        to = out.hNext[to] as number;
      } while (from !== start);
    }
    if (keepEdgesAndCorners)
      for (let e = 0; e * 2 < this.halfHighWater; e++) {
        const flags = this.eFlags[e] as number;
        if (flags === 0 || !this.isEdgeAlive(e)) continue;
        const [a, b] = this.edgeVertices(e);
        const h = out.findHalf(vertexMap[a] as number, vertexMap[b] as number);
        if (h !== NONE) out.eFlags[h >> 1] = flags;
      }
    return { mesh: out, vertexMap, faceMap };
  }

  /**
   * Content-defined face order: every loop starts at its lexicographically
   * smallest vertex position and loops sort by their position sequences, so the
   * order does not depend on id reuse or edit history.
   */
  private canonicalLoops(faces: readonly number[]): { face: number; start: number }[] {
    const ordered = faces.map((face) => {
      const first = this.fHalf[face] as number;
      let start = first;
      for (let h = this.hNext[first] as number; h !== first; h = this.hNext[h] as number)
        if (comparePositions(this, h, start) < 0) start = h;
      return { face, start };
    });
    return ordered.sort((a, b) => {
      let ah = a.start;
      let bh = b.start;
      do {
        const order = comparePositions(this, ah, bh);
        if (order !== 0) return order;
        ah = this.hNext[ah] as number;
        bh = this.hNext[bh] as number;
      } while (ah !== a.start && bh !== b.start);
      return (this.fLen[a.face] as number) - (this.fLen[b.face] as number) || a.face - b.face;
    });
  }

  // ---- internals ---------------------------------------------------------------

  private createEdge(a: number, b: number): number {
    const reused = this.freeEdges.pop();
    const e = reused ?? this.halfHighWater / 2;
    if (reused === undefined) this.halfHighWater += 2;
    const h = e * 2;
    this.hVert = grow(this.hVert, h + 2, NONE);
    this.hNext = grow(this.hNext, h + 2, NONE);
    this.hPrev = grow(this.hPrev, h + 2, NONE);
    this.hFace = grow(this.hFace, h + 2, NONE);
    this.eFlags = grow(this.eFlags, e + 1);
    for (const channel of this.channels.values()) {
      channel.values = grow(channel.values, (h + 2) * channel.dim);
      channel.set = grow(channel.set, h + 2);
    }
    this.hVert[h] = a;
    this.hVert[h + 1] = b;
    this.hFace[h] = NONE;
    this.hFace[h + 1] = NONE;
    this.eFlags[e] = 0;
    this.edgeIndex.set(edgeKey(a, b), e);
    return h;
  }

  private releaseEdge(e: number): void {
    const a = this.hVert[e * 2] as number;
    const b = this.hVert[e * 2 + 1] as number;
    this.edgeIndex.delete(edgeKey(a, b));
    this.hVert[e * 2] = NONE;
    this.hVert[e * 2 + 1] = NONE;
    this.eFlags[e] = 0;
    this.freeEdges.push(e);
  }

  private ensureFaceCapacity(count: number): void {
    this.fHalf = grow(this.fHalf, count, NONE);
    this.fLen = grow(this.fLen, count);
    this.fGen = grow(this.fGen, count);
    this.fMaterial = grow(this.fMaterial, count);
    this.fLabel = grow(this.fLabel, count);
    this.fRole = grow(this.fRole, count);
    this.fFlags = grow(this.fFlags, count);
    this.fTags = grow(this.fTags, count * this.tagWords);
  }

  /** Grow per-face tag storage to `words` 32-bit words. */
  reserveTagWords(words: number): void {
    if (words <= this.tagWords) return;
    const capacity = Math.max(this.fHalf.length, this.faceHighWater);
    const next = new Uint32Array(capacity * words);
    for (let f = 0; f < this.faceHighWater; f++) {
      for (let w = 0; w < this.tagWords; w++) {
        next[f * words + w] = this.fTags[f * this.tagWords + w] as number;
      }
    }
    this.fTags = next;
    this.tagWords = words;
  }
}

/** Preserve slot generations, free-list order and name tables when replacing every face. */
export function clearedMeshCopy(source: EditMesh): EditMesh {
  const next = source.clone();
  for (let f = 0; f < next.faceHighWater; f++) next.removeFace(f);
  for (let v = 0; v < next.vertexHighWater; v++) next.removeVertex(v);
  return next;
}

/** Transfer a private, freshly built or consumed snapshot into its destination. */
export function takeMeshState(target: EditMesh, owned: EditMesh): void {
  const nextEpoch = target.replaceEpoch + 1;
  Object.assign(target, owned);
  target.replaceEpoch = nextEpoch;
}

import { err, ok, type Result } from '@forgeax/engine-types';
import { maxOf } from './arrays';
import { TriangleBvh } from './compute/bvh';
import { cos, hypot3, sin } from './dmath';
import { invalidArgument, type ModelingError, modelingError, modelingFailure } from './errors';
import {
  type Axis,
  axisVector,
  cross,
  dot,
  faceArea,
  faceCentroid,
  faceNormal,
  facePoints,
  normalize,
  type SignedAxis,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import {
  EDGE_SEAM,
  EDGE_SHARP,
  type EditMesh,
  FACE_MIRRORED,
  NONE,
  type PartRole,
  partRole,
} from './mesh';
import { faceVertexSet, indexRoot } from './mesh-topology';
import { faceThickness } from './surface-analysis';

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

export interface Crossing {
  readonly face: number;
  readonly entry: number;
  readonly exit: number;
}

/**
 * Walk the edge ring through `seed`: across every even-sided face the ring leaves
 * by the opposite edge; odd-sided faces, boundaries and the start edge end it.
 */
export function edgeRing(
  mesh: EditMesh,
  seed: number,
): { edges: Set<number>; crossings: Crossing[] } {
  const edges = new Set<number>([seed]);
  const crossings: Crossing[] = [];
  for (const start of [seed * 2, seed * 2 + 1]) {
    let h = start;
    for (;;) {
      const f = mesh.hFace[h] as number;
      if (f === NONE) break;
      const n = mesh.fLen[f] as number;
      if (n % 2 !== 0) break;
      let o = h;
      for (let i = 0; i < n / 2; i++) o = mesh.hNext[o] as number;
      if (crossings.some((c) => c.face === f)) break;
      crossings.push({ face: f, entry: h, exit: o });
      if (edges.has(o >> 1)) break;
      edges.add(o >> 1);
      h = o ^ 1;
    }
  }
  return { edges, crossings };
}

/**
 * Walk the edge loop through `seed`: at every vertex with exactly four edges the
 * loop continues along the edge that shares no face with the incoming one; other
 * valences, boundaries and the start edge end it.
 */
export function edgeLoop(mesh: EditMesh, seed: number): Set<number> {
  const edges = new Set<number>([seed]);
  for (const start of [seed * 2, seed * 2 + 1]) {
    let h = start;
    for (;;) {
      const next = straightAcross(mesh, h);
      if (next === NONE || edges.has(next >> 1)) break;
      edges.add(next >> 1);
      h = next;
    }
  }
  return edges;
}

/**
 * The half-edge leaving the end vertex of `h` straight across from `h`: around an
 * interior vertex the outgoing halves follow twin(prev(out)); at valence four the
 * continuation is two steps from the incoming edge. Boundary vertices and other
 * valences return NONE.
 */
function straightAcross(mesh: EditMesh, h: number): number {
  const first = h ^ 1;
  const ring = [first];
  let out = first;
  for (;;) {
    if ((mesh.hFace[out] as number) === NONE) return NONE;
    out = (mesh.hPrev[out] as number) ^ 1;
    if (out === first) break;
    ring.push(out);
    if (ring.length > 4) return NONE;
  }
  return ring.length === 4 ? (ring[2] as number) : NONE;
}

export type Domain = 'face' | 'edge' | 'vert';

/** Face, edge or vertex rule used by inclusion conversions. */
export type Inclusion = 'touching' | 'contained';

/** Which face vertices decide a geometric predicate. */
export type HitRule = 'all' | 'centroid' | 'any';

export type Cardinality =
  | { readonly kind: 'nonEmpty' }
  | { readonly kind: 'exactly'; readonly count: number }
  | { readonly kind: 'atLeast'; readonly count: number };

/** Pure-data selector AST (serializable across JS <-> Rust/WASM without closures). */
export type SelectorAst =
  | { readonly op: 'all'; readonly domain: Domain }
  | { readonly op: 'tag'; readonly name: string }
  | { readonly op: 'createdBy'; readonly label: string; readonly role?: string }
  | { readonly op: 'material'; readonly slot: string }
  | { readonly op: 'mirrored' }
  | { readonly op: 'facing'; readonly axis: SignedAxis; readonly degrees: number }
  | { readonly op: 'extreme'; readonly axis: SignedAxis }
  | { readonly op: 'inBox'; readonly min: Tuple3; readonly max: Tuple3; readonly by: HitRule }
  | { readonly op: 'side'; readonly point: Tuple3; readonly normal: Tuple3; readonly by: HitRule }
  | { readonly op: 'near'; readonly point: Tuple3; readonly count: number }
  | { readonly op: 'thin'; readonly maxWidth: number }
  | { readonly op: 'dihedral'; readonly compare: '>' | '<'; readonly degrees: number }
  | { readonly op: 'meshBoundary' }
  | { readonly op: 'parallel'; readonly axis: Axis; readonly degrees: number }
  | { readonly op: 'perpendicular'; readonly axis: Axis; readonly degrees: number }
  | { readonly op: 'concave' }
  | { readonly op: 'sharp' }
  | { readonly op: 'seam' }
  | { readonly op: 'not'; readonly domain: Domain; readonly src: SelectorAst }
  | { readonly op: 'largest'; readonly src: SelectorAst }
  | { readonly op: 'smallest'; readonly src: SelectorAst }
  | { readonly op: 'grow'; readonly src: SelectorAst; readonly steps: number }
  | { readonly op: 'shrink'; readonly src: SelectorAst; readonly steps: number }
  | { readonly op: 'connected'; readonly src: SelectorAst; readonly across: 'any' | 'smooth' }
  | { readonly op: 'toEdges'; readonly src: SelectorAst; readonly include: Inclusion }
  | { readonly op: 'boundary'; readonly src: SelectorAst }
  | { readonly op: 'toVerts'; readonly src: SelectorAst; readonly include: Inclusion }
  | { readonly op: 'toFaces'; readonly src: SelectorAst }
  | { readonly op: 'loop'; readonly src: SelectorAst }
  | { readonly op: 'ring'; readonly src: SelectorAst }
  | {
      readonly op: 'and';
      readonly domain: Domain;
      readonly a: SelectorAst;
      readonly b: SelectorAst;
    }
  | { readonly op: 'or'; readonly domain: Domain; readonly a: SelectorAst; readonly b: SelectorAst }
  | {
      readonly op: 'minus';
      readonly domain: Domain;
      readonly a: SelectorAst;
      readonly b: SelectorAst;
    }
  | {
      readonly op: 'custom';
      readonly domain: Domain;
      readonly description: string;
      readonly evaluator: Evaluate;
    };

/** One resolved selector argument of an operation: its text, what it matched and what it asserted. */
export interface SelectorUse {
  readonly text: string;
  readonly domain: Domain;
  readonly matched: number;
  readonly assert: Cardinality;
  /**
   * Matched faces (edges: both sides, vertices: incident faces) per `label/role:count`, sorted;
   * more than 16 keys end in `+N#hash` over the whole key list, so no difference is dropped.
   */
  readonly provenance: readonly string[];
  /**
   * Geometry of the matched elements, comparable across parameter sets: the sign classes of
   * their face normals (a component within 0.4 of zero counts as zero) and the `label/role` of
   * the faces across their edges. Selections of more than 512 elements record `n[*] a[*]`.
   */
  readonly signature: string;
}

/** Selector uses of the operation being recorded; bounded so a looping operation stays small. */
export interface SelectorLog {
  readonly uses: SelectorUse[];
  truncated: boolean;
}

const MAX_SELECTOR_USES = 256;
let activeLog: SelectorLog | undefined;

/** Run `body` with `log` collecting every `Selector.resolve`; nested recordings restore the outer one. */
export function recordSelectors<T>(log: SelectorLog, body: () => T): T {
  const outer = activeLog;
  activeLog = log;
  try {
    return body();
  } finally {
    activeLog = outer;
  }
}

type Evaluate = (mesh: EditMesh) => number[];

// ---- Binary codec for SelectorAst (FXSL v1) -----------------------------------------------

export const FXSL_MAGIC = 0x4c535846; // "FXSL" little-endian
export const FXSL_VERSION = 1;

export const FXSL_OP = {
  all: 1,
  tag: 2,
  createdBy: 3,
  material: 4,
  mirrored: 5,
  facing: 6,
  extreme: 7,
  inBox: 8,
  side: 9,
  near: 10,
  thin: 11,
  dihedral: 12,
  meshBoundary: 13,
  parallel: 14,
  perpendicular: 15,
  concave: 16,
  sharp: 17,
  seam: 18,
  not: 20,
  largest: 21,
  smallest: 22,
  grow: 23,
  shrink: 24,
  connected: 25,
  toEdges: 26,
  boundary: 27,
  toVerts: 28,
  toFaces: 29,
  loop: 30,
  ring: 31,
  and: 40,
  or: 41,
  minus: 42,
} as const;

export const FXSL_DOMAINS: readonly Domain[] = ['face', 'edge', 'vert'];
export const FXSL_SIGNED_AXES: readonly SignedAxis[] = ['+x', '-x', '+y', '-y', '+z', '-z'];
export const FXSL_AXES: readonly Axis[] = ['x', 'y', 'z'];
export const FXSL_HIT_RULES: readonly HitRule[] = ['all', 'centroid', 'any'];
export const FXSL_INCLUSIONS: readonly Inclusion[] = ['touching', 'contained'];

const textEncoder = new TextEncoder();

class ByteWriter {
  private buf = new Uint8Array(128);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  vec3(v: Tuple3): void {
    this.f64(v[0]);
    this.f64(v[1]);
    this.f64(v[2]);
  }

  str(s: string): void {
    const bytes = textEncoder.encode(s);
    this.u32(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

function writeAstNode(w: ByteWriter, ast: SelectorAst): Result<void, ModelingError> {
  switch (ast.op) {
    case 'all':
      w.u8(FXSL_OP.all);
      w.u8(FXSL_DOMAINS.indexOf(ast.domain));
      return ok(undefined);
    case 'tag':
      w.u8(FXSL_OP.tag);
      w.str(ast.name);
      return ok(undefined);
    case 'createdBy':
      w.u8(FXSL_OP.createdBy);
      w.str(ast.label);
      if (ast.role === undefined) {
        w.u8(0);
      } else {
        w.u8(1);
        w.str(ast.role);
      }
      return ok(undefined);
    case 'material':
      w.u8(FXSL_OP.material);
      w.str(ast.slot);
      return ok(undefined);
    case 'mirrored':
      w.u8(FXSL_OP.mirrored);
      return ok(undefined);
    case 'facing':
      w.u8(FXSL_OP.facing);
      w.u8(FXSL_SIGNED_AXES.indexOf(ast.axis));
      w.f64(ast.degrees);
      return ok(undefined);
    case 'extreme':
      w.u8(FXSL_OP.extreme);
      w.u8(FXSL_SIGNED_AXES.indexOf(ast.axis));
      return ok(undefined);
    case 'inBox':
      w.u8(FXSL_OP.inBox);
      w.vec3(ast.min);
      w.vec3(ast.max);
      w.u8(FXSL_HIT_RULES.indexOf(ast.by));
      return ok(undefined);
    case 'side':
      w.u8(FXSL_OP.side);
      w.vec3(ast.point);
      w.vec3(ast.normal);
      w.u8(FXSL_HIT_RULES.indexOf(ast.by));
      return ok(undefined);
    case 'near':
      w.u8(FXSL_OP.near);
      w.vec3(ast.point);
      w.u32(ast.count);
      return ok(undefined);
    case 'thin':
      w.u8(FXSL_OP.thin);
      w.f64(ast.maxWidth);
      return ok(undefined);
    case 'dihedral':
      w.u8(FXSL_OP.dihedral);
      w.u8(ast.compare === '>' ? 0 : 1);
      w.f64(ast.degrees);
      return ok(undefined);
    case 'meshBoundary':
      w.u8(FXSL_OP.meshBoundary);
      return ok(undefined);
    case 'parallel':
      w.u8(FXSL_OP.parallel);
      w.u8(FXSL_AXES.indexOf(ast.axis));
      w.f64(ast.degrees);
      return ok(undefined);
    case 'perpendicular':
      w.u8(FXSL_OP.perpendicular);
      w.u8(FXSL_AXES.indexOf(ast.axis));
      w.f64(ast.degrees);
      return ok(undefined);
    case 'concave':
      w.u8(FXSL_OP.concave);
      return ok(undefined);
    case 'sharp':
      w.u8(FXSL_OP.sharp);
      return ok(undefined);
    case 'seam':
      w.u8(FXSL_OP.seam);
      return ok(undefined);
    case 'not':
      w.u8(FXSL_OP.not);
      w.u8(FXSL_DOMAINS.indexOf(ast.domain));
      return writeAstNode(w, ast.src);
    case 'largest':
      w.u8(FXSL_OP.largest);
      return writeAstNode(w, ast.src);
    case 'smallest':
      w.u8(FXSL_OP.smallest);
      return writeAstNode(w, ast.src);
    case 'grow':
      w.u8(FXSL_OP.grow);
      w.u32(ast.steps);
      return writeAstNode(w, ast.src);
    case 'shrink':
      w.u8(FXSL_OP.shrink);
      w.u32(ast.steps);
      return writeAstNode(w, ast.src);
    case 'connected':
      w.u8(FXSL_OP.connected);
      w.u8(ast.across === 'any' ? 0 : 1);
      return writeAstNode(w, ast.src);
    case 'toEdges':
      w.u8(FXSL_OP.toEdges);
      w.u8(FXSL_INCLUSIONS.indexOf(ast.include));
      return writeAstNode(w, ast.src);
    case 'boundary':
      w.u8(FXSL_OP.boundary);
      return writeAstNode(w, ast.src);
    case 'toVerts':
      w.u8(FXSL_OP.toVerts);
      w.u8(FXSL_INCLUSIONS.indexOf(ast.include));
      return writeAstNode(w, ast.src);
    case 'toFaces':
      w.u8(FXSL_OP.toFaces);
      return writeAstNode(w, ast.src);
    case 'loop':
      w.u8(FXSL_OP.loop);
      return writeAstNode(w, ast.src);
    case 'ring':
      w.u8(FXSL_OP.ring);
      return writeAstNode(w, ast.src);
    case 'and':
    case 'or':
    case 'minus': {
      w.u8(ast.op === 'and' ? FXSL_OP.and : ast.op === 'or' ? FXSL_OP.or : FXSL_OP.minus);
      w.u8(FXSL_DOMAINS.indexOf(ast.domain));
      const a = writeAstNode(w, ast.a);
      if (!a.ok) return a;
      return writeAstNode(w, ast.b);
    }
    case 'custom':
      return invalidArgument('selector AST contains only serializable built-in operations', {
        op: 'custom',
        description: ast.description,
      });
  }
}

/** Encode a pure-data SelectorAst and cardinality into compact FXSL v1 bytes. */
export function encodeSelectorAst(
  ast: SelectorAst,
  cardinality: Cardinality = { kind: 'nonEmpty' },
): Result<Uint8Array, ModelingError> {
  const w = new ByteWriter();
  w.u32(FXSL_MAGIC);
  w.u8(FXSL_VERSION);
  if (cardinality.kind === 'nonEmpty') {
    w.u8(0);
  } else {
    w.u8(cardinality.kind === 'exactly' ? 1 : 2);
    w.u32(cardinality.count);
  }
  const written = writeAstNode(w, ast);
  if (!written.ok) return written;
  return ok(w.finish());
}

/** Whether an AST contains only serializable built-in nodes (no custom JS closures). */
export function isPureSelectorAst(ast: SelectorAst): boolean {
  switch (ast.op) {
    case 'custom':
      return false;
    case 'and':
    case 'or':
    case 'minus':
      return isPureSelectorAst(ast.a) && isPureSelectorAst(ast.b);
    case 'not':
    case 'largest':
    case 'smallest':
    case 'grow':
    case 'shrink':
    case 'connected':
    case 'toEdges':
    case 'boundary':
    case 'toVerts':
    case 'toFaces':
    case 'loop':
    case 'ring':
      return isPureSelectorAst(ast.src);
    default:
      return true;
  }
}

/** Evaluate a SelectorAst in ascending id order against an EditMesh. */
export function evaluateSelectorAst(mesh: EditMesh, ast: SelectorAst): number[] {
  switch (ast.op) {
    case 'custom':
      return ast.evaluator(mesh);
    case 'all':
      return domainIds(mesh, ast.domain);
    case 'tag': {
      const t = mesh.tagIndex(ast.name, false);
      if (t < 0) return [];
      const word = t >> 5;
      const mask = 1 << (t & 31);
      const selected: number[] = [];
      for (let f = 0; f < mesh.faceHighWater; f++) {
        if (((mesh.fTags[f * mesh.tagWords + word] as number) & mask) !== 0 && mesh.isFaceAlive(f))
          selected.push(f);
      }
      return selected;
    }
    case 'createdBy': {
      const l = mesh.labelNames.indexOf(ast.label);
      if (l <= 0) return [];
      if (ast.role === undefined)
        return mesh.faces().filter((f) => (mesh.fLabel[f] as number) === l);
      const r = mesh.roleNames.indexOf(ast.role);
      if (r < 0) return [];
      return mesh
        .faces()
        .filter((f) => (mesh.fLabel[f] as number) === l && (mesh.fRole[f] as number) === r);
    }
    case 'material': {
      const m = mesh.materialNames.indexOf(ast.slot);
      return m < 0 ? [] : mesh.faces().filter((f) => (mesh.fMaterial[f] as number) === m);
    }
    case 'mirrored':
      return mesh.faces().filter((f) => ((mesh.fFlags[f] as number) & FACE_MIRRORED) !== 0);
    case 'facing': {
      const direction = axisVector(ast.axis);
      const limit = cos((ast.degrees * Math.PI) / 180);
      return mesh.faces().filter((f) => dot(faceNormal(mesh, f), direction) >= limit - 1e-12);
    }
    case 'extreme': {
      const direction = axisVector(ast.axis);
      const faces = mesh.faces();
      const reach = faces.map((f) => dot(faceCentroid(mesh, f), direction));
      const max = maxOf(reach);
      return faces.filter((_, i) => (reach[i] as number) >= max - 1e-9);
    }
    case 'inBox': {
      const { min, max, by } = ast;
      const inside = (p: Tuple3) =>
        p[0] >= min[0] &&
        p[0] <= max[0] &&
        p[1] >= min[1] &&
        p[1] <= max[1] &&
        p[2] >= min[2] &&
        p[2] <= max[2];
      return mesh.faces().filter((f) => hit(mesh, f, by, inside));
    }
    case 'side': {
      const { point, normal, by } = ast;
      return mesh
        .faces()
        .filter((f) =>
          hit(
            mesh,
            f,
            by,
            (p) => dot([p[0] - point[0], p[1] - point[1], p[2] - point[2]], normal) >= 0,
          ),
        );
    }
    case 'largest':
    case 'smallest': {
      const largest = ast.op === 'largest';
      let best = NONE;
      let bestArea = largest ? -Infinity : Infinity;
      for (const f of evaluateSelectorAst(mesh, ast.src)) {
        const area = faceArea(mesh, f);
        if (largest ? area > bestArea : area < bestArea) {
          best = f;
          bestArea = area;
        }
      }
      return best === NONE ? [] : [best];
    }
    case 'grow': {
      const set = new Set(evaluateSelectorAst(mesh, ast.src));
      for (let i = 0; i < ast.steps; i++) {
        for (const f of [...set]) for (const g of faceNeighbors(mesh, f, 'any')) set.add(g);
      }
      return [...set].sort((a, b) => a - b);
    }
    case 'shrink': {
      let set = new Set(evaluateSelectorAst(mesh, ast.src));
      for (let i = 0; i < ast.steps; i++) {
        const current = set;
        set = new Set(
          [...current].filter((f) =>
            mesh.faceHalves(f).every((h) => {
              const g = mesh.hFace[h ^ 1] as number;
              return g === NONE || current.has(g);
            }),
          ),
        );
      }
      return [...set].sort((a, b) => a - b);
    }
    case 'connected': {
      const set = new Set(evaluateSelectorAst(mesh, ast.src));
      const stack = [...set];
      while (stack.length > 0) {
        const f = stack.pop() as number;
        for (const g of faceNeighbors(mesh, f, ast.across)) {
          if (!set.has(g)) {
            set.add(g);
            stack.push(g);
          }
        }
      }
      return [...set].sort((a, b) => a - b);
    }
    case 'toEdges': {
      const faces = new Set(evaluateSelectorAst(mesh, ast.src));
      const out = new Set<number>();
      for (const f of faces) {
        for (const h of mesh.faceHalves(f)) {
          const other = mesh.hFace[h ^ 1] as number;
          if (ast.include === 'touching' || other === NONE || faces.has(other)) out.add(h >> 1);
        }
      }
      return [...out].sort((a, b) => a - b);
    }
    case 'boundary': {
      const faces = new Set(evaluateSelectorAst(mesh, ast.src));
      const out: number[] = [];
      for (const e of mesh.edges()) {
        const a = faces.has(mesh.hFace[e * 2] as number);
        const b = faces.has(mesh.hFace[e * 2 + 1] as number);
        if (a !== b) out.push(e);
      }
      return out;
    }
    case 'toVerts': {
      const faces = new Set(evaluateSelectorAst(mesh, ast.src));
      const out = faceVertexSet(mesh, faces);
      if (ast.include === 'contained') {
        for (const f of mesh.faces()) {
          if (faces.has(f)) continue;
          for (const v of mesh.faceVertices(f)) out.delete(v);
        }
      }
      return [...out].sort((a, b) => a - b);
    }
    case 'near': {
      const { point, count } = ast;
      return mesh
        .faces()
        .map((f) => {
          const c = faceCentroid(mesh, f);
          return { f, d: hypot3(c[0] - point[0], c[1] - point[1], c[2] - point[2]) };
        })
        .sort((a, b) => a.d - b.d || a.f - b.f)
        .slice(0, count)
        .map(({ f }) => f)
        .sort((a, b) => a - b);
    }
    case 'thin': {
      const widths = faceThickness(mesh, ast.maxWidth);
      return mesh.faces().filter((f) => (widths.get(f) ?? Infinity) < ast.maxWidth);
    }
    case 'dihedral': {
      const limit = cos((ast.degrees * Math.PI) / 180);
      return mesh.edges().filter((e) => {
        const a = mesh.hFace[e * 2] as number;
        const b = mesh.hFace[e * 2 + 1] as number;
        if (a === NONE || b === NONE) return false;
        const cosine = dot(faceNormal(mesh, a), faceNormal(mesh, b));
        return ast.compare === '>' ? cosine < limit - 1e-12 : cosine > limit + 1e-12;
      });
    }
    case 'meshBoundary':
      return mesh.edges().filter((e) => mesh.isBoundaryEdge(e));
    case 'parallel': {
      const direction = axisVector(ast.axis);
      const limit = cos((ast.degrees * Math.PI) / 180);
      return mesh.edges().filter((e) => {
        const [a, b] = mesh.edgeVertices(e);
        const d = normalize(sub(mesh.position(b), mesh.position(a)));
        return Math.abs(dot(d, direction)) >= limit - 1e-12;
      });
    }
    case 'perpendicular': {
      const direction = axisVector(ast.axis);
      const limit = sin((ast.degrees * Math.PI) / 180);
      return mesh.edges().filter((e) => {
        const [a, b] = mesh.edgeVertices(e);
        const d = normalize(sub(mesh.position(b), mesh.position(a)));
        return Math.abs(dot(d, direction)) <= limit + 1e-12;
      });
    }
    case 'concave':
      return mesh.edges().filter((e) => {
        const a = mesh.hFace[e * 2] as number;
        const b = mesh.hFace[e * 2 + 1] as number;
        if (a === NONE || b === NONE) return false;
        const p = mesh.position(mesh.hVert[e * 2 + 1] as number);
        const q = mesh.position(mesh.hVert[e * 2] as number);
        const inward = cross(faceNormal(mesh, b), normalize(sub(q, p)));
        return dot(faceNormal(mesh, a), inward) > 1e-9;
      });
    case 'loop': {
      const out = new Set<number>();
      for (const e of evaluateSelectorAst(mesh, ast.src))
        for (const x of edgeLoop(mesh, e)) out.add(x);
      return [...out].sort((a, b) => a - b);
    }
    case 'ring': {
      const out = new Set<number>();
      for (const e of evaluateSelectorAst(mesh, ast.src))
        for (const x of edgeRing(mesh, e).edges) out.add(x);
      return [...out].sort((a, b) => a - b);
    }
    case 'sharp':
      return mesh.edges().filter((e) => ((mesh.eFlags[e] as number) & EDGE_SHARP) !== 0);
    case 'seam':
      return mesh.edges().filter((e) => ((mesh.eFlags[e] as number) & EDGE_SEAM) !== 0);
    case 'toFaces': {
      const out = new Set<number>();
      for (const e of evaluateSelectorAst(mesh, ast.src)) {
        for (const h of [e * 2, e * 2 + 1]) {
          const f = mesh.hFace[h] as number;
          if (f !== NONE) out.add(f);
        }
      }
      return [...out].sort((a, b) => a - b);
    }
    case 'and': {
      const b = new Set(evaluateSelectorAst(mesh, ast.b));
      return evaluateSelectorAst(mesh, ast.a).filter((id) => b.has(id));
    }
    case 'or':
      return sortedUnique([
        ...evaluateSelectorAst(mesh, ast.a),
        ...evaluateSelectorAst(mesh, ast.b),
      ]);
    case 'minus': {
      const b = new Set(evaluateSelectorAst(mesh, ast.b));
      return evaluateSelectorAst(mesh, ast.a).filter((id) => !b.has(id));
    }
    case 'not': {
      const excluded = new Set(evaluateSelectorAst(mesh, ast.src));
      return domainIds(mesh, ast.domain).filter((id) => !excluded.has(id));
    }
  }
}

/**
 * Selector expression. Holds a pure-data `SelectorAst` re-evaluated on every
 * operation call so it never refers to stale element ids and can be serialized
 * directly across JS <-> Rust/WASM boundaries.
 */
export class Selector<D extends Domain> {
  readonly domain: D;
  readonly description: string;
  readonly ast: SelectorAst;
  readonly cardinality: Cardinality;
  private readonly sources: readonly Selector<Domain>[];
  private readonly argumentError: ModelingError | undefined;
  private encodedCache: Result<Uint8Array, ModelingError> | undefined;

  constructor(
    domain: D,
    description: string,
    astOrEvaluator: SelectorAst | Evaluate,
    cardinality: Cardinality = { kind: 'nonEmpty' },
    sources: readonly Selector<Domain>[] = [],
    argumentError?: ModelingError,
  ) {
    this.domain = domain;
    this.description = description;
    this.ast =
      typeof astOrEvaluator === 'function'
        ? { op: 'custom', domain, description, evaluator: astOrEvaluator }
        : astOrEvaluator;
    this.cardinality = cardinality;
    this.sources = sources;
    this.argumentError = argumentError;
  }

  /** Whether this expression is 100% pure data with no custom JS evaluator closures. */
  isPureAst(): boolean {
    return isPureSelectorAst(this.ast);
  }

  /** Lazily cached compact FXSL v1 binary encoding for FFI transfer. */
  encode(): Result<Uint8Array, ModelingError> {
    const invalid = this.invalid();
    if (invalid !== undefined) return err(invalid);
    if (this.encodedCache === undefined) {
      this.encodedCache = encodeSelectorAst(this.ast, this.cardinality);
    }
    return this.encodedCache;
  }

  /** The first invalid argument anywhere in this expression, if any. */
  invalid(): ModelingError | undefined {
    if (this.argumentError !== undefined) return this.argumentError;
    for (const source of this.sources) {
      const found = source.invalid();
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** Raw evaluation in ascending id order; does not check cardinality. Invalid expressions match nothing. */
  evaluate(mesh: EditMesh): number[] {
    if (this.invalid() !== undefined) return [];
    return evaluateSelectorAst(mesh, this.ast);
  }

  and(other: Selector<D>): Selector<D> {
    return new Selector(
      this.domain,
      `(${this.description} and ${other.description})`,
      { op: 'and', domain: this.domain, a: this.ast, b: other.ast },
      undefined,
      [this, other],
    );
  }

  or(other: Selector<D>): Selector<D> {
    return new Selector(
      this.domain,
      `(${this.description} or ${other.description})`,
      { op: 'or', domain: this.domain, a: this.ast, b: other.ast },
      undefined,
      [this, other],
    );
  }

  minus(other: Selector<D>): Selector<D> {
    return new Selector(
      this.domain,
      `(${this.description} minus ${other.description})`,
      { op: 'minus', domain: this.domain, a: this.ast, b: other.ast },
      undefined,
      [this, other],
    );
  }

  not(): Selector<D> {
    return new Selector(
      this.domain,
      `not ${this.description}`,
      { op: 'not', domain: this.domain, src: this.ast },
      undefined,
      [this],
    );
  }

  one(): Selector<D> {
    return this.withCardinality({ kind: 'exactly', count: 1 });
  }

  exactly(count: number): Selector<D> {
    return this.withCardinality({ kind: 'exactly', count });
  }

  atLeast(count: number): Selector<D> {
    return this.withCardinality({ kind: 'atLeast', count });
  }

  largest(this: FaceSelector): FaceSelector {
    return faceSel.largest(this);
  }

  smallest(this: FaceSelector): FaceSelector {
    return faceSel.smallest(this);
  }

  grow(this: FaceSelector, steps: number): FaceSelector {
    return faceSel.grow(this, steps);
  }

  /** Drop faces that touch an unselected face across an edge, `steps` times. */
  shrink(this: FaceSelector, steps: number): FaceSelector {
    return faceSel.shrink(this, steps);
  }

  /** Vertices of the selected faces: all of them, or only those whose faces are all selected. */
  toVerts(this: FaceSelector, include: Inclusion): VertSelector {
    return faceSel.toVerts(this, include);
  }

  /** Extend each selected edge along its edge loop (straight through valence-4 vertices). */
  loop(this: EdgeSelector): EdgeSelector {
    return edgeSel.loop(this);
  }

  /** Extend each selected edge along its edge ring (opposite edges of even-sided faces). */
  ring(this: EdgeSelector): EdgeSelector {
    return edgeSel.ring(this);
  }

  /** Flood across neighbors; `'smooth'` stops at sharp edges (a smoothing region). */
  connected(this: FaceSelector, across: 'any' | 'smooth'): FaceSelector {
    return faceSel.connected(this, across);
  }

  toEdges(this: FaceSelector, include: Inclusion): EdgeSelector {
    return faceSel.toEdges(this, include);
  }

  boundary(this: FaceSelector): EdgeSelector {
    return faceSel.boundary(this);
  }

  toFaces(this: EdgeSelector): FaceSelector {
    return edgeSel.toFaces(this);
  }

  /** Check the declared cardinality and return the evaluated ids. */
  resolve(mesh: EditMesh): Result<number[], ModelingError> {
    const invalid = this.invalid();
    if (invalid !== undefined) return err(invalid);
    const ids = this.evaluate(mesh);
    const c = this.cardinality;
    if (activeLog !== undefined) {
      if (activeLog.uses.length < MAX_SELECTOR_USES) {
        activeLog.uses.push({
          text: this.description,
          domain: this.domain,
          matched: ids.length,
          assert: c,
          provenance: provenanceCounts(mesh, this.domain, ids),
          signature: signatureOf(mesh, this.domain, ids),
        });
      } else {
        activeLog.truncated = true;
      }
    }
    if (ids.length === 0 && (c.kind === 'nonEmpty' || c.count > 0)) {
      const target = extractSelectorTargets(this.ast);
      return modelingFailure(
        'model-selection-empty',
        `selector ${this.description} matches at least one ${this.domain}`,
        {
          selector: this.description,
          domain: this.domain,
          expectedCardinality: c,
          matched: 0,
          ...(target === undefined ? {} : { target }),
          candidates: [],
          ...emptySelectionHints(mesh, this.description),
        },
      );
    }
    if (
      (c.kind === 'exactly' && ids.length !== c.count) ||
      (c.kind === 'atLeast' && ids.length < c.count)
    ) {
      const target = extractSelectorTargets(this.ast);
      return modelingFailure(
        'model-selection-cardinality',
        `selector ${this.description} matches ${c.kind === 'exactly' ? 'exactly' : 'at least'} ${c.count}`,
        {
          selector: this.description,
          domain: this.domain,
          expectedCardinality: c,
          matched: ids.length,
          ...(target === undefined ? {} : { target }),
          provenance: provenanceCounts(mesh, this.domain, ids),
          candidates: measureEditMeshCandidates(mesh, this.domain, ids),
        },
      );
    }
    return ok(ids);
  }

  private withCardinality(cardinality: Cardinality): Selector<D> {
    return new Selector(this.domain, this.description, this.ast, cardinality, [this]);
  }
}

export type FaceSelector = Selector<'face'>;
export type EdgeSelector = Selector<'edge'>;
export type VertSelector = Selector<'vert'>;

function sortedUnique(ids: number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

const MAX_PROVENANCE_KEYS = 16;
const SIGNATURE_LIMIT = 512;
const NORMAL_ZERO_BAND = 0.4;

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** The first keys in full, then one `+N#hash` element covering the rest, so equal lists compare equal. */
function boundedList(keys: readonly string[]): string[] {
  if (keys.length <= MAX_PROVENANCE_KEYS) return [...keys];
  const rest = keys.slice(MAX_PROVENANCE_KEYS);
  return [...keys.slice(0, MAX_PROVENANCE_KEYS), `+${rest.length}#${fnv1a(rest.join('|'))}`];
}

function bump(counts: Int32Array, i: number): void {
  counts[i] = (counts[i] as number) + 1;
}

function provenanceCounts(mesh: EditMesh, domain: Domain, ids: readonly number[]): string[] {
  const roles = mesh.roleNames.length;
  const counts = new Int32Array(mesh.labelNames.length * roles);
  const { fLabel, fRole, hFace } = mesh;
  if (domain === 'face') {
    for (let i = 0; i < ids.length; i++) {
      const f = ids[i] as number;
      bump(counts, (fLabel[f] as number) * roles + (fRole[f] as number));
    }
  } else if (domain === 'edge') {
    for (let i = 0; i < ids.length; i++) {
      for (let side = 0; side < 2; side++) {
        const f = hFace[(ids[i] as number) * 2 + side] as number;
        if (f !== NONE) bump(counts, (fLabel[f] as number) * roles + (fRole[f] as number));
      }
    }
  } else {
    for (const f of incidentFaces(mesh, ids)) {
      bump(counts, (fLabel[f] as number) * roles + (fRole[f] as number));
    }
  }
  const keys: string[] = [];
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i] as number;
    if (n > 0) {
      keys.push(`${mesh.labelNames[Math.floor(i / roles)]}/${mesh.roleNames[i % roles]}:${n}`);
    }
  }
  return boundedList(keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Alive faces that use any of the vertices, in ascending id order. */
function incidentFaces(mesh: EditMesh, verts: readonly number[]): number[] {
  const mark = new Uint8Array(mesh.vertexHighWater);
  for (const v of verts) mark[v] = 1;
  const found = new Set<number>();
  for (let h = 0; h < mesh.halfHighWater; h++) {
    const f = mesh.hFace[h] as number;
    if (f !== NONE && mark[mesh.hVert[h] as number] === 1 && mesh.isEdgeAlive(h >> 1)) found.add(f);
  }
  return [...found].sort((a, b) => a - b);
}

function normalClass(n: Tuple3): string {
  let out = '';
  const names = ['x', 'y', 'z'];
  for (let a = 0; a < 3; a++) {
    const c = n[a] as number;
    if (c >= NORMAL_ZERO_BAND) out += `+${names[a]}`;
    else if (c <= -NORMAL_ZERO_BAND) out += `-${names[a]}`;
  }
  return out === '' ? '0' : out;
}

function signatureOf(mesh: EditMesh, domain: Domain, ids: readonly number[]): string {
  if (ids.length > SIGNATURE_LIMIT) return 'n[*] a[*]';
  let faces: number[];
  if (domain === 'face') faces = [...ids];
  else if (domain === 'edge') {
    faces = [];
    for (const id of ids) {
      for (const h of [id * 2, id * 2 + 1]) {
        const f = mesh.hFace[h] as number;
        if (f !== NONE) faces.push(f);
      }
    }
  } else faces = incidentFaces(mesh, ids);
  const classes = new Set<string>();
  const across = new Set<string>();
  for (const f of new Set(faces)) {
    classes.add(normalClass(faceNormal(mesh, f)));
    for (const h of mesh.faceHalves(f)) {
      const g = mesh.hFace[h ^ 1] as number;
      if (g !== NONE) {
        across.add(
          `${mesh.labelNames[mesh.fLabel[g] as number] ?? ''}/${mesh.roleNames[mesh.fRole[g] as number] ?? ''}`,
        );
      }
    }
  }
  const sorted = (set: Set<string>) => [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `n[${sorted(classes).join(' ')}] a[${boundedList(sorted(across)).join(' ')}]`;
}

function domainIds(mesh: EditMesh, domain: Domain): number[] {
  return domain === 'face' ? mesh.faces() : domain === 'edge' ? mesh.edges() : mesh.vertices();
}

function emptySelectionHints(mesh: EditMesh, description: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    availableTags: [...mesh.tagNames],
    availableLabels: mesh.labelNames.slice(1),
  };
  const facing =
    /facing\(([+-][xyz])/.exec(description) ?? /extreme\(([+-][xyz])/.exec(description);
  if (facing?.[1]?.endsWith('z')) {
    const sign = facing[1][0] as '+' | '-';
    const up = `${sign}y` as SignedAxis;
    const hits = faceSel.facing(up, 1).evaluate(mesh).length;
    if (hits > 0) {
      out.coordinateHint = `the engine is Y-up; facing('${up}') matches ${hits} faces`;
    }
  }
  return out;
}

function hit(mesh: EditMesh, f: number, by: HitRule, test: (p: Tuple3) => boolean): boolean {
  if (by === 'centroid') return test(faceCentroid(mesh, f));
  const points = facePoints(mesh, f);
  return by === 'all' ? points.every(test) : points.some(test);
}

function faceNeighbors(mesh: EditMesh, f: number, across: 'any' | 'smooth'): number[] {
  const out: number[] = [];
  for (const h of mesh.faceHalves(f)) {
    if (across === 'smooth' && ((mesh.eFlags[h >> 1] as number) & EDGE_SHARP) !== 0) continue;
    const g = mesh.hFace[h ^ 1] as number;
    if (g !== NONE) out.push(g);
  }
  return out;
}

/** Argument check for selector parameters; an invalid selector resolves to this error. */
function badArgument(name: string, value: unknown, expected: string): ModelingError {
  return modelingError('model-invalid-argument', `${name} is ${expected}`, { [name]: value });
}

function stepsError(steps: number): ModelingError | undefined {
  return Number.isInteger(steps) && steps >= 1
    ? undefined
    : badArgument('steps', steps, 'an integer >= 1');
}

/** Face selector constructors and modifiers. */
export const faceSel = {
  all(): FaceSelector {
    return new Selector('face', 'all()', { op: 'all', domain: 'face' });
  },
  tag(name: string): FaceSelector {
    return new Selector('face', `tag('${name}')`, { op: 'tag', name });
  },
  createdBy(label: string, role?: string): FaceSelector {
    return new Selector(
      'face',
      `createdBy('${label}'${role === undefined ? '' : `, '${role}'`})`,
      role === undefined ? { op: 'createdBy', label } : { op: 'createdBy', label, role },
    );
  },
  material(slot: string): FaceSelector {
    return new Selector('face', `material('${slot}')`, { op: 'material', slot });
  },
  mirrored(): FaceSelector {
    return new Selector('face', 'mirrored()', { op: 'mirrored' });
  },
  /** Faces whose part role is `role` (`m.markRole`); unmarked faces are `form`. */
  role(role: PartRole): FaceSelector {
    return new Selector('face', `role('${role}')`, {
      op: 'custom',
      domain: 'face',
      description: `role('${role}')`,
      evaluator: (mesh) => mesh.faces().filter((f) => partRole(mesh, f) === role),
    });
  },
  /** Faces whose normal is within `degrees` of the axis. */
  facing(axis: SignedAxis, degrees = 1): FaceSelector {
    return new Selector('face', `facing(${axis}, ${degrees})`, { op: 'facing', axis, degrees });
  },
  /** Faces whose centroid is farthest along the axis (ties within 1e-9 m are kept). */
  extreme(axis: SignedAxis): FaceSelector {
    return new Selector('face', `extreme(${axis})`, { op: 'extreme', axis });
  },
  inBox(min: Tuple3, max: Tuple3, options: { readonly by?: HitRule } = {}): FaceSelector {
    const by = options.by ?? 'all';
    return new Selector('face', `inBox([${min}], [${max}], ${by})`, {
      op: 'inBox',
      min: [min[0], min[1], min[2]],
      max: [max[0], max[1], max[2]],
      by,
    });
  },
  /** Faces on the positive side of the plane through `point` with `normal`. */
  side(point: Tuple3, normal: Tuple3, options: { readonly by?: HitRule } = {}): FaceSelector {
    const by = options.by ?? 'all';
    return new Selector('face', `side([${point}], [${normal}], ${by})`, {
      op: 'side',
      point: [point[0], point[1], point[2]],
      normal: [normal[0], normal[1], normal[2]],
      by,
    });
  },
  largest(source: FaceSelector): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.largest()`,
      { op: 'largest', src: source.ast },
      undefined,
      [source],
    );
  },
  smallest(source: FaceSelector): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.smallest()`,
      { op: 'smallest', src: source.ast },
      undefined,
      [source],
    );
  },
  grow(source: FaceSelector, steps: number): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.grow(${steps})`,
      { op: 'grow', src: source.ast, steps },
      undefined,
      [source],
      stepsError(steps),
    );
  },
  connected(source: FaceSelector, across: 'any' | 'smooth'): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.connected(${across})`,
      { op: 'connected', src: source.ast, across },
      undefined,
      [source],
    );
  },
  /** Edges of the selected faces. */
  toEdges(source: FaceSelector, include: Inclusion): EdgeSelector {
    return new Selector(
      'edge',
      `${source.description}.toEdges(${include})`,
      { op: 'toEdges', src: source.ast, include },
      undefined,
      [source],
    );
  },
  /** Edges with exactly one adjacent face in the selection. */
  boundary(source: FaceSelector): EdgeSelector {
    return new Selector(
      'edge',
      `${source.description}.boundary()`,
      { op: 'boundary', src: source.ast },
      undefined,
      [source],
    );
  },
  toVerts(source: FaceSelector, include: Inclusion): VertSelector {
    return new Selector(
      'vert',
      `${source.description}.toVerts(${include})`,
      { op: 'toVerts', src: source.ast, include },
      undefined,
      [source],
    );
  },
  shrink(source: FaceSelector, steps: number): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.shrink(${steps})`,
      { op: 'shrink', src: source.ast, steps },
      undefined,
      [source],
      stepsError(steps),
    );
  },
  /** The `count` faces whose centroids are nearest to `point` (ties keep lower ids). */
  near(point: Tuple3, count = 1): FaceSelector {
    const error =
      !Number.isInteger(count) || count < 1
        ? badArgument('count', count, 'an integer >= 1')
        : point.every(Number.isFinite)
          ? undefined
          : badArgument('point', point, 'three finite coordinates');
    return new Selector(
      'face',
      `near([${point}], ${count})`,
      { op: 'near', point: [point[0], point[1], point[2]], count },
      undefined,
      [],
      error,
    );
  },
  /**
   * Faces whose opposite surface lies closer than `maxWidth` behind them (measured
   * from the face centroid against its normal), such as thin walls and fins.
   */
  thin(maxWidth: number): FaceSelector {
    const error =
      Number.isFinite(maxWidth) && maxWidth > 0
        ? undefined
        : badArgument('maxWidth', maxWidth, 'a finite distance > 0');
    return new Selector(
      'face',
      `thin(${maxWidth})`,
      { op: 'thin', maxWidth },
      undefined,
      [],
      error,
    );
  },
  /**
   * Faces no direction of a fixed 26-direction set (cube faces, edges and corners) can see
   * from outside: a ray from the centroid, lifted off the face, leaves the model in none of
   * the directions that look at the face. Interior walls, buried joints and faces under
   * another part are hidden; a face showing only through a gap narrower than the
   * directions resolve is hidden too.
   */
  hidden(): FaceSelector {
    return new Selector('face', 'hidden()', (mesh) => hiddenFaces(mesh));
  },
  /**
   * Faces that lie wholly inside another closed part: the points just outside the face at its
   * centroid and near each corner are all enclosed by a closed connected part the face does
   * not belong to (ray-crossing parity). Stricter than `hidden()`: a face that is merely
   * covered, or seen only through a gap, is not selected, so deleting the selection cannot
   * change what any view shows. Open parts enclose nothing.
   */
  enclosed(): FaceSelector {
    return new Selector('face', 'enclosed()', (mesh) => enclosedFaces(mesh));
  },
};

/** Edge selector constructors. */
export const edgeSel = {
  all(): EdgeSelector {
    return new Selector('edge', 'edges.all()', { op: 'all', domain: 'edge' });
  },
  /** Interior edges whose dihedral angle compares to `degrees`; boundary edges never match. */
  dihedral(compare: '>' | '<', degrees: number): EdgeSelector {
    return new Selector('edge', `dihedral(${compare} ${degrees})`, {
      op: 'dihedral',
      compare,
      degrees,
    });
  },
  meshBoundary(): EdgeSelector {
    return new Selector('edge', 'meshBoundary()', { op: 'meshBoundary' });
  },
  /** Edges whose direction is within `degrees` of the axis (either sense). */
  parallel(axis: Axis, degrees = 1): EdgeSelector {
    return new Selector('edge', `parallel(${axis}, ${degrees})`, {
      op: 'parallel',
      axis,
      degrees,
    });
  },
  /** Edges whose direction is within `degrees` of perpendicular to the axis. */
  perpendicular(axis: Axis, degrees = 1): EdgeSelector {
    return new Selector('edge', `perpendicular(${axis}, ${degrees})`, {
      op: 'perpendicular',
      axis,
      degrees,
    });
  },
  /** Interior edges where the surface folds inward (valleys). */
  concave(): EdgeSelector {
    return new Selector('edge', 'concave()', { op: 'concave' });
  },
  loop(source: EdgeSelector): EdgeSelector {
    return new Selector(
      'edge',
      `${source.description}.loop()`,
      { op: 'loop', src: source.ast },
      undefined,
      [source],
    );
  },
  ring(source: EdgeSelector): EdgeSelector {
    return new Selector(
      'edge',
      `${source.description}.ring()`,
      { op: 'ring', src: source.ast },
      undefined,
      [source],
    );
  },
  sharp(): EdgeSelector {
    return new Selector('edge', 'sharp()', { op: 'sharp' });
  },
  /**
   * Sharp edges that border a smooth group (faces connected across non-sharp edges) of at most
   * `maxFaces` faces on either side; `markSharp(..., false)` merges such fragments into their
   * neighbors so they stop costing a UV island each.
   */
  smallGroupBorder(maxFaces: number): EdgeSelector {
    return new Selector('edge', `smallGroupBorder(${maxFaces})`, (mesh) => {
      const parent = Array.from({ length: mesh.faceHighWater }, (_, i) => i);
      const find = (a: number) => indexRoot(parent, a);
      const sharp = (e: number) => ((mesh.eFlags[e] as number) & EDGE_SHARP) !== 0;
      for (const e of mesh.edges()) {
        const f = mesh.hFace[e * 2] as number;
        const g = mesh.hFace[e * 2 + 1] as number;
        if (f !== NONE && g !== NONE && !sharp(e)) parent[find(f)] = find(g);
      }
      const size = new Map<number, number>();
      for (const f of mesh.faces()) size.set(find(f), (size.get(find(f)) ?? 0) + 1);
      return mesh.edges().filter((e) => {
        const f = mesh.hFace[e * 2] as number;
        const g = mesh.hFace[e * 2 + 1] as number;
        if (f === NONE || g === NONE || !sharp(e)) return false;
        return Math.min(size.get(find(f)) as number, size.get(find(g)) as number) <= maxFaces;
      });
    });
  },
  /** Edges marked as UV seams (`markSeam`). */
  seam(): EdgeSelector {
    return new Selector('edge', 'seam()', { op: 'seam' });
  },
  /** Faces adjacent to the selected edges. */
  toFaces(source: EdgeSelector): FaceSelector {
    return new Selector(
      'face',
      `${source.description}.toFaces()`,
      { op: 'toFaces', src: source.ast },
      undefined,
      [source],
    );
  },
};

/** The `sel` namespace authors write against. */
export const sel = {
  ...faceSel,
  edges: edgeSel,
};

const OCCLUSION_DIRECTIONS: readonly Tuple3[] = (() => {
  const out: Tuple3[] = [];
  for (const x of [-1, 0, 1]) {
    for (const y of [-1, 0, 1]) {
      for (const z of [-1, 0, 1]) {
        if (x !== 0 || y !== 0 || z !== 0) out.push(normalize([x, y, z]));
      }
    }
  }
  return out;
})();

/** A direction counts as looking at a face when it is this far (cosine) above the face plane. */
const OCCLUSION_FACING = 0.15;
/** Ray origin lift off the face, over the model's bounding diagonal. */
const OCCLUSION_LIFT = 1e-5;

/** Parity ray for `enclosed()`: skewed off every axis and diagonal so it does not run along faces of boxes. */
const ENCLOSURE_RAY: Tuple3 = normalize([0.8017, 0.5345, 0.2673]);
/** Barycentric margin of the surface-meets-face test, so a face that only touches a shell is kept. */
const ENCLOSURE_MARGIN = 1e-7;

function enclosedFaces(mesh: EditMesh): number[] {
  const faces = mesh.faces();
  const { positions, indices, lo, hi } = occlusionFaces(mesh, faces);
  if (indices.length === 0) return [];
  // Connected parts over shared vertices; a part with a boundary edge is open and encloses nothing.
  const parent = Int32Array.from({ length: mesh.vertexHighWater }, (_, i) => i);
  const find = (a: number) => indexRoot(parent, a);
  for (const f of faces) {
    const vertices = mesh.faceVertices(f);
    const root = find(vertices[0] as number);
    for (let k = 1; k < vertices.length; k++) parent[find(vertices[k] as number)] = root;
  }
  const partOf = (f: number) => find(mesh.faceVertices(f)[0] as number);
  const open = new Set<number>();
  for (const e of mesh.edges()) {
    const f = mesh.hFace[e * 2] as number;
    const g = mesh.hFace[e * 2 + 1] as number;
    if (f === NONE && g !== NONE) open.add(partOf(g));
    else if (g === NONE && f !== NONE) open.add(partOf(f));
  }
  // Triangles and bounds per closed part. The count below visits every triangle of a candidate part:
  // stepping a nearest-hit query along the ray would drop one of two coincident faces (a cab standing
  // on a body's deck meets it at the same distance), and one dropped crossing flips the parity.
  const shells = new Map<number, { triangles: number[]; lo: Tuple3; hi: Tuple3 }>();
  /** First triangle and triangle count of each face in the snapshot. */
  const span = new Map<number, readonly [number, number]>();
  let triangle = 0;
  for (const f of faces) {
    const part = partOf(f);
    // The snapshot skips a face it cannot triangulate: its part has a hole for the parity count and encloses nothing.
    const local = localFaceTriangles(mesh, mesh.faceVertices(f), 'vertex');
    if (local === undefined) {
      open.add(part);
      continue;
    }
    let shell = shells.get(part);
    if (shell === undefined) {
      shell = {
        triangles: [],
        lo: [Infinity, Infinity, Infinity],
        hi: [-Infinity, -Infinity, -Infinity],
      };
      shells.set(part, shell);
    }
    span.set(f, [triangle, local.length / 3]);
    for (let i = 0; i < local.length; i += 3) shell.triangles.push(triangle++);
    for (const v of mesh.faceVertices(f))
      for (let k = 0; k < 3; k++) {
        const x = mesh.pos[3 * v + k] as number;
        if (x < (shell.lo[k] as number)) shell.lo[k] = x;
        if (x > (shell.hi[k] as number)) shell.hi[k] = x;
      }
  }
  for (const part of open) shells.delete(part);
  const lift = OCCLUSION_LIFT * Math.max(1e-9, hypot3(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]));
  const [dx, dy, dz] = ENCLOSURE_RAY;
  const at = (i: number, k: number) => positions[3 * (indices[i] as number) + k] as number;
  /** Crossings of the parity ray from `o` with one shell (Moeller-Trumbore, forward hits only). */
  const crossings = (o: readonly number[], triangles: readonly number[]): number => {
    let count = 0;
    for (const t of triangles) {
      const i = 3 * t;
      const ax = at(i, 0),
        ay = at(i, 1),
        az = at(i, 2);
      const e1x = at(i + 1, 0) - ax,
        e1y = at(i + 1, 1) - ay,
        e1z = at(i + 1, 2) - az;
      const e2x = at(i + 2, 0) - ax,
        e2y = at(i + 2, 1) - ay,
        e2z = at(i + 2, 2) - az;
      const hx = dy * e2z - dz * e2y,
        hy = dz * e2x - dx * e2z,
        hz = dx * e2y - dy * e2x;
      const det = e1x * hx + e1y * hy + e1z * hz;
      if (Math.abs(det) < 1e-300) continue;
      const sx = (o[0] as number) - ax,
        sy = (o[1] as number) - ay,
        sz = (o[2] as number) - az;
      const u = (sx * hx + sy * hy + sz * hz) / det;
      if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y,
        qy = sz * e1x - sx * e1z,
        qz = sx * e1y - sy * e1x;
      const v = (dx * qx + dy * qy + dz * qz) / det;
      if (v < 0 || u + v > 1) continue;
      if ((e2x * qx + e2y * qy + e2z * qz) / det > 0) count++;
    }
    return count;
  };
  /** Whether the segment p to q meets the triangle a, b, c (ends and rims included, with a small margin). */
  const meets = (
    p: readonly number[],
    q: readonly number[],
    a: readonly number[],
    b: readonly number[],
    c: readonly number[],
  ): boolean => {
    const sx = (q[0] as number) - (p[0] as number),
      sy = (q[1] as number) - (p[1] as number),
      sz = (q[2] as number) - (p[2] as number);
    const e1x = (b[0] as number) - (a[0] as number),
      e1y = (b[1] as number) - (a[1] as number),
      e1z = (b[2] as number) - (a[2] as number);
    const e2x = (c[0] as number) - (a[0] as number),
      e2y = (c[1] as number) - (a[1] as number),
      e2z = (c[2] as number) - (a[2] as number);
    const hx = sy * e2z - sz * e2y,
      hy = sz * e2x - sx * e2z,
      hz = sx * e2y - sy * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-300) return false;
    const tx = (p[0] as number) - (a[0] as number),
      ty = (p[1] as number) - (a[1] as number),
      tz = (p[2] as number) - (a[2] as number);
    const u = (tx * hx + ty * hy + tz * hz) / det;
    if (u < -ENCLOSURE_MARGIN || u > 1 + ENCLOSURE_MARGIN) return false;
    const qx = ty * e1z - tz * e1y,
      qy = tz * e1x - tx * e1z,
      qz = tx * e1y - ty * e1x;
    const v = (sx * qx + sy * qy + sz * qz) / det;
    if (v < -ENCLOSURE_MARGIN || u + v > 1 + ENCLOSURE_MARGIN) return false;
    const t = (e2x * qx + e2y * qy + e2z * qz) / det;
    return t >= -ENCLOSURE_MARGIN && t <= 1 + ENCLOSURE_MARGIN;
  };
  const corner = (i: number): Tuple3 => [at(i, 0), at(i, 1), at(i, 2)];
  return faces.filter((f) => {
    const own = partOf(f);
    const tris = span.get(f);
    if (tris === undefined) return false;
    const n = faceNormal(mesh, f);
    const c = faceCentroid(mesh, f);
    const o = [c[0] + n[0] * lift, c[1] + n[1] * lift, c[2] + n[2] * lift];
    // The face, lifted off its own surface, as triangles with their bounds.
    const mine: Tuple3[] = [];
    const flo = [Infinity, Infinity, Infinity];
    const fhi = [-Infinity, -Infinity, -Infinity];
    for (let i = 3 * tris[0]; i < 3 * (tris[0] + tris[1]); i++) {
      const p: Tuple3 = [at(i, 0) + n[0] * lift, at(i, 1) + n[1] * lift, at(i, 2) + n[2] * lift];
      mine.push(p);
      for (let k = 0; k < 3; k++) {
        if ((p[k] as number) < (flo[k] as number)) flo[k] = p[k] as number;
        if ((p[k] as number) > (fhi[k] as number)) fhi[k] = p[k] as number;
      }
    }
    for (const [part, shell] of shells) {
      if (part === own) continue;
      // Wholly inside this shell: the face's bounds lie in the shell's, one point of the face is inside it,
      // and the shell's surface nowhere meets the face. Sampling the centroid and corners alone took a wide
      // ledge whose samples all stood under walls while the floor between them was in view.
      if (
        [0, 1, 2].some(
          (k) =>
            (flo[k] as number) < (shell.lo[k] as number) ||
            (fhi[k] as number) > (shell.hi[k] as number),
        )
      )
        continue;
      if (crossings(o, shell.triangles) % 2 === 0) continue;
      let cut = false;
      for (const t of shell.triangles) {
        const [a, b, d] = [corner(3 * t), corner(3 * t + 1), corner(3 * t + 2)];
        if (
          [0, 1, 2].some(
            (k) =>
              Math.max(a[k] as number, b[k] as number, d[k] as number) <
                (flo[k] as number) - lift ||
              Math.min(a[k] as number, b[k] as number, d[k] as number) > (fhi[k] as number) + lift,
          )
        )
          continue;
        for (let j = 0; j < mine.length && !cut; j += 3) {
          const [p, q, r] = [mine[j] as Tuple3, mine[j + 1] as Tuple3, mine[j + 2] as Tuple3];
          cut =
            meets(a, b, p, q, r) ||
            meets(b, d, p, q, r) ||
            meets(d, a, p, q, r) ||
            meets(p, q, a, b, d) ||
            meets(q, r, a, b, d) ||
            meets(r, p, a, b, d);
        }
        if (cut) break;
      }
      if (!cut) return true;
    }
    return false;
  });
}

function hiddenFaces(mesh: EditMesh): number[] {
  const faces = mesh.faces();
  const { positions, indices, lo, hi } = occlusionFaces(mesh, faces);
  if (indices.length === 0) return [];
  const lift = OCCLUSION_LIFT * Math.max(1e-9, hypot3(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]));
  const reach = 4 * (lift / OCCLUSION_LIFT) + 1;
  const bvh = new TriangleBvh(positions, indices);
  return faces.filter((f) => {
    const n = faceNormal(mesh, f);
    const c = faceCentroid(mesh, f);
    const o = [c[0] + n[0] * lift, c[1] + n[1] * lift, c[2] + n[2] * lift];
    for (const d of OCCLUSION_DIRECTIONS) {
      if (dot(d, n) < OCCLUSION_FACING) continue;
      if (bvh.raycast(o, d, reach, true) === undefined) return false;
    }
    return true;
  });
}

export interface SelectorTargetSummary {
  readonly tags?: readonly string[];
  readonly labels?: readonly string[];
  readonly roles?: readonly string[];
  readonly materials?: readonly string[];
}

export interface SelectionCandidateDiagnostic {
  readonly id: number;
  readonly label?: string;
  readonly role?: string;
  readonly material?: string;
  readonly tags?: readonly string[];
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly center: Tuple3;
}

const MAX_DIAGNOSTIC_CANDIDATES = 16;

export function extractSelectorTargets(
  ast: SelectorAst | undefined,
): SelectorTargetSummary | undefined {
  if (ast === undefined) return undefined;
  const tags = new Set<string>();
  const labels = new Set<string>();
  const roles = new Set<string>();
  const materials = new Set<string>();
  const visit = (node: SelectorAst | undefined): void => {
    if (node === undefined || typeof node !== 'object') return;
    const rec = node as unknown as Record<string, unknown>;
    const op = rec.op;
    if (op === 'tag' && typeof rec.name === 'string') tags.add(rec.name);
    else if (op === 'label' && typeof rec.name === 'string') labels.add(rec.name);
    else if (op === 'role' && typeof rec.name === 'string') roles.add(rec.name);
    else if (op === 'material' && typeof rec.name === 'string') materials.add(rec.name);
    if (typeof rec.a === 'object' && rec.a !== null) visit(rec.a as SelectorAst);
    if (typeof rec.b === 'object' && rec.b !== null) visit(rec.b as SelectorAst);
    if (typeof rec.src === 'object' && rec.src !== null) visit(rec.src as SelectorAst);
  };
  visit(ast);
  if (tags.size === 0 && labels.size === 0 && roles.size === 0 && materials.size === 0) {
    return undefined;
  }
  return {
    ...(tags.size > 0 ? { tags: [...tags] } : {}),
    ...(labels.size > 0 ? { labels: [...labels] } : {}),
    ...(roles.size > 0 ? { roles: [...roles] } : {}),
    ...(materials.size > 0 ? { materials: [...materials] } : {}),
  };
}

function measureEditMeshCandidates(
  mesh: EditMesh,
  domain: Domain,
  ids: readonly number[],
): SelectionCandidateDiagnostic[] {
  const out: SelectionCandidateDiagnostic[] = [];
  const cap = Math.min(ids.length, MAX_DIAGNOSTIC_CANDIDATES);
  for (let idx = 0; idx < cap; idx++) {
    const id = ids[idx] as number;
    let pts: Tuple3[];
    let faceRef: number | undefined;
    if (domain === 'face') {
      pts = facePoints(mesh, id);
      faceRef = id;
    } else if (domain === 'edge') {
      const a = mesh.position(mesh.hVert[id * 2] as number);
      const b = mesh.position(mesh.hVert[id * 2 + 1] as number);
      pts = [a, b];
      const f0 = mesh.hFace[id * 2] as number;
      faceRef = f0 !== NONE ? f0 : undefined;
    } else {
      pts = [mesh.position(id)];
    }
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p[0]);
      minY = Math.min(minY, p[1]);
      minZ = Math.min(minZ, p[2]);
      maxX = Math.max(maxX, p[0]);
      maxY = Math.max(maxY, p[1]);
      maxZ = Math.max(maxZ, p[2]);
    }
    const bounds: readonly [number, number, number, number, number, number] =
      pts.length > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : [0, 0, 0, 0, 0, 0];
    const center: Tuple3 = [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)];
    if (faceRef !== undefined) {
      const label = mesh.labelNames[mesh.fLabel[faceRef] as number] ?? '';
      const role = mesh.roleNames[mesh.fRole[faceRef] as number] ?? '';
      const material = mesh.materialNames[mesh.fMaterial[faceRef] as number] ?? '';
      const faceTags: string[] = [];
      for (let t = 0; t < mesh.tagNames.length; t++) {
        if (mesh.hasTag(faceRef, t)) faceTags.push(mesh.tagNames[t] as string);
      }
      out.push({
        id,
        ...(label.length > 0 ? { label } : {}),
        ...(role.length > 0 ? { role } : {}),
        ...(material.length > 0 ? { material } : {}),
        ...(faceTags.length > 0 ? { tags: faceTags } : {}),
        bounds,
        center,
      });
    } else {
      out.push({ id, bounds, center });
    }
  }
  return out;
}

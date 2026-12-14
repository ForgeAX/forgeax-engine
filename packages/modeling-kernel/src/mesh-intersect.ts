import type { RustEditMesh } from './edit-mesh';
import { invokeModelingRpcRaw, prependU32, prependU64 } from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';

// ---- Wire Constants (matched with packages/modeling-kernel/rust/crates/kernel-wasm/src/mesh_intersect.rs) ----

const FLAG_HAS_ONLY = 1 << 0;

const OP_TRIANGLE_CONTACT = 0;
const OP_CORNER_CONTACT = 1;
const OP_EDGE_CONTACT = 2;
const OP_POINT_TRIANGLE_DISTANCE = 3;

const CONTACT_TOUCH = 1;
const CONTACT_CROSS = 2;

const TRI_CONTACT_RECORD_BYTES = 19 * 8;
const POINT_TRI_RECORD_BYTES = 12 * 8;

// ---- Public Types -----------------------------------------------------------

export type RustMeshContact = 'none' | 'touch' | 'cross';
export type RustMeshVec3 = readonly [number, number, number];

export interface RustFaceContact {
  readonly faces: readonly [number, number];
  readonly contact: 'touch' | 'cross';
}

export interface RustFaceContactsResult {
  readonly contacts: RustFaceContact[];
  readonly total: number;
}

export interface RustFaceContactsOptions {
  readonly limit: number;
  readonly tolerance: number;
  readonly only?: ReadonlySet<number> | readonly number[];
}

export interface RustContactPairsOptions {
  readonly faces?: ReadonlySet<number> | readonly number[];
  readonly tolerance?: number;
}

export interface RustEdgeComponents {
  readonly of: Map<number, number>;
  readonly faces: number[][];
  readonly closed: boolean[];
}

export interface RustTriangleContactQuery {
  readonly t1: readonly RustMeshVec3[];
  readonly t2: readonly RustMeshVec3[];
  readonly tolerance?: number;
}

export interface RustPointTriangleQuery {
  readonly p: RustMeshVec3;
  readonly t: readonly RustMeshVec3[];
}

// ---- Low-Level WASM Staging & Binary Helpers --------------------------------

function toFaceList(faces: ReadonlySet<number> | readonly number[]): readonly number[] {
  return Array.isArray(faces) ? faces : Array.from(faces);
}

function decodeContactTag(tag: number): RustMeshContact {
  if (tag === CONTACT_CROSS) return 'cross';
  if (tag === CONTACT_TOUCH) return 'touch';
  return 'none';
}

function writeVec3(dv: DataView, offset: number, p: RustMeshVec3): number {
  dv.setFloat64(offset, p[0], true);
  dv.setFloat64(offset + 8, p[1], true);
  dv.setFloat64(offset + 16, p[2], true);
  return offset + 24;
}

function writeTriangle(dv: DataView, offset: number, tri: readonly RustMeshVec3[]): number {
  let off = writeVec3(dv, offset, tri[0] as RustMeshVec3);
  off = writeVec3(dv, off, tri[1] as RustMeshVec3);
  return writeVec3(dv, off, tri[2] as RustMeshVec3);
}

function invalidTriangleError(field: string): KernelResult<never> {
  return err(new KernelError('kernel-invalid-value', field, 'triangle must have 3 vertices'));
}

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
}

// ---- 1. Face Contacts -------------------------------------------------------

function encodeFaceContactsPayload(fxem: Uint8Array, options: RustFaceContactsOptions): Uint8Array {
  const hasOnly = options.only !== undefined;
  const onlyList = hasOnly ? toFaceList(options.only) : [];
  const totalBytes = 32 + onlyList.length * 4 + fxem.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, hasOnly ? FLAG_HAS_ONLY : 0, true);
  dv.setUint32(4, fxem.byteLength >>> 0, true);
  dv.setUint32(8, onlyList.length >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, options.limit, true);
  dv.setFloat64(24, options.tolerance, true);
  let off = 32;
  for (let i = 0; i < onlyList.length; i++) {
    dv.setInt32(off, (onlyList[i] as number) | 0, true);
    off += 4;
  }
  packet.set(fxem, off);
  return packet;
}

function encodeHandleFaceContactsPayload(options?: Partial<RustFaceContactsOptions>): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const hasOnly = options.only !== undefined;
  const onlyList = hasOnly ? toFaceList(options.only) : [];
  const packet = new Uint8Array(24 + onlyList.length * 4);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, hasOnly ? FLAG_HAS_ONLY : 0, true);
  dv.setUint32(4, onlyList.length >>> 0, true);
  dv.setFloat64(8, options.limit ?? Number.POSITIVE_INFINITY, true);
  dv.setFloat64(16, options.tolerance ?? 1e-6, true);
  let off = 24;
  for (let i = 0; i < onlyList.length; i++) {
    dv.setInt32(off, (onlyList[i] as number) | 0, true);
    off += 4;
  }
  return packet;
}

function decodeFaceContactsBlob(blob: Uint8Array): RustFaceContactsResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const total = dv.getUint32(0, true);
  const count = dv.getUint32(4, true);
  const contacts: RustFaceContact[] = new Array(count);
  let off = 8;
  for (let i = 0; i < count; i++) {
    const faceA = dv.getInt32(off, true);
    const faceB = dv.getInt32(off + 4, true);
    const tag = dv.getUint32(off + 8, true);
    contacts[i] = {
      faces: [faceA, faceB],
      contact: tag === CONTACT_CROSS ? 'cross' : 'touch',
    };
    off += 12;
  }
  return { contacts, total };
}

/** Exact face contacts of an FXEM v1 mesh snapshot. */
export function rustMeshFaceContacts(
  fxem: Uint8Array,
  options: RustFaceContactsOptions,
): KernelResult<RustFaceContactsResult> {
  const res = invokeModelingRpcRaw(
    'rpc.intersect.face_contacts',
    encodeFaceContactsPayload(fxem, options),
  );
  if (!res.ok) return res;
  return ok(decodeFaceContactsBlob(res.value));
}

/** Exact face contacts directly on a retained `RustEditMesh` handle (zero FXEM roundtrip). */
export function rustMeshHandleFaceContacts(
  mesh: RustEditMesh,
  options?: Partial<RustFaceContactsOptions>,
): KernelResult<RustFaceContactsResult> {
  if (mesh.isDisposed) return disposedMeshError();
  const res = invokeModelingRpcRaw(
    'rpc.intersect.handle_face_contacts',
    prependU64(mesh.rawHandle, encodeHandleFaceContactsPayload(options)),
    mesh.wasm,
  );
  if (!res.ok) return res;
  return ok(decodeFaceContactsBlob(res.value));
}

// ---- 2. Contact Pairs -------------------------------------------------------

function encodeContactPairsPayload(
  fxem: Uint8Array,
  faces: readonly number[],
  tolerance: number,
): Uint8Array {
  const totalBytes = 16 + faces.length * 4 + fxem.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, fxem.byteLength >>> 0, true);
  dv.setUint32(4, faces.length >>> 0, true);
  dv.setFloat64(8, tolerance, true);
  let off = 16;
  for (let i = 0; i < faces.length; i++) {
    dv.setInt32(off, (faces[i] as number) | 0, true);
    off += 4;
  }
  packet.set(fxem, off);
  return packet;
}

function encodeHandleContactPairsPayload(options?: RustContactPairsOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const faces = options.faces !== undefined ? toFaceList(options.faces) : [];
  const packet = new Uint8Array(16 + faces.length * 4);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, faces.length >>> 0, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, options.tolerance ?? 1e-6, true);
  let off = 16;
  for (let i = 0; i < faces.length; i++) {
    dv.setInt32(off, (faces[i] as number) | 0, true);
    off += 4;
  }
  return packet;
}

function decodeContactPairsBlob(blob: Uint8Array): [number, number][] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  const pairs: [number, number][] = new Array(count);
  let off = 4;
  for (let i = 0; i < count; i++) {
    pairs[i] = [dv.getInt32(off, true), dv.getInt32(off + 4, true)];
    off += 8;
  }
  return pairs;
}

/** Deterministic sorted face contact pairs touching at least one face in `faces`. */
export function rustMeshContactPairs(
  fxem: Uint8Array,
  faces: ReadonlySet<number> | readonly number[],
  tolerance: number,
): KernelResult<[number, number][]> {
  const res = invokeModelingRpcRaw(
    'rpc.intersect.contact_pairs',
    encodeContactPairsPayload(fxem, toFaceList(faces), tolerance),
  );
  if (!res.ok) return res;
  return ok(decodeContactPairsBlob(res.value));
}

/** Deterministic sorted face contact pairs directly on a retained `RustEditMesh` handle. */
export function rustMeshHandleContactPairs(
  mesh: RustEditMesh,
  options?: RustContactPairsOptions,
): KernelResult<[number, number][]> {
  if (mesh.isDisposed) return disposedMeshError();
  const res = invokeModelingRpcRaw(
    'rpc.intersect.handle_contact_pairs',
    prependU64(mesh.rawHandle, encodeHandleContactPairsPayload(options)),
    mesh.wasm,
  );
  if (!res.ok) return res;
  return ok(decodeContactPairsBlob(res.value));
}

// ---- 3. Edge Components -----------------------------------------------------

function decodeEdgeComponentsBlob(blob: Uint8Array): RustEdgeComponents {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const compCount = dv.getUint32(0, true);
  const of = new Map<number, number>();
  const faces: number[][] = new Array(compCount);
  const closed: boolean[] = new Array(compCount);
  let off = 8;
  for (let c = 0; c < compCount; c++) {
    const faceCount = dv.getUint32(off, true);
    closed[c] = dv.getUint32(off + 4, true) !== 0;
    off += 8;
    const list: number[] = new Array(faceCount);
    for (let i = 0; i < faceCount; i++) {
      const f = dv.getInt32(off, true);
      list[i] = f;
      of.set(f, c);
      off += 4;
    }
    faces[c] = list;
  }
  return { of, faces, closed };
}

/** Edge-connected face components and closedness flags of an FXEM v1 mesh snapshot. */
export function rustMeshEdgeComponents(fxem: Uint8Array): KernelResult<RustEdgeComponents> {
  const res = invokeModelingRpcRaw('rpc.intersect.edge_components', fxem);
  if (!res.ok) return res;
  return ok(decodeEdgeComponentsBlob(res.value));
}

/** Edge-connected face components and closedness flags directly on a retained `RustEditMesh` handle. */
export function rustMeshHandleEdgeComponents(mesh: RustEditMesh): KernelResult<RustEdgeComponents> {
  if (mesh.isDisposed) return disposedMeshError();
  const res = invokeModelingRpcRaw(
    'rpc.intersect.handle_edge_components',
    prependU64(mesh.rawHandle),
    mesh.wasm,
  );
  if (!res.ok) return res;
  return ok(decodeEdgeComponentsBlob(res.value));
}

// ---- 4. Single & Batch Triangle / Point-Triangle Queries --------------------

function encodeTriangleContactBatch(
  queries: readonly RustTriangleContactQuery[],
): KernelResult<Uint8Array> {
  const packet = new Uint8Array(8 + queries.length * TRI_CONTACT_RECORD_BYTES);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, queries.length >>> 0, true);
  dv.setUint32(4, 0, true);
  let off = 8;
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i] as RustTriangleContactQuery;
    if (q.t1.length < 3) return invalidTriangleError('t1');
    if (q.t2.length < 3) return invalidTriangleError('t2');
    off = writeTriangle(dv, off, q.t1);
    off = writeTriangle(dv, off, q.t2);
    dv.setFloat64(off, q.tolerance ?? 0, true);
    off += 8;
  }
  return ok(packet);
}

function decodeContactTags(blob: Uint8Array): RustMeshContact[] {
  const out: RustMeshContact[] = new Array(blob.byteLength);
  for (let i = 0; i < blob.byteLength; i++) {
    out[i] = decodeContactTag(blob[i] as number);
  }
  return out;
}

function runTriangleContactBatchOp(
  opId: number,
  queries: readonly RustTriangleContactQuery[],
): KernelResult<RustMeshContact[]> {
  const encoded = encodeTriangleContactBatch(queries);
  if (!encoded.ok) return encoded;
  const res = invokeModelingRpcRaw('rpc.intersect.triangles', prependU32(opId, encoded.value));
  if (!res.ok) return res;
  return ok(decodeContactTags(res.value));
}

function runSingleTriangleContactOp(
  opId: number,
  t1: readonly RustMeshVec3[],
  t2: readonly RustMeshVec3[],
  tolerance: number,
): KernelResult<RustMeshContact> {
  const res = runTriangleContactBatchOp(opId, [{ t1, t2, tolerance }]);
  if (!res.ok) return res;
  return ok(res.value[0] as RustMeshContact);
}

/** Exact contact class of two triangles that share no vertex. */
export function rustTriangleContact(
  t1: readonly RustMeshVec3[],
  t2: readonly RustMeshVec3[],
  tolerance = 0,
): KernelResult<RustMeshContact> {
  return runSingleTriangleContactOp(OP_TRIANGLE_CONTACT, t1, t2, tolerance);
}

/** Batch exact contact classification for pairs of vertex-disjoint triangles. */
export function rustTriangleContactBatch(
  queries: readonly RustTriangleContactQuery[],
): KernelResult<RustMeshContact[]> {
  return runTriangleContactBatchOp(OP_TRIANGLE_CONTACT, queries);
}

/** Contact beyond the shared corner (vertex 0) of two triangles sharing one vertex. */
export function rustCornerContact(
  t1: readonly RustMeshVec3[],
  t2: readonly RustMeshVec3[],
  tolerance = 0,
): KernelResult<RustMeshContact> {
  return runSingleTriangleContactOp(OP_CORNER_CONTACT, t1, t2, tolerance);
}

/** Batch corner-contact classification for pairs of triangles sharing vertex 0. */
export function rustCornerContactBatch(
  queries: readonly RustTriangleContactQuery[],
): KernelResult<RustMeshContact[]> {
  return runTriangleContactBatchOp(OP_CORNER_CONTACT, queries);
}

/** Contact beyond a shared edge of two triangles. */
export function rustEdgeContact(
  t1: readonly RustMeshVec3[],
  t2: readonly RustMeshVec3[],
  tolerance = 0,
): KernelResult<RustMeshContact> {
  return runSingleTriangleContactOp(OP_EDGE_CONTACT, t1, t2, tolerance);
}

/** Batch edge-contact classification for pairs of triangles sharing an edge. */
export function rustEdgeContactBatch(
  queries: readonly RustTriangleContactQuery[],
): KernelResult<RustMeshContact[]> {
  return runTriangleContactBatchOp(OP_EDGE_CONTACT, queries);
}

function encodePointTriangleBatch(
  queries: readonly RustPointTriangleQuery[],
): KernelResult<Uint8Array> {
  const packet = new Uint8Array(8 + queries.length * POINT_TRI_RECORD_BYTES);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, queries.length >>> 0, true);
  dv.setUint32(4, 0, true);
  let off = 8;
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i] as RustPointTriangleQuery;
    if (q.t.length < 3) return invalidTriangleError('t');
    off = writeVec3(dv, off, q.p);
    off = writeTriangle(dv, off, q.t);
  }
  return ok(packet);
}

function decodeF64Blob(blob: Uint8Array, count: number): Float64Array {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = dv.getFloat64(i * 8, true);
  }
  return out;
}

/** Batch Euclidean distances from points `p` to closed triangles `t`. */
export function rustPointTriangleDistanceBatch(
  queries: readonly RustPointTriangleQuery[],
): KernelResult<Float64Array> {
  const encoded = encodePointTriangleBatch(queries);
  if (!encoded.ok) return encoded;
  const res = invokeModelingRpcRaw(
    'rpc.intersect.triangles',
    prependU32(OP_POINT_TRIANGLE_DISTANCE, encoded.value),
  );
  if (!res.ok) return res;
  return ok(decodeF64Blob(res.value, queries.length));
}

/** Euclidean distance from point `p` to closed triangle `t`. */
export function rustPointTriangleDistance(
  p: RustMeshVec3,
  t: readonly RustMeshVec3[],
): KernelResult<number> {
  const res = rustPointTriangleDistanceBatch([{ p, t }]);
  if (!res.ok) return res;
  return ok(res.value[0] as number);
}

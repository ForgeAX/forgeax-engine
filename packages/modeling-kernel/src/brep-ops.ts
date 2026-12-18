import {
  decodeFxbr,
  encodeFxbr,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepP2,
  type RustBrepP3,
  type RustBrepShape,
  type RustBrepSurface,
  rustBrepAttachHandle,
  rustBrepGetCachedHandle,
} from './brep';
import { RustEditMesh } from './edit-mesh';
import { BinReader, BinWriter, requireWasm, textDecoder, textEncoder } from './ffi-codec';
import { getNativeModelingExtensionRegistry } from './native-host';
import type { RustNurbsSurface } from './nurbs';
import {
  invokeModelingRpc,
  invokeModelingRpcRaw,
  MODELING_EXTENSION_NAME,
  prependU64,
  WireEncoder,
} from './protocol';
import type { RustFxemNames } from './query-export';
import { err, KernelError, type KernelResult, ok } from './result';
import type { ModelingKernelWasmExports } from './wasm-state';

// ---- Wire Constants (matched with kernel-protocol/src/rpc/brep_ops.rs) ------

const BOOLEAN_OP_UNION = 0;
const BOOLEAN_OP_DIFFERENCE = 1;
const BOOLEAN_OP_INTERSECT = 2;

const TRIMMED_FLAG_CHORD = 1 << 0;
const TRIMMED_FLAG_MIN_ANGLE = 1 << 1;
const TRIMMED_FLAG_SPACING = 1 << 2;

const TESS_FLAG_ANGLE = 1 << 0;
const TESS_FLAG_CHORD = 1 << 1;
const TESS_FLAG_CREASE = 1 << 2;
const TESS_FLAG_UV = 1 << 3;
const TESS_FLAG_UV_GUTTER = 1 << 4;

export type RustBrepBooleanOp = 'union' | 'difference' | 'intersect';

export type RustBrepCdtFailure =
  | 'duplicate-point'
  | 'point-outside'
  | 'point-on-constraint'
  | 'vertex-on-segment'
  | 'segments-cross'
  | 'recovery-limit'
  | 'point-cap';

export interface RustBrepCdtError {
  readonly reason: RustBrepCdtFailure;
  readonly at: number;
}

export type RustBrepCdtOutcome =
  | { readonly ok: true; readonly value: readonly (readonly [number, number, number])[] }
  | { readonly ok: false; readonly error: RustBrepCdtError };

export interface RustBrepTrimRing {
  readonly uv: readonly RustBrepP2[];
  readonly ids: readonly number[];
}

export interface RustBrepTrimmedOptions {
  readonly angle: number;
  readonly chord?: number;
  readonly maxPoints: number;
  readonly minAngle?: number;
  readonly spacing?: number;
}

export interface RustBrepTrimmedTriangulation {
  readonly interior: readonly RustBrepP2[];
  readonly triangles: readonly (readonly [number, number, number])[];
}

export type RustBrepTrimmedFailure =
  | { readonly reason: RustBrepCdtFailure; readonly point: number }
  | { readonly reason: 'non-finite-metric' | 'empty-region' };

export type RustBrepTrimmedOutcome =
  | { readonly ok: true; readonly value: RustBrepTrimmedTriangulation }
  | { readonly ok: false; readonly error: RustBrepTrimmedFailure };

export interface RustBrepUvOptions {
  readonly zones?: Readonly<Record<string, readonly [number, number]>>;
  readonly gutter?: number;
}

export interface RustBrepTessellateOptions {
  readonly angle?: number;
  readonly chord?: number;
  readonly crease?: number;
  readonly uv?: RustBrepUvOptions;
}

export interface RustBrepTessellateSampledResult {
  readonly fxem: Uint8Array;
  readonly samples: ReadonlyMap<number, readonly number[]>;
  readonly owner: readonly number[];
}

export interface RustBrepTessellateMeshResult {
  readonly mesh: RustEditMesh;
  readonly names: RustFxemNames;
  readonly samples: ReadonlyMap<number, readonly number[]>;
  readonly owner: readonly number[];
}

// ---- Low-Level WASM Staging & Binary Writer / Reader ------------------------

function decodeDomainError(bytes: Uint8Array): RustBrepErrorPayload {
  return JSON.parse(textDecoder.decode(bytes)) as RustBrepErrorPayload;
}

function readU64Le(bytes: Uint8Array, offset = 0): bigint {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getBigUint64(offset, true);
}

function ensureShapeHandle(shape: RustBrepShape): KernelResult<bigint> {
  const cached = rustBrepGetCachedHandle(shape);
  if (cached !== undefined) return ok(cached);
  const res = invokeModelingRpc('rpc.brep.import_fxbr_unchecked', encodeFxbr(shape));
  if (!res.ok) return res;
  const handle = readU64Le(res.value.bytes);
  rustBrepAttachHandle(shape, handle);
  return ok(handle);
}

function ensureWasmShapeHandle(
  wasm: ModelingKernelWasmExports,
  shape: RustBrepShape,
): KernelResult<{ readonly handle: bigint; readonly temporary: boolean }> {
  const nativeActive = getNativeModelingExtensionRegistry()?.has(MODELING_EXTENSION_NAME) === true;
  if (!nativeActive) {
    const cached = rustBrepGetCachedHandle(shape);
    if (cached !== undefined) return ok({ handle: cached, temporary: false });
  }
  const res = invokeModelingRpc('rpc.brep.import_fxbr_unchecked', encodeFxbr(shape), wasm);
  if (!res.ok) return res;
  const handle = readU64Le(res.value.bytes);
  if (!nativeActive) rustBrepAttachHandle(shape, handle);
  return ok({ handle, temporary: nativeActive });
}

function decodeShapeEnvelope(blob: Uint8Array): RustBrepShape {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const shape = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  return shape;
}

function invokeOp<T>(
  method: `rpc.brep_op.${string}`,
  payload: Uint8Array,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const res = invokeModelingRpc(method, payload);
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decode(res.value.bytes) });
}

function invokeWithShape<T>(
  shape: RustBrepShape,
  method: `rpc.brep_op.${string}`,
  buildPayload: (handle: bigint) => Uint8Array,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const h = ensureShapeHandle(shape);
  if (!h.ok) return h;
  return invokeOp(method, buildPayload(h.value), decode);
}

// ---- Shared Geometry Record Codecs ------------------------------------------

function writeNurbsSurfaceRecord(w: BinWriter, ns: RustNurbsSurface): void {
  const nu = ns.points.length;
  const nv = ns.points[0]?.length ?? 0;
  w.u8(5);
  w.u8(ns.weights !== undefined ? 1 : 0);
  w.u16(0);
  w.u32(ns.degreeU);
  w.u32(ns.degreeV);
  w.u32(nu);
  w.u32(nv);
  w.u32(ns.knotsU.length);
  w.u32(ns.knotsV.length);
  w.u32(0);
  for (let i = 0; i < nu; i++) {
    const row = ns.points[i] as readonly RustBrepP3[];
    for (let j = 0; j < nv; j++) w.p3(row[j] as RustBrepP3);
  }
  if (ns.weights !== undefined) {
    for (let i = 0; i < nu; i++) {
      const row = ns.weights[i] as readonly number[];
      for (let j = 0; j < nv; j++) w.f64(row[j] as number);
    }
  }
  for (let i = 0; i < ns.knotsU.length; i++) w.f64(ns.knotsU[i] as number);
  for (let i = 0; i < ns.knotsV.length; i++) w.f64(ns.knotsV[i] as number);
}

function booleanOpTag(op: RustBrepBooleanOp): number {
  if (op === 'union') return BOOLEAN_OP_UNION;
  if (op === 'difference') return BOOLEAN_OP_DIFFERENCE;
  return BOOLEAN_OP_INTERSECT;
}

function writeSurfaceRecord(w: BinWriter, surface: RustBrepSurface): void {
  switch (surface.kind) {
    case 'plane':
      w.u32(0);
      w.u32(0);
      w.frame(surface.frame);
      return;
    case 'cylinder':
      w.u32(1);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      return;
    case 'sphere':
      w.u32(2);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      return;
    case 'cone':
      w.u32(3);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      w.f64(surface.halfAngle);
      return;
    case 'torus':
      w.u32(4);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.major);
      w.f64(surface.minor);
      return;
    case 'nurbs':
      writeNurbsSurfaceRecord(w, surface.surface);
  }
}

export function rustBrepBooleanSolids(
  a: RustBrepShape,
  b: RustBrepShape,
  op: RustBrepBooleanOp,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const ha = ensureShapeHandle(a);
  if (!ha.ok) return ha;
  const hb = ensureShapeHandle(b);
  if (!hb.ok) return hb;
  const payload = new WireEncoder(20).u64(ha.value).u64(hb.value).u32(booleanOpTag(op)).finish();
  return invokeOp('rpc.brep_op.boolean', payload, decodeShapeEnvelope);
}

/** Exact rectangular housing with unioned cylindrical boss and subtracted through-bore. */
function decodeTriangles(r: BinReader, count: number): [number, number, number][] {
  const tris: [number, number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    tris[i] = [r.u32(), r.u32(), r.u32()];
  }
  return tris;
}

export function rustBrepTriangulateRings(
  points: readonly RustBrepP2[],
  rings: readonly (readonly number[])[],
): KernelResult<RustBrepCdtOutcome> {
  const w = new BinWriter(16 + points.length * 16 + rings.length * 32);
  w.u32(points.length);
  w.u32(rings.length);
  for (let i = 0; i < points.length; i++) w.p2(points[i] as RustBrepP2);
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri] as readonly number[];
    w.u32(ring.length);
    for (let j = 0; j < ring.length; j++) w.u32(ring[j] as number);
  }
  const res = invokeModelingRpc('rpc.brep_op.cdt', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    const parsed = decodeDomainError(res.value.bytes);
    const detail = parsed.detail as { readonly reason: RustBrepCdtFailure; readonly at: number };
    return ok({ ok: false, error: { reason: detail.reason, at: detail.at } });
  }
  const r = new BinReader(res.value.bytes);
  const triCount = r.u32();
  r.skip(4);
  return ok({ ok: true, value: decodeTriangles(r, triCount) });
}

function encodeTrimmedFlags(options: RustBrepTrimmedOptions): number {
  let flags = 0;
  if (options.chord !== undefined) flags |= TRIMMED_FLAG_CHORD;
  if (options.minAngle !== undefined) flags |= TRIMMED_FLAG_MIN_ANGLE;
  if (options.spacing !== undefined) flags |= TRIMMED_FLAG_SPACING;
  return flags;
}

function writeTrimRing(w: BinWriter, ring: RustBrepTrimRing): void {
  w.u32(ring.uv.length);
  w.u32(ring.ids.length);
  for (let i = 0; i < ring.uv.length; i++) w.p2(ring.uv[i] as RustBrepP2);
  for (let i = 0; i < ring.ids.length; i++) w.i32(ring.ids[i] as number);
  w.pad8();
}

function decodeTrimmedFailure(payload: RustBrepErrorPayload): RustBrepTrimmedFailure {
  const detail = payload.detail as { readonly reason: string; readonly point?: number };
  if (detail.reason === 'non-finite-metric' || detail.reason === 'empty-region') {
    return { reason: detail.reason };
  }
  return { reason: detail.reason as RustBrepCdtFailure, point: detail.point ?? 0 };
}

/** Anisotropic metric CDT refinement of a trimmed curved face. */
export function rustBrepTriangulateTrimmed(
  surface: RustBrepSurface,
  rings: readonly RustBrepTrimRing[],
  options: RustBrepTrimmedOptions,
): KernelResult<RustBrepTrimmedOutcome> {
  const w = new BinWriter(256 + rings.length * 128);
  w.u32(encodeTrimmedFlags(options));
  w.u32(options.maxPoints);
  w.u32(rings.length);
  w.u32(0);
  w.f64(options.angle);
  w.f64(options.chord ?? 0);
  w.f64(options.minAngle ?? 0);
  w.f64(options.spacing ?? 0);
  writeSurfaceRecord(w, surface);
  for (let i = 0; i < rings.length; i++) writeTrimRing(w, rings[i] as RustBrepTrimRing);
  const res = invokeModelingRpc('rpc.brep_op.triangulate_trimmed', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: decodeTrimmedFailure(decodeDomainError(res.value.bytes)) });
  }
  const r = new BinReader(res.value.bytes);
  const interiorLen = r.u32();
  const triLen = r.u32();
  const interior: RustBrepP2[] = new Array(interiorLen);
  for (let i = 0; i < interiorLen; i++) interior[i] = r.p2();
  const triangles = decodeTriangles(r, triLen);
  return ok({ ok: true, value: { interior, triangles } });
}

function encodeTessellateFlags(options: RustBrepTessellateOptions): number {
  let flags = 0;
  if (options.angle !== undefined) flags |= TESS_FLAG_ANGLE;
  if (options.chord !== undefined) flags |= TESS_FLAG_CHORD;
  if (options.crease !== undefined) flags |= TESS_FLAG_CREASE;
  if (options.uv !== undefined) flags |= TESS_FLAG_UV;
  if (options.uv?.gutter !== undefined) flags |= TESS_FLAG_UV_GUTTER;
  return flags;
}

function encodeTessellatePayload(options?: RustBrepTessellateOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const zoneEntries = options.uv?.zones !== undefined ? Object.entries(options.uv.zones) : [];
  const w = new BinWriter(64 + zoneEntries.length * 32);
  w.u32(encodeTessellateFlags(options));
  w.u32(zoneEntries.length);
  w.f64(options.angle ?? 0);
  w.f64(options.chord ?? 0);
  w.f64(options.crease ?? 0);
  w.f64(options.uv?.gutter ?? 0);
  for (let i = 0; i < zoneEntries.length; i++) {
    const [role, cell] = zoneEntries[i] as [string, readonly [number, number]];
    const roleBytes = textEncoder.encode(role);
    w.u32(roleBytes.byteLength);
    w.i32(cell[0]);
    w.i32(cell[1]);
    w.u32(0);
    w.bytes(roleBytes);
    w.pad8();
  }
  return w.finish();
}

function decodeSampledTessellate(blob: Uint8Array): RustBrepTessellateSampledResult {
  const r = new BinReader(blob);
  const fxemLen = r.u32();
  const sampleEntries = r.u32();
  const ownerLen = r.u32();
  r.skip(4);
  const fxem = r.slice(fxemLen).slice();
  r.skipPad8();
  const samples = new Map<number, readonly number[]>();
  for (let i = 0; i < sampleEntries; i++) {
    const edgeId = r.u32();
    const vLen = r.u32();
    const vids: number[] = new Array(vLen);
    for (let j = 0; j < vLen; j++) vids[j] = r.i32();
    samples.set(edgeId, vids);
  }
  const owner: number[] = new Array(ownerLen);
  for (let i = 0; i < ownerLen; i++) owner[i] = r.u32();
  return { fxem, samples, owner };
}

/** Tessellate a retained B-Rep shape directly into canonical FXEM v1 bytes. */
export function rustBrepTessellateFxem(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<Uint8Array>> {
  const payload = encodeTessellatePayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_op.tessellate',
    (h) => new WireEncoder(12 + payload.byteLength).u64(h).u32(0).bytes(payload).finish(),
    (blob) => {
      const fxemLen = new BinReader(blob).u32();
      return blob.slice(16, 16 + fxemLen);
    },
  );
}

/** Tessellate a retained B-Rep shape into FXEM v1 bytes plus compacted-ID edge samples and face owners. */
export function rustBrepTessellateSampledFxem(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepTessellateSampledResult>> {
  const payload = encodeTessellatePayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_op.tessellate',
    (h) => new WireEncoder(12 + payload.byteLength).u64(h).u32(1).bytes(payload).finish(),
    decodeSampledTessellate,
  );
}

interface TessellateToMeshMetaJson {
  readonly samples: readonly (readonly [number, readonly number[]])[];
  readonly owner: readonly number[];
  readonly names: RustFxemNames;
}

function decodeTessellateToMesh(
  wasm: ModelingKernelWasmExports,
  blob: Uint8Array,
): RustBrepTessellateMeshResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const meshHandle = dv.getBigUint64(0, true);
  const jsonLen = dv.getUint32(8, true);
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(12, 12 + jsonLen)),
  ) as TessellateToMeshMetaJson;
  const mesh = new RustEditMesh(wasm, meshHandle);
  const samples = new Map<number, readonly number[]>(meta.samples);
  return { mesh, names: meta.names, samples, owner: meta.owner };
}

/**
 * Tessellate a retained B-Rep shape directly into a retained `RustEditMesh` handle without
 * FXEM encoding/decoding, returning the handle, name tables, edge samples, and face owners.
 */
export function rustBrepTessellateToMesh(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepTessellateMeshResult>> {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const shapeHandle = ensureWasmShapeHandle(wasm, shape);
  if (!shapeHandle.ok) return shapeHandle;
  const payload = encodeTessellatePayload(options);
  const res = invokeModelingRpc(
    'rpc.brep_op.tessellate_to_mesh',
    prependU64(shapeHandle.value.handle, payload),
    wasm,
  );
  if (shapeHandle.value.temporary) {
    invokeModelingRpcRaw('rpc.brep.free', prependU64(shapeHandle.value.handle), wasm);
  }
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decodeTessellateToMesh(wasm, res.value.bytes) });
}

import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import {
  align8,
  allocScratch,
  BinReader,
  BinWriter,
  readLastBlobBytes,
  readLastBlobJson,
  requireWasm,
  stageBytes,
  textDecoder,
  textEncoder,
} from './ffi-codec';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/drawing_bvh_ops.rs) ----

const FLAG_BVH_MEDIAN = 1 << 0;
const FLAG_BVH_FLAT_TRIANGLES = 1 << 1;
const FLAG_BVH_POSITIONS_F32 = 1 << 2;

const FLAG_RAY_ANY_HIT = 1 << 0;
const FLAG_RAY_CULL_BACKFACE = 1 << 1;
const FLAG_RAY_HAS_MIN_T = 1 << 2;

const FLAG_NEAREST_REF_NORMALS = 1 << 0;

const FLAG_VISIBILITY_RECORD_SEEN = 1 << 0;

const FLAG_HLR_SHARP = 1 << 0;

const FLAG_STROKE_CLOSED = 1 << 0;
const FLAG_STROKE_HAS_DASH = 1 << 1;

const EDGE_KINDS: readonly RustHlrEdgeKind[] = ['contour', 'crease', 'boundary'];
const HLR_ROLES: readonly RustHlrRole[] = ['visible', 'hidden'];

// ---- Public Types -----------------------------------------------------------

export type RustBvhVec3 = readonly [number, number, number];
export type RustDrawingPoint2 = readonly [number, number];
export type RustDrawingSegment = readonly [RustDrawingPoint2, RustDrawingPoint2];

export interface RustDrawingErrorPayload {
  readonly code: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustDrawingOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustDrawingErrorPayload };

export interface RustTriBvhOptions {
  readonly median?: boolean;
}

export interface RustTriBvhInfo {
  readonly nodes: number;
  readonly triangles: number;
  readonly visits: number;
}

export interface RustTriBvhRayHit {
  readonly hit: true;
  readonly triIndex: number;
  readonly t: number;
  readonly u: number;
  readonly v: number;
  readonly point: [number, number, number];
  readonly normal: [number, number, number];
}

export interface RustTriBvhRaycastOptions {
  readonly minT?: number;
  readonly anyHit?: boolean;
  readonly cullBackface?: boolean;
}

export interface RustTriBvhBatchRay {
  readonly origin: RustBvhVec3;
  readonly dir: RustBvhVec3;
  readonly minT?: number;
  readonly maxT: number;
  readonly excludeA?: number;
  readonly excludeB?: number;
}

export interface RustTriBvhNearest {
  readonly hit: true;
  readonly triIndex: number;
  readonly dist2: number;
  readonly u: number;
  readonly v: number;
  readonly point: [number, number, number];
}

export interface RustTriBvhRayHitExclude {
  readonly hit: true;
  readonly triIndex: number;
  readonly t: number;
  readonly u: number;
  readonly v: number;
}

export interface RustTriBvhVisibilityQuery {
  readonly point: RustBvhVec3;
  readonly normal: RustBvhVec3;
  readonly excludeA?: number;
  readonly excludeB?: number;
  readonly otherNormal?: RustBvhVec3;
}

export interface RustTriBvhVisibilityBatchOptions {
  readonly recordSeen?: boolean;
  readonly triGroups?: Int32Array | readonly number[];
}

export interface RustTriBvhVisibilityBatchResult {
  /** Interleaved `[facing0, seen0, facing1, seen1, ...]` counts (`queries.length * 2`). */
  readonly exposures: Uint32Array;
  /** Per-eye seen flag (`0 | 1`) when `recordSeen` is true. */
  readonly seenViews?: Uint8Array;
}

export interface RustTriBvhSurfaceNearestHit {
  readonly triIndex: number;
  readonly group: number;
  readonly distance: number;
  readonly point: [number, number, number];
  readonly normal: [number, number, number];
}

export interface RustDrawingViewFrame {
  readonly right: RustBvhVec3;
  readonly up: RustBvhVec3;
  readonly toward: RustBvhVec3;
}

export type RustHlrEdgeKind = 'contour' | 'crease' | 'boundary';
export type RustHlrRole = 'visible' | 'hidden';

export interface RustHlrLine {
  readonly id: string;
  readonly view: string;
  readonly kind: RustHlrEdgeKind;
  readonly role: RustHlrRole;
  readonly points: [number, number][];
  readonly closed: boolean;
}

export interface RustHlrOptions {
  readonly id: string;
  readonly creaseAngle?: number;
  readonly sharp?: boolean;
  readonly workLimit?: number;
}

export interface RustRasterRgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface RustMaskIoU {
  readonly iou: number;
  readonly onlyA: number;
  readonly onlyB: number;
}

export interface RustPerspectiveView {
  readonly eye: RustBvhVec3;
  readonly target: RustBvhVec3;
  readonly up?: RustBvhVec3;
  readonly fovY?: number;
  readonly pixels?: number;
}

// ---- Low-Level Staging & Codec Helpers --------------------------------------

function requireDrawingBvhWasm(): ModelingKernelWasmExports | KernelError {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return wasm;
  if (typeof wasm.mk_tri_bvh_create !== 'function') {
    return new KernelError(
      'kernel-capability-unavailable',
      'wasm',
      'loaded WASM kernel does not export drawing_bvh_ops symbols',
    );
  }
  return wasm;
}

function disposedBvhError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'TriangleBvh has been disposed'));
}

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
}

function stageTwoBytes(
  wasm: ModelingKernelWasmExports,
  a: Uint8Array,
  b: Uint8Array,
): readonly [number, number] {
  const srcA = a.buffer === wasm.memory.buffer ? a.slice() : a;
  const srcB = b.buffer === wasm.memory.buffer ? b.slice() : b;
  const lenA = align8(Math.max(8, srcA.byteLength));
  const total = lenA + Math.max(8, srcB.byteLength) + 16;
  const ptrA = align8(wasm.mk_scratch_ensure(total));
  const ptrB = ptrA + lenA;
  if (srcA.byteLength > 0) new Uint8Array(wasm.memory.buffer, ptrA, srcA.byteLength).set(srcA);
  if (srcB.byteLength > 0) new Uint8Array(wasm.memory.buffer, ptrB, srcB.byteLength).set(srcB);
  return [srcA.byteLength > 0 ? ptrA : 0, srcB.byteLength > 0 ? ptrB : 0];
}

function writeVec3(dv: DataView, off: number, v: RustBvhVec3): number {
  dv.setFloat64(off, v[0], true);
  dv.setFloat64(off + 8, v[1], true);
  dv.setFloat64(off + 16, v[2], true);
  return off + 24;
}

function readRayHitRecord(dv: DataView, off: number): RustTriBvhRayHit {
  return {
    hit: true,
    triIndex: dv.getUint32(off, true),
    t: dv.getFloat64(off + 8, true),
    u: dv.getFloat64(off + 16, true),
    v: dv.getFloat64(off + 24, true),
    point: [
      dv.getFloat64(off + 32, true),
      dv.getFloat64(off + 40, true),
      dv.getFloat64(off + 48, true),
    ],
    normal: [
      dv.getFloat64(off + 56, true),
      dv.getFloat64(off + 64, true),
      dv.getFloat64(off + 72, true),
    ],
  };
}

function readNearestRecord(dv: DataView, off: number): RustTriBvhNearest {
  return {
    hit: true,
    triIndex: dv.getUint32(off, true),
    dist2: dv.getFloat64(off + 8, true),
    u: dv.getFloat64(off + 16, true),
    v: dv.getFloat64(off + 24, true),
    point: [
      dv.getFloat64(off + 32, true),
      dv.getFloat64(off + 40, true),
      dv.getFloat64(off + 48, true),
    ],
  };
}

function readMaskIoUAt(wasm: ModelingKernelWasmExports, ptr: number): RustMaskIoU {
  const dv = new DataView(wasm.memory.buffer, ptr, 24);
  return {
    iou: dv.getFloat64(0, true),
    onlyA: dv.getFloat64(8, true),
    onlyB: dv.getFloat64(16, true),
  };
}

// ---- 1. Arena-Managed RustTriangleBvh Handle --------------------------------

const bvhLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports; handle: bigint }>((entry) => {
        entry.wasm.mk_tri_bvh_dispose(entry.handle);
      })
    : undefined;

/** Arena-managed standalone 16-bin SAH `TriangleBvh` handle backed by Rust/WASM. */
export class RustTriangleBvh {
  private handle: bigint;
  private disposed = false;

  constructor(
    readonly wasm: ModelingKernelWasmExports,
    handle: bigint,
  ) {
    this.handle = handle;
    bvhLeakRegistry?.register(this, { wasm, handle }, this);
  }

  get rawHandle(): bigint {
    return this.handle;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    bvhLeakRegistry?.unregister(this);
    this.wasm.mk_tri_bvh_dispose(this.handle);
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  info(): KernelResult<RustTriBvhInfo> {
    if (this.disposed) return disposedBvhError();
    const outPtr = align8(this.wasm.mk_scratch_ensure(32));
    if (this.wasm.mk_tri_bvh_info(this.handle, outPtr) < 0) {
      return err(readKernelError(this.wasm));
    }
    const dv = new DataView(this.wasm.memory.buffer, outPtr, 24);
    return ok({
      nodes: Number(dv.getBigUint64(0, true)),
      triangles: Number(dv.getBigUint64(8, true)),
      visits: Number(dv.getBigUint64(16, true)),
    });
  }

  resetVisits(): KernelResult<void> {
    if (this.disposed) return disposedBvhError();
    if (this.wasm.mk_tri_bvh_reset_visits(this.handle) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(undefined);
  }

  raycast(
    origin: RustBvhVec3,
    dir: RustBvhVec3,
    maxT: number,
    options: RustTriBvhRaycastOptions = {},
  ): KernelResult<RustTriBvhRayHit | undefined> {
    if (this.disposed) return disposedBvhError();
    const hasMinT = options.minT !== undefined;
    const flags =
      (options.anyHit ? FLAG_RAY_ANY_HIT : 0) |
      (options.cullBackface ? FLAG_RAY_CULL_BACKFACE : 0) |
      (hasMinT ? FLAG_RAY_HAS_MIN_T : 0);
    const outPtr = align8(this.wasm.mk_scratch_ensure(96));
    const status = this.wasm.mk_tri_bvh_raycast(
      this.handle,
      origin[0],
      origin[1],
      origin[2],
      dir[0],
      dir[1],
      dir[2],
      options.minT ?? 0,
      maxT,
      flags,
      outPtr,
    );
    if (status < 0) return err(readKernelError(this.wasm));
    if (status === 0) return ok(undefined);
    const dv = new DataView(this.wasm.memory.buffer, outPtr, 80);
    return ok(readRayHitRecord(dv, 0));
  }

  raycastBatch(
    rays: readonly RustTriBvhBatchRay[],
    options: RustTriBvhRaycastOptions = {},
    triGroups?: Int32Array | readonly number[],
  ): KernelResult<(RustTriBvhRayHit | undefined)[]> {
    if (this.disposed) return disposedBvhError();
    const packet = encodeRaycastBatchPayload(rays, options, triGroups);
    const ptr = stageBytes(this.wasm, packet);
    if (this.wasm.mk_tri_bvh_raycast_batch(this.handle, ptr, packet.byteLength) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(decodeRaycastBatchOutput(readLastBlobBytes(this.wasm), rays.length));
  }

  nearest(
    point: RustBvhVec3,
    maxDist2 = Number.POSITIVE_INFINITY,
  ): KernelResult<RustTriBvhNearest | undefined> {
    if (this.disposed) return disposedBvhError();
    const outPtr = align8(this.wasm.mk_scratch_ensure(64));
    const status = this.wasm.mk_tri_bvh_nearest(
      this.handle,
      point[0],
      point[1],
      point[2],
      maxDist2,
      outPtr,
    );
    if (status < 0) return err(readKernelError(this.wasm));
    if (status === 0) return ok(undefined);
    const dv = new DataView(this.wasm.memory.buffer, outPtr, 56);
    return ok(readNearestRecord(dv, 0));
  }

  nearestBatch(
    points: readonly RustBvhVec3[],
    maxDist2 = Number.POSITIVE_INFINITY,
    refNormals?: readonly RustBvhVec3[],
  ): KernelResult<(RustTriBvhNearest | undefined)[]> {
    if (this.disposed) return disposedBvhError();
    if (refNormals !== undefined && refNormals.length !== points.length) {
      return err(
        new KernelError(
          'kernel-invalid-value',
          'refNormals',
          'refNormals length must match points length',
        ),
      );
    }
    const packet = encodeNearestBatchPayload(points, maxDist2, refNormals);
    const ptr = stageBytes(this.wasm, packet);
    if (this.wasm.mk_tri_bvh_nearest_batch(this.handle, ptr, packet.byteLength) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(decodeNearestBatchOutput(readLastBlobBytes(this.wasm), points.length));
  }

  /** Attach per-triangle group ids (e.g., source face ids) used by group-filtered queries. */
  setGroups(groups: Int32Array | readonly number[]): KernelResult<void> {
    if (this.disposed) return disposedBvhError();
    const fn = this.wasm.mk_tri_bvh_set_groups;
    if (typeof fn !== 'function') return missingBvhExportError('mk_tri_bvh_set_groups');
    const writer = new BinWriter(groups.length * 4);
    writer.i32Array(groups);
    const bytes = writer.finish();
    const ptr = stageBytes(this.wasm, bytes);
    if (fn(this.handle, ptr, groups.length >>> 0) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(undefined);
  }

  /** Raycast excluding up to two group ids (or triangle indices if groups are unset; `-1` = none). */
  raycastExclude(
    origin: RustBvhVec3,
    dir: RustBvhVec3,
    maxT: number,
    excludeA = -1,
    excludeB = -1,
    options: RustTriBvhRaycastOptions = {},
  ): KernelResult<RustTriBvhRayHitExclude | undefined> {
    if (this.disposed) return disposedBvhError();
    const fn = this.wasm.mk_tri_bvh_raycast_exclude;
    if (typeof fn !== 'function') return missingBvhExportError('mk_tri_bvh_raycast_exclude');
    const hasMinT = options.minT !== undefined;
    const flags =
      (options.anyHit ? FLAG_RAY_ANY_HIT : 0) |
      (options.cullBackface ? FLAG_RAY_CULL_BACKFACE : 0) |
      (hasMinT ? FLAG_RAY_HAS_MIN_T : 0);
    const outPtr = allocScratch(this.wasm, 32);
    const status = fn(
      this.handle,
      origin[0],
      origin[1],
      origin[2],
      dir[0],
      dir[1],
      dir[2],
      options.minT ?? 0,
      maxT,
      flags,
      excludeA | 0,
      excludeB | 0,
      outPtr,
    );
    if (status < 0) return err(readKernelError(this.wasm));
    const dv = new DataView(this.wasm.memory.buffer, outPtr, 32);
    if (dv.getInt32(0, true) === 0) return ok(undefined);
    return ok({
      hit: true,
      triIndex: dv.getInt32(4, true),
      t: dv.getFloat64(8, true),
      u: dv.getFloat64(16, true),
      v: dv.getFloat64(24, true),
    });
  }

  /** Batch visibility audit matching `visibility-audit.ts::visibilityScene`. */
  visibilityBatch(
    eyes: readonly RustBvhVec3[] | Float64Array,
    queries: readonly RustTriBvhVisibilityQuery[],
    facingCos: number,
    options: RustTriBvhVisibilityBatchOptions = {},
  ): KernelResult<RustTriBvhVisibilityBatchResult> {
    if (this.disposed) return disposedBvhError();
    const fn = this.wasm.mk_tri_bvh_visibility_batch;
    if (typeof fn !== 'function') return missingBvhExportError('mk_tri_bvh_visibility_batch');
    const encoded = encodeVisibilityBatchPayload(eyes, queries, facingCos, options);
    if (!encoded.ok) return encoded;
    const ptr = stageBytes(this.wasm, encoded.value);
    if (fn(this.handle, ptr, encoded.value.byteLength) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(decodeVisibilityBatchOutput(readLastBlobBytes(this.wasm)));
  }

  /** Vectorized surface-nearest batch query returning angle-weighted barycentric normals. */
  surfaceNearestBatch(
    points: Float64Array | readonly RustBvhVec3[],
  ): KernelResult<(RustTriBvhSurfaceNearestHit | undefined)[]> {
    if (this.disposed) return disposedBvhError();
    const fn = this.wasm.mk_tri_bvh_surface_nearest_batch;
    if (typeof fn !== 'function') return missingBvhExportError('mk_tri_bvh_surface_nearest_batch');
    const enc = encodePoints3Bytes(points);
    if (!enc.ok) return enc;
    const ptr = stageBytes(this.wasm, enc.value.bytes);
    if (fn(this.handle, ptr, enc.value.count >>> 0) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(decodeSurfaceNearestBatchOutput(readLastBlobBytes(this.wasm), enc.value.count));
  }

  /** Maximum nearest-surface distance across `points` (directed Hausdorff helper). */
  maxNearestDist(points: Float64Array | readonly RustBvhVec3[]): KernelResult<number> {
    if (this.disposed) return disposedBvhError();
    const fn = this.wasm.mk_tri_bvh_max_nearest_dist;
    if (typeof fn !== 'function') return missingBvhExportError('mk_tri_bvh_max_nearest_dist');
    const enc = encodePoints3Bytes(points);
    if (!enc.ok) return enc;
    const raw =
      enc.value.bytes.buffer === this.wasm.memory.buffer
        ? enc.value.bytes.slice()
        : enc.value.bytes;
    const bytesAligned = align8(Math.max(8, raw.byteLength));
    const base = allocScratch(this.wasm, bytesAligned + 8);
    let ptsPtr = 0;
    if (raw.byteLength > 0) {
      ptsPtr = base;
      new Uint8Array(this.wasm.memory.buffer, ptsPtr, raw.byteLength).set(raw);
    }
    const outPtr = base + bytesAligned;
    if (fn(this.handle, ptsPtr, enc.value.count >>> 0, outPtr) < 0) {
      return err(readKernelError(this.wasm));
    }
    return ok(new DataView(this.wasm.memory.buffer, outPtr, 8).getFloat64(0, true));
  }
}

function missingBvhExportError(name: string): KernelResult<never> {
  return err(
    new KernelError(
      'kernel-capability-unavailable',
      name,
      `bundled WASM does not export ${name}; rebuild WASM first`,
    ),
  );
}

function encodePoints3Bytes(
  points: Float64Array | readonly RustBvhVec3[],
): KernelResult<{ readonly bytes: Uint8Array; readonly count: number }> {
  if (points instanceof Float64Array) {
    if (points.length % 3 !== 0) {
      return err(
        new KernelError(
          'kernel-invalid-value',
          'points',
          'flat points buffer length must be a multiple of 3',
        ),
      );
    }
    return ok({
      bytes: new Uint8Array(points.buffer, points.byteOffset, points.byteLength),
      count: points.length / 3,
    });
  }
  const writer = new BinWriter(points.length * 24);
  for (let i = 0; i < points.length; i++) {
    writer.p3(points[i] as RustBvhVec3);
  }
  return ok({ bytes: writer.finish(), count: points.length });
}

function encodeVisibilityBatchPayload(
  eyes: readonly RustBvhVec3[] | Float64Array,
  queries: readonly RustTriBvhVisibilityQuery[],
  facingCos: number,
  options: RustTriBvhVisibilityBatchOptions,
): KernelResult<Uint8Array> {
  const eyesEnc = encodePoints3Bytes(eyes);
  if (!eyesEnc.ok) return eyesEnc;
  const groups = options.triGroups;
  const groupCount = groups?.length ?? 0;
  const flags = options.recordSeen ? FLAG_VISIBILITY_RECORD_SEEN : 0;
  const w = new BinWriter(
    24 + groupCount * 4 + eyesEnc.value.bytes.byteLength + queries.length * 88,
  );
  w.u32(eyesEnc.value.count >>> 0);
  w.u32(queries.length >>> 0);
  w.u32(groupCount >>> 0);
  w.u32(flags >>> 0);
  w.f64(facingCos);
  if (groups !== undefined && groupCount > 0) w.i32Array(groups);
  w.bytes(eyesEnc.value.bytes);
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i] as RustTriBvhVisibilityQuery;
    w.p3(q.point);
    w.vec3(q.normal);
    if (q.otherNormal !== undefined) {
      w.vec3(q.otherNormal);
    } else {
      w.f64(0);
      w.f64(0);
      w.f64(0);
    }
    w.i32(q.excludeA ?? -1);
    w.i32(q.excludeB ?? -1);
    w.u32(q.otherNormal !== undefined ? 1 : 0);
    w.u32(0);
  }
  return ok(w.finish());
}

function decodeVisibilityBatchOutput(blob: Uint8Array): RustTriBvhVisibilityBatchResult {
  const r = new BinReader(blob);
  const queryCount = r.u32();
  const seenLen = r.u32();
  const exposures = new Uint32Array(queryCount * 2);
  for (let i = 0; i < queryCount * 2; i++) {
    exposures[i] = r.u32();
  }
  if (seenLen === 0) return { exposures };
  return { exposures, seenViews: r.slice(seenLen).slice() };
}

function decodeSurfaceNearestBatchOutput(
  blob: Uint8Array,
  count: number,
): (RustTriBvhSurfaceNearestHit | undefined)[] {
  const r = new BinReader(blob);
  const out: (RustTriBvhSurfaceNearestHit | undefined)[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const triIndex = r.i32();
    const group = r.i32();
    const distance = r.f64();
    const point = r.p3();
    const normal = r.p3();
    out[i] = triIndex < 0 ? undefined : { triIndex, group, distance, point, normal };
  }
  return out;
}

function encodeRaycastBatchPayload(
  rays: readonly RustTriBvhBatchRay[],
  options: RustTriBvhRaycastOptions,
  triGroups?: Int32Array | readonly number[],
): Uint8Array {
  const hasGroups = triGroups !== undefined;
  const groupCount = hasGroups ? triGroups.length : 0;
  const hasMinT = options.minT !== undefined || rays.some((r) => r.minT !== undefined);
  const flags =
    (options.anyHit ? FLAG_RAY_ANY_HIT : 0) |
    (options.cullBackface ? FLAG_RAY_CULL_BACKFACE : 0) |
    (hasMinT ? FLAG_RAY_HAS_MIN_T : 0);
  const stride = hasGroups ? 72 : 64;
  const packet = new Uint8Array(16 + groupCount * 4 + rays.length * stride);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, rays.length >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setUint32(8, hasGroups ? 1 : 0, true);
  dv.setUint32(12, groupCount >>> 0, true);
  let off = 16;
  if (hasGroups) {
    for (let i = 0; i < groupCount; i++) {
      dv.setInt32(off, (triGroups[i] as number) | 0, true);
      off += 4;
    }
  }
  const defaultMinT = options.minT ?? 0;
  for (let i = 0; i < rays.length; i++) {
    const r = rays[i] as RustTriBvhBatchRay;
    off = writeVec3(dv, off, r.origin);
    off = writeVec3(dv, off, r.dir);
    dv.setFloat64(off, r.minT ?? defaultMinT, true);
    dv.setFloat64(off + 8, r.maxT, true);
    off += 16;
    if (hasGroups) {
      dv.setInt32(off, (r.excludeA ?? -1) | 0, true);
      dv.setInt32(off + 4, (r.excludeB ?? -1) | 0, true);
      off += 8;
    }
  }
  return packet;
}

function decodeRaycastBatchOutput(
  blob: Uint8Array,
  count: number,
): (RustTriBvhRayHit | undefined)[] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: (RustTriBvhRayHit | undefined)[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * 80;
    const tri = dv.getInt32(off, true);
    out[i] = tri < 0 ? undefined : readRayHitRecord(dv, off);
  }
  return out;
}

function encodeNearestBatchPayload(
  points: readonly RustBvhVec3[],
  maxDist2: number,
  refNormals?: readonly RustBvhVec3[],
): Uint8Array {
  const hasNormals = refNormals !== undefined;
  const stride = hasNormals ? 48 : 24;
  const packet = new Uint8Array(16 + points.length * stride);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, points.length >>> 0, true);
  dv.setUint32(4, hasNormals ? FLAG_NEAREST_REF_NORMALS : 0, true);
  dv.setFloat64(8, maxDist2, true);
  let off = 16;
  for (let i = 0; i < points.length; i++) {
    off = writeVec3(dv, off, points[i] as RustBvhVec3);
    if (hasNormals) {
      off = writeVec3(dv, off, refNormals[i] as RustBvhVec3);
    }
  }
  return packet;
}

function decodeNearestBatchOutput(
  blob: Uint8Array,
  count: number,
): (RustTriBvhNearest | undefined)[] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: (RustTriBvhNearest | undefined)[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * 56;
    const tri = dv.getInt32(off, true);
    out[i] = tri < 0 ? undefined : readNearestRecord(dv, off);
  }
  return out;
}

function encodePositionsBytes(positions: Float64Array | Float32Array | readonly number[]): {
  readonly bytes: Uint8Array;
  readonly isF32: boolean;
} {
  if (positions instanceof Float32Array) {
    return {
      bytes: new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
      isF32: true,
    };
  }
  if (positions instanceof Float64Array) {
    return {
      bytes: new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
      isF32: false,
    };
  }
  const f64 = Float64Array.from(positions);
  return { bytes: new Uint8Array(f64.buffer), isF32: false };
}

function encodeIndicesBytes(indices: Uint32Array | Int32Array | readonly number[]): Uint8Array {
  if (indices instanceof Uint32Array) {
    return new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
  }
  const u32 = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    u32[i] = (indices[i] as number) >>> 0;
  }
  return new Uint8Array(u32.buffer);
}

/** Create a retained Rust 16-bin SAH `TriangleBvh` from positions and triangle indices. */
export function createRustTriangleBvh(
  positions: Float64Array | Float32Array | readonly number[],
  indices: Uint32Array | Int32Array | readonly number[],
  options: RustTriBvhOptions = {},
): KernelResult<RustTriangleBvh> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const posEnc = encodePositionsBytes(positions);
  const idxBytes = encodeIndicesBytes(indices);
  const [posPtr, idxPtr] = stageTwoBytes(wasm, posEnc.bytes, idxBytes);
  const flags =
    (options.median ? FLAG_BVH_MEDIAN : 0) | (posEnc.isF32 ? FLAG_BVH_POSITIONS_F32 : 0);
  const handle = wasm.mk_tri_bvh_create(
    posPtr,
    positions.length >>> 0,
    idxPtr,
    indices.length >>> 0,
    flags,
  );
  if (handle === 0n) return err(readKernelError(wasm));
  return ok(new RustTriangleBvh(wasm, handle));
}

/** Create a retained Rust 16-bin SAH `TriangleBvh` from flat triangle vertices (`n * 9` scalars). */
export function createRustTriangleBvhFromFlat(
  flatVertices: Float64Array | Float32Array | readonly number[],
  options: RustTriBvhOptions = {},
): KernelResult<RustTriangleBvh> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const posEnc = encodePositionsBytes(flatVertices);
  const posPtr = stageBytes(wasm, posEnc.bytes);
  const flags =
    FLAG_BVH_FLAT_TRIANGLES |
    (options.median ? FLAG_BVH_MEDIAN : 0) |
    (posEnc.isF32 ? FLAG_BVH_POSITIONS_F32 : 0);
  const handle = wasm.mk_tri_bvh_create(posPtr, flatVertices.length >>> 0, 0, 0, flags);
  if (handle === 0n) return err(readKernelError(wasm));
  return ok(new RustTriangleBvh(wasm, handle));
}

/** Return the number of live Rust `TriangleBvh` handles in the WASM arena. */
export function liveRustTriangleBvhCount(): KernelResult<number> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  return ok(wasm.mk_tri_bvh_live_count());
}

// ---- 2. Hidden-Line Removal Wrappers ----------------------------------------

function encodeHlrPayload(frame: RustDrawingViewFrame, options: RustHlrOptions): Uint8Array {
  const idBytes = textEncoder.encode(options.id);
  const packet = new Uint8Array(92 + idBytes.byteLength);
  const dv = new DataView(packet.buffer);
  let off = 0;
  off = writeVec3(dv, off, frame.right);
  off = writeVec3(dv, off, frame.up);
  off = writeVec3(dv, off, frame.toward);
  dv.setFloat64(off, options.creaseAngle ?? 30, true);
  dv.setUint32(off + 8, (options.workLimit ?? 0) >>> 0, true);
  dv.setUint32(off + 12, options.sharp !== false ? FLAG_HLR_SHARP : 0, true);
  dv.setUint32(off + 16, idBytes.byteLength >>> 0, true);
  packet.set(idBytes, off + 20);
  return packet;
}

function decodeHlrLines(blob: Uint8Array, viewId: string): RustHlrLine[] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const lineCount = dv.getUint32(0, true);
  const out: RustHlrLine[] = new Array(lineCount);
  let off = 4;
  for (let i = 0; i < lineCount; i++) {
    const kindCode = blob[off] as number;
    const roleCode = blob[off + 1] as number;
    const closed = (blob[off + 2] as number) !== 0;
    const idLen = dv.getUint32(off + 4, true);
    const pointCount = dv.getUint32(off + 8, true);
    off += 12;
    const id = textDecoder.decode(blob.subarray(off, off + idLen));
    off += idLen;
    const points: [number, number][] = new Array(pointCount);
    for (let j = 0; j < pointCount; j++) {
      points[j] = [dv.getFloat64(off, true), dv.getFloat64(off + 8, true)];
      off += 16;
    }
    out[i] = {
      id,
      view: viewId,
      kind: EDGE_KINDS[kindCode] ?? 'contour',
      role: HLR_ROLES[roleCode] ?? 'visible',
      points,
      closed,
    };
  }
  return out;
}

/** Exact orthographic hidden-line removal on a retained `RustEditMesh`. */
export function rustDrawingHlrMeshViewLines(
  mesh: RustEditMesh,
  frame: RustDrawingViewFrame,
  options: RustHlrOptions,
): KernelResult<RustDrawingOutcome<RustHlrLine[]>> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const packet = encodeHlrPayload(frame, options);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_drawing_hlr_mesh_view_lines(mesh.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: decodeHlrLines(readLastBlobBytes(wasm), options.id) });
}

function encodeSegmentsBytes(
  segments: Float64Array | readonly RustDrawingSegment[],
): KernelResult<{ readonly bytes: Uint8Array; readonly count: number }> {
  if (segments instanceof Float64Array) {
    if (segments.length % 4 !== 0) {
      return err(
        new KernelError(
          'kernel-invalid-value',
          'visible',
          'flat segment buffer length must be a multiple of 4',
        ),
      );
    }
    return ok({
      bytes: new Uint8Array(segments.buffer, segments.byteOffset, segments.byteLength),
      count: segments.length / 4,
    });
  }
  const count = segments.length;
  const bytes = new Uint8Array(count * 32);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const [a, b] = segments[i] as RustDrawingSegment;
    const off = i * 32;
    dv.setFloat64(off, a[0], true);
    dv.setFloat64(off + 8, a[1], true);
    dv.setFloat64(off + 16, b[0], true);
    dv.setFloat64(off + 24, b[1], true);
  }
  return ok({ bytes, count });
}

/** Subtract collinear overlapping visible segments from a hidden segment. */
export function rustDrawingHlrWithoutCovered(
  segment: RustDrawingSegment,
  visible: Float64Array | readonly RustDrawingSegment[],
  tolerance: number,
): KernelResult<[[number, number], [number, number]][]> {
  const enc = encodeSegmentsBytes(visible);
  if (!enc.ok) return enc;
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const ptr = stageBytes(wasm, enc.value.bytes);
  const [a, b] = segment;
  const status = wasm.mk_drawing_hlr_without_covered(
    a[0],
    a[1],
    b[0],
    b[1],
    ptr,
    enc.value.count >>> 0,
    tolerance,
  );
  if (status < 0) return err(readKernelError(wasm));
  const blob = readLastBlobBytes(wasm);
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = blob.byteLength / 32;
  const out: [[number, number], [number, number]][] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * 32;
    out[i] = [
      [dv.getFloat64(off, true), dv.getFloat64(off + 8, true)],
      [dv.getFloat64(off + 16, true), dv.getFloat64(off + 24, true)],
    ];
  }
  return ok(out);
}

// ---- 3. Raster2D + Downsample Wrappers --------------------------------------

function encodeFillRingsPayload(
  rings: readonly (readonly RustDrawingPoint2[])[],
  color: RustRasterRgba,
): Uint8Array {
  let totalPts = 0;
  for (let i = 0; i < rings.length; i++) {
    totalPts += (rings[i] as readonly RustDrawingPoint2[]).length;
  }
  const packet = new Uint8Array(36 + rings.length * 4 + totalPts * 16);
  const dv = new DataView(packet.buffer);
  dv.setFloat64(0, color.r, true);
  dv.setFloat64(8, color.g, true);
  dv.setFloat64(16, color.b, true);
  dv.setFloat64(24, color.a, true);
  dv.setUint32(32, rings.length >>> 0, true);
  let off = 36;
  for (let i = 0; i < rings.length; i++) {
    dv.setUint32(off, (rings[i] as readonly RustDrawingPoint2[]).length >>> 0, true);
    off += 4;
  }
  for (let i = 0; i < rings.length; i++) {
    const ring = rings[i] as readonly RustDrawingPoint2[];
    for (let j = 0; j < ring.length; j++) {
      const p = ring[j] as RustDrawingPoint2;
      dv.setFloat64(off, p[0], true);
      dv.setFloat64(off + 8, p[1], true);
      off += 16;
    }
  }
  return packet;
}

function runInPlaceRgbaOp(
  rgba: Uint8ClampedArray | Uint8Array,
  payload: Uint8Array | undefined,
  invoke: (
    wasm: ModelingKernelWasmExports,
    rgbaPtr: number,
    payloadPtr: number,
    payloadLen: number,
  ) => number,
): KernelResult<void> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const rgbaBytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const [rgbaPtr, payloadPtr] =
    payload !== undefined
      ? stageTwoBytes(wasm, rgbaBytes, payload)
      : [stageBytes(wasm, rgbaBytes), 0];
  const status = invoke(wasm, rgbaPtr, payloadPtr, payload?.byteLength ?? 0);
  if (status < 0) return err(readKernelError(wasm));
  if (rgba.byteLength > 0) {
    rgba.set(new Uint8Array(wasm.memory.buffer, rgbaPtr, rgba.byteLength));
  }
  return ok(undefined);
}

/** Even-odd anti-aliased fill of polygon rings into an RGBA8 canvas buffer. */
export function rustRaster2dFillRings(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  rings: readonly (readonly RustDrawingPoint2[])[],
  color: RustRasterRgba,
): KernelResult<void> {
  const payload = encodeFillRingsPayload(rings, color);
  return runInPlaceRgbaOp(rgba, payload, (wasm, rgbaPtr, payloadPtr, payloadLen) =>
    wasm.mk_raster2d_fill_rings(rgbaPtr, width >>> 0, height >>> 0, payloadPtr, payloadLen),
  );
}

function encodeStrokePolylinePayload(
  points: readonly RustDrawingPoint2[],
  strokeWidth: number,
  color: RustRasterRgba,
  dash: readonly number[] | undefined,
  closed: boolean,
): Uint8Array {
  const dashCount = dash?.length ?? 0;
  const flags = (closed ? FLAG_STROKE_CLOSED : 0) | (dash !== undefined ? FLAG_STROKE_HAS_DASH : 0);
  const packet = new Uint8Array(52 + points.length * 16 + dashCount * 8);
  const dv = new DataView(packet.buffer);
  dv.setFloat64(0, color.r, true);
  dv.setFloat64(8, color.g, true);
  dv.setFloat64(16, color.b, true);
  dv.setFloat64(24, color.a, true);
  dv.setFloat64(32, strokeWidth, true);
  dv.setUint32(40, points.length >>> 0, true);
  dv.setUint32(44, dashCount >>> 0, true);
  dv.setUint32(48, flags >>> 0, true);
  let off = 52;
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as RustDrawingPoint2;
    dv.setFloat64(off, p[0], true);
    dv.setFloat64(off + 8, p[1], true);
    off += 16;
  }
  if (dash !== undefined) {
    for (let i = 0; i < dashCount; i++) {
      dv.setFloat64(off, dash[i] as number, true);
      off += 8;
    }
  }
  return packet;
}

/** Stroke a polyline with round caps/joins and optional dashes into an RGBA8 canvas buffer. */
export function rustRaster2dStrokePolyline(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  points: readonly RustDrawingPoint2[],
  strokeWidth: number,
  color: RustRasterRgba,
  dash: readonly number[] | undefined,
  closed: boolean,
): KernelResult<void> {
  const payload = encodeStrokePolylinePayload(points, strokeWidth, color, dash, closed);
  return runInPlaceRgbaOp(rgba, payload, (wasm, rgbaPtr, payloadPtr, payloadLen) =>
    wasm.mk_raster2d_stroke_polyline(rgbaPtr, width >>> 0, height >>> 0, payloadPtr, payloadLen),
  );
}

/** Fill an anti-aliased disk into an RGBA8 canvas buffer. */
export function rustRaster2dFillDisk(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  color: RustRasterRgba,
): KernelResult<void> {
  return runInPlaceRgbaOp(rgba, undefined, (wasm, rgbaPtr) =>
    wasm.mk_raster2d_fill_disk(
      rgbaPtr,
      width >>> 0,
      height >>> 0,
      cx,
      cy,
      radius,
      color.r,
      color.g,
      color.b,
      color.a,
    ),
  );
}

/** Stroke an anti-aliased circle ring into an RGBA8 canvas buffer. */
export function rustRaster2dStrokeRing(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  strokeWidth: number,
  color: RustRasterRgba,
): KernelResult<void> {
  return runInPlaceRgbaOp(rgba, undefined, (wasm, rgbaPtr) =>
    wasm.mk_raster2d_stroke_ring(
      rgbaPtr,
      width >>> 0,
      height >>> 0,
      cx,
      cy,
      radius,
      strokeWidth,
      color.r,
      color.g,
      color.b,
      color.a,
    ),
  );
}

/** Box-average a supersampled RGBA8 buffer down to `outWidth x outHeight`. */
export function rustRaster2dDownsample(
  srcRgba: Uint8ClampedArray | Uint8Array,
  srcWidth: number,
  outWidth: number,
  outHeight: number,
  factor: number,
): KernelResult<Uint8Array> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const srcBytes = new Uint8Array(srcRgba.buffer, srcRgba.byteOffset, srcRgba.byteLength);
  const srcPtr = stageBytes(wasm, srcBytes);
  const status = wasm.mk_raster2d_downsample(
    srcPtr,
    srcWidth >>> 0,
    outWidth >>> 0,
    outHeight >>> 0,
    factor >>> 0,
  );
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobBytes(wasm));
}

// ---- 4. Drawing-Check Mask & Silhouette IoU Wrappers ------------------------

/** Even-odd scanline fill of a polygon into a boolean byte mask (OR into existing cells). */
export function rustDrawingMaskFill(
  mask: Uint8Array,
  width: number,
  height: number,
  u0: number,
  v0: number,
  cell: number,
  poly: readonly RustDrawingPoint2[],
): KernelResult<void> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const polyBytes = new Uint8Array(poly.length * 16);
  const dv = new DataView(polyBytes.buffer);
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i] as RustDrawingPoint2;
    dv.setFloat64(i * 16, p[0], true);
    dv.setFloat64(i * 16 + 8, p[1], true);
  }
  const [maskPtr, polyPtr] = stageTwoBytes(wasm, mask, polyBytes);
  const status = wasm.mk_drawing_mask_fill(
    maskPtr,
    width >>> 0,
    height >>> 0,
    u0,
    v0,
    cell,
    polyPtr,
    poly.length >>> 0,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (mask.byteLength > 0) {
    mask.set(new Uint8Array(wasm.memory.buffer, maskPtr, mask.byteLength));
  }
  return ok(undefined);
}

/** Intersection over union of two equal-size boolean byte masks. */
export function rustDrawingMaskIoU(
  a: Uint8Array,
  b: Uint8Array,
): KernelResult<RustDrawingOutcome<RustMaskIoU>> {
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const srcA = a.buffer === wasm.memory.buffer ? a.slice() : a;
  const srcB = b.buffer === wasm.memory.buffer ? b.slice() : b;
  const lenA = align8(Math.max(8, srcA.byteLength));
  const lenB = align8(Math.max(8, srcB.byteLength));
  const ptrA = align8(wasm.mk_scratch_ensure(lenA + lenB + 32));
  const ptrB = ptrA + lenA;
  const outPtr = ptrB + lenB;
  if (srcA.byteLength > 0) new Uint8Array(wasm.memory.buffer, ptrA, srcA.byteLength).set(srcA);
  if (srcB.byteLength > 0) new Uint8Array(wasm.memory.buffer, ptrB, srcB.byteLength).set(srcB);
  const status = wasm.mk_drawing_mask_iou(
    srcA.byteLength > 0 ? ptrA : 0,
    srcA.byteLength >>> 0,
    srcB.byteLength > 0 ? ptrB : 0,
    srcB.byteLength >>> 0,
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: readMaskIoUAt(wasm, outPtr) });
}

function encodeSilhouettePayload(
  frame: RustDrawingViewFrame,
  outlines: readonly (readonly RustDrawingPoint2[])[],
  cell: number,
): Uint8Array {
  let totalPts = 0;
  for (let i = 0; i < outlines.length; i++) {
    totalPts += (outlines[i] as readonly RustDrawingPoint2[]).length;
  }
  const packet = new Uint8Array(84 + outlines.length * 4 + totalPts * 16);
  const dv = new DataView(packet.buffer);
  let off = 0;
  off = writeVec3(dv, off, frame.right);
  off = writeVec3(dv, off, frame.up);
  off = writeVec3(dv, off, frame.toward);
  dv.setFloat64(off, cell, true);
  dv.setUint32(off + 8, outlines.length >>> 0, true);
  off += 12;
  for (let i = 0; i < outlines.length; i++) {
    dv.setUint32(off, (outlines[i] as readonly RustDrawingPoint2[]).length >>> 0, true);
    off += 4;
  }
  for (let i = 0; i < outlines.length; i++) {
    const ring = outlines[i] as readonly RustDrawingPoint2[];
    for (let j = 0; j < ring.length; j++) {
      const p = ring[j] as RustDrawingPoint2;
      dv.setFloat64(off, p[0], true);
      dv.setFloat64(off + 8, p[1], true);
      off += 16;
    }
  }
  return packet;
}

/** Orthographic silhouette IoU of `mesh` against drawn outlines or `otherMesh`. */
export function rustDrawingSilhouetteIoU(
  mesh: RustEditMesh,
  frame: RustDrawingViewFrame,
  outlines: readonly (readonly RustDrawingPoint2[])[],
  cell: number,
  otherMesh?: RustEditMesh,
): KernelResult<RustDrawingOutcome<RustMaskIoU>> {
  if (mesh.isDisposed || otherMesh?.isDisposed) return disposedMeshError();
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const packet = encodeSilhouettePayload(frame, otherMesh ? [] : outlines, cell);
  const lenP = align8(Math.max(8, packet.byteLength));
  const ptrP = align8(wasm.mk_scratch_ensure(lenP + 32));
  const outPtr = ptrP + lenP;
  new Uint8Array(wasm.memory.buffer, ptrP, packet.byteLength).set(packet);
  const status = wasm.mk_drawing_silhouette_iou(
    mesh.rawHandle,
    otherMesh ? otherMesh.rawHandle : 0n,
    ptrP,
    packet.byteLength,
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: readMaskIoUAt(wasm, outPtr) });
}

/** Perspective silhouette IoU of `meshA` (subject) against `meshB` (reference). */
export function rustDrawingPerspectiveIoU(
  meshA: RustEditMesh,
  meshB: RustEditMesh,
  view: RustPerspectiveView,
): KernelResult<RustDrawingOutcome<RustMaskIoU>> {
  if (meshA.isDisposed || meshB.isDisposed) return disposedMeshError();
  const wasm = requireDrawingBvhWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const packet = new Uint8Array(84);
  const dv = new DataView(packet.buffer);
  let off = 0;
  off = writeVec3(dv, off, view.eye);
  off = writeVec3(dv, off, view.target);
  off = writeVec3(dv, off, view.up ?? [0, 1, 0]);
  dv.setFloat64(off, view.fovY ?? 50, true);
  dv.setUint32(off + 8, (view.pixels ?? 256) >>> 0, true);
  const ptrP = align8(wasm.mk_scratch_ensure(128));
  const outPtr = ptrP + 88;
  new Uint8Array(wasm.memory.buffer, ptrP, packet.byteLength).set(packet);
  const status = wasm.mk_drawing_perspective_iou(
    meshA.rawHandle,
    meshB.rawHandle,
    ptrP,
    packet.byteLength,
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: readMaskIoUAt(wasm, outPtr) });
}

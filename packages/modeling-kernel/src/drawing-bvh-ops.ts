import type { RustEditMesh } from './edit-mesh';
import { BinReader, BinWriter, reviveNumber, textDecoder } from './ffi-codec';
import {
  createModelingProtocolClient,
  invokeModelingRpc,
  invokeModelingRpcRaw,
  type ModelingProtocolTransport,
  prependU64,
} from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';

const FLAG_BVH_MEDIAN = 1 << 0;
const FLAG_BVH_FLAT_TRIANGLES = 1 << 1;
const FLAG_BVH_POSITIONS_F32 = 1 << 2;

const FLAG_RAY_ANY_HIT = 1 << 0;
const FLAG_RAY_CULL_BACKFACE = 1 << 1;
const FLAG_RAY_HAS_MIN_T = 1 << 2;

const FLAG_NEAREST_REF_NORMALS = 1 << 0;

const FLAG_VISIBILITY_RECORD_SEEN = 1 << 0;

// ---- Public Types -----------------------------------------------------------

export type RustBvhVec3 = readonly [number, number, number];
export type RustDrawingPoint2 = readonly [number, number];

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

function parseJson<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes), reviveNumber) as T;
}

function invokeTransportRaw(
  transport: ModelingProtocolTransport,
  method: `rpc.bvh_draw.${string}`,
  payload?: Uint8Array,
): KernelResult<Uint8Array> {
  try {
    return ok(transport.invoke(method, payload));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', method, String(cause)));
  }
}

function disposedBvhError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'TriangleBvh has been disposed'));
}

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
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

function decodeMaskIoU(bytes: Uint8Array): RustMaskIoU {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    iou: dv.getFloat64(0, true),
    onlyA: dv.getFloat64(8, true),
    onlyB: dv.getFloat64(16, true),
  };
}

// ---- 1. Arena-Managed RustTriangleBvh Handle --------------------------------

const bvhLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ transport: ModelingProtocolTransport; handle: bigint }>(
        (entry) => {
          try {
            entry.transport.invoke('rpc.bvh_draw.tri_bvh_dispose', prependU64(entry.handle));
          } catch {
            // Ignore finalization errors after host runtime teardown.
          }
        },
      )
    : undefined;

/** Arena-managed standalone 16-bin SAH `TriangleBvh` handle backed by Rust protocol runtime. */
export class RustTriangleBvh {
  private handle: bigint;
  private disposed = false;

  constructor(
    private readonly transport: ModelingProtocolTransport,
    handle: bigint,
  ) {
    this.handle = handle;
    bvhLeakRegistry?.register(this, { transport, handle }, this);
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
    try {
      this.transport.invoke('rpc.bvh_draw.tri_bvh_dispose', prependU64(this.handle));
    } catch {
      // Ignore dispose errors if host runtime was already reset.
    }
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  info(): KernelResult<RustTriBvhInfo> {
    if (this.disposed) return disposedBvhError();
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_info',
      prependU64(this.handle),
    );
    if (!res.ok) return res;
    const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
    return ok({
      nodes: Number(dv.getBigUint64(0, true)),
      triangles: Number(dv.getBigUint64(8, true)),
      visits: Number(dv.getBigUint64(16, true)),
    });
  }

  resetVisits(): KernelResult<void> {
    if (this.disposed) return disposedBvhError();
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_reset_visits',
      prependU64(this.handle),
    );
    if (!res.ok) return res;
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
    const w = new BinWriter(76);
    w.u64(this.handle);
    w.p3(origin);
    w.vec3(dir);
    w.f64(options.minT ?? 0);
    w.f64(maxT);
    w.u32(flags);
    const res = invokeTransportRaw(this.transport, 'rpc.bvh_draw.tri_bvh_raycast', w.finish());
    if (!res.ok) return res;
    if (res.value.byteLength === 0) return ok(undefined);
    const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
    return ok(readRayHitRecord(dv, 0));
  }

  raycastBatch(
    rays: readonly RustTriBvhBatchRay[],
    options: RustTriBvhRaycastOptions = {},
    triGroups?: Int32Array | readonly number[],
  ): KernelResult<(RustTriBvhRayHit | undefined)[]> {
    if (this.disposed) return disposedBvhError();
    const packet = encodeRaycastBatchPayload(rays, options, triGroups);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_raycast_batch',
      prependU64(this.handle, packet),
    );
    if (!res.ok) return res;
    return ok(decodeRaycastBatchOutput(res.value, rays.length));
  }

  nearest(
    point: RustBvhVec3,
    maxDist2 = Number.POSITIVE_INFINITY,
  ): KernelResult<RustTriBvhNearest | undefined> {
    if (this.disposed) return disposedBvhError();
    const w = new BinWriter(40);
    w.u64(this.handle);
    w.p3(point);
    w.f64(maxDist2);
    const res = invokeTransportRaw(this.transport, 'rpc.bvh_draw.tri_bvh_nearest', w.finish());
    if (!res.ok) return res;
    if (res.value.byteLength === 0) return ok(undefined);
    const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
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
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_nearest_batch',
      prependU64(this.handle, packet),
    );
    if (!res.ok) return res;
    return ok(decodeNearestBatchOutput(res.value, points.length));
  }

  /** Attach per-triangle group ids (e.g., source face ids) used by group-filtered queries. */
  setGroups(groups: Int32Array | readonly number[]): KernelResult<void> {
    if (this.disposed) return disposedBvhError();
    const w = new BinWriter(12 + groups.length * 4);
    w.u64(this.handle);
    w.u32(groups.length >>> 0);
    w.i32Array(groups);
    const res = invokeTransportRaw(this.transport, 'rpc.bvh_draw.tri_bvh_set_groups', w.finish());
    if (!res.ok) return res;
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
    const hasMinT = options.minT !== undefined;
    const flags =
      (options.anyHit ? FLAG_RAY_ANY_HIT : 0) |
      (options.cullBackface ? FLAG_RAY_CULL_BACKFACE : 0) |
      (hasMinT ? FLAG_RAY_HAS_MIN_T : 0);
    const w = new BinWriter(84);
    w.u64(this.handle);
    w.p3(origin);
    w.vec3(dir);
    w.f64(options.minT ?? 0);
    w.f64(maxT);
    w.u32(flags);
    w.i32(excludeA | 0);
    w.i32(excludeB | 0);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_raycast_exclude',
      w.finish(),
    );
    if (!res.ok) return res;
    if (res.value.byteLength === 0) return ok(undefined);
    const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
    return ok({
      hit: true,
      triIndex: dv.getInt32(0, true),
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
    const encoded = encodeVisibilityBatchPayload(eyes, queries, facingCos, options);
    if (!encoded.ok) return encoded;
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_visibility_batch',
      prependU64(this.handle, encoded.value),
    );
    if (!res.ok) return res;
    return ok(decodeVisibilityBatchOutput(res.value));
  }

  /** Vectorized surface-nearest batch query returning angle-weighted barycentric normals. */
  surfaceNearestBatch(
    points: Float64Array | readonly RustBvhVec3[],
  ): KernelResult<(RustTriBvhSurfaceNearestHit | undefined)[]> {
    if (this.disposed) return disposedBvhError();
    const enc = encodePoints3Bytes(points);
    if (!enc.ok) return enc;
    const w = new BinWriter(12 + enc.value.bytes.byteLength);
    w.u64(this.handle);
    w.u32(enc.value.count >>> 0);
    w.bytes(enc.value.bytes);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_surface_nearest_batch',
      w.finish(),
    );
    if (!res.ok) return res;
    return ok(decodeSurfaceNearestBatchOutput(res.value, enc.value.count));
  }

  /** Maximum nearest-surface distance across `points` (directed Hausdorff helper). */
  maxNearestDist(points: Float64Array | readonly RustBvhVec3[]): KernelResult<number> {
    if (this.disposed) return disposedBvhError();
    const enc = encodePoints3Bytes(points);
    if (!enc.ok) return enc;
    const w = new BinWriter(12 + enc.value.bytes.byteLength);
    w.u64(this.handle);
    w.u32(enc.value.count >>> 0);
    w.bytes(enc.value.bytes);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.bvh_draw.tri_bvh_max_nearest_dist',
      w.finish(),
    );
    if (!res.ok) return res;
    const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
    return ok(dv.getFloat64(0, true));
  }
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
  const posEnc = encodePositionsBytes(positions);
  const idxBytes = encodeIndicesBytes(indices);
  const flags =
    (options.median ? FLAG_BVH_MEDIAN : 0) | (posEnc.isF32 ? FLAG_BVH_POSITIONS_F32 : 0);
  const w = new BinWriter(12 + posEnc.bytes.byteLength + idxBytes.byteLength);
  w.u32(flags);
  w.u32(positions.length >>> 0);
  w.u32(indices.length >>> 0);
  w.bytes(posEnc.bytes);
  w.bytes(idxBytes);
  try {
    const transport = createModelingProtocolClient().transport;
    const raw = transport.invoke('rpc.bvh_draw.tri_bvh_create', w.finish());
    const handle = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
    return ok(new RustTriangleBvh(transport, handle));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', 'rpc.bvh_draw.tri_bvh_create', String(cause)));
  }
}

/** Create a retained Rust 16-bin SAH `TriangleBvh` from flat triangle vertices (`n * 9` scalars). */
export function createRustTriangleBvhFromFlat(
  flatVertices: Float64Array | Float32Array | readonly number[],
  options: RustTriBvhOptions = {},
): KernelResult<RustTriangleBvh> {
  const posEnc = encodePositionsBytes(flatVertices);
  const flags =
    FLAG_BVH_FLAT_TRIANGLES |
    (options.median ? FLAG_BVH_MEDIAN : 0) |
    (posEnc.isF32 ? FLAG_BVH_POSITIONS_F32 : 0);
  const w = new BinWriter(12 + posEnc.bytes.byteLength);
  w.u32(flags);
  w.u32(flatVertices.length >>> 0);
  w.u32(0);
  w.bytes(posEnc.bytes);
  try {
    const transport = createModelingProtocolClient().transport;
    const raw = transport.invoke('rpc.bvh_draw.tri_bvh_create', w.finish());
    const handle = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
    return ok(new RustTriangleBvh(transport, handle));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', 'rpc.bvh_draw.tri_bvh_create', String(cause)));
  }
}

/** Return the number of live Rust `TriangleBvh` handles in the protocol runtime arena. */
export function liveRustTriangleBvhCount(): KernelResult<number> {
  const res = invokeModelingRpcRaw('rpc.bvh_draw.tri_bvh_live_count');
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  return ok(dv.getUint32(0, true));
}

// ---- 2. Drawing-Check Silhouette IoU Wrappers -------------------------------

/** Intersection over union of two equal-size boolean byte masks. */
export function rustDrawingMaskIoU(
  a: Uint8Array,
  b: Uint8Array,
): KernelResult<RustDrawingOutcome<RustMaskIoU>> {
  const w = new BinWriter(8 + a.byteLength + b.byteLength);
  w.bytesWithU32Len(a);
  w.bytesWithU32Len(b);
  const res = invokeModelingRpc('rpc.bvh_draw.mask_iou', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustDrawingErrorPayload>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeMaskIoU(res.value.bytes) });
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
  const packet = encodeSilhouettePayload(frame, otherMesh ? [] : outlines, cell);
  const w = new BinWriter(16 + packet.byteLength);
  w.u64(mesh.rawHandle);
  w.u64(otherMesh ? otherMesh.rawHandle : 0n);
  w.bytes(packet);
  const res = invokeModelingRpc('rpc.bvh_draw.silhouette_iou', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustDrawingErrorPayload>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeMaskIoU(res.value.bytes) });
}

/** Perspective silhouette IoU of `meshA` (subject) against `meshB` (reference). */
export function rustDrawingPerspectiveIoU(
  meshA: RustEditMesh,
  meshB: RustEditMesh,
  view: RustPerspectiveView,
): KernelResult<RustDrawingOutcome<RustMaskIoU>> {
  if (meshA.isDisposed || meshB.isDisposed) return disposedMeshError();
  const w = new BinWriter(100);
  w.u64(meshA.rawHandle);
  w.u64(meshB.rawHandle);
  w.p3(view.eye);
  w.p3(view.target);
  w.p3(view.up ?? [0, 1, 0]);
  w.f64(view.fovY ?? 50);
  w.u32((view.pixels ?? 256) >>> 0);
  const res = invokeModelingRpc('rpc.bvh_draw.perspective_iou', w.finish(), meshA.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustDrawingErrorPayload>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeMaskIoU(res.value.bytes) });
}

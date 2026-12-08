import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/sweep_drawing_ops.rs) ----

const FLAG_SWEEP_CLOSED = 1 << 0;
const FLAG_SWEEP_HAS_ARC = 1 << 1;

const FLAG_LOFT_CLOSED = 1 << 0;
const FLAG_LOFT_MATCH_INDEX = 1 << 1;
const FLAG_LOFT_CAPS = 1 << 2;

const textDecoder = new TextDecoder();

// ---- Public Types -----------------------------------------------------------

export type RustSweepVec3 = readonly [number, number, number];
export type RustDrawingVec2 = readonly [number, number];
export type RustDrawingSegment2 = readonly [RustDrawingVec2, RustDrawingVec2];
export type RustLoftMatchMode = 'arclength' | 'index';

export interface RustSweepDrawingErrorPayload {
  readonly code: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustSweepDrawingOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustSweepDrawingErrorPayload };

export interface RustSweepOverlapOptions {
  readonly closed: boolean;
  readonly tolerance: number;
  readonly maxHits?: number;
  readonly stationS?: readonly number[];
  readonly totalLength?: number;
  readonly radius?: number;
}

export interface RustSweepOverlapHit {
  readonly spanA: number;
  readonly spanB: number;
  readonly point: [number, number, number];
  readonly spans: [number, number][];
  readonly at: [number, number, number][];
}

export interface RustLoftPrepareOptions {
  readonly closed?: boolean;
  readonly caps?: boolean;
  readonly match?: RustLoftMatchMode;
  readonly segments?: number;
  readonly sharpAngle?: number;
  readonly tolerance: number;
}

export interface RustLoftCapFrame {
  readonly centroid: [number, number, number];
  readonly normal: [number, number, number];
  readonly e1: [number, number, number];
  readonly e2: [number, number, number];
}

export interface RustLoftPreparedRows {
  readonly rows: [number, number, number][][];
  readonly rowOf: number[];
  readonly closed: boolean;
  readonly caps: boolean;
  readonly u: number[];
  readonly v: number[];
  readonly turns: number[][];
  readonly sharpColumns: boolean[][];
  readonly startFrame: RustLoftCapFrame;
  readonly endFrame: RustLoftCapFrame;
}

// ---- Low-Level WASM Staging & Codec Helpers ---------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireSweepDrawingWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
      ),
    );
  }
  return ok(wasm);
}

function stageBytes(wasm: ModelingKernelWasmExports, data: Uint8Array): number {
  if (data.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(data.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  const text = textDecoder.decode(readLastBlobBytes(wasm));
  return JSON.parse(text, reviveNumber) as T;
}

function readVec3(dv: DataView, off: number): [[number, number, number], number] {
  return [
    [dv.getFloat64(off, true), dv.getFloat64(off + 8, true), dv.getFloat64(off + 16, true)],
    off + 24,
  ];
}

function readCapFrame(dv: DataView, off: number): [RustLoftCapFrame, number] {
  const [centroid, o1] = readVec3(dv, off);
  const [normal, o2] = readVec3(dv, o1);
  const [e1, o3] = readVec3(dv, o2);
  const [e2, o4] = readVec3(dv, o3);
  return [{ centroid, normal, e1, e2 }, o4];
}

function readF64Array(dv: DataView, off: number, len: number): [number[], number] {
  const out = new Array<number>(len);
  let cur = off;
  for (let i = 0; i < len; i++) {
    out[i] = dv.getFloat64(cur, true);
    cur += 8;
  }
  return [out, cur];
}

function encodeSegmentsFlat(
  segments: Float64Array | readonly RustDrawingSegment2[],
): KernelResult<{ readonly bytes: Uint8Array; readonly count: number }> {
  if (segments instanceof Float64Array) {
    if (segments.length % 4 !== 0) {
      return err(
        new KernelError(
          'kernel-invalid-value',
          'segments',
          'flat segment buffer length must be a multiple of 4',
        ),
      );
    }
    const count = segments.length / 4;
    const bytes = new Uint8Array(count * 32);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < segments.length; i++) {
      dv.setFloat64(i * 8, segments[i] as number, true);
    }
    return ok({ bytes, count });
  }
  const count = segments.length;
  const bytes = new Uint8Array(count * 32);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const [a, b] = segments[i] as RustDrawingSegment2;
    const off = i * 32;
    dv.setFloat64(off, a[0], true);
    dv.setFloat64(off + 8, a[1], true);
    dv.setFloat64(off + 16, b[0], true);
    dv.setFloat64(off + 24, b[1], true);
  }
  return ok({ bytes, count });
}

// ---- 1. Sweep Overlap Check -------------------------------------------------

function encodeSweepOverlapPayload(
  rows: readonly (readonly RustSweepVec3[])[],
  options: RustSweepOverlapOptions,
): KernelResult<Uint8Array> {
  const rowCount = rows.length;
  const ringLen = rowCount > 0 ? (rows[0] as readonly RustSweepVec3[]).length : 0;
  for (let i = 1; i < rowCount; i++) {
    if ((rows[i] as readonly RustSweepVec3[]).length !== ringLen) {
      return err(
        new KernelError('kernel-invalid-value', 'rows', 'all station rows must have equal length'),
      );
    }
  }
  const hasArc =
    options.stationS !== undefined &&
    options.totalLength !== undefined &&
    options.radius !== undefined;
  if (hasArc && options.stationS.length !== rowCount) {
    return err(
      new KernelError('kernel-invalid-value', 'stationS', 'stationS length must match rows length'),
    );
  }
  const flags = (options.closed ? FLAG_SWEEP_CLOSED : 0) | (hasArc ? FLAG_SWEEP_HAS_ARC : 0);
  const arcBytes = hasArc ? 16 + rowCount * 8 : 0;
  const packet = new Uint8Array(24 + rowCount * ringLen * 24 + arcBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, rowCount >>> 0, true);
  dv.setUint32(4, ringLen >>> 0, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, (options.maxHits ?? 0) >>> 0, true);
  dv.setFloat64(16, options.tolerance, true);
  let off = 24;
  for (let i = 0; i < rowCount; i++) {
    const row = rows[i] as readonly RustSweepVec3[];
    for (let j = 0; j < ringLen; j++) {
      const p = row[j] as RustSweepVec3;
      dv.setFloat64(off, p[0], true);
      dv.setFloat64(off + 8, p[1], true);
      dv.setFloat64(off + 16, p[2], true);
      off += 24;
    }
  }
  if (hasArc) {
    dv.setFloat64(off, options.totalLength as number, true);
    dv.setFloat64(off + 8, options.radius as number, true);
    off += 16;
    const sVals = options.stationS as readonly number[];
    for (let i = 0; i < rowCount; i++) {
      dv.setFloat64(off, sVals[i] as number, true);
      off += 8;
    }
  }
  return ok(packet);
}

/** Sweep-and-prune broadphase + exact triangle self-overlap check for swept tubes. */
export function rustSweepOverlapCheck(
  rows: readonly (readonly RustSweepVec3[])[],
  options: RustSweepOverlapOptions,
): KernelResult<RustSweepOverlapHit | null> {
  const encoded = encodeSweepOverlapPayload(rows, options);
  if (!encoded.ok) return encoded;
  const loaded = requireSweepDrawingWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, encoded.value);
  const status = wasm.mk_sweep_overlap_check(ptr, encoded.value.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobJson<RustSweepOverlapHit | null>(wasm));
}

// ---- 2. Loft Row Preparation ------------------------------------------------

function encodeLoftPreparePayload(
  profiles: readonly (readonly RustSweepVec3[])[],
  options: RustLoftPrepareOptions,
): Uint8Array {
  const closed = options.closed ?? false;
  const caps = options.caps ?? !closed;
  const matchIndex = (options.match ?? 'arclength') === 'index';
  const flags =
    (closed ? FLAG_LOFT_CLOSED : 0) |
    (matchIndex ? FLAG_LOFT_MATCH_INDEX : 0) |
    (caps ? FLAG_LOFT_CAPS : 0);
  let totalPts = 0;
  for (let i = 0; i < profiles.length; i++) {
    totalPts += (profiles[i] as readonly RustSweepVec3[]).length;
  }
  const packet = new Uint8Array(32 + profiles.length * 4 + totalPts * 24);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, profiles.length >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setUint32(8, (options.segments ?? 1) >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, options.sharpAngle ?? 40, true);
  dv.setFloat64(24, options.tolerance, true);
  let off = 32;
  for (let i = 0; i < profiles.length; i++) {
    dv.setUint32(off, (profiles[i] as readonly RustSweepVec3[]).length >>> 0, true);
    off += 4;
  }
  for (let i = 0; i < profiles.length; i++) {
    const prof = profiles[i] as readonly RustSweepVec3[];
    for (let j = 0; j < prof.length; j++) {
      const p = prof[j] as RustSweepVec3;
      dv.setFloat64(off, p[0], true);
      dv.setFloat64(off + 8, p[1], true);
      dv.setFloat64(off + 16, p[2], true);
      off += 24;
    }
  }
  return packet;
}

function readRowGrid(
  dv: DataView,
  off: number,
  rowCount: number,
  ringLen: number,
): [[number, number, number][][], number] {
  const rows: [number, number, number][][] = new Array(rowCount);
  let cur = off;
  for (let i = 0; i < rowCount; i++) {
    const ring: [number, number, number][] = new Array(ringLen);
    for (let j = 0; j < ringLen; j++) {
      const [v, next] = readVec3(dv, cur);
      ring[j] = v;
      cur = next;
    }
    rows[i] = ring;
  }
  return [rows, cur];
}

function readTurnsGrid(
  dv: DataView,
  off: number,
  sectionCount: number,
  ringLen: number,
): [number[][], number] {
  const turns: number[][] = new Array(sectionCount);
  let cur = off;
  for (let i = 0; i < sectionCount; i++) {
    const [row, next] = readF64Array(dv, cur, ringLen);
    turns[i] = row;
    cur = next;
  }
  return [turns, cur];
}

function readSharpGrid(
  blob: Uint8Array,
  off: number,
  spanCount: number,
  ringLen: number,
): [boolean[][], number] {
  const sharpColumns: boolean[][] = new Array(spanCount);
  let cur = off;
  for (let i = 0; i < spanCount; i++) {
    const row = new Array<boolean>(ringLen);
    for (let j = 0; j < ringLen; j++) {
      row[j] = (blob[cur] as number) !== 0;
      cur += 1;
    }
    sharpColumns[i] = row;
  }
  return [sharpColumns, cur];
}

function decodeLoftPreparedRows(
  blob: Uint8Array,
  closed: boolean,
  caps: boolean,
): RustLoftPreparedRows {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const rowCount = dv.getUint32(0, true);
  const ringLen = dv.getUint32(4, true);
  const spanCount = dv.getUint32(8, true);
  const uLen = dv.getUint32(12, true);
  const vLen = dv.getUint32(16, true);
  const sectionCount = dv.getUint32(20, true);

  const [rows, o1] = readRowGrid(dv, 24, rowCount, ringLen);
  const [u, o2] = readF64Array(dv, o1, uLen);
  const [v, o3] = readF64Array(dv, o2, vLen);
  const rowOf = new Array<number>(rowCount);
  let o4 = o3;
  for (let i = 0; i < rowCount; i++) {
    rowOf[i] = dv.getInt32(o4, true);
    o4 += 4;
  }
  const [turns, o5] = readTurnsGrid(dv, o4, sectionCount, ringLen);
  const [sharpColumns, o6] = readSharpGrid(blob, o5, spanCount, ringLen);
  const [startFrame, o7] = readCapFrame(dv, o6);
  const [endFrame] = readCapFrame(dv, o7);

  return { rows, rowOf, closed, caps, u, v, turns, sharpColumns, startFrame, endFrame };
}

/** Validate, align, arc-length resample, and Catmull-Rom interpolate loft sections in Rust. */
export function rustLoftPrepareRows(
  profiles: readonly (readonly RustSweepVec3[])[],
  options: RustLoftPrepareOptions,
): KernelResult<RustSweepDrawingOutcome<RustLoftPreparedRows>> {
  const loaded = requireSweepDrawingWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const closed = options.closed ?? false;
  const caps = options.caps ?? !closed;
  const packet = encodeLoftPreparePayload(profiles, options);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_loft_prepare_rows(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustSweepDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: decodeLoftPreparedRows(readLastBlobBytes(wasm), closed, caps) });
}

// ---- 3. Drawing 2D Even-Odd Fill --------------------------------------------

function decodePointList(blob: Uint8Array): [number, number][] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = blob.byteLength / 16;
  const out: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * 16;
    out[i] = [dv.getFloat64(off, true), dv.getFloat64(off + 8, true)];
  }
  return out;
}

/** Even-odd slab triangulation of unordered 2D segments into flat CCW triangle vertices. */
export function rustDrawingEvenOddFill(
  segments: Float64Array | readonly RustDrawingSegment2[],
  workLimit = 0,
): KernelResult<RustSweepDrawingOutcome<[number, number][]>> {
  const encoded = encodeSegmentsFlat(segments);
  if (!encoded.ok) return encoded;
  const loaded = requireSweepDrawingWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, encoded.value.bytes);
  const status = wasm.mk_drawing_even_odd_fill(ptr, encoded.value.count >>> 0, workLimit >>> 0);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustSweepDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: decodePointList(readLastBlobBytes(wasm)) });
}

// ---- 4. Drawing 2D Even-Odd Hatch -------------------------------------------

function decodeSegmentList(blob: Uint8Array): [[number, number], [number, number]][] {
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
  return out;
}

/** Even-odd interior hatch lines spaced by `spacing` at `angleDeg` degrees. */
export function rustDrawingEvenOddHatch(
  segments: Float64Array | readonly RustDrawingSegment2[],
  spacing: number,
  angleDeg: number,
): KernelResult<RustSweepDrawingOutcome<[[number, number], [number, number]][]>> {
  const encoded = encodeSegmentsFlat(segments);
  if (!encoded.ok) return encoded;
  const loaded = requireSweepDrawingWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, encoded.value.bytes);
  const status = wasm.mk_drawing_even_odd_hatch(ptr, encoded.value.count >>> 0, spacing, angleDeg);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustSweepDrawingErrorPayload>(wasm) });
  }
  return ok({ ok: true, value: decodeSegmentList(readLastBlobBytes(wasm)) });
}

// ---- 5. Drawing 2D Segment Chaining -----------------------------------------

function decodePolylines(blob: Uint8Array): [number, number][][] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const polyCount = dv.getUint32(0, true);
  const lens = new Array<number>(polyCount);
  let off = 4;
  for (let i = 0; i < polyCount; i++) {
    lens[i] = dv.getUint32(off, true);
    off += 4;
  }
  const lines: [number, number][][] = new Array(polyCount);
  for (let i = 0; i < polyCount; i++) {
    const len = lens[i] as number;
    const poly: [number, number][] = new Array(len);
    for (let j = 0; j < len; j++) {
      poly[j] = [dv.getFloat64(off, true), dv.getFloat64(off + 8, true)];
      off += 16;
    }
    lines[i] = poly;
  }
  return lines;
}

/** Stitch unordered 2D segments into polylines by shared endpoints within `tolerance`. */
export function rustDrawingChainSegments(
  segments: Float64Array | readonly RustDrawingSegment2[],
  tolerance: number,
): KernelResult<[number, number][][]> {
  const encoded = encodeSegmentsFlat(segments);
  if (!encoded.ok) return encoded;
  const loaded = requireSweepDrawingWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, encoded.value.bytes);
  const status = wasm.mk_drawing_chain_segments(ptr, encoded.value.count >>> 0, tolerance);
  if (status < 0) return err(readKernelError(wasm));
  return ok(decodePolylines(readLastBlobBytes(wasm)));
}

import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { RustEditMesh } from './edit-mesh';
import type { RustFullOpError } from './ops-ext-jobs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function allocScratch(wasm: ModelingKernelWasmExports, bytes: number): number {
  return align8(wasm.mk_scratch_ensure(bytes + 16));
}

function requireWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  const w = getModelingKernelWasm();
  if (w === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'wasm',
        'call initModelingKernelWasm() before using compute jobs',
      ),
    );
  }
  return ok(w);
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

const textDecoder = new TextDecoder();

function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const bytes = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  return JSON.parse(textDecoder.decode(bytes), reviveNumber) as T;
}

function readJsonAndPayload<T>(wasm: ModelingKernelWasmExports): {
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const raw = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as T;
  const payload = raw.slice(4 + jsonLen);
  return { meta, payload };
}

function readHandleJsonAndPayload<T>(wasm: ModelingKernelWasmExports): {
  readonly handle: bigint;
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const raw = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const handle = dv.getBigUint64(0, true);
  const jsonLen = dv.getUint32(8, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(12, 12 + jsonLen)), reviveNumber) as T;
  const payload = raw.slice(12 + jsonLen);
  return { handle, meta, payload };
}

function readFxemJobResponse<T>(wasm: ModelingKernelWasmExports): {
  readonly meta: T;
  readonly outputs: readonly Uint8Array[];
} {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const raw = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as T;
  let off = 4 + jsonLen;
  const outCount = dv.getUint32(off, true);
  off += 4;
  const lens: number[] = [];
  for (let i = 0; i < outCount; i++) {
    lens.push(dv.getUint32(off, true));
    off += 4;
  }
  const outputs: Uint8Array[] = [];
  for (let i = 0; i < outCount; i++) {
    const byteLen = lens[i] ?? 0;
    outputs.push(raw.slice(off, off + byteLen));
    off += byteLen;
  }
  return { meta, outputs };
}

function writeBytes(wasm: ModelingKernelWasmExports, ptr: number, data: Uint8Array): void {
  if (data.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  }
}

function bytesToInt32Array(bytes: Uint8Array): Int32Array {
  return new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
}

class BinWriter {
  private buf = new Uint8Array(1024);
  private dv = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.byteLength) return;
    let next = this.buf.byteLength * 2;
    while (next < this.pos + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.dv = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  u32(v: number): void {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.dv.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.dv.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  vec3(v: readonly [number, number, number]): void {
    this.f64(v[0]);
    this.f64(v[1]);
    this.f64(v[2]);
  }

  bytes(b: Uint8Array): void {
    if (b.byteLength === 0) return;
    this.ensure(b.byteLength);
    this.buf.set(b, this.pos);
    this.pos += b.byteLength;
  }

  bytesWithU32Len(b: Uint8Array): void {
    this.u32(b.byteLength);
    this.bytes(b);
  }

  i32Array(vals: ArrayLike<number>): void {
    for (let i = 0; i < vals.length; i++) {
      this.i32(vals[i] as number);
    }
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// =========================================================================
// 1. Region2D Execution
// =========================================================================

export type RustRegion2dOp = 'union' | 'difference' | 'intersection' | 'xor' | 'offset' | 'stroke';
export type RustRegion2dJoin = 'round' | 'miter' | 'bevel';
export type RustRegion2dCap = 'round' | 'butt' | 'square';

const REGION_OP_CODES: Readonly<Record<RustRegion2dOp, number>> = {
  union: 0,
  difference: 1,
  intersection: 2,
  xor: 3,
  offset: 4,
  stroke: 5,
};

const REGION_JOIN_CODES: Readonly<Record<RustRegion2dJoin, number>> = {
  round: 0,
  miter: 1,
  bevel: 2,
};

const REGION_CAP_CODES: Readonly<Record<RustRegion2dCap, number>> = {
  round: 0,
  butt: 1,
  square: 2,
};

export interface RustRegion2dParams {
  readonly operation: RustRegion2dOp;
  readonly tolerance: number;
  readonly delta?: number;
  readonly join?: RustRegion2dJoin;
  readonly cap?: RustRegion2dCap;
  readonly miterLimit?: number;
  readonly arcTolerance?: number;
  readonly workBudget?: number;
}

export interface RustRegion2dEdgeProvenance {
  readonly operand: readonly number[];
  readonly ring: readonly number[];
  readonly edge: readonly number[];
}

export interface RustRegion2dMetrics {
  readonly segments: number;
  readonly intersections: number;
  readonly vertices: number;
  readonly edges: number;
  readonly shapes: number;
}

export interface RustRegion2dResult {
  readonly outputBytes: Uint8Array;
  readonly provenance: readonly RustRegion2dEdgeProvenance[];
  readonly metrics: RustRegion2dMetrics;
  readonly workUnits: number;
}

export function rustRegion2dExec(
  inputs: readonly Uint8Array[],
  params: RustRegion2dParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustRegion2dResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  w.u8(REGION_OP_CODES[params.operation] ?? 255);
  w.u8(params.join !== undefined ? (REGION_JOIN_CODES[params.join] ?? 254) : 255);
  w.u8(params.cap !== undefined ? (REGION_CAP_CODES[params.cap] ?? 254) : 255);
  const flags =
    (params.delta !== undefined ? 1 : 0) |
    (params.miterLimit !== undefined ? 2 : 0) |
    (params.arcTolerance !== undefined ? 4 : 0);
  w.u8(flags);
  w.f64(params.delta ?? 0);
  w.f64(params.tolerance);
  w.f64(params.miterLimit ?? 0);
  w.f64(params.arcTolerance ?? 0);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  w.u32(inputs.length);
  for (const inp of inputs) w.u32(inp.byteLength);
  for (const inp of inputs) w.bytes(inp);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_region2d_exec(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, payload } = readJsonAndPayload<{
    provenance: RustRegion2dEdgeProvenance[];
    metrics: RustRegion2dMetrics;
    workUnits: number;
  }>(wasm);
  return ok({
    ok: true,
    value: {
      outputBytes: payload,
      provenance: meta.provenance,
      metrics: meta.metrics,
      workUnits: meta.workUnits,
    },
  });
}

// =========================================================================
// 2. UV Helpers (Compact Seam Islands & 2D Orientation)
// =========================================================================

export interface RustUvChannelIslandsCompact {
  readonly faceCount: number;
  readonly islandCount: number;
  readonly faceIsland: Int32Array;
  readonly islandFaceCounts: Uint32Array;
  readonly islandUvBounds: Float64Array;
  readonly boundaryOffsets: Uint32Array;
  readonly boundaryHalves: Int32Array;
}

export function rustUvChannelIslandsCompact(
  mesh: RustEditMesh,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvChannelIslandsCompact }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const rc = wasm.mk_uv_channel_islands_compact(mesh.rawHandle, channelId & 0xff);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const raw = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let off = 0;
  const faceCount = dv.getUint32(off, true);
  off += 4;
  const islandCount = dv.getUint32(off, true);
  off += 4;
  const faceIsland = new Int32Array(faceCount);
  for (let i = 0; i < faceCount; i++, off += 4) faceIsland[i] = dv.getInt32(off, true);
  const islandFaceCounts = new Uint32Array(islandCount);
  for (let i = 0; i < islandCount; i++, off += 4) islandFaceCounts[i] = dv.getUint32(off, true);
  const islandUvBounds = new Float64Array(islandCount * 4);
  for (let i = 0; i < islandCount * 4; i++, off += 8) {
    islandUvBounds[i] = dv.getFloat64(off, true);
  }
  const boundaryOffsets = new Uint32Array(islandCount + 1);
  for (let i = 0; i <= islandCount; i++, off += 4) boundaryOffsets[i] = dv.getUint32(off, true);
  const totalBoundary = boundaryOffsets[islandCount] ?? 0;
  const boundaryHalves = new Int32Array(totalBoundary);
  for (let i = 0; i < totalBoundary; i++, off += 4) boundaryHalves[i] = dv.getInt32(off, true);
  return ok({
    ok: true,
    value: {
      faceCount,
      islandCount,
      faceIsland,
      islandFaceCounts,
      islandUvBounds,
      boundaryOffsets,
      boundaryHalves,
    },
  });
}

export interface RustUvOrientation2dResult {
  readonly dx: number;
  readonly dy: number;
  readonly angle: number;
}

export function rustUvOrientation2d(
  pointsUv: Float64Array | readonly number[],
): KernelResult<RustUvOrientation2dResult> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const pointCount = Math.floor(pointsUv.length / 2);
  const floatCount = pointCount * 2;
  const base = allocScratch(wasm, align8(Math.max(8, floatCount * 8)));
  if (floatCount > 0) {
    const view = new Float64Array(wasm.memory.buffer, base, floatCount);
    if (pointsUv instanceof Float64Array) {
      view.set(pointsUv.subarray(0, floatCount));
    } else {
      for (let i = 0; i < floatCount; i++) view[i] = pointsUv[i] as number;
    }
  }
  const rc = wasm.mk_uv_orientation_2d(base, pointCount);
  if (rc < 0) return err(readKernelError(wasm));
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const raw = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return ok({
    dx: dv.getFloat64(0, true),
    dy: dv.getFloat64(8, true),
    angle: dv.getFloat64(16, true),
  });
}

// =========================================================================
// 3. FXEM-Direct Compute Jobs
// =========================================================================

export interface RustFxemJobLocation {
  readonly reason: string;
  readonly position: readonly [number, number, number];
  readonly detail?: Readonly<Record<string, unknown>>;
}

interface FxemJobMetadata {
  readonly status: 'ok' | 'partial';
  readonly workSpent: number;
  readonly metrics: Record<string, number>;
  readonly locations: RustFxemJobLocation[];
}

export type RustFxemBooleanOp = 'union' | 'difference' | 'intersection' | 'split';

const BOOLEAN_OP_CODES: Readonly<Record<RustFxemBooleanOp, number>> = {
  union: 0,
  difference: 1,
  intersection: 2,
  split: 3,
};

export interface RustFxemBooleanProvenance {
  readonly operand: Uint8Array;
  readonly face: Int32Array;
  readonly triangle: Int32Array;
}

export interface RustFxemBooleanJobResult {
  readonly status: 'ok' | 'partial';
  readonly outputs: readonly Uint8Array[];
  readonly provenance: readonly RustFxemBooleanProvenance[];
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

export function rustFxemBooleanJob(
  fxemA: Uint8Array,
  fxemB: Uint8Array,
  params: {
    readonly operation: RustFxemBooleanOp;
    readonly tolerance: number;
    readonly workBudget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemBooleanJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  w.u8(BOOLEAN_OP_CODES[params.operation] ?? 255);
  w.f64(params.tolerance);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  w.bytesWithU32Len(fxemA);
  w.bytesWithU32Len(fxemB);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_boolean_job(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, outputs: blobs } = readFxemJobResponse<FxemJobMetadata>(wasm);
  const count = Math.floor(blobs.length / 4);
  const outputs: Uint8Array[] = [];
  const provenance: RustFxemBooleanProvenance[] = [];
  for (let k = 0; k < count; k++) {
    outputs.push(blobs[k * 4] as Uint8Array);
    provenance.push({
      operand: blobs[k * 4 + 1] as Uint8Array,
      face: bytesToInt32Array(blobs[k * 4 + 2] as Uint8Array),
      triangle: bytesToInt32Array(blobs[k * 4 + 3] as Uint8Array),
    });
  }
  return ok({
    ok: true,
    value: {
      status: meta.status,
      outputs,
      provenance,
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export interface RustFxemCavityFault {
  readonly kind: 'flat' | 'touching' | 'orphan' | 'crossing' | 'nested';
  readonly component: number;
  readonly polygons: number;
}

export function rustFxemCavityFault(
  fxemBytes: Uint8Array,
  eps: number,
  workBudget = Number.POSITIVE_INFINITY,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemCavityFault | undefined }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  w.f64(eps);
  w.f64(workBudget);
  w.bytesWithU32Len(fxemBytes);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_cavity_fault(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta } = readFxemJobResponse<{ fault: RustFxemCavityFault | null }>(wasm);
  return ok({ ok: true, value: meta.fault ?? undefined });
}

export type RustFxemRemeshOp = 'simplify' | 'isotropic' | 'tiling';
export type RustFxemRemeshConstraint = 'free' | 'slide' | 'pin';
export type RustFxemRemeshQuadric = 'plane' | 'volume' | 'attribute';

export type RustFxemRemeshFlow =
  | { readonly kind: 'along'; readonly dir: readonly [number, number, number] }
  | {
      readonly kind: 'around';
      readonly axis: readonly [number, number, number];
      readonly center: readonly [number, number, number];
    }
  | { readonly kind: 'from'; readonly origin: readonly [number, number, number] }
  | { readonly kind: 'curve'; readonly points: readonly (readonly [number, number, number])[] };

export interface RustFxemRemeshGuide {
  readonly faces?: readonly number[];
  readonly flow: RustFxemRemeshFlow;
  readonly anisotropy?: number;
}

export interface RustFxemRemeshDirection {
  readonly guides: 'principal' | readonly RustFxemRemeshGuide[];
  readonly anisotropy: number;
  readonly constrain?: readonly number[];
}

export interface RustFxemRemeshParams {
  readonly operation: RustFxemRemeshOp;
  readonly faces?: readonly number[];
  readonly constraints?: {
    readonly boundary?: RustFxemRemeshConstraint;
    readonly sharp?: RustFxemRemeshConstraint;
    readonly seam?: RustFxemRemeshConstraint;
    readonly material?: RustFxemRemeshConstraint;
    readonly label?: RustFxemRemeshConstraint;
  };
  readonly quadric?: RustFxemRemeshQuadric;
  readonly targetFaces?: number;
  readonly maxError?: number;
  readonly clearance?: number;
  readonly maxAspect?: number;
  readonly maxValence?: number;
  readonly silhouetteEyes?: readonly (readonly [number, number, number])[];
  readonly silhouetteWeight?: number;
  readonly targetEdgeLength?: number;
  readonly adaptive?: { readonly error: number; readonly minEdge: number };
  readonly iterations?: number;
  readonly smoothing?: number;
  readonly direction?: RustFxemRemeshDirection;
  readonly workBudget?: number;
}

export interface RustFxemRemeshJobResult {
  readonly status: 'ok' | 'partial';
  readonly output: Uint8Array;
  readonly faceProvenance: Int32Array;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

function encodeConstraint(c: RustFxemRemeshConstraint | undefined, fallback: number): number {
  if (c === undefined) return fallback;
  return c === 'free' ? 0 : c === 'pin' ? 2 : 1;
}

function writeRemeshDirection(w: BinWriter, dir: RustFxemRemeshDirection | undefined): void {
  if (dir === undefined) {
    w.u8(0);
    return;
  }
  const isPrincipal = dir.guides === 'principal';
  w.u8(isPrincipal ? 1 : 2);
  w.f64(dir.anisotropy);
  const constrain = dir.constrain ?? [];
  w.u32(constrain.length);
  w.i32Array(constrain);
  if (!isPrincipal) {
    const guides = dir.guides as readonly RustFxemRemeshGuide[];
    w.u32(guides.length);
    for (const g of guides) {
      if (g.faces !== undefined) {
        w.u8(1);
        w.u32(g.faces.length);
        w.i32Array(g.faces);
      } else {
        w.u8(0);
      }
      if (g.anisotropy !== undefined) {
        w.u8(1);
        w.f64(g.anisotropy);
      } else {
        w.u8(0);
      }
      if (g.flow.kind === 'along') {
        w.u8(0);
        w.vec3(g.flow.dir);
      } else if (g.flow.kind === 'around') {
        w.u8(1);
        w.vec3(g.flow.axis);
        w.vec3(g.flow.center);
      } else if (g.flow.kind === 'from') {
        w.u8(2);
        w.vec3(g.flow.origin);
      } else {
        w.u8(3);
        w.u32(g.flow.points.length);
        for (const p of g.flow.points) w.vec3(p);
      }
    }
  }
}

function writeOptU32(w: BinWriter, v: number | undefined): void {
  if (v !== undefined) {
    w.u8(1);
    w.u32(v);
  } else {
    w.u8(0);
  }
}

function writeOptF64(w: BinWriter, v: number | undefined): void {
  if (v !== undefined) {
    w.u8(1);
    w.f64(v);
  } else {
    w.u8(0);
  }
}

function writeRemeshParams(w: BinWriter, params: RustFxemRemeshParams): void {
  w.u8(params.operation === 'simplify' ? 0 : params.operation === 'isotropic' ? 1 : 2);
  w.u8(encodeConstraint(params.constraints?.boundary, 1));
  w.u8(encodeConstraint(params.constraints?.sharp, 1));
  w.u8(encodeConstraint(params.constraints?.seam, 1));
  w.u8(encodeConstraint(params.constraints?.material, 1));
  w.u8(encodeConstraint(params.constraints?.label, 0));
  w.u8(params.quadric === 'plane' ? 0 : params.quadric === 'attribute' ? 2 : 1);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  if (params.faces !== undefined) {
    w.u8(1);
    w.u32(params.faces.length);
    w.i32Array(params.faces);
  } else {
    w.u8(0);
  }
  writeOptU32(w, params.targetFaces);
  writeOptF64(w, params.maxError);
  writeOptF64(w, params.clearance);
  writeOptF64(w, params.maxAspect);
  writeOptU32(w, params.maxValence);
  const eyes = params.silhouetteEyes ?? [];
  w.u32(eyes.length);
  for (const e of eyes) w.vec3(e);
  writeOptF64(w, params.silhouetteWeight);
  writeOptF64(w, params.targetEdgeLength);
  if (params.adaptive !== undefined) {
    w.u8(1);
    w.f64(params.adaptive.error);
    w.f64(params.adaptive.minEdge);
  } else {
    w.u8(0);
  }
  writeOptU32(w, params.iterations);
  writeOptF64(w, params.smoothing);
  writeRemeshDirection(w, params.direction);
}

function encodeFxemRemeshPacket(fxemBytes: Uint8Array, params: RustFxemRemeshParams): Uint8Array {
  const w = new BinWriter();
  writeRemeshParams(w, params);
  w.bytesWithU32Len(fxemBytes);
  return w.finish();
}

export function rustFxemRemeshJob(
  fxemBytes: Uint8Array,
  params: RustFxemRemeshParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemRemeshJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const packet = encodeFxemRemeshPacket(fxemBytes, params);
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_remesh_job(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, outputs } = readFxemJobResponse<FxemJobMetadata>(wasm);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      output: outputs[0] as Uint8Array,
      faceProvenance: bytesToInt32Array(outputs[1] as Uint8Array),
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export interface RustFxemSubdivideParams {
  readonly faces?: readonly number[];
  readonly levels: number;
  readonly scheme: 'catmull-clark' | 'simple';
  readonly boundary: 'edge-only' | 'edge-and-corner';
  readonly creaseSharpness?: number;
  readonly tolerance?: number;
  readonly workBudget?: number;
}

export interface RustFxemSubdivideJobResult {
  readonly status: 'ok' | 'partial';
  readonly output: Uint8Array;
  readonly faceProvenance: Int32Array;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

export function rustFxemSubdivideJob(
  fxemBytes: Uint8Array,
  params: RustFxemSubdivideParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemSubdivideJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  w.u32(params.levels);
  w.u8(params.scheme === 'simple' ? 1 : 0);
  w.u8(params.boundary === 'edge-and-corner' ? 1 : 0);
  if (params.creaseSharpness !== undefined) {
    w.u8(1);
    w.f64(params.creaseSharpness);
  } else {
    w.u8(0);
  }
  if (params.tolerance !== undefined) {
    w.u8(1);
    w.f64(params.tolerance);
  } else {
    w.u8(0);
  }
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  if (params.faces !== undefined) {
    w.u8(1);
    w.u32(params.faces.length);
    w.i32Array(params.faces);
  } else {
    w.u8(0);
  }
  w.bytesWithU32Len(fxemBytes);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_subdivide_job(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, outputs } = readFxemJobResponse<FxemJobMetadata>(wasm);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      output: outputs[0] as Uint8Array,
      faceProvenance: bytesToInt32Array(outputs[1] as Uint8Array),
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export interface RustFxemSkinBone {
  readonly root: readonly [number, number, number];
  readonly tips: readonly (readonly [number, number, number])[];
}

export interface RustFxemSkinBindParams {
  readonly bones: readonly RustFxemSkinBone[];
  readonly pins?: readonly number[];
  readonly resolution: number;
  readonly stiffness: number;
  readonly smoothing: number;
  readonly smoothingStrength: number;
  readonly maxInfluences: number;
  readonly prune: number;
  readonly workBudget?: number;
}

export interface RustFxemSkinBindJobResult {
  readonly status: 'ok' | 'partial';
  readonly jointsBytes: Uint8Array;
  readonly weightsBytes: Uint8Array;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

export function rustFxemSkinBindJob(
  fxemBytes: Uint8Array,
  params: RustFxemSkinBindParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemSkinBindJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  w.i32(params.resolution);
  w.f64(params.stiffness);
  w.i32(params.smoothing);
  w.f64(params.smoothingStrength);
  w.i32(params.maxInfluences);
  w.f64(params.prune);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  w.u32(params.bones.length);
  for (const bone of params.bones) {
    w.vec3(bone.root);
    w.u32(bone.tips.length);
    for (const tip of bone.tips) w.vec3(tip);
  }
  const pins = params.pins ?? [];
  w.u32(pins.length);
  w.i32Array(pins);
  w.bytesWithU32Len(fxemBytes);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_skin_bind_job(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, outputs } = readFxemJobResponse<FxemJobMetadata>(wasm);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      jointsBytes: outputs[0] as Uint8Array,
      weightsBytes: outputs[1] as Uint8Array,
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export type RustFxemVoxelOp = 'sdf' | 'mesh' | 'union' | 'offset' | 'fill-holes';

const VOXEL_OP_CODES: Readonly<Record<RustFxemVoxelOp, number>> = {
  sdf: 0,
  mesh: 1,
  union: 2,
  offset: 3,
  'fill-holes': 4,
};

export interface RustFxemVoxelParams {
  readonly operation: RustFxemVoxelOp;
  readonly faces?: readonly number[];
  readonly voxelSize: number;
  readonly band: number;
  readonly sign: 'winding' | 'parity';
  readonly radius?: number;
  readonly distance?: number;
  readonly iso?: number;
  readonly smooth?: number;
  readonly sharp?: boolean;
  readonly workBudget?: number;
}

export interface RustFxemVoxelJobResult {
  readonly status: 'ok' | 'partial';
  readonly output: Uint8Array;
  readonly faceProvenance: Int32Array | undefined;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

function writeVoxelParams(w: BinWriter, params: RustFxemVoxelParams): void {
  w.u8(VOXEL_OP_CODES[params.operation] ?? 255);
  w.u8(params.sign === 'parity' ? 1 : 0);
  w.u8(params.sharp === true ? 1 : 0);
  w.f64(params.voxelSize);
  w.u32(params.band);
  w.f64(params.radius ?? 0);
  w.f64(params.distance ?? 0);
  w.f64(params.iso ?? 0);
  w.u32(params.smooth ?? 0);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  if (params.faces !== undefined) {
    w.u8(1);
    w.u32(params.faces.length);
    w.i32Array(params.faces);
  } else {
    w.u8(0);
  }
}

export function rustFxemVoxelJob(
  input0: Uint8Array,
  params: RustFxemVoxelParams,
  input1?: Uint8Array,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemVoxelJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const w = new BinWriter();
  writeVoxelParams(w, params);
  w.bytesWithU32Len(input0);
  if (input1 !== undefined) {
    w.u8(1);
    w.bytesWithU32Len(input1);
  } else {
    w.u8(0);
  }
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_fxem_voxel_job(base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, outputs } = readFxemJobResponse<FxemJobMetadata>(wasm);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      output: outputs[0] as Uint8Array,
      faceProvenance: outputs.length > 1 ? bytesToInt32Array(outputs[1] as Uint8Array) : undefined,
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

// =========================================================================
// 4. Zero-Roundtrip Handle-Based Compute Jobs
// =========================================================================

export interface RustMeshNameTables {
  readonly labels: readonly string[];
  readonly materials: readonly string[];
  readonly tags: readonly string[];
  readonly roles: readonly string[];
}

export interface RustMeshBooleanJobResult {
  readonly status: 'ok' | 'partial';
  readonly outputs: readonly RustEditMesh[];
  readonly outputNames: readonly RustMeshNameTables[];
  readonly provenance: readonly RustFxemBooleanProvenance[];
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

function parseMeshBooleanPayload(
  wasm: ModelingKernelWasmExports,
  payload: Uint8Array,
): {
  readonly outputs: readonly RustEditMesh[];
  readonly provenance: readonly RustFxemBooleanProvenance[];
} {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let off = 0;
  const outputCount = dv.getUint32(off, true);
  off += 4;
  const outputs: RustEditMesh[] = [];
  for (let i = 0; i < outputCount; i++) {
    const h = dv.getBigUint64(off, true);
    off += 8;
    outputs.push(new RustEditMesh(wasm, h));
  }
  const blobCount = dv.getUint32(off, true);
  off += 4;
  const lens: number[] = [];
  for (let i = 0; i < blobCount; i++) {
    lens.push(dv.getUint32(off, true));
    off += 4;
  }
  const blobs: Uint8Array[] = [];
  for (let i = 0; i < blobCount; i++) {
    const byteLen = lens[i] ?? 0;
    blobs.push(payload.slice(off, off + byteLen));
    off += byteLen;
  }
  const provenance: RustFxemBooleanProvenance[] = [];
  for (let k = 0; k < outputCount; k++) {
    provenance.push({
      operand: blobs[k * 3] as Uint8Array,
      face: bytesToInt32Array(blobs[k * 3 + 1] as Uint8Array),
      triangle: bytesToInt32Array(blobs[k * 3 + 2] as Uint8Array),
    });
  }
  return { outputs, provenance };
}

export function rustMeshBooleanJob(
  target: RustEditMesh,
  operand: RustEditMesh,
  params: {
    readonly operation: RustFxemBooleanOp;
    readonly tolerance: number;
    readonly workBudget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustMeshBooleanJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = target.wasm;
  const w = new BinWriter();
  w.u8(BOOLEAN_OP_CODES[params.operation] ?? 255);
  w.f64(params.tolerance);
  w.f64(params.workBudget ?? Number.POSITIVE_INFINITY);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_mesh_boolean_job(target.rawHandle, operand.rawHandle, base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, payload } = readHandleJsonAndPayload<
    FxemJobMetadata & {
      readonly names: RustMeshNameTables;
      readonly outputNames: readonly RustMeshNameTables[];
    }
  >(wasm);
  const { outputs, provenance } = parseMeshBooleanPayload(wasm, payload);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      outputs,
      outputNames: meta.outputNames,
      provenance,
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export function rustMeshCavityFault(
  mesh: RustEditMesh,
  eps: number,
  workBudget = Number.POSITIVE_INFINITY,
): KernelResult<
  | { readonly ok: true; readonly value: RustFxemCavityFault | undefined }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const w = new BinWriter();
  w.f64(eps);
  w.f64(workBudget);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_mesh_cavity_fault(mesh.rawHandle, base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta } = readJsonAndPayload<{ fault: RustFxemCavityFault | null }>(wasm);
  return ok({ ok: true, value: meta.fault ?? undefined });
}

export interface RustMeshRemeshJobResult {
  readonly status: 'ok' | 'partial';
  readonly output: RustEditMesh;
  readonly names: RustMeshNameTables;
  readonly faceProvenance: Int32Array;
  readonly workSpent: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly locations: readonly RustFxemJobLocation[];
}

export function rustMeshRemeshJob(
  mesh: RustEditMesh,
  params: RustFxemRemeshParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustMeshRemeshJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const w = new BinWriter();
  writeRemeshParams(w, params);
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const rc = wasm.mk_mesh_remesh_job(mesh.rawHandle, base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { handle, meta, payload } = readHandleJsonAndPayload<
    FxemJobMetadata & { readonly names: RustMeshNameTables }
  >(wasm);
  return ok({
    ok: true,
    value: {
      status: meta.status,
      output: new RustEditMesh(wasm, handle),
      names: meta.names,
      faceProvenance: bytesToInt32Array(payload),
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

export type RustMeshVoxelJobResult =
  | {
      readonly kind: 'sdf';
      readonly status: 'ok' | 'partial';
      readonly sdfBytes: Uint8Array;
      readonly workSpent: number;
      readonly metrics: Readonly<Record<string, number>>;
      readonly locations: readonly RustFxemJobLocation[];
    }
  | {
      readonly kind: 'mesh';
      readonly status: 'ok' | 'partial';
      readonly output: RustEditMesh;
      readonly names: RustMeshNameTables;
      readonly faceProvenance: Int32Array;
      readonly workSpent: number;
      readonly metrics: Readonly<Record<string, number>>;
      readonly locations: readonly RustFxemJobLocation[];
    };

export function rustMeshVoxelJob(
  mesh: RustEditMesh | undefined,
  params: RustFxemVoxelParams,
  sdfBytes?: Uint8Array,
): KernelResult<
  | { readonly ok: true; readonly value: RustMeshVoxelJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  let wasm: ModelingKernelWasmExports;
  if (mesh !== undefined) {
    wasm = mesh.wasm;
  } else {
    const wRes = requireWasm();
    if (!wRes.ok) return wRes;
    wasm = wRes.value;
  }
  const w = new BinWriter();
  writeVoxelParams(w, params);
  if (params.operation === 'mesh') {
    w.bytesWithU32Len(sdfBytes ?? new Uint8Array(0));
  }
  const packet = w.finish();
  const base = allocScratch(wasm, align8(Math.max(8, packet.byteLength)));
  writeBytes(wasm, base, packet);
  const handle = mesh !== undefined ? mesh.rawHandle : 0n;
  const rc = wasm.mk_mesh_voxel_job(handle, base, packet.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  if (params.operation === 'sdf') {
    const { meta, payload } = readJsonAndPayload<FxemJobMetadata>(wasm);
    return ok({
      ok: true,
      value: {
        kind: 'sdf',
        status: meta.status,
        sdfBytes: payload,
        workSpent: meta.workSpent,
        metrics: meta.metrics,
        locations: meta.locations,
      },
    });
  }
  const {
    handle: outHandle,
    meta,
    payload,
  } = readHandleJsonAndPayload<FxemJobMetadata & { readonly names: RustMeshNameTables }>(wasm);
  return ok({
    ok: true,
    value: {
      kind: 'mesh',
      status: meta.status,
      output: new RustEditMesh(wasm, outHandle),
      names: meta.names,
      faceProvenance: bytesToInt32Array(payload),
      workSpent: meta.workSpent,
      metrics: meta.metrics,
      locations: meta.locations,
    },
  });
}

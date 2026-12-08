import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import type { RustFullOpError } from './ops-ext-jobs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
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
        'call initModelingKernelWasm() before using UV/sparse compute jobs',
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
const textEncoder = new TextEncoder();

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

function writeBytes(wasm: ModelingKernelWasmExports, ptr: number, data: Uint8Array): void {
  if (data.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  }
}

export interface RustSolveSparseResult {
  readonly rows: number;
  readonly cols: number;
  readonly nnz: number;
  readonly iterations: number;
  readonly residual: number;
  readonly workSpent: number;
  readonly solution: Float64Array;
}

export function rustSolveSparseFull(
  csrBytes: Uint8Array,
  rhsBytes: Uint8Array,
  options: {
    readonly method: 'cg' | 'pcg-jacobi' | 'cgls';
    readonly tolerance?: number;
    readonly maxIterations?: number;
    readonly precondition?: 'jacobi' | 'none';
    readonly initialBytes?: Uint8Array;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustSolveSparseResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const init = options.initialBytes ?? new Uint8Array(0);
  const cLen = align8(Math.max(8, csrBytes.byteLength));
  const rLen = align8(Math.max(8, rhsBytes.byteLength));
  const iLen = align8(Math.max(8, init.byteLength));
  const base = align8(wasm.mk_scratch_ensure(cLen + rLen + iLen + 16));
  const cPtr = base;
  const rPtr = cPtr + cLen;
  const iPtr = rPtr + rLen;
  writeBytes(wasm, cPtr, csrBytes);
  writeBytes(wasm, rPtr, rhsBytes);
  writeBytes(wasm, iPtr, init);
  const mCode = options.method === 'cg' ? 0 : options.method === 'pcg-jacobi' ? 1 : 2;
  const st = wasm.mk_solve_sparse_full(
    cPtr,
    csrBytes.byteLength,
    rPtr,
    rhsBytes.byteLength,
    iPtr,
    init.byteLength,
    mCode,
    options.tolerance !== undefined ? 1 : 0,
    options.tolerance ?? 1e-10,
    options.maxIterations !== undefined ? 1 : 0,
    options.maxIterations ?? 0,
    options.precondition === 'none' ? 0 : 1,
    options.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  const { meta, payload } = readJsonAndPayload<{
    rows: number;
    cols: number;
    nnz: number;
    iterations: number;
    residual: number;
    workSpent: number;
  }>(wasm);
  const solution = new Float64Array(payload.buffer, payload.byteOffset, payload.byteLength >> 3);
  return ok({ ok: true, value: { ...meta, solution } });
}

export function rustLeastSquaresCholesky(
  csrBytes: Uint8Array,
  rhsBytes: Uint8Array,
  budget = Number.POSITIVE_INFINITY,
): KernelResult<
  | {
      readonly ok: true;
      readonly value:
        | {
            readonly x: Float64Array;
            readonly iterations: number;
            readonly residual: number;
            readonly workSpent: number;
          }
        | { readonly fallback: true; readonly workSpent: number };
    }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const cLen = align8(Math.max(8, csrBytes.byteLength));
  const rLen = align8(Math.max(8, rhsBytes.byteLength));
  const base = align8(wasm.mk_scratch_ensure(cLen + rLen + 16));
  writeBytes(wasm, base, csrBytes);
  writeBytes(wasm, base + cLen, rhsBytes);
  const st = wasm.mk_least_squares_cholesky(
    base,
    csrBytes.byteLength,
    base + cLen,
    rhsBytes.byteLength,
    budget,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  if (st === 2) {
    const meta = readLastBlobJson<{ workSpent: number }>(wasm);
    return ok({ ok: true, value: { fallback: true, workSpent: meta.workSpent } });
  }
  const { meta, payload } = readJsonAndPayload<{
    iterations: number;
    residual: number;
    workSpent: number;
  }>(wasm);
  const x = new Float64Array(payload.buffer, payload.byteOffset, payload.byteLength >> 3);
  return ok({ ok: true, value: { x, ...meta } });
}

export function rustUvSlimFull(
  points: readonly (readonly [number, number, number])[],
  triangles: readonly number[],
  start: Float64Array,
  options: {
    readonly disk?: readonly number[];
    readonly fixed?: Uint8Array;
    readonly iterations?: number;
    readonly budget?: number;
  } = {},
): KernelResult<
  | {
      readonly ok: true;
      readonly value:
        | {
            readonly uv: Float64Array;
            readonly iterations: number;
            readonly energy: number;
            readonly tutte: boolean;
            readonly workSpent: number;
          }
        | { readonly unavailable: true; readonly workSpent: number };
    }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const pBytes = align8(Math.max(8, points.length * 3 * 8));
  const tBytes = align8(Math.max(8, triangles.length * 4));
  const disk = options.disk ?? [];
  const dBytes = align8(Math.max(8, disk.length * 4));
  const sBytes = align8(Math.max(8, start.byteLength));
  const fixed = options.fixed ?? new Uint8Array(0);
  const fBytes = align8(Math.max(8, fixed.byteLength));
  const base = align8(wasm.mk_scratch_ensure(pBytes + tBytes + dBytes + sBytes + fBytes + 16));
  const pPtr = base;
  const tPtr = pPtr + pBytes;
  const dPtr = tPtr + tBytes;
  const sPtr = dPtr + dBytes;
  const fPtr = sPtr + sBytes;
  const pView = new Float64Array(wasm.memory.buffer, pPtr, points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number, number];
    pView[i * 3] = p[0];
    pView[i * 3 + 1] = p[1];
    pView[i * 3 + 2] = p[2];
  }
  if (triangles.length > 0) {
    new Uint32Array(wasm.memory.buffer, tPtr, triangles.length).set(triangles);
  }
  if (disk.length > 0) {
    new Uint32Array(wasm.memory.buffer, dPtr, disk.length).set(disk);
  }
  new Float64Array(wasm.memory.buffer, sPtr, start.length).set(start);
  writeBytes(wasm, fPtr, fixed);
  const st = wasm.mk_uv_slim_full(
    pPtr,
    points.length,
    tPtr,
    triangles.length,
    dPtr,
    disk.length,
    options.disk !== undefined ? 1 : 0,
    sPtr,
    fPtr,
    fixed.byteLength,
    options.iterations !== undefined ? 1 : 0,
    options.iterations ?? 0,
    options.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  if (st === 2) {
    const meta = readLastBlobJson<{ workSpent: number }>(wasm);
    return ok({ ok: true, value: { unavailable: true, workSpent: meta.workSpent } });
  }
  const { meta, payload } = readJsonAndPayload<{
    iterations: number;
    energy: number;
    tutte: boolean;
    workSpent: number;
  }>(wasm);
  const uv = new Float64Array(payload.buffer, payload.byteOffset, payload.byteLength >> 3);
  return ok({ ok: true, value: { uv, ...meta } });
}

export function rustUvSlimEnergy(
  points: readonly (readonly [number, number, number])[],
  triangles: readonly number[],
  uv: Float64Array,
): KernelResult<number> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const pBytes = align8(Math.max(8, points.length * 3 * 8));
  const tBytes = align8(Math.max(8, triangles.length * 4));
  const uBytes = align8(Math.max(8, uv.byteLength));
  const base = align8(wasm.mk_scratch_ensure(pBytes + tBytes + uBytes + 16));
  const pPtr = base;
  const tPtr = pPtr + pBytes;
  const uPtr = tPtr + tBytes;
  const pView = new Float64Array(wasm.memory.buffer, pPtr, points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number, number];
    pView[i * 3] = p[0];
    pView[i * 3 + 1] = p[1];
    pView[i * 3 + 2] = p[2];
  }
  if (triangles.length > 0) {
    new Uint32Array(wasm.memory.buffer, tPtr, triangles.length).set(triangles);
  }
  if (uv.length > 0) {
    new Float64Array(wasm.memory.buffer, uPtr, uv.length).set(uv);
  }
  return ok(wasm.mk_uv_slim_energy(pPtr, points.length, tPtr, triangles.length, uPtr));
}

export function rustUvOverlapPairs(
  triangles: readonly number[],
  uv: Float64Array,
): KernelResult<number> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const tBytes = align8(Math.max(8, triangles.length * 4));
  const uBytes = align8(Math.max(8, uv.byteLength));
  const base = align8(wasm.mk_scratch_ensure(tBytes + uBytes + 16));
  if (triangles.length > 0) {
    new Uint32Array(wasm.memory.buffer, base, triangles.length).set(triangles);
  }
  if (uv.length > 0) {
    new Float64Array(wasm.memory.buffer, base + tBytes, uv.length).set(uv);
  }
  return ok(wasm.mk_uv_overlap_pairs(base, triangles.length, base + tBytes, uv.length));
}

export interface RustUvMeasureResult {
  readonly faceIsland: Int32Array;
  readonly faceStretch: Float32Array;
  readonly faceDensity: Float32Array;
  readonly islands: readonly {
    readonly faces: number;
    readonly area3d: number;
    readonly areaUv: number;
    readonly stretchL2: number;
    readonly stretchLinf: number;
    readonly areaDistortion: number;
    readonly flipped: number;
    readonly zeroArea: number;
  }[];
  readonly stretchL2: number;
  readonly stretchLinf: number;
  readonly areaDistortion: number;
  readonly texelDensityDispersion: number;
  readonly flipped: number;
  readonly zeroArea: number;
}

function readUvMeasureResult(wasm: ModelingKernelWasmExports): RustUvMeasureResult {
  const { meta, payload } = readJsonAndPayload<{
    faceHighWater: number;
    islands: RustUvMeasureResult['islands'];
    stretchL2: number;
    stretchLinf: number;
    areaDistortion: number;
    texelDensityDispersion: number;
    flipped: number;
    zeroArea: number;
  }>(wasm);
  const fh = meta.faceHighWater;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const faceIsland = new Int32Array(fh);
  const faceStretch = new Float32Array(fh);
  const faceDensity = new Float32Array(fh);
  let off = 0;
  for (let i = 0; i < fh; i++, off += 4) faceIsland[i] = dv.getInt32(off, true);
  for (let i = 0; i < fh; i++, off += 4) faceStretch[i] = dv.getFloat32(off, true);
  for (let i = 0; i < fh; i++, off += 4) faceDensity[i] = dv.getFloat32(off, true);
  return {
    faceIsland,
    faceStretch,
    faceDensity,
    islands: meta.islands,
    stretchL2: meta.stretchL2,
    stretchLinf: meta.stretchLinf,
    areaDistortion: meta.areaDistortion,
    texelDensityDispersion: meta.texelDensityDispersion,
    flipped: meta.flipped,
    zeroArea: meta.zeroArea,
  };
}

export function rustUvMeasureFull(
  fxemBytes: Uint8Array,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvMeasureResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, fxemBytes.byteLength) + 16));
  writeBytes(wasm, base, fxemBytes);
  const st = wasm.mk_uv_measure_full(base, fxemBytes.byteLength, channelId);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvMeasureResult(wasm) });
}

export function rustUvMeasureMesh(
  mesh: RustEditMesh,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvMeasureResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const st = wasm.mk_uv_measure_mesh(mesh.rawHandle, channelId);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvMeasureResult(wasm) });
}

export function rustUvSelfOverlapsFull(
  fxemBytes: Uint8Array,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: readonly number[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, fxemBytes.byteLength) + 16));
  writeBytes(wasm, base, fxemBytes);
  const st = wasm.mk_uv_self_overlaps_full(base, fxemBytes.byteLength, channelId);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readLastBlobJson<number[]>(wasm) });
}

export function rustUvSelfOverlapsMesh(
  mesh: RustEditMesh,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: readonly number[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const st = wasm.mk_uv_self_overlaps_mesh(mesh.rawHandle, channelId);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readLastBlobJson<number[]>(wasm) });
}

export interface RustUvUnwrapJobResult {
  readonly cornerUvs: Uint8Array;
  readonly faceIsland: Int32Array;
  readonly islands: readonly Record<string, unknown>[];
  readonly metrics: Record<string, number>;
  readonly workSpent: number;
}

function readUvUnwrapResult(wasm: ModelingKernelWasmExports): RustUvUnwrapJobResult {
  const { meta, payload } = readJsonAndPayload<{
    faceIsland: number[];
    islands: Record<string, unknown>[];
    metrics: Record<string, number>;
    workSpent: number;
  }>(wasm);
  return {
    cornerUvs: payload,
    faceIsland: Int32Array.from(meta.faceIsland),
    islands: meta.islands,
    metrics: meta.metrics,
    workSpent: meta.workSpent,
  };
}

export function rustUvUnwrapJob(
  fxemBytes: Uint8Array,
  params: {
    readonly method: 'lscm' | 'expmap' | 'rectify';
    readonly pins: 'boundary' | 'extent';
    readonly tolerance: number;
    readonly maxIterations?: number;
    readonly start?: 'expmap';
    readonly refine?: 'slim';
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvUnwrapJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, fxemBytes.byteLength) + 16));
  writeBytes(wasm, base, fxemBytes);
  const mCode = params.method === 'expmap' ? 1 : params.method === 'rectify' ? 2 : 0;
  const pCode = params.pins === 'extent' ? 1 : 0;
  const st = wasm.mk_uv_unwrap_job(
    base,
    fxemBytes.byteLength,
    mCode,
    pCode,
    params.tolerance,
    params.maxIterations !== undefined ? 1 : 0,
    params.maxIterations ?? 0,
    params.start === 'expmap' ? 1 : 0,
    params.refine === 'slim' ? 1 : 0,
    params.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvUnwrapResult(wasm) });
}

export interface RustUvChartJobResult {
  readonly cuts: Uint8Array;
  readonly faceChart: Int32Array;
  readonly charts: readonly {
    readonly faces: number;
    readonly area3d: number;
    readonly meanDistortion: number;
  }[];
  readonly metrics: Record<string, number>;
  readonly workSpent: number;
}

function readUvChartResult(wasm: ModelingKernelWasmExports): RustUvChartJobResult {
  const { meta, payload } = readJsonAndPayload<{
    faceChart: number[];
    charts: { faces: number; area3d: number; meanDistortion: number }[];
    metrics: Record<string, number>;
    workSpent: number;
  }>(wasm);
  return {
    cuts: payload,
    faceChart: Int32Array.from(meta.faceChart),
    charts: meta.charts,
    metrics: meta.metrics,
    workSpent: meta.workSpent,
  };
}

export function rustUvChartJob(
  fxemBytes: Uint8Array,
  params: {
    readonly maxCharts: number;
    readonly maxDistortion: number;
    readonly maxNormalDeviation: number;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvChartJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, fxemBytes.byteLength) + 16));
  writeBytes(wasm, base, fxemBytes);
  const st = wasm.mk_uv_chart_job(
    base,
    fxemBytes.byteLength,
    params.maxCharts,
    params.maxDistortion,
    params.maxNormalDeviation,
    params.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvChartResult(wasm) });
}

export interface RustUvStraightenJobResult {
  readonly cornerUvs: Uint8Array;
  readonly faceIsland: Int32Array;
  readonly islands: readonly {
    readonly faces: number;
    readonly chains: number;
    readonly straightened: number;
    readonly status: string;
    readonly angleBefore: number;
    readonly maxAngleError: number;
    readonly stretchBefore: number;
    readonly stretchAfter: number;
  }[];
  readonly metrics: Record<string, number>;
  readonly workSpent: number;
}

function readUvStraightenResult(wasm: ModelingKernelWasmExports): RustUvStraightenJobResult {
  const { meta, payload } = readJsonAndPayload<{
    faceIsland: number[];
    islands: {
      faces: number;
      chains: number;
      straightened: number;
      status: string;
      angleBefore: number;
      maxAngleError: number;
      stretchBefore: number;
      stretchAfter: number;
    }[];
    metrics: Record<string, number>;
    workSpent: number;
  }>(wasm);
  return {
    cornerUvs: payload,
    faceIsland: Int32Array.from(meta.faceIsland),
    islands: meta.islands,
    metrics: meta.metrics,
    workSpent: meta.workSpent,
  };
}

export function rustUvStraightenJob(
  fxemBytes: Uint8Array,
  params: {
    readonly maxAngle: number;
    readonly maxStretch: number;
    readonly selected?: boolean;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvStraightenJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, fxemBytes.byteLength) + 16));
  writeBytes(wasm, base, fxemBytes);
  const st = wasm.mk_uv_straighten_job(
    base,
    fxemBytes.byteLength,
    params.maxAngle,
    params.maxStretch,
    params.selected === true ? 1 : 0,
    params.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvStraightenResult(wasm) });
}

class BinWriter {
  private buf: number[] = [];
  u8(v: number): void {
    this.buf.push(v & 0xff);
  }
  u32(v: number): void {
    const tmp = new Uint8Array(4);
    new DataView(tmp.buffer).setUint32(0, v >>> 0, true);
    for (const b of tmp) this.buf.push(b);
  }
  i32(v: number): void {
    const tmp = new Uint8Array(4);
    new DataView(tmp.buffer).setInt32(0, v | 0, true);
    for (const b of tmp) this.buf.push(b);
  }
  f64(v: number): void {
    const tmp = new Uint8Array(8);
    new DataView(tmp.buffer).setFloat64(0, v, true);
    for (const b of tmp) this.buf.push(b);
  }
  str(s: string): void {
    const bytes = textEncoder.encode(s);
    this.u32(bytes.byteLength);
    for (const b of bytes) this.buf.push(b);
  }
  finish(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

export interface RustPackJobParamsInput {
  readonly resolution: number;
  readonly padding: number;
  readonly rotate: boolean;
  readonly normalize: boolean;
  readonly method?: 'skyline' | 'raster';
  readonly rotateStep?: number;
  readonly stack?: boolean | 'mirrored';
  readonly mirrorTolerance?: number;
  readonly orient?: 'minimal' | 'straight' | 'worldUp';
  readonly snap?: boolean;
  readonly groups?: readonly string[];
  readonly fill?: 'proportional' | 'tight';
  readonly tiles?: {
    readonly across: number;
    readonly down?: number;
    readonly by: 'group' | 'zone' | 'fit';
    readonly zones?: readonly (readonly [string, readonly [number, number]])[];
  };
  readonly priority?: readonly (readonly [string, number])[];
  readonly density?: {
    readonly target?: number;
    readonly tolerance: number;
    readonly parts?: readonly (readonly [string, number])[];
  };
  readonly budget?: number;
}

function writePackTiles(w: BinWriter, tiles: RustPackJobParamsInput['tiles']): void {
  if (tiles === undefined) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.u32(tiles.across);
  w.u8(tiles.down !== undefined ? 1 : 0);
  w.u32(tiles.down ?? 1);
  w.u8(tiles.by === 'zone' ? 1 : tiles.by === 'fit' ? 2 : 0);
  if (tiles.zones === undefined) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.u32(tiles.zones.length);
  for (const [tag, cell] of tiles.zones) {
    w.str(tag);
    w.i32(cell[0]);
    w.i32(cell[1]);
  }
}

function writePackDensity(w: BinWriter, density: RustPackJobParamsInput['density']): void {
  if (density === undefined) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.u8(density.target !== undefined ? 1 : 0);
  w.f64(density.target ?? 0);
  w.f64(density.tolerance);
  if (density.parts === undefined) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.u32(density.parts.length);
  for (const [tag, mult] of density.parts) {
    w.str(tag);
    w.f64(mult);
  }
}

function encodePackParams(params: RustPackJobParamsInput): Uint8Array {
  const w = new BinWriter();
  w.u32(params.resolution);
  w.u32(params.padding);
  w.u8(params.rotate ? 1 : 0);
  w.u8(params.normalize ? 1 : 0);
  w.u8(params.method === 'raster' ? 1 : 0);
  w.u32(params.rotateStep ?? 90);
  w.u8(params.stack === 'mirrored' ? 2 : params.stack === true ? 1 : 0);
  w.u8(params.mirrorTolerance !== undefined ? 1 : 0);
  w.f64(params.mirrorTolerance ?? 1e-5);
  w.u8(params.orient === 'minimal' ? 0 : params.orient === 'worldUp' ? 2 : 1);
  w.u8(params.snap === true ? 1 : 0);
  w.u8(params.fill === 'tight' ? 2 : params.fill === 'proportional' ? 1 : 0);
  if (params.groups !== undefined) {
    w.u8(1);
    w.u32(params.groups.length);
    for (const g of params.groups) w.str(g);
  } else {
    w.u8(0);
  }
  writePackTiles(w, params.tiles);
  if (params.priority !== undefined) {
    w.u8(1);
    w.u32(params.priority.length);
    for (const [tag, val] of params.priority) {
      w.str(tag);
      w.f64(val);
    }
  } else {
    w.u8(0);
  }
  writePackDensity(w, params.density);
  return w.finish();
}

export interface RustUvPackJobResult {
  readonly outputs: readonly Uint8Array[];
  readonly faceIsland: Int32Array;
  readonly placements: readonly {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly turned: boolean;
    readonly angle?: number;
    readonly leader?: number;
    readonly mirrored?: boolean;
    readonly tile?: number;
  }[];
  readonly metrics: Record<string, number>;
  readonly workSpent: number;
}

function readUvPackResult(wasm: ModelingKernelWasmExports): RustUvPackJobResult {
  const { meta, payload } = readJsonAndPayload<{
    faceIsland: number[];
    placements: {
      x: number;
      y: number;
      width: number;
      height: number;
      turned: boolean;
      angle?: number;
      leader?: number;
      mirrored?: boolean;
      tile?: number;
    }[];
    metrics: Record<string, number>;
    outputCount: number;
    workSpent: number;
  }>(wasm);
  const outputs: Uint8Array[] = [];
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let pOff = 0;
  for (let i = 0; i < meta.outputCount; i++) {
    const len = dv.getUint32(pOff, true);
    pOff += 4;
    outputs.push(payload.slice(pOff, pOff + len));
    pOff += len;
  }
  return {
    outputs,
    faceIsland: Int32Array.from(meta.faceIsland),
    placements: meta.placements,
    metrics: meta.metrics,
    workSpent: meta.workSpent,
  };
}

export function rustUvPackJob(
  inputs: readonly Uint8Array[],
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;

  const paramsBytes = encodePackParams(params);

  const totalInputBytes = inputs.reduce((sum, b) => sum + b.byteLength, 0);
  const cLen = align8(Math.max(8, totalInputBytes));
  const lLen = align8(Math.max(8, inputs.length * 4));
  const pLen = align8(Math.max(8, paramsBytes.byteLength));
  const base = align8(wasm.mk_scratch_ensure(cLen + lLen + pLen + 16));
  const cPtr = base;
  const lPtr = cPtr + cLen;
  const pPtr = lPtr + lLen;
  let off = 0;
  const lensView = new Uint32Array(wasm.memory.buffer, lPtr, inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const b = inputs[i] as Uint8Array;
    writeBytes(wasm, cPtr + off, b);
    lensView[i] = b.byteLength;
    off += b.byteLength;
  }
  writeBytes(wasm, pPtr, paramsBytes);

  const st = wasm.mk_uv_pack_job(
    cPtr,
    totalInputBytes,
    lPtr,
    inputs.length,
    pPtr,
    paramsBytes.byteLength,
    params.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  return ok({ ok: true, value: readUvPackResult(wasm) });
}

export function rustUvUnwrapMesh(
  mesh: RustEditMesh,
  params: {
    readonly method: 'lscm' | 'expmap' | 'rectify';
    readonly pins: 'boundary' | 'extent';
    readonly tolerance: number;
    readonly maxIterations?: number;
    readonly start?: 'expmap';
    readonly refine?: 'slim';
    readonly channelId?: number;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvUnwrapJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const w = new BinWriter();
  w.u8(params.method === 'expmap' ? 1 : params.method === 'rectify' ? 2 : 0);
  w.u8(params.pins === 'extent' ? 1 : 0);
  w.u8(params.maxIterations !== undefined ? 1 : 0);
  w.u8(params.start === 'expmap' ? 1 : 0);
  w.u8(params.refine === 'slim' ? 1 : 0);
  w.u8((params.channelId ?? 0) & 0xff);
  w.f64(params.tolerance);
  w.u32(params.maxIterations ?? 0);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  const packet = w.finish();
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, packet.byteLength) + 16));
  writeBytes(wasm, base, packet);
  const st = wasm.mk_uv_unwrap_mesh(mesh.rawHandle, base, packet.byteLength);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: readUvUnwrapResult(wasm) });
}

export function rustUvChartMesh(
  mesh: RustEditMesh,
  params: {
    readonly maxCharts: number;
    readonly maxDistortion: number;
    readonly maxNormalDeviation: number;
    readonly applySeams?: boolean;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvChartJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const w = new BinWriter();
  w.u32(params.maxCharts);
  w.f64(params.maxDistortion);
  w.f64(params.maxNormalDeviation);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.u8(params.applySeams === true ? 1 : 0);
  const packet = w.finish();
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, packet.byteLength) + 16));
  writeBytes(wasm, base, packet);
  const st = wasm.mk_uv_chart_mesh(mesh.rawHandle, base, packet.byteLength);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  if (params.applySeams === true) {
    mesh.syncAfterExternalWrite();
  }
  return ok({ ok: true, value: readUvChartResult(wasm) });
}

export function rustUvStraightenMesh(
  mesh: RustEditMesh,
  params: {
    readonly maxAngle: number;
    readonly maxStretch: number;
    readonly selected?: boolean;
    readonly budget?: number;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustUvStraightenJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const w = new BinWriter();
  w.f64(params.maxAngle);
  w.f64(params.maxStretch);
  w.u8(params.selected === true ? 1 : 0);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  const packet = w.finish();
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, packet.byteLength) + 16));
  writeBytes(wasm, base, packet);
  const st = wasm.mk_uv_straighten_mesh(mesh.rawHandle, base, packet.byteLength);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: readUvStraightenResult(wasm) });
}

export function rustUvPackMesh(
  mesh: RustEditMesh,
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const paramsBytes = encodePackParams(params);
  const packet = new Uint8Array(8 + paramsBytes.byteLength);
  new DataView(packet.buffer).setFloat64(0, params.budget ?? Number.POSITIVE_INFINITY, true);
  packet.set(paramsBytes, 8);
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, packet.byteLength) + 16));
  writeBytes(wasm, base, packet);
  const st = wasm.mk_uv_pack_mesh(mesh.rawHandle, base, packet.byteLength);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: readUvPackResult(wasm) });
}

export function rustUvPackMeshes(
  meshes: readonly RustEditMesh[],
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  let wasm: ModelingKernelWasmExports;
  if (meshes.length > 0) {
    wasm = (meshes[0] as RustEditMesh).wasm;
  } else {
    const wRes = requireWasm();
    if (!wRes.ok) return wRes;
    wasm = wRes.value;
  }
  const paramsBytes = encodePackParams(params);
  const hLen = align8(Math.max(8, meshes.length * 8));
  const pLen = align8(Math.max(8, paramsBytes.byteLength));
  const base = align8(wasm.mk_scratch_ensure(hLen + pLen + 16));
  const hPtr = base;
  const pPtr = hPtr + hLen;
  const hView = new DataView(wasm.memory.buffer, hPtr, meshes.length * 8);
  for (let i = 0; i < meshes.length; i++) {
    hView.setBigUint64(i * 8, (meshes[i] as RustEditMesh).rawHandle, true);
  }
  writeBytes(wasm, pPtr, paramsBytes);
  const st = wasm.mk_uv_pack_meshes(
    hPtr,
    meshes.length,
    pPtr,
    paramsBytes.byteLength,
    params.budget ?? Number.POSITIVE_INFINITY,
  );
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  for (const m of meshes) m.syncAfterExternalWrite();
  return ok({ ok: true, value: readUvPackResult(wasm) });
}

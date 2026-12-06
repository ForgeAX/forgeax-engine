import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import {
  align8,
  BinWriter,
  readJsonAndPayload,
  readLastBlobJson,
  requireWasm,
  writeBytes,
} from './ffi-codec';
import type { RustFullOpError } from './ops-ext-jobs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);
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
  readonly channelId?: number;
  readonly writeOnlyIndex?: number;
  readonly faces?: readonly number[];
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

export interface RustUvPackMirrorStats {
  readonly pairs: number;
  readonly partner: readonly (readonly [number, number])[];
  readonly unpaired: readonly number[];
  readonly asymmetric: readonly number[];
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
  readonly mirror?: RustUvPackMirrorStats;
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
    mirror?: RustUvPackMirrorStats;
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
    ...(meta.mirror === undefined ? {} : { mirror: meta.mirror }),
  };
}

export function rustUvPackJob(
  inputs: readonly Uint8Array[],
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = requireWasm('UV/sparse compute jobs');
  if (wasm instanceof KernelError) return err(wasm);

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

function writeOptFaces(w: BinWriter, faces: readonly number[] | undefined): void {
  if (faces === undefined) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.u32(faces.length);
  w.i32Array(faces);
}

function encodePackMeshParams(params: RustPackJobParamsInput): Uint8Array {
  const core = encodePackParams(params);
  if (
    params.channelId === undefined &&
    params.writeOnlyIndex === undefined &&
    params.faces === undefined
  ) {
    return core;
  }
  const w = new BinWriter(core.byteLength + 16 + (params.faces?.length ?? 0) * 4);
  w.bytes(core);
  w.u8((params.channelId ?? 0) & 0xff);
  w.i32(params.writeOnlyIndex ?? -1);
  writeOptFaces(w, params.faces);
  return w.finish();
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
    readonly faces?: readonly number[];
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
  if (params.faces !== undefined) {
    writeOptFaces(w, params.faces);
  }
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
    readonly channelId?: number;
    readonly faces?: readonly number[];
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
  if (params.channelId !== undefined || params.faces !== undefined) {
    w.u8((params.channelId ?? 0) & 0xff);
    writeOptFaces(w, params.faces);
  }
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
    readonly channelId?: number;
    readonly faces?: readonly number[];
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
  if (params.channelId !== undefined || params.faces !== undefined) {
    w.u8((params.channelId ?? 0) & 0xff);
    writeOptFaces(w, params.faces);
  }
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
  const paramsBytes = encodePackMeshParams(params);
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
    const wRes = requireWasm('UV/sparse compute jobs');
    if (wRes instanceof KernelError) return err(wRes);
    wasm = wRes;
  }
  const paramsBytes = encodePackMeshParams(params);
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
  const writeIdx = params.writeOnlyIndex;
  if (writeIdx !== undefined && writeIdx >= 0) {
    meshes[writeIdx]?.syncAfterExternalWrite();
  } else {
    for (const m of meshes) m.syncAfterExternalWrite();
  }
  return ok({ ok: true, value: readUvPackResult(wasm) });
}

export type RustUvPlanRespectSharp =
  | boolean
  | { readonly mode: 'flat' | 'smooth' | 'weighted' | 'surface' | 'transfer' }
  | { readonly mode: 'autoSmooth'; readonly angle: number };

export interface RustUvPlanParams {
  readonly faces?: readonly number[];
  readonly mirror?: 'unique' | 'mirrored';
  readonly hardAngle?: number;
  readonly smallGroup?: number;
  readonly maxStretch?: number;
  readonly maxRounds?: number;
  readonly slitRounds?: number;
  readonly materialBorders?: boolean;
  readonly tagBorders?: boolean;
  readonly respectSharp?: RustUvPlanRespectSharp;
  readonly refine?: 'slim';
  readonly minWidth?: number;
  readonly minArea?: number;
  readonly maxLength?: number;
  readonly manual?: boolean;
  readonly mergeMarked?: boolean;
  readonly force?: readonly number[];
  readonly forbid?: readonly number[];
  readonly avoid?: readonly number[];
  readonly avoidCost?: number;
  readonly tolerance?: number;
  readonly budget?: number;
}

export interface RustUvPlanResult {
  readonly planned: number;
  readonly seams: number;
  readonly semantic: number;
  readonly merged: number;
  readonly pruned: number;
  readonly cuts: number;
  readonly islands: number;
  readonly unresolved: number;
  readonly stuck: boolean;
  readonly stretchLinf: number;
  readonly thin: number;
  readonly sources: {
    readonly part: number;
    readonly patch: number;
    readonly feature: number;
    readonly curvature: number;
  };
  readonly mirror?: {
    readonly pairs: number;
    readonly unpaired: readonly number[];
    readonly asymmetric: readonly number[];
  };
}

function encodeRespectSharp(w: BinWriter, rs: RustUvPlanRespectSharp | undefined): void {
  if (rs === undefined || rs === false) {
    w.u8(0);
    w.f64(0);
    return;
  }
  if (rs === true) {
    w.u8(1);
    w.f64(0);
    return;
  }
  if (rs.mode === 'flat') {
    w.u8(2);
    w.f64(0);
  } else if (rs.mode === 'autoSmooth') {
    w.u8(4);
    w.f64(rs.angle);
  } else {
    w.u8(3);
    w.f64(0);
  }
}

function writeEdgeList(w: BinWriter, ids: readonly number[] | undefined): void {
  if (ids === undefined || ids.length === 0) {
    w.u32(0);
    return;
  }
  w.u32(ids.length);
  w.i32Array(ids);
}

function encodePlanLimits(w: BinWriter, params: RustUvPlanParams): void {
  w.u8(params.minWidth !== undefined ? 1 : 0);
  w.f64(params.minWidth ?? 0);
  w.u8(params.minArea !== undefined ? 1 : 0);
  w.f64(params.minArea ?? 0);
  w.u8(params.maxLength !== undefined ? 1 : 0);
  w.f64(params.maxLength ?? Number.POSITIVE_INFINITY);
  w.u8(params.manual === true ? 1 : 0);
  w.u8(params.mergeMarked === true ? 1 : 0);
  w.f64(params.avoidCost ?? 8);
  w.f64(params.tolerance ?? 1e-5);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
}

function encodePlanParams(params: RustUvPlanParams): Uint8Array {
  const w = new BinWriter();
  w.u8(params.mirror === 'mirrored' ? 1 : 0);
  w.f64(params.hardAngle ?? 75);
  w.f64(params.smallGroup ?? 8);
  w.f64(params.maxStretch ?? 1.6);
  w.f64(params.maxRounds ?? 30);
  w.f64(params.slitRounds ?? 2);
  w.u8(params.materialBorders === false ? 0 : 1);
  w.u8(params.tagBorders === false ? 0 : 1);
  encodeRespectSharp(w, params.respectSharp);
  w.u8(params.refine === 'slim' ? 1 : 0);
  encodePlanLimits(w, params);
  writeOptFaces(w, params.faces);
  writeEdgeList(w, params.force);
  writeEdgeList(w, params.forbid);
  writeEdgeList(w, params.avoid);
  return w.finish();
}

export function rustUvPlanMesh(
  mesh: RustEditMesh,
  params: RustUvPlanParams = {},
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPlanResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const packet = encodePlanParams(params);
  const base = align8(wasm.mk_scratch_ensure(Math.max(8, packet.byteLength) + 16));
  writeBytes(wasm, base, packet);
  const st = wasm.mk_uv_plan_mesh(mesh.rawHandle, base, packet.byteLength);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: readLastBlobJson<RustUvPlanResult>(wasm) });
}

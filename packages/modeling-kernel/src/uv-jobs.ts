import type { RustEditMesh } from './edit-mesh';
import { BinWriter, reviveNumber, textDecoder } from './ffi-codec';
import type { RustFullOpError } from './ops-ext-jobs';
import { invokeModelingRpc, invokeModelingRpcRaw, prependU32, prependU64 } from './protocol';
import { type KernelResult, ok } from './result';

const EMPTY_BYTES = new Uint8Array(0);

function parseJson<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes), reviveNumber) as T;
}

function decodeJsonAndPayload<T>(raw: Uint8Array): {
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as T;
  const payload = raw.slice(4 + jsonLen);
  return { meta, payload };
}

function writePoints3(w: BinWriter, points: readonly (readonly [number, number, number])[]): void {
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number, number];
    w.f64(p[0]);
    w.f64(p[1]);
    w.f64(p[2]);
  }
}

function writeU32List(w: BinWriter, values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) {
    w.u32(values[i] as number);
  }
}

function writeFixedF64Count(w: BinWriter, src: Float64Array, count: number): void {
  if (src.length === count) {
    w.f64Array(src);
    return;
  }
  for (let i = 0; i < count; i++) {
    w.f64(src[i] ?? 0);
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
  const init = options.initialBytes ?? EMPTY_BYTES;
  const mCode = options.method === 'cg' ? 0 : options.method === 'pcg-jacobi' ? 1 : 2;
  const w = new BinWriter(48 + csrBytes.byteLength + rhsBytes.byteLength + init.byteLength);
  w.u32(mCode);
  w.u8(options.tolerance !== undefined ? 1 : 0);
  w.f64(options.tolerance ?? 1e-10);
  w.u8(options.maxIterations !== undefined ? 1 : 0);
  w.u32(options.maxIterations ?? 0);
  w.u8(options.precondition === 'none' ? 0 : 1);
  w.f64(options.budget ?? Number.POSITIVE_INFINITY);
  w.bytesWithU32Len(csrBytes);
  w.bytesWithU32Len(rhsBytes);
  w.bytesWithU32Len(init);

  const res = invokeModelingRpc('rpc.uv_job.solve_sparse', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const { meta, payload } = decodeJsonAndPayload<{
    rows: number;
    cols: number;
    nnz: number;
    iterations: number;
    residual: number;
    workSpent: number;
  }>(res.value.bytes);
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
  const w = new BinWriter(24 + csrBytes.byteLength + rhsBytes.byteLength);
  w.f64(budget);
  w.bytesWithU32Len(csrBytes);
  w.bytesWithU32Len(rhsBytes);

  const res = invokeModelingRpc('rpc.uv_job.least_squares_cholesky', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  if (res.value.status === 2) {
    const meta = parseJson<{ workSpent: number }>(res.value.bytes);
    return ok({ ok: true, value: { fallback: true, workSpent: meta.workSpent } });
  }
  const { meta, payload } = decodeJsonAndPayload<{
    iterations: number;
    residual: number;
    workSpent: number;
  }>(res.value.bytes);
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
  const hasDisk = options.disk !== undefined;
  const disk = options.disk ?? [];
  const fixed = options.fixed ?? EMPTY_BYTES;
  const w = new BinWriter(
    40 + points.length * 40 + triangles.length * 4 + disk.length * 4 + fixed.byteLength,
  );
  w.u32(points.length);
  w.u32(triangles.length);
  w.u8(hasDisk ? 1 : 0);
  w.u32(disk.length);
  w.u8(options.iterations !== undefined ? 1 : 0);
  w.u32(options.iterations ?? 0);
  w.f64(options.budget ?? Number.POSITIVE_INFINITY);
  writePoints3(w, points);
  writeU32List(w, triangles);
  if (hasDisk) {
    writeU32List(w, disk);
  }
  writeFixedF64Count(w, start, points.length * 2);
  w.bytesWithU32Len(fixed);

  const res = invokeModelingRpc('rpc.uv_job.slim', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  if (res.value.status === 2) {
    const meta = parseJson<{ workSpent: number }>(res.value.bytes);
    return ok({ ok: true, value: { unavailable: true, workSpent: meta.workSpent } });
  }
  const { meta, payload } = decodeJsonAndPayload<{
    iterations: number;
    energy: number;
    tutte: boolean;
    workSpent: number;
  }>(res.value.bytes);
  const uv = new Float64Array(payload.buffer, payload.byteOffset, payload.byteLength >> 3);
  return ok({ ok: true, value: { uv, ...meta } });
}

export function rustUvSlimEnergy(
  points: readonly (readonly [number, number, number])[],
  triangles: readonly number[],
  uv: Float64Array,
): KernelResult<number> {
  const w = new BinWriter(16 + points.length * 40 + triangles.length * 4);
  w.u32(points.length);
  w.u32(triangles.length);
  writePoints3(w, points);
  writeU32List(w, triangles);
  writeFixedF64Count(w, uv, points.length * 2);

  const res = invokeModelingRpcRaw('rpc.uv_job.slim_energy', w.finish());
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  return ok(dv.getFloat64(0, true));
}

export function rustUvOverlapPairs(
  triangles: readonly number[],
  uv: Float64Array,
): KernelResult<number> {
  const w = new BinWriter(16 + triangles.length * 4 + uv.byteLength);
  w.u32(triangles.length);
  w.u32(uv.length);
  writeU32List(w, triangles);
  w.f64Array(uv);

  const res = invokeModelingRpcRaw('rpc.uv_job.overlap_pairs', w.finish());
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  return ok(dv.getUint32(0, true));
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

function decodeUvMeasureResult(raw: Uint8Array): RustUvMeasureResult {
  const { meta, payload } = decodeJsonAndPayload<{
    faceHighWater: number;
    islands: RustUvMeasureResult['islands'];
    stretchL2: number;
    stretchLinf: number;
    areaDistortion: number;
    texelDensityDispersion: number;
    flipped: number;
    zeroArea: number;
  }>(raw);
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
  const res = invokeModelingRpc('rpc.uv_job.measure_full', prependU32(channelId, fxemBytes));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvMeasureResult(res.value.bytes) });
}

export function rustUvMeasureMesh(
  mesh: RustEditMesh,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvMeasureResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const w = new BinWriter(16);
  w.u64(mesh.rawHandle);
  w.u32(channelId);
  const res = invokeModelingRpc('rpc.uv_job.measure_mesh', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvMeasureResult(res.value.bytes) });
}

export function rustUvSelfOverlapsFull(
  fxemBytes: Uint8Array,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: readonly number[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const res = invokeModelingRpc('rpc.uv_job.self_overlaps_full', prependU32(channelId, fxemBytes));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<number[]>(res.value.bytes) });
}

export function rustUvSelfOverlapsMesh(
  mesh: RustEditMesh,
  channelId: number,
): KernelResult<
  | { readonly ok: true; readonly value: readonly number[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const w = new BinWriter(16);
  w.u64(mesh.rawHandle);
  w.u32(channelId);
  const res = invokeModelingRpc('rpc.uv_job.self_overlaps_mesh', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<number[]>(res.value.bytes) });
}

export interface RustUvUnwrapJobResult {
  readonly cornerUvs: Uint8Array;
  readonly faceIsland: Int32Array;
  readonly islands: readonly Record<string, unknown>[];
  readonly metrics: Record<string, number>;
  readonly workSpent: number;
}

function decodeUvUnwrapResult(raw: Uint8Array): RustUvUnwrapJobResult {
  const { meta, payload } = decodeJsonAndPayload<{
    faceIsland: number[];
    islands: Record<string, unknown>[];
    metrics: Record<string, number>;
    workSpent: number;
  }>(raw);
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
  const mCode = params.method === 'expmap' ? 1 : params.method === 'rectify' ? 2 : 0;
  const pCode = params.pins === 'extent' ? 1 : 0;
  const w = new BinWriter(32 + fxemBytes.byteLength);
  w.u32(mCode);
  w.u32(pCode);
  w.f64(params.tolerance);
  w.u8(params.maxIterations !== undefined ? 1 : 0);
  w.u32(params.maxIterations ?? 0);
  w.u8(params.start === 'expmap' ? 1 : 0);
  w.u8(params.refine === 'slim' ? 1 : 0);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.bytes(fxemBytes);

  const res = invokeModelingRpc('rpc.uv_job.unwrap_job', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvUnwrapResult(res.value.bytes) });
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

function decodeUvChartResult(raw: Uint8Array): RustUvChartJobResult {
  const { meta, payload } = decodeJsonAndPayload<{
    faceChart: number[];
    charts: { faces: number; area3d: number; meanDistortion: number }[];
    metrics: Record<string, number>;
    workSpent: number;
  }>(raw);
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
  const w = new BinWriter(32 + fxemBytes.byteLength);
  w.u32(params.maxCharts);
  w.f64(params.maxDistortion);
  w.f64(params.maxNormalDeviation);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.bytes(fxemBytes);

  const res = invokeModelingRpc('rpc.uv_job.chart_job', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvChartResult(res.value.bytes) });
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

function decodeUvStraightenResult(raw: Uint8Array): RustUvStraightenJobResult {
  const { meta, payload } = decodeJsonAndPayload<{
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
  }>(raw);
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
  const w = new BinWriter(32 + fxemBytes.byteLength);
  w.f64(params.maxAngle);
  w.f64(params.maxStretch);
  w.u8(params.selected === true ? 1 : 0);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.bytes(fxemBytes);

  const res = invokeModelingRpc('rpc.uv_job.straighten_job', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvStraightenResult(res.value.bytes) });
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

function decodeUvPackResult(raw: Uint8Array): RustUvPackJobResult {
  const { meta, payload } = decodeJsonAndPayload<{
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
  }>(raw);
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
  const paramsBytes = encodePackParams(params);
  const totalInputBytes = inputs.reduce((sum, b) => sum + 4 + b.byteLength, 0);
  const w = new BinWriter(16 + totalInputBytes + paramsBytes.byteLength);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.u32(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    w.bytesWithU32Len(inputs[i] as Uint8Array);
  }
  w.bytes(paramsBytes);

  const res = invokeModelingRpc('rpc.uv_job.pack_job', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodeUvPackResult(res.value.bytes) });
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
  const res = invokeModelingRpc(
    'rpc.uv_job.unwrap_mesh',
    prependU64(mesh.rawHandle, w.finish()),
    mesh.wasm,
  );
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: decodeUvUnwrapResult(res.value.bytes) });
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
  const res = invokeModelingRpc(
    'rpc.uv_job.chart_mesh',
    prependU64(mesh.rawHandle, w.finish()),
    mesh.wasm,
  );
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  if (params.applySeams === true) {
    mesh.syncAfterExternalWrite();
  }
  return ok({ ok: true, value: decodeUvChartResult(res.value.bytes) });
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
  const w = new BinWriter();
  w.f64(params.maxAngle);
  w.f64(params.maxStretch);
  w.u8(params.selected === true ? 1 : 0);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  if (params.channelId !== undefined || params.faces !== undefined) {
    w.u8((params.channelId ?? 0) & 0xff);
    writeOptFaces(w, params.faces);
  }
  const res = invokeModelingRpc(
    'rpc.uv_job.straighten_mesh',
    prependU64(mesh.rawHandle, w.finish()),
    mesh.wasm,
  );
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: decodeUvStraightenResult(res.value.bytes) });
}

export function rustUvPackMesh(
  mesh: RustEditMesh,
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const paramsBytes = encodePackMeshParams(params);
  const w = new BinWriter(16 + paramsBytes.byteLength);
  w.u64(mesh.rawHandle);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.bytes(paramsBytes);

  const res = invokeModelingRpc('rpc.uv_job.pack_mesh', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: decodeUvPackResult(res.value.bytes) });
}

export function rustUvPackMeshes(
  meshes: readonly RustEditMesh[],
  params: RustPackJobParamsInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustUvPackJobResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasmOverride = meshes.length > 0 ? meshes[0]?.wasm : undefined;
  const paramsBytes = encodePackMeshParams(params);
  const w = new BinWriter(16 + meshes.length * 8 + paramsBytes.byteLength);
  w.f64(params.budget ?? Number.POSITIVE_INFINITY);
  w.u32(meshes.length);
  for (let i = 0; i < meshes.length; i++) {
    w.u64((meshes[i] as RustEditMesh).rawHandle);
  }
  w.bytes(paramsBytes);

  const res = invokeModelingRpc('rpc.uv_job.pack_meshes', w.finish(), wasmOverride);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const writeIdx = params.writeOnlyIndex;
  if (writeIdx !== undefined && writeIdx >= 0) {
    meshes[writeIdx]?.syncAfterExternalWrite();
  } else {
    for (const m of meshes) m.syncAfterExternalWrite();
  }
  return ok({ ok: true, value: decodeUvPackResult(res.value.bytes) });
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
  const packet = encodePlanParams(params);
  const res = invokeModelingRpc(
    'rpc.uv_job.plan_mesh',
    prependU64(mesh.rawHandle, packet),
    mesh.wasm,
  );
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  mesh.syncAfterExternalWrite();
  return ok({ ok: true, value: parseJson<RustUvPlanResult>(res.value.bytes) });
}

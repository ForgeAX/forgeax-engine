import { err, ok, type Result } from '@forgeax/engine-types';
import { type RustFxemVoxelOp, rustFxemVoxelJob } from '@forgeax/modeling-kernel/poly';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BackendOutput, ComputeJobRequest, WorkMeter } from './job';

const AXES = [0, 1, 2] as const;

const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

/** Distance grid: samples at origin + (i, j, k) * voxelSize, x fastest. */
export interface SdfData {
  readonly origin: Tuple3;
  readonly voxelSize: number;
  readonly dims: readonly [number, number, number];
  /** Narrow band half-width in voxels; samples beyond it hold +-band * voxelSize. */
  readonly band: number;
  /** Signed distance in meters, negative inside. */
  readonly values: Float64Array;
  /** Source FXEM face nearest to each band sample, -1 beyond the band. */
  readonly nearest: Int32Array;
}

/** Largest grid the built-in voxel kernel builds (samples). */
export const MAX_SAMPLES = 1 << 24;

const MAGIC = 0x44535846; // 'FXSD'
const VERSION = 1;
const HEADER = 56;

/** Canonical little-endian bytes of a grid (the `voxel` job's grid input and output). */
export function encodeSdf(grid: SdfData): Uint8Array {
  const n = grid.values.length;
  const bytes = new Uint8Array(HEADER + n * 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, VERSION, true);
  view.setUint32(8, grid.dims[0], true);
  view.setUint32(12, grid.dims[1], true);
  view.setUint32(16, grid.dims[2], true);
  view.setUint32(20, grid.band, true);
  view.setFloat64(24, grid.origin[0], true);
  view.setFloat64(32, grid.origin[1], true);
  view.setFloat64(40, grid.origin[2], true);
  view.setFloat64(48, grid.voxelSize, true);
  const base = HEADER + n * 8;
  if (IS_LITTLE_ENDIAN && grid.nearest.length >= n) {
    bytes.set(new Uint8Array(grid.values.buffer, grid.values.byteOffset, n * 8), HEADER);
    bytes.set(new Uint8Array(grid.nearest.buffer, grid.nearest.byteOffset, n * 4), base);
  } else {
    for (let i = 0; i < n; i++) view.setFloat64(HEADER + i * 8, grid.values[i] as number, true);
    for (let i = 0; i < n; i++) view.setInt32(base + i * 4, grid.nearest[i] as number, true);
  }
  return bytes;
}

export function decodeSdf(bytes: Uint8Array): Result<SdfData, ModelingError> {
  const bad = (reason: string) =>
    err(modelingError('model-precondition', `a valid FXSD v${VERSION} grid (${reason})`, {}));
  if (bytes.length < HEADER) return bad('too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return bad('magic');
  if (view.getUint32(4, true) !== VERSION) return bad('version');
  const dims: [number, number, number] = [
    view.getUint32(8, true),
    view.getUint32(12, true),
    view.getUint32(16, true),
  ];
  const n = dims[0] * dims[1] * dims[2];
  if (dims.some((d) => d < 2) || n > MAX_SAMPLES || bytes.length !== HEADER + n * 12) {
    return bad('dimensions');
  }
  const values = new Float64Array(n);
  const nearest = new Int32Array(n);
  const base = HEADER + n * 8;
  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(values.buffer).set(bytes.subarray(HEADER, base));
    new Uint8Array(nearest.buffer).set(bytes.subarray(base, base + n * 4));
  } else {
    for (let i = 0; i < n; i++) values[i] = view.getFloat64(HEADER + i * 8, true);
    for (let i = 0; i < n; i++) nearest[i] = view.getInt32(base + i * 4, true);
  }
  return ok({
    origin: [view.getFloat64(24, true), view.getFloat64(32, true), view.getFloat64(40, true)],
    voxelSize: view.getFloat64(48, true),
    dims,
    band: view.getUint32(20, true),
    values,
    nearest,
  });
}

/** Trilinear sample of a grid, clamped to its box. */
export function sampleSdf(grid: SdfData, p: Tuple3): number {
  const [nx, ny, nz] = grid.dims;
  const f = AXES.map((d) => {
    const x = (p[d] - grid.origin[d]) / grid.voxelSize;
    const max = (grid.dims[d] as number) - 1;
    return x < 0 ? 0 : x > max ? max : x;
  }) as Tuple3;
  const i = Math.min(Math.floor(f[0]), nx - 2);
  const j = Math.min(Math.floor(f[1]), ny - 2);
  const k = Math.min(Math.floor(f[2]), nz - 2);
  const u = f[0] - i;
  const v = f[1] - j;
  const w = f[2] - k;
  const at = (a: number, b: number, c: number) =>
    grid.values[i + a + nx * (j + b + ny * (k + c))] as number;
  const x00 = at(0, 0, 0) * (1 - u) + at(1, 0, 0) * u;
  const x10 = at(0, 1, 0) * (1 - u) + at(1, 1, 0) * u;
  const x01 = at(0, 0, 1) * (1 - u) + at(1, 0, 1) * u;
  const x11 = at(0, 1, 1) * (1 - u) + at(1, 1, 1) * u;
  return (x00 * (1 - v) + x10 * v) * (1 - w) + (x01 * (1 - v) + x11 * v) * w;
}

/**
 * Built-in `voxel` job runner (`sdf`, `mesh`, `union`, `offset`, `fill`) backed directly
 * by the Rust FXEM/FXSD kernel (`mk_fxem_voxel_job`).
 */
export function runVoxelJob(
  request: ComputeJobRequest<'voxel'>,
  work: WorkMeter,
): Result<BackendOutput<'voxel'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const p = request.params;
  const operation: RustFxemVoxelOp = p.operation === 'fill' ? 'fill-holes' : p.operation;
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemVoxelJob(
    request.inputs[0] ?? new Uint8Array(),
    {
      operation,
      ...(p.faces === 'all' ? {} : { faces: p.faces }),
      voxelSize: p.voxelSize,
      band: p.band,
      sign: p.sign,
      ...(p.radius === undefined ? {} : { radius: p.radius }),
      ...(p.distance === undefined ? {} : { distance: p.distance }),
      ...(p.iso === undefined ? {} : { iso: p.iso }),
      ...(p.smooth === undefined ? {} : { smooth: p.smooth }),
      ...(p.sharp === undefined ? {} : { sharp: p.sharp }),
      workBudget: remaining,
    },
    request.inputs[1],
  );
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  const rep = res.value.value;
  if (!work.spend(rep.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: rep.status,
    outputs: [rep.output],
    provenance: rep.faceProvenance === undefined ? [] : [{ face: rep.faceProvenance }],
    metrics: rep.metrics,
    locations: [],
  });
}

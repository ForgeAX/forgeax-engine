import { err, ok, type Result } from '@forgeax/engine-types';
import { rustExtVoxelBuildField, rustExtVoxelSurfaceNets } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';
import { decodeSnapshot, encodeSnapshot } from '../fxem';
import type { Tuple3 } from '../geom';
import { EditMesh } from '../mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from '../mesh-store-rust';
import type {
  BackendOutput,
  ComputeJobRequest,
  SourceFaceProvenance,
  VoxelSign,
  WorkMeter,
} from './job';

const AXES = [0, 1, 2] as const;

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
  for (let i = 0; i < n; i++) view.setFloat64(HEADER + i * 8, grid.values[i] as number, true);
  const base = HEADER + n * 8;
  for (let i = 0; i < n; i++) view.setInt32(base + i * 4, grid.nearest[i] as number, true);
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
  for (let i = 0; i < n; i++) values[i] = view.getFloat64(HEADER + i * 8, true);
  const base = HEADER + n * 8;
  for (let i = 0; i < n; i++) nearest[i] = view.getInt32(base + i * 4, true);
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

export interface SurfaceOptions {
  readonly iso: number;
  readonly smooth: number;
  readonly sharp: boolean;
}

export interface Surface {
  readonly mesh: EditMesh;
  /** Per face id of `mesh`: the nearest source face, or -1. */
  readonly source: Int32Array;
  /** Cell vertices placed on a feature (dual contouring rank >= 2). */
  readonly features: number;
}

function mapVoxelKernelError(
  error: { readonly code: string; readonly field: string; readonly message: string },
  voxelSize: number,
  work: WorkMeter,
): ModelingError {
  if (error.code === 'kernel-precondition' && error.field === 'work-budget-dims') {
    const m = /(\d+),(\d+),(\d+),(\d+)/.exec(error.message);
    const dims =
      m !== null
        ? [
            Number.parseInt(m[1] ?? '0', 10),
            Number.parseInt(m[2] ?? '0', 10),
            Number.parseInt(m[3] ?? '0', 10),
          ]
        : [0, 0, 0];
    const samples = m !== null ? Number.parseInt(m[4] ?? '0', 10) : 0;
    return modelingError(
      'model-work-budget',
      `the voxel grid stays within ${MAX_SAMPLES} samples`,
      { dims, voxelSize, samples },
      'raise voxelSize (the sample count grows with its inverse cube) or voxelize fewer faces',
    );
  }
  if (error.code === 'kernel-precondition' && error.field === 'work-budget') {
    return modelingError('model-work-budget', 'compute job stays within its work budget', {
      budget: work.budget,
    });
  }
  return kernelErrorToModelingError(error as Parameters<typeof kernelErrorToModelingError>[0]);
}

export interface FieldOptions {
  readonly faces: readonly number[];
  readonly voxelSize: number;
  readonly band: number;
  readonly sign: VoxelSign;
  readonly union: boolean;
  readonly radius: number;
  readonly margin: number;
}

/** Build a narrow-band SDF grid through the Rust voxel kernel, remapping sparse face IDs. */
export function buildField(
  mesh: EditMesh,
  options: FieldOptions,
  work: WorkMeter,
): Result<SdfData & { readonly parts: number }, ModelingError> {
  const faceMap = new Array<number>(mesh.faceHighWater).fill(-1);
  const synced = syncTsToRust(mesh, { domain: 'face', ids: faceMap });
  if (!synced.ok) return synced;
  const srcStore = synced.value;
  try {
    const rustFaces: number[] = [];
    const rustToTs = new Int32Array(srcStore.rustMesh.views().faceHighWater).fill(-1);
    for (let sf = 0; sf < faceMap.length; sf++) {
      const df = faceMap[sf] as number;
      if (df >= 0) rustToTs[df] = sf;
    }
    for (const sf of options.faces) {
      const df = sf >= 0 && sf < faceMap.length ? (faceMap[sf] as number) : -1;
      if (df >= 0) rustFaces.push(df);
    }
    const remaining = Math.max(0, work.budget - work.units);
    const fieldRes = rustExtVoxelBuildField(srcStore.rustMesh, rustFaces, {
      voxelSize: options.voxelSize,
      band: options.band,
      sign: options.sign,
      isUnion: options.union,
      radius: options.radius,
      margin: options.margin,
      workBudget: remaining,
    });
    if (!fieldRes.ok) return err(mapVoxelKernelError(fieldRes.error, options.voxelSize, work));
    if (!work.spend(fieldRes.value.workSpent)) return err(work.failure as ModelingError);
    const decoded = decodeSdf(fieldRes.value.bytes);
    if (!decoded.ok) return decoded;
    const { nearest } = decoded.value;
    for (let i = 0; i < nearest.length; i++) {
      const df = nearest[i] as number;
      if (df >= 0) nearest[i] = rustToTs[df] ?? -1;
    }
    return ok({ ...decoded.value, parts: fieldRes.value.parts });
  } finally {
    srcStore.dispose();
  }
}

/** Iso surface of a grid by Rust multi-sheet manifold Surface Nets. */
export function surfaceNets(
  grid: SdfData,
  options: SurfaceOptions,
  work: WorkMeter,
): Result<Surface, ModelingError> {
  const bytes = encodeSdf(grid);
  const outRes = syncTsToRust(new EditMesh());
  if (!outRes.ok) return outRes;
  const outStore = outRes.value;
  try {
    const remaining = Math.max(0, work.budget - work.units);
    const res = rustExtVoxelSurfaceNets(bytes, outStore.rustMesh, {
      iso: options.iso,
      smooth: options.smooth,
      sharp: options.sharp,
      workBudget: remaining,
    });
    if (!res.ok) return err(mapVoxelKernelError(res.error, grid.voxelSize, work));
    if (!work.spend(res.value.workSpent)) return err(work.failure as ModelingError);
    const mesh = new EditMesh();
    syncRustToTs(outStore, mesh);
    return ok({
      mesh,
      source: res.value.sourceFaces,
      features: res.value.features,
    });
  } finally {
    outStore.dispose();
  }
}

function surfaceOutput(
  mesh: EditMesh,
  sourceFaces: Int32Array,
  sourceFaceCount: number,
): { bytes: Uint8Array; provenance: SourceFaceProvenance } {
  const { faceMap } = mesh.compact();
  const face = new Int32Array(mesh.faceCount).fill(-1);
  for (const f of mesh.faces()) {
    const s = sourceFaces[f] ?? -1;
    face[faceMap[f] as number] = s >= 0 && s < sourceFaceCount ? s : -1;
  }
  return { bytes: encodeSnapshot(mesh), provenance: { face } };
}

export function runVoxelJob(
  request: ComputeJobRequest<'voxel'>,
  work: WorkMeter,
): Result<BackendOutput<'voxel'>, ModelingError> {
  const p = request.params;
  const isoOpt = p.iso ?? 0;
  const smooth = p.smooth ?? 0;
  const sharp = p.sharp ?? false;

  if (p.operation === 'mesh') {
    const fxsd = request.inputs[0] ?? new Uint8Array();
    const grid = decodeSdf(fxsd);
    if (!grid.ok) return grid;
    let srcStore: RustEditMeshStore | undefined;
    let srcFaces: number[] | undefined;
    const sourceBytes = request.inputs[1];
    if (sourceBytes !== undefined && sharp && isoOpt === 0) {
      const source = decodeSnapshot(sourceBytes);
      if (!source.ok) return source;
      const synced = syncTsToRust(source.value);
      if (!synced.ok) return synced;
      srcStore = synced.value;
      srcFaces = source.value.faces();
    }
    const outRes = syncTsToRust(new EditMesh());
    if (!outRes.ok) {
      srcStore?.dispose();
      return outRes;
    }
    const outStore = outRes.value;
    try {
      const remaining = Math.max(0, work.budget - work.units);
      const res = rustExtVoxelSurfaceNets(fxsd, outStore.rustMesh, {
        ...(srcStore === undefined ? {} : { sourceMesh: srcStore.rustMesh }),
        ...(srcFaces === undefined ? {} : { sourceFaces: srcFaces }),
        iso: isoOpt,
        smooth,
        sharp,
        workBudget: remaining,
      });
      if (!res.ok) return err(mapVoxelKernelError(res.error, grid.value.voxelSize, work));
      if (!work.spend(res.value.workSpent)) return err(work.failure as ModelingError);
      const mesh = new EditMesh();
      syncRustToTs(outStore, mesh);
      let sources = 0;
      for (const s of grid.value.nearest) if (s + 1 > sources) sources = s + 1;
      const out = surfaceOutput(mesh, res.value.sourceFaces, sources);
      return ok({
        status: 'ok',
        outputs: [out.bytes],
        provenance: [out.provenance],
        metrics: {
          samples: grid.value.values.length,
          faces: mesh.faceCount,
          vertices: mesh.vertexCount,
          features: res.value.features,
          volume: res.value.volume,
        },
        locations: [],
      });
    } finally {
      outStore.dispose();
      srcStore?.dispose();
    }
  }

  const decoded = decodeSnapshot(request.inputs[0] ?? new Uint8Array());
  if (!decoded.ok) return decoded;
  const mesh = decoded.value;
  const faces = p.faces === 'all' ? mesh.faces() : [...p.faces];
  const margin =
    p.operation === 'union'
      ? (p.radius ?? 0)
      : p.operation === 'offset'
        ? Math.max(0, p.distance ?? 0)
        : 0;
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const srcStore = synced.value;
  try {
    const remaining = Math.max(0, work.budget - work.units);
    const fieldRes = rustExtVoxelBuildField(srcStore.rustMesh, faces, {
      voxelSize: p.voxelSize,
      band: p.band,
      sign: p.sign,
      isUnion: p.operation === 'union',
      radius: p.operation === 'union' ? (p.radius ?? 0) : 0,
      margin: margin + Math.max(0, isoOpt),
      workBudget: remaining,
    });
    if (!fieldRes.ok) return err(mapVoxelKernelError(fieldRes.error, p.voxelSize, work));
    if (!work.spend(fieldRes.value.workSpent)) return err(work.failure as ModelingError);
    const [dimX, dimY, dimZ] = fieldRes.value.dims;
    const samples = dimX * dimY * dimZ;
    const metrics: Record<string, number> = {
      samples,
      insideSamples: fieldRes.value.insideSamples,
      parts: fieldRes.value.parts,
      dimX,
      dimY,
      dimZ,
    };
    if (p.operation === 'sdf') {
      return ok({
        status: 'ok',
        outputs: [fieldRes.value.bytes],
        provenance: [],
        metrics,
        locations: [],
      });
    }
    const iso = isoOpt + (p.operation === 'offset' ? (p.distance ?? 0) : 0);
    const outRes = syncTsToRust(new EditMesh());
    if (!outRes.ok) return outRes;
    const outStore = outRes.value;
    try {
      const surfRemaining = Math.max(0, work.budget - work.units);
      const surfRes = rustExtVoxelSurfaceNets(fieldRes.value.bytes, outStore.rustMesh, {
        ...(sharp && iso === 0 ? { sourceMesh: srcStore.rustMesh, sourceFaces: faces } : {}),
        iso,
        smooth,
        sharp,
        workBudget: surfRemaining,
      });
      if (!surfRes.ok) return err(mapVoxelKernelError(surfRes.error, p.voxelSize, work));
      if (!work.spend(surfRes.value.workSpent)) return err(work.failure as ModelingError);
      const outMesh = new EditMesh();
      syncRustToTs(outStore, outMesh);
      const out = surfaceOutput(outMesh, surfRes.value.sourceFaces, mesh.faceCount);
      return ok({
        status: 'ok',
        outputs: [out.bytes],
        provenance: [out.provenance],
        metrics: {
          ...metrics,
          faces: outMesh.faceCount,
          vertices: outMesh.vertexCount,
          features: surfRes.value.features,
          volume: surfRes.value.volume,
        },
        locations: [],
      });
    } finally {
      outStore.dispose();
    }
  } finally {
    srcStore.dispose();
  }
}

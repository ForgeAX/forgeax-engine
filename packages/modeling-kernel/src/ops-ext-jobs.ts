import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import {
  align4,
  align8,
  type KernelDeformReport,
  readDeformReport,
  readF64Tuples3,
  readI32Slice,
  writeF64,
  writeI32,
  writeU32,
} from './ops-ext';
import { err, type KernelResult, ok, readKernelError } from './result';

const DEFORM_REPORT_F64_COUNT = 204;
const DEFORM_REPORT_I32_COUNT = 139;

function readDeformReportAt(
  wasm: RustEditMesh['wasm'],
  outFPtr: number,
  outIPtr: number,
): KernelDeformReport {
  return readDeformReport(
    new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT),
    new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT),
  );
}

export function rustExtBendReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  axis: number,
  toward: number,
  angleDeg: number,
  range: readonly [number, number] | undefined,
  origin: readonly [number, number, number] | undefined,
  tolerance: number,
): KernelResult<{ readonly report: KernelDeformReport; readonly radius: number }> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + outFBytes + outIBytes + 16));
  writeI32(wasm, base, verts);
  const outFPtr = base + vBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_bend_report(
    mesh.rawHandle,
    base,
    verts.length,
    axis,
    toward,
    angleDeg,
    range !== undefined ? 1 : 0,
    range?.[0] ?? 0,
    range?.[1] ?? 0,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const radius = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT)[6] ?? 0;
  return ok({ report: readDeformReportAt(wasm, outFPtr, outIPtr), radius });
}

export function rustExtTwistReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  axis: number,
  angleDeg: number,
  range: readonly [number, number] | undefined,
  origin: readonly [number, number, number] | undefined,
  tolerance: number,
): KernelResult<KernelDeformReport> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + outFBytes + outIBytes + 16));
  writeI32(wasm, base, verts);
  const outFPtr = base + vBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_twist_report(
    mesh.rawHandle,
    base,
    verts.length,
    axis,
    angleDeg,
    range !== undefined ? 1 : 0,
    range?.[0] ?? 0,
    range?.[1] ?? 0,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  return r < 0 ? err(readKernelError(wasm)) : ok(readDeformReportAt(wasm, outFPtr, outIPtr));
}

export function rustExtTaperReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  axis: number,
  factor: number,
  axesMask: number,
  range: readonly [number, number] | undefined,
  origin: readonly [number, number, number] | undefined,
  tolerance: number,
): KernelResult<KernelDeformReport> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + outFBytes + outIBytes + 16));
  writeI32(wasm, base, verts);
  const outFPtr = base + vBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_taper_report(
    mesh.rawHandle,
    base,
    verts.length,
    axis,
    factor,
    axesMask,
    range !== undefined ? 1 : 0,
    range?.[0] ?? 0,
    range?.[1] ?? 0,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  return r < 0 ? err(readKernelError(wasm)) : ok(readDeformReportAt(wasm, outFPtr, outIPtr));
}

export function rustExtLatticeReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  resolution: readonly [number, number, number],
  bounds:
    | {
        readonly min: readonly [number, number, number];
        readonly max: readonly [number, number, number];
      }
    | undefined,
  offsets: readonly {
    readonly index: readonly [number, number, number];
    readonly offset: readonly [number, number, number];
  }[],
  tolerance: number,
): KernelResult<{ readonly report: KernelDeformReport; readonly outside: number }> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const bBytes = 48; // 6 f64
  const idxBytes = align8(Math.max(4, offsets.length * 12));
  const valBytes = align8(Math.max(8, offsets.length * 24));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(
    wasm.mk_scratch_ensure(vBytes + bBytes + idxBytes + valBytes + outFBytes + outIBytes + 24),
  );
  let cursor = base;
  const vPtr = cursor;
  writeI32(wasm, vPtr, verts);
  cursor += vBytes;
  const bPtr = cursor;
  if (bounds !== undefined) {
    writeF64(wasm, bPtr, [
      bounds.min[0],
      bounds.min[1],
      bounds.min[2],
      bounds.max[0],
      bounds.max[1],
      bounds.max[2],
    ]);
  }
  cursor += bBytes;
  const idxPtr = cursor;
  if (offsets.length > 0) {
    const view = new Uint32Array(wasm.memory.buffer, idxPtr, offsets.length * 3);
    for (let i = 0; i < offsets.length; i++) {
      const idx = offsets[i]?.index;
      view[i * 3] = idx?.[0] ?? 0;
      view[i * 3 + 1] = idx?.[1] ?? 0;
      view[i * 3 + 2] = idx?.[2] ?? 0;
    }
  }
  cursor += idxBytes;
  const valPtr = cursor;
  if (offsets.length > 0) {
    const view = new Float64Array(wasm.memory.buffer, valPtr, offsets.length * 3);
    for (let i = 0; i < offsets.length; i++) {
      const off = offsets[i]?.offset;
      view[i * 3] = off?.[0] ?? 0;
      view[i * 3 + 1] = off?.[1] ?? 0;
      view[i * 3 + 2] = off?.[2] ?? 0;
    }
  }
  cursor += valBytes;
  const outFPtr = cursor;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_lattice_report(
    mesh.rawHandle,
    vPtr,
    verts.length,
    resolution[0],
    resolution[1],
    resolution[2],
    bounds !== undefined ? 1 : 0,
    bounds !== undefined ? bPtr : 0,
    idxPtr,
    valPtr,
    offsets.length,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const outside = new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT)[7] ?? 0;
  return ok({ report: readDeformReportAt(wasm, outFPtr, outIPtr), outside });
}

export function rustExtCurveDeformReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  stationsFlat: Float64Array,
  axis: number,
  origin: readonly [number, number, number] | undefined,
  stretch: boolean,
  tolerance: number,
): KernelResult<{
  readonly report: KernelDeformReport;
  readonly pathLength: number;
  readonly stretch: number;
}> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const sBytes = align8(Math.max(8, stationsFlat.byteLength));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + sBytes + outFBytes + outIBytes + 24));
  const vPtr = base;
  writeI32(wasm, vPtr, verts);
  const sPtr = vPtr + vBytes;
  writeF64(wasm, sPtr, stationsFlat);
  const outFPtr = sPtr + sBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_curve_deform_report(
    mesh.rawHandle,
    vPtr,
    verts.length,
    sPtr,
    stationsFlat.length / 13,
    axis,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
    stretch ? 1 : 0,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT);
  return ok({
    report: readDeformReportAt(wasm, outFPtr, outIPtr),
    pathLength: f[6] ?? 0,
    stretch: f[7] ?? 1,
  });
}

export function rustExtSmoothReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  iterations: number,
  lambda: number,
  mu: number,
  pinBoundary: boolean,
  pinSharp: boolean,
  tolerance: number,
): KernelResult<{
  readonly report: KernelDeformReport;
  readonly pinned: number;
  readonly roughnessBefore: number;
  readonly roughnessAfter: number;
}> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + outFBytes + outIBytes + 16));
  writeI32(wasm, base, verts);
  const outFPtr = base + vBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_smooth_report(
    mesh.rawHandle,
    base,
    verts.length,
    iterations,
    lambda,
    mu,
    pinBoundary ? 1 : 0,
    pinSharp ? 1 : 0,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT);
  const i = new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT);
  return ok({
    report: readDeformReportAt(wasm, outFPtr, outIPtr),
    pinned: i[7] ?? 0,
    roughnessBefore: f[6] ?? 0,
    roughnessAfter: f[7] ?? 0,
  });
}

export function rustExtApplyDraftPrism(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  neutral: ArrayLike<number>,
  direction: readonly [number, number, number],
  angleDeg: number,
  tolerance: number,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const fBytes = align4(Math.max(4, faces.length * 4));
  const nBytes = align4(Math.max(4, neutral.length * 4));
  const base = wasm.mk_scratch_ensure(fBytes + nBytes + 8);
  writeI32(wasm, base, faces);
  const nPtr = base + fBytes;
  writeI32(wasm, nPtr, neutral);
  const r = wasm.mk_mesh_apply_draft_prism(
    mesh.rawHandle,
    base,
    faces.length,
    nPtr,
    neutral.length,
    direction[0],
    direction[1],
    direction[2],
    angleDeg,
    tolerance,
  );
  mesh.syncAfterExternalWrite();
  return r < 0 ? err(readKernelError(wasm)) : ok(r);
}

export interface RustShrinkwrapReport {
  readonly deform: KernelDeformReport;
  readonly wrapped: number;
  readonly missedCount: number;
  readonly missedVerts: readonly number[];
  readonly missedAt: readonly (readonly [number, number, number])[];
  readonly farthest: number;
  readonly blended: number;
}

function encodeShrinkwrapCurve(
  curve: 'smooth' | 'linear' | 'sharp' | 'constant' | undefined,
): number {
  if (curve === 'linear') return 1;
  if (curve === 'sharp') return 2;
  if (curve === 'constant') return 3;
  return 0;
}

function readShrinkwrapReport(
  wasm: ModelingKernelWasmExports,
  outFPtr: number,
  outIPtr: number,
): RustShrinkwrapReport {
  const f = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT);
  const mLen = iv[10] ?? 0;
  return {
    deform: readDeformReport(f, iv),
    wrapped: iv[7] ?? 0,
    missedCount: iv[8] ?? 0,
    blended: iv[9] ?? 0,
    missedVerts: readI32Slice(iv, 107, mLen),
    missedAt: readF64Tuples3(f, 108, mLen),
    farthest: f[6] ?? 0,
  };
}

export function rustExtShrinkwrapReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  targetPos: Float64Array,
  targetIdx: Uint32Array,
  sameMeshTargetFaces: ArrayLike<number> | undefined,
  options: {
    readonly mode: 'nearest' | 'project-dir' | 'project-normal';
    readonly direction?: readonly [number, number, number];
    readonly offset: number;
    readonly maxDistance: number;
    readonly falloff?: {
      readonly radius: number;
      readonly curve: 'smooth' | 'linear' | 'sharp' | 'constant';
      readonly distance: 'euclidean' | 'connected';
    };
    readonly tolerance: number;
  },
): KernelResult<RustShrinkwrapReport> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const tpBytes = align8(Math.max(8, targetPos.byteLength));
  const tiBytes = align8(Math.max(4, targetIdx.byteLength));
  const sfBytes =
    sameMeshTargetFaces !== undefined ? align8(Math.max(4, sameMeshTargetFaces.length * 4)) : 0;
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(
    wasm.mk_scratch_ensure(vBytes + tpBytes + tiBytes + sfBytes + outFBytes + outIBytes + 32),
  );
  let cursor = base;
  const vPtr = cursor;
  writeI32(wasm, vPtr, verts);
  cursor += vBytes;
  const tpPtr = cursor;
  writeF64(wasm, tpPtr, targetPos);
  cursor += tpBytes;
  const tiPtr = cursor;
  new Uint32Array(wasm.memory.buffer, tiPtr, targetIdx.length).set(targetIdx);
  cursor += tiBytes;
  const sfPtr = sameMeshTargetFaces !== undefined ? cursor : 0;
  if (sameMeshTargetFaces !== undefined) {
    writeI32(wasm, sfPtr, sameMeshTargetFaces);
    cursor += sfBytes;
  }
  const outFPtr = cursor;
  const outIPtr = outFPtr + outFBytes;
  const modeId = options.mode === 'nearest' ? 0 : options.mode === 'project-dir' ? 1 : 2;
  const curveId = encodeShrinkwrapCurve(options.falloff?.curve);
  const distId = options.falloff?.distance === 'connected' ? 1 : 0;
  const dir = options.direction ?? [0, 0, 0];
  const r = wasm.mk_mesh_shrinkwrap_report(
    mesh.rawHandle,
    vPtr,
    verts.length,
    tpPtr,
    targetPos.length,
    tiPtr,
    targetIdx.length,
    sfPtr,
    sameMeshTargetFaces?.length ?? 0,
    modeId,
    dir[0],
    dir[1],
    dir[2],
    options.offset,
    options.maxDistance,
    options.falloff !== undefined ? 1 : 0,
    options.falloff?.radius ?? 0,
    curveId,
    distId,
    options.tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  return ok(readShrinkwrapReport(wasm, outFPtr, outIPtr));
}

export interface RustImplicitSmoothReport {
  readonly deform: KernelDeformReport;
  readonly pinned: number;
  readonly solves: number;
  readonly solverIterations: number;
  readonly maxResidual: number;
  readonly clampedWeights: number;
  readonly curvatureVarianceBefore: number;
  readonly curvatureVarianceAfter: number;
  readonly volumeTarget: number;
}

export function rustExtImplicitSmoothReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  extraPins: ArrayLike<number>,
  options: {
    readonly lambda: number;
    readonly iterations: number;
    readonly pinBoundary: boolean;
    readonly pinSharp: boolean;
    readonly preserveVolume: boolean;
    readonly solverTol: number;
    readonly solverMaxIter: number;
    readonly tolerance: number;
  },
): KernelResult<RustImplicitSmoothReport> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const pBytes = align8(Math.max(4, extraPins.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = DEFORM_REPORT_I32_COUNT * 4;
  const base = align8(wasm.mk_scratch_ensure(vBytes + pBytes + outFBytes + outIBytes + 24));
  const vPtr = base;
  writeI32(wasm, vPtr, verts);
  const pPtr = vPtr + vBytes;
  if (extraPins.length > 0) writeI32(wasm, pPtr, extraPins);
  const outFPtr = pPtr + pBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_implicit_smooth_report(
    mesh.rawHandle,
    vPtr,
    verts.length,
    extraPins.length > 0 ? pPtr : 0,
    extraPins.length,
    options.lambda,
    options.iterations,
    options.pinBoundary ? 1 : 0,
    options.pinSharp ? 1 : 0,
    options.preserveVolume ? 1 : 0,
    options.solverTol,
    options.solverMaxIter,
    options.tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT);
  return ok({
    deform: readDeformReport(f, iv),
    pinned: iv[7] ?? 0,
    solves: iv[8] ?? 0,
    solverIterations: iv[9] ?? 0,
    clampedWeights: iv[10] ?? 0,
    maxResidual: f[6] ?? 0,
    curvatureVarianceBefore: f[7] ?? 0,
    curvatureVarianceAfter: f[8] ?? 0,
    volumeTarget: f[9] ?? 0,
  });
}

export interface RustArapReport {
  readonly deform: KernelDeformReport;
  readonly freeCount: number;
  readonly pinnedCount: number;
  readonly rows: number;
  readonly nnz: number;
  readonly solves: number;
  readonly solverIterations: number;
  readonly clampedWeights: number;
  readonly maxResidual: number;
  readonly maxEdgeStrain: number;
  readonly meanEdgeStrain: number;
  readonly energies: readonly number[];
}

export function rustExtArapReport(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  handleVerts: Int32Array,
  handleData: Float64Array,
  extraPins: ArrayLike<number>,
  options: {
    readonly pinBoundary: boolean;
    readonly pinSharp: boolean;
    readonly iterations: number;
    readonly solverTol: number;
    readonly solverMaxIter: number;
    readonly tolerance: number;
  },
): KernelResult<RustArapReport> {
  const wasm = mesh.wasm;
  const vBytes = align8(Math.max(4, verts.length * 4));
  const hvBytes = align8(Math.max(4, handleVerts.byteLength));
  const hdBytes = align8(Math.max(8, handleData.byteLength));
  const pBytes = align8(Math.max(4, extraPins.length * 4));
  const outFBytes = DEFORM_REPORT_F64_COUNT * 8;
  const outIBytes = align8(DEFORM_REPORT_I32_COUNT * 4);
  const enBytes = align8((options.iterations + 1) * 8);
  const base = align8(
    wasm.mk_scratch_ensure(
      vBytes + hvBytes + hdBytes + pBytes + outFBytes + outIBytes + enBytes + 32,
    ),
  );
  let cursor = base;
  const vPtr = cursor;
  writeI32(wasm, vPtr, verts);
  cursor += vBytes;
  const hvPtr = cursor;
  writeI32(wasm, hvPtr, handleVerts);
  cursor += hvBytes;
  const hdPtr = cursor;
  writeF64(wasm, hdPtr, handleData);
  cursor += hdBytes;
  const pPtr = cursor;
  if (extraPins.length > 0) writeI32(wasm, pPtr, extraPins);
  cursor += pBytes;
  const outFPtr = cursor;
  cursor += outFBytes;
  const outIPtr = cursor;
  cursor += outIBytes;
  const enPtr = cursor;
  const r = wasm.mk_mesh_arap_report(
    mesh.rawHandle,
    vPtr,
    verts.length,
    hvPtr,
    hdPtr,
    handleVerts.length,
    extraPins.length > 0 ? pPtr : 0,
    extraPins.length,
    options.pinBoundary ? 1 : 0,
    options.pinSharp ? 1 : 0,
    options.iterations,
    options.solverTol,
    options.solverMaxIter,
    options.tolerance,
    outFPtr,
    outIPtr,
    enPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, DEFORM_REPORT_F64_COUNT);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, DEFORM_REPORT_I32_COUNT);
  const energies = Array.from(new Float64Array(wasm.memory.buffer, enPtr, options.iterations + 1));
  return ok({
    deform: readDeformReport(f, iv),
    freeCount: iv[7] ?? 0,
    pinnedCount: iv[8] ?? 0,
    rows: iv[9] ?? 0,
    nnz: iv[10] ?? 0,
    solves: iv[107] ?? 0,
    solverIterations: iv[108] ?? 0,
    clampedWeights: iv[109] ?? 0,
    maxResidual: f[6] ?? 0,
    maxEdgeStrain: f[7] ?? 0,
    meanEdgeStrain: f[8] ?? 0,
    energies,
  });
}

export interface RustBooleanOutputMetrics {
  readonly treeNodes: number;
  readonly fragments: number;
  readonly faces: number;
  readonly welded: number;
  readonly slivers: number;
  readonly collapsed: number;
  readonly tJunctions: number;
  readonly nonManifold: number;
  readonly openEdges: number;
  readonly attempts: number;
}

export interface RustBooleanProvenance {
  readonly operand: Uint8Array;
  readonly face: Int32Array;
  readonly triangle: Int32Array;
}

export interface RustBooleanLocation {
  readonly reason: 'open-edge' | 'non-manifold-edge';
  readonly output: number;
  readonly position: readonly [number, number, number];
}

export interface RustBooleanJobReport {
  readonly inputTriangles: number;
  readonly toolComponents: number;
  readonly outputs: readonly {
    readonly metrics: RustBooleanOutputMetrics;
    readonly provenance: RustBooleanProvenance;
  }[];
  readonly locations: readonly RustBooleanLocation[];
  readonly workSpent: number;
}

function readBooleanOutputMetrics(iv: Int32Array, b: number): RustBooleanOutputMetrics {
  return {
    treeNodes: iv[b] ?? 0,
    fragments: iv[b + 1] ?? 0,
    faces: iv[b + 2] ?? 0,
    welded: iv[b + 3] ?? 0,
    slivers: iv[b + 4] ?? 0,
    collapsed: iv[b + 5] ?? 0,
    tJunctions: iv[b + 6] ?? 0,
    nonManifold: iv[b + 7] ?? 0,
    openEdges: iv[b + 8] ?? 0,
    attempts: iv[b + 9] ?? 0,
  };
}

function readBooleanOutputs(
  iv: Int32Array,
  provAll: Int32Array,
  outputCount: number,
): { metrics: RustBooleanOutputMetrics; provenance: RustBooleanProvenance }[] {
  const outputs: { metrics: RustBooleanOutputMetrics; provenance: RustBooleanProvenance }[] = [];
  let cursor = 0;
  for (let k = 0; k < outputCount; k++) {
    const n = provAll[cursor++] ?? 0;
    const operand = new Uint8Array(n);
    const face = new Int32Array(n);
    const triangle = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      operand[i] = provAll[cursor++] ?? 0;
      face[i] = provAll[cursor++] ?? 0;
      triangle[i] = provAll[cursor++] ?? 0;
    }
    outputs.push({
      metrics: readBooleanOutputMetrics(iv, 4 + k * 10),
      provenance: { operand, face, triangle },
    });
  }
  return outputs;
}

function readBooleanJobReport(
  wasm: ModelingKernelWasmExports,
  outFPtr: number,
  outIPtr: number,
  maxLoc: number,
): RustBooleanJobReport {
  const f = new Float64Array(wasm.memory.buffer, outFPtr, 1 + maxLoc * 3);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 24 + maxLoc * 2);
  const outputCount = iv[2] ?? 1;
  const locCount = Math.min(maxLoc, iv[3] ?? 0);
  const provAll = new Int32Array(
    wasm.memory.buffer,
    wasm.mk_last_i32s_ptr(),
    wasm.mk_last_i32s_len(),
  ).slice();
  const locations: RustBooleanLocation[] = [];
  for (let i = 0; i < locCount; i++) {
    locations.push({
      reason: (iv[24 + i * 2] ?? 0) === 1 ? 'non-manifold-edge' : 'open-edge',
      output: iv[24 + i * 2 + 1] ?? 0,
      position: [f[1 + i * 3] ?? 0, f[1 + i * 3 + 1] ?? 0, f[1 + i * 3 + 2] ?? 0],
    });
  }
  return {
    inputTriangles: iv[0] ?? 0,
    toolComponents: iv[1] ?? 0,
    outputs: readBooleanOutputs(iv, provAll, outputCount),
    locations,
    workSpent: f[0] ?? 0,
  };
}

export function rustExtBooleanJob(
  meshA: RustEditMesh,
  meshB: RustEditMesh,
  operation: 'union' | 'difference' | 'intersection' | 'split',
  tolerance: number,
  workBudget: number,
  outMesh0: RustEditMesh,
  splitMesh?: RustEditMesh,
): KernelResult<RustBooleanJobReport> {
  const MAX_LOC = 32;
  const wasm = meshA.wasm;
  const opCode =
    operation === 'union'
      ? 0
      : operation === 'difference'
        ? 1
        : operation === 'intersection'
          ? 2
          : 3;
  const outFBytes = align8((1 + MAX_LOC * 3) * 8);
  const outIBytes = align8((24 + MAX_LOC * 2) * 4);
  const base = align8(wasm.mk_scratch_ensure(outFBytes + outIBytes + 24));
  const outFPtr = base;
  const outIPtr = outFPtr + outFBytes;
  const st = wasm.mk_boolean_job(
    meshA.rawHandle,
    meshB.rawHandle,
    opCode,
    tolerance,
    workBudget,
    outMesh0.rawHandle,
    splitMesh !== undefined ? splitMesh.rawHandle : 0n,
    outFPtr,
    outIPtr,
  );
  outMesh0.syncAfterExternalWrite();
  if (splitMesh !== undefined) splitMesh.syncAfterExternalWrite();
  if (st !== 0) return err(readKernelError(wasm));
  return ok(readBooleanJobReport(wasm, outFPtr, outIPtr, MAX_LOC));
}

const CAVITY_FAULT_KINDS = ['flat', 'touching', 'orphan', 'crossing', 'nested'] as const;

export interface RustCavityFault {
  readonly kind: (typeof CAVITY_FAULT_KINDS)[number];
  readonly component: number;
  readonly polygons: number;
}

export function rustExtBooleanCavityFault(
  mesh: RustEditMesh,
  eps: number,
  workBudget: number,
): KernelResult<RustCavityFault | undefined> {
  const wasm = mesh.wasm;
  const outIPtr = align8(wasm.mk_scratch_ensure(32));
  const st = wasm.mk_boolean_cavity_fault(mesh.rawHandle, eps, workBudget, outIPtr);
  if (st !== 0) return err(readKernelError(wasm));
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 4);
  if ((iv[0] ?? 0) === 0) return ok(undefined);
  const kind = CAVITY_FAULT_KINDS[iv[1] ?? 0] ?? 'flat';
  return ok({
    kind,
    component: iv[2] ?? 0,
    polygons: iv[3] ?? 0,
  });
}

export function rustExtBooleanCloseSoup(
  wasmMesh: RustEditMesh,
  ids: readonly (readonly number[])[],
  sources: readonly number[],
  positions: readonly (readonly [number, number, number])[],
  eps: number,
): KernelResult<{
  readonly loops: { readonly loop: number[]; readonly source: number }[];
  readonly slivers: number;
  readonly inserted: number;
  readonly collapsed: number;
}> {
  const wasm = wasmMesh.wasm;
  const flat: number[] = [];
  const lens: number[] = [];
  for (const lp of ids) {
    lens.push(lp.length);
    for (const v of lp) flat.push(v);
  }
  const posFlat: number[] = [];
  for (const p of positions) posFlat.push(p[0], p[1], p[2]);
  const fBytes = align8(Math.max(4, flat.length * 4));
  const lBytes = align8(Math.max(4, lens.length * 4));
  const sBytes = align8(Math.max(4, sources.length * 4));
  const pBytes = align8(Math.max(8, posFlat.length * 8));
  const outIBytes = align8(16);
  const base = align8(wasm.mk_scratch_ensure(fBytes + lBytes + sBytes + pBytes + outIBytes + 32));
  let cursor = base;
  const fPtr = cursor;
  if (flat.length > 0) writeI32(wasm, fPtr, flat);
  cursor += fBytes;
  const lPtr = cursor;
  if (lens.length > 0) writeU32(wasm, lPtr, lens);
  cursor += lBytes;
  const sPtr = cursor;
  if (sources.length > 0) writeI32(wasm, sPtr, sources);
  cursor += sBytes;
  const pPtr = cursor;
  if (posFlat.length > 0) writeF64(wasm, pPtr, posFlat);
  cursor += pBytes;
  const outIPtr = cursor;
  const st = wasm.mk_boolean_close_soup(
    fPtr,
    lPtr,
    sPtr,
    ids.length,
    pPtr,
    positions.length,
    eps,
    outIPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 4);
  const loopCount = iv[0] ?? 0;
  const slivers = iv[1] ?? 0;
  const inserted = iv[2] ?? 0;
  const collapsed = iv[3] ?? 0;
  const packedPtr = wasm.mk_last_i32s_ptr();
  const packedLen = wasm.mk_last_i32s_len();
  const packed = new Int32Array(wasm.memory.buffer, packedPtr, packedLen).slice();
  const loops: { loop: number[]; source: number }[] = [];
  let c = 0;
  for (let i = 0; i < loopCount; i++) {
    const source = packed[c++] ?? 0;
    const len = packed[c++] ?? 0;
    const loop: number[] = [];
    for (let j = 0; j < len; j++) loop.push(packed[c++] ?? 0);
    loops.push({ loop, source });
  }
  return ok({ loops, slivers, inserted, collapsed });
}

export function rustExtBspSplitPoly(
  wasmMesh: RustEditMesh,
  plane: { readonly n: readonly [number, number, number]; readonly w: number },
  poly: {
    readonly points: readonly (readonly [number, number, number])[];
    readonly plane: { readonly n: readonly [number, number, number]; readonly w: number };
  },
  eps: number,
  settle = true,
): KernelResult<{
  readonly front?: readonly [number, number, number][];
  readonly back?: readonly [number, number, number][];
  readonly coplanar?: readonly [number, number, number][];
  readonly aligned: boolean;
}> {
  const wasm = wasmMesh.wasm;
  const ptFlat: number[] = [];
  for (const p of poly.points) ptFlat.push(p[0], p[1], p[2]);
  const plBytes = align8(4 * 8);
  const pplBytes = align8(4 * 8);
  const ptsBytes = align8(Math.max(8, ptFlat.length * 8));
  const outIBytes = align8(16);
  const maxOutPts = (poly.points.length + 2) * 3;
  const outFBytes = align8(maxOutPts * 3 * 8);
  const base = align8(
    wasm.mk_scratch_ensure(plBytes + pplBytes + ptsBytes + outIBytes + outFBytes + 32),
  );
  let cursor = base;
  const plPtr = cursor;
  writeF64(wasm, plPtr, [plane.n[0], plane.n[1], plane.n[2], plane.w]);
  cursor += plBytes;
  const pplPtr = cursor;
  writeF64(wasm, pplPtr, [poly.plane.n[0], poly.plane.n[1], poly.plane.n[2], poly.plane.w]);
  cursor += pplBytes;
  const ptsPtr = cursor;
  writeF64(wasm, ptsPtr, ptFlat);
  cursor += ptsBytes;
  const outIPtr = cursor;
  cursor += outIBytes;
  const outFPtr = cursor;
  const st = wasm.mk_bsp_split_poly(
    plPtr,
    pplPtr,
    ptsPtr,
    poly.points.length,
    eps,
    settle ? 1 : 0,
    outIPtr,
    outFPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 4);
  const fl = iv[0] ?? 0;
  const bl = iv[1] ?? 0;
  const cl = iv[2] ?? 0;
  const aligned = (iv[3] ?? 0) !== 0;
  const total = (fl + bl + cl) * 3;
  const f = total > 0 ? new Float64Array(wasm.memory.buffer, outFPtr, total) : new Float64Array(0);
  let k = 0;
  const readPts = (n: number): [number, number, number][] => {
    const out: [number, number, number][] = [];
    for (let i = 0; i < n; i++) {
      out.push([f[k++] ?? 0, f[k++] ?? 0, f[k++] ?? 0]);
    }
    return out;
  };
  return ok({
    ...(fl > 0 ? { front: readPts(fl) } : {}),
    ...(bl > 0 ? { back: readPts(bl) } : {}),
    ...(cl > 0 ? { coplanar: readPts(cl) } : {}),
    aligned,
  });
}

export interface RustRemeshJobFlowAlong {
  readonly along: readonly [number, number, number];
}
export interface RustRemeshJobFlowAround {
  readonly around: {
    readonly axis: readonly [number, number, number];
    readonly center: readonly [number, number, number];
  };
}
export interface RustRemeshJobFlowFrom {
  readonly from: readonly [number, number, number];
}
export interface RustRemeshJobFlowCurve {
  readonly curve: readonly (readonly [number, number, number])[];
}
export type RustRemeshJobFlow =
  | RustRemeshJobFlowAlong
  | RustRemeshJobFlowAround
  | RustRemeshJobFlowFrom
  | RustRemeshJobFlowCurve;

export interface RustRemeshJobConfig {
  readonly operation: 'simplify' | 'isotropic' | 'tiling';
  readonly faces: readonly number[] | 'all';
  readonly constraints: {
    readonly boundary: 'free' | 'slide' | 'pin';
    readonly sharp: 'free' | 'slide' | 'pin';
    readonly seam: 'free' | 'slide' | 'pin';
    readonly material: 'free' | 'slide' | 'pin';
    readonly label: 'free' | 'slide' | 'pin';
  };
  readonly quadric?: 'plane' | 'volume' | 'attribute';
  readonly targetFaces?: number;
  readonly maxError?: number;
  readonly clearance?: number;
  readonly maxAspect?: number;
  readonly maxValence?: number;
  readonly silhouette?: {
    readonly eyes: readonly (readonly [number, number, number])[];
    readonly weight: number;
  };
  readonly targetEdgeLength?: number;
  readonly adaptive?: { readonly error: number; readonly minEdge: number };
  readonly iterations?: number;
  readonly smoothing?: number;
  readonly direction?: {
    readonly guides:
      | 'principal'
      | readonly {
          readonly faces?: readonly number[];
          readonly flow: RustRemeshJobFlow;
          readonly anisotropy?: number;
        }[];
    readonly anisotropy: number;
    readonly constrain?: readonly number[];
  };
}

export interface RustRemeshJobReport {
  readonly status: 'ok' | 'partial';
  readonly workSpent: number;
  readonly provenance: Int32Array;
  readonly locations: readonly [number, number, number][];
  readonly metrics: Record<string, number>;
}

function packRemeshScalars(config: RustRemeshJobConfig): number[] {
  return [
    config.targetFaces ?? Number.NaN,
    config.maxError ?? Number.NaN,
    config.clearance ?? Number.NaN,
    config.maxAspect ?? Number.NaN,
    config.maxValence ?? Number.NaN,
    config.silhouette?.weight ?? Number.NaN,
    config.targetEdgeLength ?? Number.NaN,
    config.adaptive?.error ?? Number.NaN,
    config.adaptive?.minEdge ?? Number.NaN,
    config.iterations ?? Number.NaN,
    config.smoothing ?? Number.NaN,
    config.direction?.anisotropy ?? Number.NaN,
  ];
}

function packRemeshGuides(dir: RustRemeshJobConfig['direction']): {
  dirMode: number;
  guideCount: number;
  guideMeta: number[];
  guideFaces: number[];
  guideF64: number[];
} {
  const guideMeta: number[] = [];
  const guideFaces: number[] = [];
  const guideF64: number[] = [];
  if (dir === undefined) {
    return { dirMode: 0, guideCount: 0, guideMeta, guideFaces, guideF64 };
  }
  if (dir.guides === 'principal') {
    return { dirMode: 1, guideCount: 0, guideMeta, guideFaces, guideF64 };
  }
  const curvePts: number[] = [];
  for (const g of dir.guides) {
    const fOff = guideFaces.length;
    const fLen = g.faces === undefined ? -1 : g.faces.length;
    if (g.faces !== undefined) {
      for (const fid of g.faces) guideFaces.push(fid);
    }
    let flowKind = 0;
    let v0: readonly [number, number, number] = [0, 0, 0];
    let v1: readonly [number, number, number] = [0, 0, 0];
    const cOff = curvePts.length / 3;
    let cLen = 0;
    if ('along' in g.flow) {
      flowKind = 0;
      v0 = g.flow.along;
    } else if ('around' in g.flow) {
      flowKind = 1;
      v0 = g.flow.around.axis;
      v1 = g.flow.around.center;
    } else if ('from' in g.flow) {
      flowKind = 2;
      v0 = g.flow.from;
    } else {
      flowKind = 3;
      cLen = g.flow.curve.length;
      for (const pt of g.flow.curve) curvePts.push(pt[0], pt[1], pt[2]);
    }
    guideMeta.push(flowKind, fOff, fLen, cOff, cLen);
    guideF64.push(g.anisotropy ?? Number.NaN, v0[0], v0[1], v0[2], v1[0], v1[1], v1[2]);
  }
  for (const x of curvePts) guideF64.push(x);
  return { dirMode: 2, guideCount: dir.guides.length, guideMeta, guideFaces, guideF64 };
}

const REMESH_OPTIONAL_METRICS: readonly (readonly [string, number])[] = [
  ['collapses', 4],
  ['blockedCollapses', 5],
  ['clearanceBlocked', 6],
  ['lastCollapseError', 7],
  ['stoppedByMaxError', 8],
  ['splits', 9],
  ['flips', 10],
  ['iterations', 11],
  ['normalFlipsPrevented', 12],
  ['passes', 13],
  ['prevented', 14],
  ['fieldConstrained', 15],
  ['fieldRoughness', 16],
  ['volumeBefore', 20],
  ['volumeAfter', 21],
  ['volumeChange', 22],
  ['edgeLengthMean', 23],
  ['edgeLengthMin', 24],
  ['edgeLengthMax', 25],
  ['edgesInRange', 26],
];

function readRemeshJobReport(
  wasm: ModelingKernelWasmExports,
  outMPtr: number,
): RustRemeshJobReport {
  const mv = new Float64Array(wasm.memory.buffer, outMPtr, 27);
  const status = (mv[0] ?? 0) === 0 ? 'ok' : 'partial';
  const workSpent = mv[1] ?? 0;
  const metrics: Record<string, number> = {
    trianglesBefore: mv[2] ?? 0,
    trianglesAfter: mv[3] ?? 0,
    hausdorff: mv[17] ?? 0,
    hausdorffMean: mv[18] ?? 0,
    hausdorffRelative: mv[19] ?? 0,
  };
  for (const [name, idx] of REMESH_OPTIONAL_METRICS) {
    const v = mv[idx] ?? Number.NaN;
    if (!Number.isNaN(v)) metrics[name] = v;
  }

  const provLen = wasm.mk_last_i32s_len();
  const provenance =
    provLen > 0
      ? new Int32Array(wasm.memory.buffer, wasm.mk_last_i32s_ptr(), provLen).slice()
      : new Int32Array(0);

  const blobLen = wasm.mk_last_blob_len();
  const locations: [number, number, number][] = [];
  if (blobLen >= 4) {
    const dv = new DataView(wasm.memory.buffer, wasm.mk_last_blob_ptr(), blobLen);
    const locCount = dv.getUint32(0, true);
    let off = 4;
    for (let i = 0; i < locCount; i++) {
      locations.push([
        dv.getFloat64(off, true),
        dv.getFloat64(off + 8, true),
        dv.getFloat64(off + 16, true),
      ]);
      off += 24;
    }
  }
  return { status, workSpent, provenance, locations, metrics };
}

export function rustExtRemeshJob(
  inputMesh: RustEditMesh,
  outMesh: RustEditMesh,
  config: RustRemeshJobConfig,
  workBudget: number,
): KernelResult<RustRemeshJobReport> {
  const wasm = inputMesh.wasm;
  const opKind = config.operation === 'simplify' ? 0 : config.operation === 'isotropic' ? 1 : 2;
  const quadricKind = config.quadric === 'plane' ? 0 : config.quadric === 'attribute' ? 2 : 1;
  const lvl = (l: 'free' | 'slide' | 'pin') => (l === 'free' ? 0 : l === 'pin' ? 2 : 1);
  const cBits =
    lvl(config.constraints.boundary) |
    (lvl(config.constraints.sharp) << 2) |
    (lvl(config.constraints.seam) << 4) |
    (lvl(config.constraints.material) << 6) |
    (lvl(config.constraints.label) << 8);

  const isAll = config.faces === 'all';
  const facesArr = isAll ? [] : config.faces;
  const scalars = packRemeshScalars(config);
  const eyesFlat: number[] = [];
  for (const e of config.silhouette?.eyes ?? []) eyesFlat.push(e[0], e[1], e[2]);
  const constrainArr = config.direction?.constrain ?? [];
  const { dirMode, guideCount, guideMeta, guideFaces, guideF64 } = packRemeshGuides(
    config.direction,
  );

  const facesBytes = align8(Math.max(8, facesArr.length * 4));
  const scBytes = align8(12 * 8);
  const eyesBytes = align8(Math.max(8, eyesFlat.length * 8));
  const conBytes = align8(Math.max(8, constrainArr.length * 4));
  const gmBytes = align8(Math.max(8, guideMeta.length * 4));
  const gfBytes = align8(Math.max(8, guideFaces.length * 4));
  const g64Bytes = align8(Math.max(8, guideF64.length * 8));
  const outMBytes = align8(27 * 8);

  const base = align8(
    wasm.mk_scratch_ensure(
      facesBytes + scBytes + eyesBytes + conBytes + gmBytes + gfBytes + g64Bytes + outMBytes + 64,
    ),
  );
  let cursor = base;
  const facesPtr = cursor;
  writeI32(wasm, facesPtr, facesArr);
  cursor += facesBytes;
  const scPtr = cursor;
  writeF64(wasm, scPtr, scalars);
  cursor += scBytes;
  const eyesPtr = cursor;
  writeF64(wasm, eyesPtr, eyesFlat);
  cursor += eyesBytes;
  const conPtr = cursor;
  writeI32(wasm, conPtr, constrainArr);
  cursor += conBytes;
  const gmPtr = cursor;
  writeI32(wasm, gmPtr, guideMeta);
  cursor += gmBytes;
  const gfPtr = cursor;
  writeI32(wasm, gfPtr, guideFaces);
  cursor += gfBytes;
  const g64Ptr = cursor;
  writeF64(wasm, g64Ptr, guideF64);
  cursor += g64Bytes;
  const outMPtr = cursor;

  const st = wasm.mk_remesh_job(
    inputMesh.rawHandle,
    outMesh.rawHandle,
    opKind,
    quadricKind,
    cBits,
    facesPtr,
    isAll ? 0xffffffff : facesArr.length,
    scPtr,
    eyesPtr,
    eyesFlat.length / 3,
    dirMode,
    conPtr,
    constrainArr.length,
    guideCount,
    gmPtr,
    gfPtr,
    guideFaces.length,
    g64Ptr,
    guideF64.length,
    workBudget,
    outMPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  outMesh.syncAfterExternalWrite();
  return ok(readRemeshJobReport(wasm, outMPtr));
}

export interface RustFullOpError {
  readonly code: string;
  readonly message: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export interface RustBevelFullReport {
  readonly counts: Record<string, number>;
  readonly created: Record<string, number[]>;
  readonly requested: number;
  readonly totalEdges: number;
  readonly clampedCount: number;
  readonly minWidth: number;
  readonly clampedEdges: readonly {
    readonly from: [number, number, number];
    readonly to: [number, number, number];
    readonly width: number;
  }[];
  readonly crossingTotal: number;
  readonly crossingPairs: readonly [number, number][];
  readonly crossingPoints: readonly [number, number, number][];
  readonly planarizedFaces: number;
  readonly channels: readonly string[];
}

export interface RustPanelLineFullReport {
  readonly counts: Record<string, number>;
  readonly bevel: RustBevelFullReport | null;
  readonly offDepthFaces: number;
  readonly bentEndFaces: number;
  readonly volumeChangeWarn: number | null;
}

function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  const bytes = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

export function rustExtBevelFull(
  mesh: RustEditMesh,
  edges: readonly number[],
  options: {
    readonly width: number;
    readonly segments: number;
    readonly material?: number;
    readonly tolerance: number;
    readonly label: number;
    readonly tag: number;
    readonly perEdge?: readonly {
      readonly edge: number;
      readonly width: number;
      readonly role?: string;
    }[];
  },
): KernelResult<
  | { readonly ok: true; readonly report: RustBevelFullReport }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const pe = options.perEdge ?? [];
  const rolesStr = pe.length > 0 ? pe.map((p) => p.role ?? '').join('\0') : '';
  const rolesBytes = rolesStr.length > 0 ? new TextEncoder().encode(rolesStr) : new Uint8Array(0);

  const eBytes = align8(Math.max(4, edges.length * 4));
  const peIdBytes = align8(Math.max(4, pe.length * 4));
  const peWBytes = align8(Math.max(8, pe.length * 8));
  const rBytes = align8(Math.max(4, rolesBytes.length));
  const base = align8(wasm.mk_scratch_ensure(eBytes + peIdBytes + peWBytes + rBytes + 16));
  const ePtr = base;
  const peIdPtr = ePtr + eBytes;
  const peWPtr = peIdPtr + peIdBytes;
  const rPtr = peWPtr + peWBytes;

  if (edges.length > 0) writeI32(wasm, ePtr, edges);
  if (pe.length > 0) {
    writeI32(
      wasm,
      peIdPtr,
      pe.map((p) => p.edge),
    );
    writeF64(
      wasm,
      peWPtr,
      pe.map((p) => p.width),
    );
  }
  if (rolesBytes.length > 0) {
    new Uint8Array(wasm.memory.buffer, rPtr, rolesBytes.length).set(rolesBytes);
  }

  const st = wasm.mk_bevel_full(
    mesh.rawHandle,
    ePtr,
    edges.length,
    options.width,
    options.segments,
    options.material !== undefined ? 1 : 0,
    options.material ?? 0,
    options.tolerance,
    options.label,
    options.tag,
    peIdPtr,
    peWPtr,
    pe.length,
    rPtr,
    rolesBytes.length,
  );
  if (st < 0) return err(readKernelError(wasm));
  mesh.syncAfterExternalWrite();
  if (st === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  }
  return ok({ ok: true, report: readLastBlobJson<RustBevelFullReport>(wasm) });
}

export function rustExtPanelLineFull(
  mesh: RustEditMesh,
  target:
    | { readonly kind: 'edges'; readonly edges: readonly number[] }
    | {
        readonly kind: 'plane';
        readonly faces: readonly number[];
        readonly point: readonly [number, number, number];
        readonly normal: readonly [number, number, number];
      },
  options: {
    readonly width: number;
    readonly depth: number;
    readonly profile: 'square' | 'v' | 'u';
    readonly material?: number;
    readonly tolerance: number;
    readonly label: number;
    readonly tag: number;
  },
): KernelResult<
  | { readonly ok: true; readonly report: RustPanelLineFullReport }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const ids = target.kind === 'edges' ? target.edges : target.faces;
  const idsPtr = align8(wasm.mk_scratch_ensure(Math.max(4, ids.length * 4) + 8));
  if (ids.length > 0) writeI32(wasm, idsPtr, ids);
  const pt = target.kind === 'plane' ? target.point : ([0, 0, 0] as const);
  const nm = target.kind === 'plane' ? target.normal : ([0, 0, 0] as const);
  const profCode = options.profile === 'v' ? 1 : options.profile === 'u' ? 2 : 0;

  const st = wasm.mk_panel_line_full(
    mesh.rawHandle,
    target.kind === 'edges' ? 0 : 1,
    idsPtr,
    ids.length,
    pt[0],
    pt[1],
    pt[2],
    nm[0],
    nm[1],
    nm[2],
    options.width,
    options.depth,
    profCode,
    options.material !== undefined ? 1 : 0,
    options.material ?? 0,
    options.tolerance,
    options.label,
    options.tag,
  );
  if (st < 0) return err(readKernelError(wasm));
  mesh.syncAfterExternalWrite();
  if (st === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  }
  return ok({ ok: true, report: readLastBlobJson<RustPanelLineFullReport>(wasm) });
}

export interface RustUnitOffsetsReport {
  readonly unit: readonly [number, number, number, number][];
  readonly mitered: readonly number[];
}

export interface RustShellDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail: Record<string, unknown>;
}

export interface RustShellFullReport {
  readonly counts: Record<string, number>;
  readonly inner: readonly number[];
  readonly rims: readonly number[];
  readonly diagnostics: readonly RustShellDiagnostic[];
  readonly bevel: RustBevelFullReport | null;
}

export function rustExtUnitOffsetsFull(
  mesh: RustEditMesh,
  faces: readonly number[],
): KernelResult<
  | { readonly ok: true; readonly report: RustUnitOffsetsReport }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const fPtr = align8(wasm.mk_scratch_ensure(Math.max(4, faces.length * 4) + 8));
  if (faces.length > 0) writeI32(wasm, fPtr, faces);
  const st = wasm.mk_unit_offsets_full(mesh.rawHandle, fPtr, faces.length);
  if (st < 0) return err(readKernelError(wasm));
  if (st === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  }
  return ok({ ok: true, report: readLastBlobJson<RustUnitOffsetsReport>(wasm) });
}

export function rustExtShellFull(
  mesh: RustEditMesh,
  faces: readonly number[],
  open: readonly number[],
  options: {
    readonly thickness: number;
    readonly direction: 'in' | 'out' | 'both';
    readonly clamp: boolean;
    readonly taper?: number;
    readonly label: number;
    readonly tolerance: number;
    readonly folds?: readonly {
      readonly reach: number;
      readonly depth: number;
      readonly radius: number;
      readonly round: number;
      readonly at?: readonly number[];
    }[];
  },
): KernelResult<
  | { readonly ok: true; readonly report: RustShellFullReport }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wasm = mesh.wasm;
  const folds = options.folds ?? [];
  const foldF64: number[] = [];
  const foldSpans: number[] = [];
  const foldAtFaces: number[] = [];
  for (const fold of folds) {
    foldF64.push(fold.reach, fold.depth, fold.radius, fold.round);
    if (fold.at === undefined) {
      foldSpans.push(-1, 0);
    } else {
      foldSpans.push(foldAtFaces.length, fold.at.length);
      for (const f of fold.at) foldAtFaces.push(f);
    }
  }

  const fBytes = align8(Math.max(4, faces.length * 4));
  const oBytes = align8(Math.max(4, open.length * 4));
  const ffBytes = align8(Math.max(8, foldF64.length * 8));
  const fsBytes = align8(Math.max(4, foldSpans.length * 4));
  const faBytes = align8(Math.max(4, foldAtFaces.length * 4));
  const base = align8(wasm.mk_scratch_ensure(fBytes + oBytes + ffBytes + fsBytes + faBytes + 16));
  const fPtr = base;
  const oPtr = fPtr + fBytes;
  const ffPtr = oPtr + oBytes;
  const fsPtr = ffPtr + ffBytes;
  const faPtr = fsPtr + fsBytes;

  if (faces.length > 0) writeI32(wasm, fPtr, faces);
  if (open.length > 0) writeI32(wasm, oPtr, open);
  if (foldF64.length > 0) writeF64(wasm, ffPtr, foldF64);
  if (foldSpans.length > 0) writeI32(wasm, fsPtr, foldSpans);
  if (foldAtFaces.length > 0) writeI32(wasm, faPtr, foldAtFaces);

  const dirCode = options.direction === 'out' ? 1 : options.direction === 'both' ? 2 : 0;
  const st = wasm.mk_shell_full(
    mesh.rawHandle,
    fPtr,
    faces.length,
    oPtr,
    open.length,
    options.thickness,
    dirCode,
    options.clamp ? 1 : 0,
    options.taper !== undefined ? 1 : 0,
    options.taper ?? 0,
    options.label,
    options.tolerance,
    folds.length,
    ffPtr,
    fsPtr,
    faPtr,
    foldAtFaces.length,
  );
  if (st < 0) return err(readKernelError(wasm));
  mesh.syncAfterExternalWrite();
  if (st === 1) {
    return ok({ ok: false, error: readLastBlobJson<RustFullOpError>(wasm) });
  }
  return ok({ ok: true, report: readLastBlobJson<RustShellFullReport>(wasm) });
}

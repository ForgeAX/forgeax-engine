import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import { reviveNumber, textDecoder, textEncoder } from './ffi-codec';
import {
  align4,
  align8,
  type KernelDeformReport,
  readDeformReport,
  readF64Tuples3,
  readI32Slice,
  writeF64,
  writeI32,
} from './ops-ext';
import { invokeModelingRpc, invokeModelingRpcRaw, WireEncoder } from './protocol';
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

function decodeBooleanJobResponse(raw: Uint8Array, maxLoc: number): RustBooleanJobReport {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const fCount = 1 + maxLoc * 3;
  const f = new Float64Array(fCount);
  let off = 0;
  for (let i = 0; i < fCount; i++, off += 8) f[i] = dv.getFloat64(off, true);
  const iCount = 24 + maxLoc * 2;
  const iv = new Int32Array(iCount);
  for (let i = 0; i < iCount; i++, off += 4) iv[i] = dv.getInt32(off, true);
  const provLen = dv.getUint32(off, true);
  off += 4;
  const provAll = new Int32Array(provLen);
  for (let i = 0; i < provLen; i++, off += 4) provAll[i] = dv.getInt32(off, true);

  const outputCount = iv[2] ?? 1;
  const locCount = Math.min(maxLoc, iv[3] ?? 0);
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
  const opCode =
    operation === 'union'
      ? 0
      : operation === 'difference'
        ? 1
        : operation === 'intersection'
          ? 2
          : 3;
  const req = new WireEncoder(49)
    .u64(meshA.rawHandle)
    .u64(meshB.rawHandle)
    .u64(outMesh0.rawHandle)
    .u64(splitMesh !== undefined ? splitMesh.rawHandle : 0n)
    .u8(opCode)
    .f64(tolerance)
    .f64(workBudget)
    .finish();
  const res = invokeModelingRpcRaw('rpc.ops_job.boolean_job', req, meshA.wasm);
  outMesh0.syncAfterExternalWrite();
  if (splitMesh !== undefined) splitMesh.syncAfterExternalWrite();
  if (!res.ok) return res;
  return ok(decodeBooleanJobResponse(res.value, MAX_LOC));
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
  const req = new WireEncoder(24).u64(mesh.rawHandle).f64(eps).f64(workBudget).finish();
  const res = invokeModelingRpcRaw('rpc.ops_job.boolean_cavity_fault', req, mesh.wasm);
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  if (dv.getInt32(0, true) === 0) return ok(undefined);
  const kind = CAVITY_FAULT_KINDS[dv.getInt32(4, true)] ?? 'flat';
  return ok({
    kind,
    component: dv.getInt32(8, true),
    polygons: dv.getInt32(12, true),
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
  let totalIds = 0;
  for (const lp of ids) totalIds += lp.length;
  const enc = new WireEncoder(16 + ids.length * 8 + totalIds * 4 + positions.length * 24)
    .u32(ids.length)
    .u32(positions.length)
    .f64(eps);
  for (const lp of ids) enc.u32(lp.length);
  for (const lp of ids) {
    for (const v of lp) enc.i32(v);
  }
  for (const s of sources) enc.i32(s);
  for (const p of positions) enc.vec3(p);

  const res = invokeModelingRpcRaw('rpc.ops_job.boolean_close_soup', enc.finish(), wasmMesh.wasm);
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  const loopCount = dv.getInt32(0, true);
  const slivers = dv.getInt32(4, true);
  const inserted = dv.getInt32(8, true);
  const collapsed = dv.getInt32(12, true);
  const packedLen = dv.getUint32(16, true);
  const packed = new Int32Array(packedLen);
  let off = 20;
  for (let i = 0; i < packedLen; i++, off += 4) packed[i] = dv.getInt32(off, true);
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
  const enc = new WireEncoder(80 + poly.points.length * 24)
    .vec3(plane.n)
    .f64(plane.w)
    .vec3(poly.plane.n)
    .f64(poly.plane.w)
    .u32(poly.points.length)
    .u8(settle ? 1 : 0)
    .f64(eps);
  for (const p of poly.points) enc.vec3(p);

  const res = invokeModelingRpcRaw('rpc.ops_job.bsp_split_poly', enc.finish(), wasmMesh.wasm);
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  const fl = dv.getInt32(0, true);
  const bl = dv.getInt32(4, true);
  const cl = dv.getInt32(8, true);
  const aligned = dv.getInt32(12, true) !== 0;
  let off = 16;
  const readPts = (n: number): [number, number, number][] => {
    const out: [number, number, number][] = [];
    for (let i = 0; i < n; i++) {
      out.push([
        dv.getFloat64(off, true),
        dv.getFloat64(off + 8, true),
        dv.getFloat64(off + 16, true),
      ]);
      off += 24;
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

function decodeRemeshJobResponse(raw: Uint8Array): RustRemeshJobReport {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const mv = new Float64Array(27);
  let off = 0;
  for (let i = 0; i < 27; i++, off += 8) mv[i] = dv.getFloat64(off, true);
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

  const provLen = dv.getUint32(off, true);
  off += 4;
  const provenance = new Int32Array(provLen);
  for (let i = 0; i < provLen; i++, off += 4) provenance[i] = dv.getInt32(off, true);

  const locCount = dv.getUint32(off, true);
  off += 4;
  const locations: [number, number, number][] = [];
  for (let i = 0; i < locCount; i++) {
    locations.push([
      dv.getFloat64(off, true),
      dv.getFloat64(off + 8, true),
      dv.getFloat64(off + 16, true),
    ]);
    off += 24;
  }
  return { status, workSpent, provenance, locations, metrics };
}

export function rustExtRemeshJob(
  inputMesh: RustEditMesh,
  outMesh: RustEditMesh,
  config: RustRemeshJobConfig,
  workBudget: number,
): KernelResult<RustRemeshJobReport> {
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
  const eyes = config.silhouette?.eyes ?? [];
  const constrainArr = config.direction?.constrain ?? [];
  const { dirMode, guideCount, guideMeta, guideFaces, guideF64 } = packRemeshGuides(
    config.direction,
  );

  const enc = new WireEncoder(256 + facesArr.length * 4 + guideF64.length * 8)
    .u64(inputMesh.rawHandle)
    .u64(outMesh.rawHandle)
    .u8(opKind)
    .u8(quadricKind)
    .u8(dirMode)
    .u32(cBits)
    .u32(isAll ? 0xffffffff : facesArr.length);
  if (!isAll) {
    for (const f of facesArr) enc.i32(f);
  }
  for (const s of scalars) enc.f64(s);
  enc.u32(eyes.length);
  for (const e of eyes) enc.vec3(e);
  enc.u32(constrainArr.length);
  for (const c of constrainArr) enc.i32(c);
  enc.u32(guideCount);
  for (const gm of guideMeta) enc.i32(gm);
  enc.u32(guideFaces.length);
  for (const gf of guideFaces) enc.i32(gf);
  enc.u32(guideF64.length);
  for (const gv of guideF64) enc.f64(gv);
  enc.f64(workBudget);

  const res = invokeModelingRpcRaw('rpc.ops_job.remesh_job', enc.finish(), inputMesh.wasm);
  if (!res.ok) return res;
  outMesh.syncAfterExternalWrite();
  return ok(decodeRemeshJobResponse(res.value));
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
  const pe = options.perEdge ?? [];
  const rolesStr = pe.length > 0 ? pe.map((p) => p.role ?? '').join('\0') : '';
  const rolesBytes = rolesStr.length > 0 ? textEncoder.encode(rolesStr) : new Uint8Array(0);

  const enc = new WireEncoder(64 + edges.length * 4 + pe.length * 12 + rolesBytes.byteLength)
    .u64(mesh.rawHandle)
    .f64(options.width)
    .u32(options.segments)
    .u8(options.material !== undefined ? 1 : 0)
    .i32(options.material ?? 0)
    .f64(options.tolerance)
    .i32(options.label)
    .i32(options.tag)
    .u32(edges.length);
  for (const e of edges) enc.i32(e);
  enc.u32(pe.length);
  for (const p of pe) enc.i32(p.edge);
  for (const p of pe) enc.f64(p.width);
  enc.blob(rolesBytes);

  const res = invokeModelingRpc('rpc.ops_job.bevel_full', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  mesh.syncAfterExternalWrite();
  const parsed = JSON.parse(textDecoder.decode(res.value.bytes), reviveNumber);
  if (res.value.status === 1) {
    return ok({ ok: false, error: parsed as RustFullOpError });
  }
  return ok({ ok: true, report: parsed as RustBevelFullReport });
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
  const ids = target.kind === 'edges' ? target.edges : target.faces;
  const pt = target.kind === 'plane' ? target.point : ([0, 0, 0] as const);
  const nm = target.kind === 'plane' ? target.normal : ([0, 0, 0] as const);
  const profCode = options.profile === 'v' ? 1 : options.profile === 'u' ? 2 : 0;

  const enc = new WireEncoder(112 + ids.length * 4)
    .u64(mesh.rawHandle)
    .u32(target.kind === 'edges' ? 0 : 1)
    .u32(ids.length);
  for (const id of ids) enc.i32(id);
  enc
    .vec3(pt)
    .vec3(nm)
    .f64(options.width)
    .f64(options.depth)
    .u32(profCode)
    .u8(options.material !== undefined ? 1 : 0)
    .i32(options.material ?? 0)
    .f64(options.tolerance)
    .i32(options.label)
    .i32(options.tag);

  const res = invokeModelingRpc('rpc.ops_job.panel_line_full', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  mesh.syncAfterExternalWrite();
  const parsed = JSON.parse(textDecoder.decode(res.value.bytes), reviveNumber);
  if (res.value.status === 1) {
    return ok({ ok: false, error: parsed as RustFullOpError });
  }
  return ok({ ok: true, report: parsed as RustPanelLineFullReport });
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
  const enc = new WireEncoder(12 + faces.length * 4).u64(mesh.rawHandle).u32(faces.length);
  for (const f of faces) enc.i32(f);
  const res = invokeModelingRpc('rpc.ops_job.unit_offsets_full', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  const parsed = JSON.parse(textDecoder.decode(res.value.bytes), reviveNumber);
  if (res.value.status === 1) {
    return ok({ ok: false, error: parsed as RustFullOpError });
  }
  return ok({ ok: true, report: parsed as RustUnitOffsetsReport });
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
  const dirCode = options.direction === 'out' ? 1 : options.direction === 'both' ? 2 : 0;
  const enc = new WireEncoder(
    64 + faces.length * 4 + open.length * 4 + foldF64.length * 8 + foldAtFaces.length * 4,
  )
    .u64(mesh.rawHandle)
    .u32(faces.length);
  for (const f of faces) enc.i32(f);
  enc.u32(open.length);
  for (const o of open) enc.i32(o);
  enc
    .f64(options.thickness)
    .u32(dirCode)
    .u8(options.clamp ? 1 : 0)
    .u8(options.taper !== undefined ? 1 : 0)
    .f64(options.taper ?? 0)
    .i32(options.label)
    .f64(options.tolerance)
    .u32(folds.length);
  for (const fv of foldF64) enc.f64(fv);
  for (const fs of foldSpans) enc.i32(fs);
  enc.u32(foldAtFaces.length);
  for (const fa of foldAtFaces) enc.i32(fa);

  const res = invokeModelingRpc('rpc.ops_job.shell_full', enc.finish(), mesh.wasm);
  if (!res.ok) return res;
  mesh.syncAfterExternalWrite();
  const parsed = JSON.parse(textDecoder.decode(res.value.bytes), reviveNumber);
  if (res.value.status === 1) {
    return ok({ ok: false, error: parsed as RustFullOpError });
  }
  return ok({ ok: true, report: parsed as RustShellFullReport });
}

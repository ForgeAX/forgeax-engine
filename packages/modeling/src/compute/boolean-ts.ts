import { err, ok, type Result } from '@forgeax/engine-types';
import {
  rustExtBooleanCavityFault,
  rustExtBooleanCloseSoup,
  rustExtBooleanJob,
} from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';
import { decodeSnapshot, encodeSnapshot } from '../fxem';
import { type Tuple3, triangulateLoop } from '../geom';
import { EditMesh, NONE } from '../mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from '../mesh-store-rust';
import type {
  BackendOutput,
  BooleanJobParams,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  ComputeLocation,
  FaceProvenance,
  WorkMeter,
} from './job';
import { TS_KERNEL_DIGEST } from './kernel-digest';
import { runRegion } from './region-ts';

/** Cache identity of the built-in backend, derived from its source (see kernel-digest.ts). */
export const TS_BACKEND_IDENTITY = `forgeax-modeling-ts@${TS_KERNEL_DIGEST}`;

/**
 * Canonical triangulation of every face of a decoded FXEM mesh, as triples of
 * half-edges: the same ear-clipping rule export uses, from each face's first
 * (canonical) corner. Both backends and the front end share it, so a triangle index
 * in the provenance means the same triangle everywhere. Undefined when a face
 * overlaps itself in its best-fit plane.
 */
export function jobTriangles(mesh: EditMesh): (number[][] | undefined)[] {
  return mesh.faces().map((f) => {
    const halves = mesh.faceHalves(f);
    const indices = triangulateLoop(halves.map((h) => mesh.position(mesh.hVert[h] as number)));
    if (indices === undefined) return undefined;
    const out: number[][] = [];
    for (let i = 0; i < indices.length; i += 3) {
      out.push([0, 1, 2].map((k) => halves[indices[i + k] as number] as number));
    }
    return out;
  });
}

/** A component the evaluation cannot represent as a solid with voids. */
export interface CavityFault {
  readonly kind: 'nested' | 'flat' | 'orphan' | 'touching' | 'crossing';
  readonly component: number;
  readonly polygons: number;
}

function mapBooleanKernelError(
  error: { readonly code: string; readonly field: string; readonly message: string },
  work: WorkMeter,
): ModelingError {
  if (error.code === 'kernel-precondition' && error.field === 'work-budget') {
    work.spend(Math.max(1, work.budget - work.units + 1));
    if (work.failure !== undefined) return work.failure;
    return modelingError('model-work-budget', 'compute job stays within its work budget', {
      budget: work.budget,
    });
  }
  if (error.code === 'kernel-degenerate' && error.field === 'operand-face') {
    const m = /(\d+):(\d+)/.exec(error.message);
    const operand = m !== null ? Number.parseInt(m[1] ?? '0', 10) : 0;
    const face = m !== null ? Number.parseInt(m[2] ?? '0', 10) : 0;
    return modelingError(
      'model-degenerate',
      'every operand face can be triangulated in its best-fit plane',
      { operand, face },
      'the face overlaps itself; split or rebuild it before the boolean',
    );
  }
  return kernelErrorToModelingError(error as Parameters<typeof kernelErrorToModelingError>[0]);
}

/** Judge the shells of one operand using the Rust BSP cavity classifier. */
export function cavityFault(
  mesh: EditMesh,
  eps: number,
  work: WorkMeter,
): Result<CavityFault | undefined, ModelingError> {
  const decoded = decodeSnapshot(encodeSnapshot(mesh));
  if (!decoded.ok) return decoded;
  const synced = syncTsToRust(decoded.value);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const remaining = Math.max(0, work.budget - work.units);
    const res = rustExtBooleanCavityFault(store.rustMesh, eps, remaining);
    if (!res.ok) return err(mapBooleanKernelError(res.error, work));
    return ok(res.value);
  } finally {
    store.dispose();
  }
}

/** Close a welded polygon soup via the Rust seam-closing pass (`close_soup`). */
export function closeSoup(
  ids: readonly (readonly number[])[],
  sources: readonly number[],
  positions: readonly Tuple3[],
  eps: number,
): {
  loops: { loop: number[]; source: number }[];
  slivers: number;
  inserted: number;
  collapsed: number;
} {
  const storeRes = syncTsToRust(new EditMesh());
  if (!storeRes.ok) throw storeRes.error;
  const store = storeRes.value;
  try {
    const res = rustExtBooleanCloseSoup(store.rustMesh, ids, sources, positions, eps);
    if (!res.ok) throw new Error(res.error.message);
    return {
      loops: res.value.loops.map((l) => ({ loop: [...l.loop], source: l.source })),
      slivers: res.value.slivers,
      inserted: res.value.inserted,
      collapsed: res.value.collapsed,
    };
  } finally {
    store.dispose();
  }
}

function packOutput(
  store: RustEditMeshStore,
  rawProv: {
    readonly operand: Uint8Array;
    readonly face: Int32Array;
    readonly triangle: Int32Array;
  },
): { readonly bytes: Uint8Array; readonly provenance: FaceProvenance } {
  const mesh = new EditMesh();
  syncRustToTs(store, mesh);
  const live = mesh.faces();
  const { mesh: compacted, faceMap } = mesh.compact();
  const count = compacted.faceHighWater;
  const provenance: FaceProvenance = {
    operand: new Uint8Array(count),
    face: new Int32Array(count),
    triangle: new Int32Array(count),
  };
  for (let i = 0; i < live.length; i++) {
    const f = live[i] as number;
    const g = faceMap[f] as number;
    if (g === NONE) continue;
    provenance.operand[g] = rawProv.operand[i] ?? 0;
    provenance.face[g] = rawProv.face[i] ?? 0;
    provenance.triangle[g] = rawProv.triangle[i] ?? 0;
  }
  return { bytes: encodeSnapshot(compacted), provenance };
}

function runBoolean(
  request: ComputeJobRequest<'boolean'>,
  work: WorkMeter,
): Result<BackendOutput<'boolean'>, ModelingError> {
  const params: BooleanJobParams = request.params;
  if (!Number.isFinite(params.tolerance) || params.tolerance <= 0) {
    return err(
      modelingError('model-invalid-argument', 'tolerance is a positive number', {
        tolerance: params.tolerance,
      }),
    );
  }
  if (request.inputs.length !== 2) {
    return err(
      modelingError('model-invalid-argument', 'a boolean job has two FXEM inputs', {
        inputs: request.inputs.length,
      }),
    );
  }
  const decA = decodeSnapshot(request.inputs[0] as Uint8Array);
  if (!decA.ok) return decA;
  const decB = decodeSnapshot(request.inputs[1] as Uint8Array);
  if (!decB.ok) return decB;
  const storeARes = syncTsToRust(decA.value);
  if (!storeARes.ok) return storeARes;
  const storeA = storeARes.value;
  const storeBRes = syncTsToRust(decB.value);
  if (!storeBRes.ok) {
    storeA.dispose();
    return storeBRes;
  }
  const storeB = storeBRes.value;
  const out0Res = syncTsToRust(new EditMesh());
  if (!out0Res.ok) {
    storeA.dispose();
    storeB.dispose();
    return out0Res;
  }
  const out0 = out0Res.value;
  let out1: RustEditMeshStore | undefined;
  if (params.operation === 'split') {
    const out1Res = syncTsToRust(new EditMesh());
    if (!out1Res.ok) {
      storeA.dispose();
      storeB.dispose();
      out0.dispose();
      return out1Res;
    }
    out1 = out1Res.value;
  }
  try {
    const remaining = Math.max(0, work.budget - work.units);
    const res = rustExtBooleanJob(
      storeA.rustMesh,
      storeB.rustMesh,
      params.operation,
      params.tolerance,
      remaining,
      out0.rustMesh,
      out1?.rustMesh,
    );
    if (!res.ok) return err(mapBooleanKernelError(res.error, work));
    if (!work.spend(res.value.workSpent)) return err(work.failure as ModelingError);
    const rep = res.value;
    const stores = out1 !== undefined ? [out0, out1] : [out0];
    const outputs: Uint8Array[] = [];
    const provenance: FaceProvenance[] = [];
    const metrics: Record<string, number> = {
      inputTriangles: rep.inputTriangles,
      toolComponents: rep.toolComponents,
    };
    const opPrefixes = rep.outputs.length === 1 ? [''] : ['difference.', 'intersection.'];
    for (let k = 0; k < rep.outputs.length; k++) {
      const item = rep.outputs[k];
      const store = stores[k];
      if (item === undefined || store === undefined) continue;
      const packed = packOutput(store, item.provenance);
      outputs.push(packed.bytes);
      provenance.push(packed.provenance);
      const prefix = opPrefixes[k] ?? '';
      for (const [key, value] of Object.entries(item.metrics)) {
        metrics[`${prefix}${key}`] = value;
      }
    }
    const locations: ComputeLocation[] = rep.locations.map((l) => ({
      reason: l.reason,
      position: [l.position[0], l.position[1], l.position[2]] as Tuple3,
      detail: { output: l.output },
    }));
    const broken = rep.outputs.some(
      (item) => item.metrics.openEdges > 0 || item.metrics.nonManifold > 0,
    );
    return ok({
      status: broken ? 'partial' : 'ok',
      outputs,
      provenance,
      metrics,
      locations,
    });
  } finally {
    storeA.dispose();
    storeB.dispose();
    out0.dispose();
    out1?.dispose();
  }
}

/** Built-in `boolean` (Rust BSP CSG) and `region` compute backend. */
export const tsBackend: ComputeBackend = {
  name: 'ts',
  identity: TS_BACKEND_IDENTITY,
  supports: (kind: ComputeJobKind) => kind === 'boolean' || kind === 'region',
  quality: () => 'baseline',
  run<K extends ComputeJobKind>(
    request: ComputeJobRequest<K>,
    work: WorkMeter,
  ): Result<BackendOutput<K>, ModelingError> {
    const out =
      request.kind === 'region'
        ? runRegion(request as ComputeJobRequest<'region'>, work)
        : runBoolean(request as ComputeJobRequest<'boolean'>, work);
    return out as Result<BackendOutput<K>, ModelingError>;
  },
};

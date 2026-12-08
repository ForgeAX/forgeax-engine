import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustFullOpError,
  rustExtBooleanCloseSoup,
  rustFxemBooleanJob,
  rustFxemCavityFault,
} from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { encodeSnapshot } from '../fxem';
import { type Tuple3, triangulateLoop } from '../geom';
import { EditMesh } from '../mesh';
import { kernelErrorToModelingError, syncTsToRust } from '../mesh-store-rust';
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

function mapBooleanOpError(error: RustFullOpError, work: WorkMeter): ModelingError {
  if (error.code === 'model-work-budget') {
    work.spend(Math.max(1, work.budget - work.units + 1));
    if (work.failure !== undefined) return work.failure;
  }
  return fullOpErrorToModelingError(error);
}

/** Judge the shells of one operand using the Rust FXEM-direct BSP cavity classifier. */
export function cavityFault(
  mesh: EditMesh,
  eps: number,
  work: WorkMeter,
): Result<CavityFault | undefined, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const bytes = encodeSnapshot(mesh);
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemCavityFault(bytes, eps, remaining);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(mapBooleanOpError(res.value.error, work));
  return ok(res.value.value);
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

function runBoolean(
  request: ComputeJobRequest<'boolean'>,
  work: WorkMeter,
): Result<BackendOutput<'boolean'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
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
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemBooleanJob(request.inputs[0] as Uint8Array, request.inputs[1] as Uint8Array, {
    operation: params.operation,
    tolerance: params.tolerance,
    workBudget: remaining,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(mapBooleanOpError(res.value.error, work));
  const rep = res.value.value;
  if (!work.spend(rep.workSpent)) return err(work.failure as ModelingError);
  const provenance: FaceProvenance[] = rep.provenance.map((p) => ({
    operand: p.operand,
    face: p.face,
    triangle: p.triangle,
  }));
  const locations: ComputeLocation[] = rep.locations.map((l) => ({
    reason: l.reason as ComputeLocation['reason'],
    position: [l.position[0], l.position[1], l.position[2]] as Tuple3,
    ...(l.detail === undefined ? {} : { detail: l.detail }),
  }));
  return ok({
    status: rep.status,
    outputs: [...rep.outputs],
    provenance,
    metrics: rep.metrics,
    locations,
  });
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

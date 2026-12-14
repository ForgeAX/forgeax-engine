import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustFxemRemeshDirection,
  type RustFxemRemeshFlow,
  type RustFxemRemeshParams,
  rustFxemRemeshJob,
} from '@forgeax/modeling-kernel/poly';
import { fullOpErrorToModelingError } from '../bevel';
import type { ModelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type {
  BackendOutput,
  ComputeJobRequest,
  ComputeLocation,
  RemeshDirection,
  WorkMeter,
} from './job';
import type { Flow } from './line-field';

function toRustFlow(flow: Flow): RustFxemRemeshFlow {
  if ('along' in flow) return { kind: 'along', dir: flow.along };
  if ('around' in flow) {
    return { kind: 'around', axis: flow.around.axis, center: flow.around.center };
  }
  if ('from' in flow) return { kind: 'from', origin: flow.from };
  return { kind: 'curve', points: flow.curve };
}

function toRustDirection(dir: RemeshDirection): RustFxemRemeshDirection {
  return {
    guides:
      dir.guides === 'principal'
        ? 'principal'
        : dir.guides.map((g) => ({
            ...(g.faces === undefined ? {} : { faces: g.faces }),
            flow: toRustFlow(g.flow),
            ...(g.anisotropy === undefined ? {} : { anisotropy: g.anisotropy }),
          })),
    anisotropy: dir.anisotropy,
    ...(dir.constrain === undefined ? {} : { constrain: dir.constrain }),
  };
}

/**
 * Built-in `remesh` job runner (`simplify`, `isotropic`, `tiling`) backed directly
 * by the Rust WASM FXEM-in/FXEM-out kernel (`mk_fxem_remesh_job`).
 */
export function runRemeshJob(
  request: ComputeJobRequest<'remesh'>,
  work: WorkMeter,
): Result<BackendOutput<'remesh'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const p = request.params;
  const remaining = Math.max(0, work.budget - work.units);
  const rustParams: RustFxemRemeshParams = {
    operation: p.operation,
    ...(p.faces === 'all' ? {} : { faces: p.faces }),
    constraints: p.constraints,
    ...(p.quadric === undefined ? {} : { quadric: p.quadric }),
    ...(p.targetFaces === undefined ? {} : { targetFaces: p.targetFaces }),
    ...(p.maxError === undefined ? {} : { maxError: p.maxError }),
    ...(p.clearance === undefined ? {} : { clearance: p.clearance }),
    ...(p.maxAspect === undefined ? {} : { maxAspect: p.maxAspect }),
    ...(p.maxValence === undefined ? {} : { maxValence: p.maxValence }),
    ...(p.silhouette === undefined
      ? {}
      : { silhouetteEyes: p.silhouette.eyes, silhouetteWeight: p.silhouette.weight }),
    ...(p.targetEdgeLength === undefined ? {} : { targetEdgeLength: p.targetEdgeLength }),
    ...(p.adaptive === undefined ? {} : { adaptive: p.adaptive }),
    ...(p.iterations === undefined ? {} : { iterations: p.iterations }),
    ...(p.smoothing === undefined ? {} : { smoothing: p.smoothing }),
    ...(p.direction === undefined ? {} : { direction: toRustDirection(p.direction) }),
    workBudget: remaining,
  };
  const res = rustFxemRemeshJob(request.inputs[0] ?? new Uint8Array(), rustParams);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    if (res.value.error.code === 'model-work-budget') {
      work.spend(Math.max(1, work.budget - work.units + 1));
      if (work.failure !== undefined) return err(work.failure);
    }
    return err(fullOpErrorToModelingError(res.value.error));
  }
  const rep = res.value.value;
  if (!work.spend(rep.workSpent)) return err(work.failure as ModelingError);
  const locations: ComputeLocation[] = rep.locations.map((l) => ({
    reason: l.reason as ComputeLocation['reason'],
    position: [l.position[0], l.position[1], l.position[2]] as Tuple3,
    ...(l.detail === undefined ? {} : { detail: l.detail }),
  }));
  return ok({
    status: rep.status,
    outputs: [rep.output],
    provenance: [{ face: rep.faceProvenance }],
    metrics: rep.metrics,
    locations,
  });
}

import { err, ok, type Result } from '@forgeax/engine-types';
import { rustFxemSubdivideJob } from '@forgeax/modeling-kernel/poly';
import { fullOpErrorToModelingError } from '../bevel';
import type { ModelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { TS_BACKEND_IDENTITY } from './boolean-ts';
import type {
  BackendOutput,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  SubdivideJobParams,
  WorkMeter,
} from './job';

/**
 * Faces after `levels` refinements: every selected n-gon becomes n quads, later levels
 * multiply by four; unselected faces stay one face. Infinity once it passes `limit`.
 */
export function subdividedFaceCount(
  corners: number,
  untouched: number,
  levels: number,
  limit: number,
): number {
  let faces = corners;
  for (let level = 1; level < levels; level++) {
    faces *= 4;
    if (faces + untouched > limit) return Infinity;
  }
  return faces + untouched;
}

function runSubdivide(
  request: ComputeJobRequest<'subdivide'>,
  work: WorkMeter,
): Result<BackendOutput<'subdivide'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const params: SubdivideJobParams = request.params;
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemSubdivideJob(request.inputs[0] as Uint8Array, {
    ...(params.faces === 'all' ? {} : { faces: params.faces }),
    levels: params.levels,
    scheme: params.scheme === 'simple' ? 'simple' : 'catmull-clark',
    boundary: params.boundary === 'edgeAndCorner' ? 'edge-and-corner' : 'edge-only',
    ...(params.creaseSharpness === undefined ? {} : { creaseSharpness: params.creaseSharpness }),
    workBudget: remaining,
  });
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
  return ok({
    status: rep.status,
    outputs: [rep.output],
    provenance: [{ face: rep.faceProvenance }],
    metrics: rep.metrics,
    locations: [],
  });
}

/** Built-in `subdivide` compute backend backed directly by the Rust FXEM kernel. */
export const tsSubdivideBackend: ComputeBackend = {
  name: 'ts',
  identity: TS_BACKEND_IDENTITY,
  supports: (kind: ComputeJobKind) => kind === 'subdivide',
  quality: () => 'baseline',
  run<K extends ComputeJobKind>(
    request: ComputeJobRequest<K>,
    work: WorkMeter,
  ): Result<BackendOutput<K>, ModelingError> {
    return runSubdivide(request as ComputeJobRequest<'subdivide'>, work) as Result<
      BackendOutput<K>,
      ModelingError
    >;
  },
};

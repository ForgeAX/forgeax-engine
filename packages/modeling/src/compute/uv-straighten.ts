import { err, ok, type Result } from '@forgeax/engine-types';
import { rustUvStraightenJob } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BackendOutput, ComputeJobRequest, UvStraightenIsland, WorkMeter } from './job';

/**
 * uv.straighten: per uv0 island, boundary chains between corners are placed on their chords
 * and interiors relaxed by SLIM, executed in the Rust WASM kernel.
 */
export function runStraightenJob(
  request: ComputeJobRequest<'uv.straighten'>,
  work: WorkMeter,
): Result<BackendOutput<'uv.straighten'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const { maxAngle, maxStretch } = request.params;
  if (!(Number.isFinite(maxAngle) && maxAngle > 0 && maxAngle < 90)) {
    return err(
      modelingError('model-invalid-argument', 'maxAngle is a number of degrees in (0, 90)', {
        maxAngle,
      }),
    );
  }
  if (!(Number.isFinite(maxStretch) && maxStretch >= 1)) {
    return err(
      modelingError('model-invalid-argument', 'maxStretch is a finite number of at least 1', {
        maxStretch,
      }),
    );
  }
  if (request.inputs.length !== 1) {
    return err(
      modelingError('model-invalid-argument', 'uv.straighten takes one FXEM input', {
        inputs: request.inputs.length,
      }),
    );
  }
  const res = rustUvStraightenJob(request.inputs[0] as Uint8Array, {
    maxAngle,
    maxStretch,
    selected: request.params.selected === true,
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: 'ok',
    outputs: [res.value.value.cornerUvs],
    provenance: {
      faceIsland: res.value.value.faceIsland,
      islands: res.value.value.islands as unknown as UvStraightenIsland[],
    },
    metrics: res.value.value.metrics,
    locations: [],
  });
}

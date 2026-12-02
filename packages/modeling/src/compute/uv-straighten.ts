import { err, ok, type Result } from '@forgeax/engine-types';
import { rustUvStraightenJob } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import type { EditMesh } from '../mesh';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type {
  BackendOutput,
  ComputeJobRequest,
  UvStraightenIsland,
  UvStraightenStatus,
  WorkMeter,
} from './job';
import { overlapPairs } from './uv-slim';
import { type Island, metricsOf, samplesOf } from './uv-ts';

type Uv = [number, number];

/**
 * Why a straightened island must be discarded, or undefined when it may be kept: a flipped or
 * zero-area triangle, max stretch above `maxStretch` times the stretch before, or more
 * overlapping triangle pairs than before.
 * @internal
 */
export function rejection(
  mesh: EditMesh,
  island: Island,
  before: readonly Uv[],
  candidate: readonly Uv[],
  maxStretch: number,
): UvStraightenStatus | undefined {
  const was = metricsOf(samplesOf(mesh, island, before as Uv[]));
  const after = metricsOf(samplesOf(mesh, island, candidate as Uv[]));
  if (after.flipped + after.zeroArea > 0) return 'flipped';
  if (!(after.stretchLinf <= was.stretchLinf * maxStretch)) return 'stretch';
  const flat = (points: readonly Uv[]) => {
    const out = new Float64Array(2 * points.length);
    for (const [k, p] of points.entries()) out.set(p, 2 * k);
    return out;
  };
  if (
    overlapPairs(island.triangles, flat(candidate)) > overlapPairs(island.triangles, flat(before))
  ) {
    return 'overlap';
  }
  return undefined;
}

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

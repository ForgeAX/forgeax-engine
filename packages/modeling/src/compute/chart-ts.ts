import { err, ok, type Result } from '@forgeax/engine-types';
import { rustUvChartJob } from '@forgeax/modeling-kernel/poly';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BackendOutput, ComputeJobRequest, WorkMeter } from './job';

const DISTORTION_CLIP = 100;

/**
 * Automatic UV charting (`uv.chart`), executed in the Rust WASM kernel.
 */
export function runChartJob(
  request: ComputeJobRequest<'uv.chart'>,
  work: WorkMeter,
): Result<BackendOutput<'uv.chart'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const params = request.params;
  if (!Number.isInteger(params.maxCharts) || params.maxCharts < 1 || params.maxCharts > 65536) {
    return err(
      modelingError('model-invalid-argument', 'maxCharts is an integer in [1, 65536]', {
        maxCharts: params.maxCharts,
      }),
    );
  }
  if (!(params.maxDistortion >= 1 && params.maxDistortion <= DISTORTION_CLIP)) {
    return err(
      modelingError('model-invalid-argument', 'maxDistortion is in [1, 100]', {
        maxDistortion: params.maxDistortion,
      }),
    );
  }
  if (!(params.maxNormalDeviation > 0 && params.maxNormalDeviation <= 180)) {
    return err(
      modelingError('model-invalid-argument', 'maxNormalDeviation is in (0, 180] degrees', {
        maxNormalDeviation: params.maxNormalDeviation,
      }),
    );
  }
  if (request.inputs.length !== 1) {
    return err(
      modelingError('model-invalid-argument', 'uv.chart takes one FXEM input', {
        inputs: request.inputs.length,
      }),
    );
  }
  const res = rustUvChartJob(request.inputs[0] as Uint8Array, {
    maxCharts: params.maxCharts,
    maxDistortion: params.maxDistortion,
    maxNormalDeviation: params.maxNormalDeviation,
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: 'ok',
    outputs: [res.value.value.cuts],
    provenance: {
      faceChart: res.value.value.faceChart,
      charts: [...res.value.value.charts],
    },
    metrics: res.value.value.metrics,
    locations: [],
  });
}

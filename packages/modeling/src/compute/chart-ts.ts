import { err, ok, type Result } from '@forgeax/engine-types';
import { rustUvChartJob } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BackendOutput, ComputeJobRequest, WorkMeter } from './job';

const DISTORTION_CLIP = 100;

/** Binary min-heap of (key, id), ties settled by the lower id. */
export class Heap {
  private readonly keys: number[] = [];
  private readonly ids: number[] = [];
  get size(): number {
    return this.keys.length;
  }
  private less(i: number, j: number): boolean {
    const a = this.keys[i] as number;
    const b = this.keys[j] as number;
    return a < b || (a === b && (this.ids[i] as number) < (this.ids[j] as number));
  }
  private swap(i: number, j: number): void {
    [this.keys[i], this.keys[j]] = [this.keys[j] as number, this.keys[i] as number];
    [this.ids[i], this.ids[j]] = [this.ids[j] as number, this.ids[i] as number];
  }
  push(key: number, id: number): void {
    this.keys.push(key);
    this.ids.push(id);
    let i = this.keys.length - 1;
    while (i > 0 && this.less(i, (i - 1) >> 1)) {
      this.swap(i, (i - 1) >> 1);
      i = (i - 1) >> 1;
    }
  }
  pop(): [number, number] {
    const top: [number, number] = [this.keys[0] as number, this.ids[0] as number];
    const key = this.keys.pop() as number;
    const id = this.ids.pop() as number;
    if (this.keys.length > 0) {
      this.keys[0] = key;
      this.ids[0] = id;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        let m = i;
        if (l < this.keys.length && this.less(l, m)) m = l;
        if (l + 1 < this.keys.length && this.less(l + 1, m)) m = l + 1;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
}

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

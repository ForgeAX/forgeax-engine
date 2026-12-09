import type { KernelError, Result } from './errors.js';

/** One pass's timestamp-query pair, as the executor resolved it. */
export interface KernelPassTimingSample {
  readonly labelId: number;
  readonly passKind: 'raster' | 'compute';
  readonly executionIndex: number;
  readonly beginningTick: bigint;
  readonly endTick: bigint;
  readonly durationNanoseconds: number;
  readonly equalTicks: boolean;
  readonly invertedTicks: boolean;
}

export interface KernelFrameTimingData {
  readonly timestampPeriodNanoseconds: number;
  readonly passCapacity: number;
  readonly droppedPassCount: number;
  readonly passes: readonly KernelPassTimingSample[];
}

/** A submitted frame's pass timings; `resolve` reads them back, `release` drops them unread. */
export interface KernelFrameTimingHandle {
  readonly resolve: () => Promise<Result<KernelFrameTimingData, KernelError>>;
  readonly release: () => void;
}

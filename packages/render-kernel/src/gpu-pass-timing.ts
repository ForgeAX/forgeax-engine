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

import { err, ok } from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';

type GpuPassTimingErrorCodeU0 = 'gpu-timing-not-enabled' | 'timestamp-query-unsupported';
type GpuPassTimingErrorCodeU1 = 'timestamp-period-unavailable' | 'query-budget-exceeded';
type GpuPassTimingErrorCodeU2 = 'timing-in-flight-exhausted' | 'timing-retention-expired';
type GpuPassTimingErrorCodeU4 = 'timestamp-owner-conflict' | 'timestamp-resolve-failed';
type GpuPassTimingErrorCodeU5 = 'timestamp-readback-failed' | 'timestamp-range-invalid';
type GpuPassTimingErrorCodeU7 = 'timing-session-disposed' | 'invalid-timing-options';
export type GpuPassTimingErrorCode =
  | GpuPassTimingErrorCodeU0
  | GpuPassTimingErrorCodeU1
  | GpuPassTimingErrorCodeU2
  | 'timestamp-write-unavailable'
  | GpuPassTimingErrorCodeU4
  | GpuPassTimingErrorCodeU5
  | 'timing-device-generation-stale'
  | GpuPassTimingErrorCodeU7;
export type GpuPassTimingJson =
  | null
  | boolean
  | number
  | string
  | readonly GpuPassTimingJson[]
  | { readonly [key: string]: GpuPassTimingJson };
export type GpuPassTimingError = Readonly<Record<'expected' | 'hint', string>> & {
  readonly cause?: { readonly [key: string]: GpuPassTimingJson } | undefined;
  readonly code: GpuPassTimingErrorCode;
  readonly detail: { readonly [key: string]: GpuPassTimingJson };
};
export const GPU_PASS_TIMING_SCHEMA_VERSION = '1.0' as const;
export type GpuPassTimingOptions = {
  readonly [K in 'maxPassesPerFrame' | 'maxFramesInFlight']?: number | undefined;
} & {
  readonly retentionFrames?: number | undefined;
  readonly measureCopyPasses?: boolean | undefined;
};
export interface GpuPassTimingPassIdentity {
  readonly viewId?: number | undefined;
  readonly passName: string;
  readonly passKind: 'raster' | 'compute' | 'copy';
  readonly executionIndex: number;
}
export type GpuPassTimingMeasurementSource = 'pass-boundary' | 'copy-boundary-envelope';
export type GpuPassTimingMeasuredEntry = GpuPassTimingPassIdentity &
  Readonly<Record<'beginningTick' | 'endTick', string>> & {
    readonly status: 'measured';
    readonly measurementSource: GpuPassTimingMeasurementSource;
    readonly durationNanoseconds: number;
    readonly timerResolution?: 'equal-ticks' | undefined;
  };
export interface GpuPassTimingUnmeasuredEntry extends GpuPassTimingPassIdentity {
  readonly status: 'unmeasured';
  readonly reason: GpuPassTimingError;
}
export type GpuPassTimingEntry = GpuPassTimingMeasuredEntry | GpuPassTimingUnmeasuredEntry;
export type GpuPassTimingFrame = Readonly<
  Record<
    | 'frameId'
    | 'deviceGeneration'
    | 'graphGeneration'
    | 'timestampPeriodNanoseconds'
    | 'passCapacity'
    | 'executedPassCount'
    | 'measuredPassCount'
    | 'droppedPassCount'
    | 'measuredPassNanoseconds',
    number
  >
> & {
  readonly passes: readonly GpuPassTimingEntry[];
  readonly backendKind: RhiCaps['backendKind'];
  readonly schemaVersion: typeof GPU_PASS_TIMING_SCHEMA_VERSION;
};
export type GpuPassTimingRef = Readonly<
  Record<'frameId' | 'deviceGeneration' | 'graphGeneration', number>
>;
export interface GpuPassTimingCapability {
  readonly timestampQuery: boolean;
  readonly timestampPeriodNanoseconds: number | null;
}
export type GpuPassTimingObservation =
  | { readonly status: 'complete'; readonly frame: GpuPassTimingFrame }
  | {
      readonly status: 'partial';
      readonly frame: GpuPassTimingFrame;
      readonly reason: GpuPassTimingError;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: GpuPassTimingError;
      readonly capability: GpuPassTimingCapability;
    }
  | {
      readonly status: 'failed';
      readonly error: GpuPassTimingError;
      readonly latestKnownGood?: GpuPassTimingRef | undefined;
    };
export const SkyPass = {
  atmosphereBackground: 'atmosphere-background',
  atmosphereComposition: 'atmosphere-opaque-composition',
  cloudShadow: 'cloud-layer-shadow',
  cloudShadowFilter: 'cloud-layer-shadow-filter',
  cloudAnalyticTrace: 'cloud-analytic-trace',
  cloudSampledTrace: 'cloud-sampled-trace',
  cloudProbe: 'cloud-mode0-probe',
  cloudHistoryClear: 'cloud-mode0-history-clear',
  cloudReconstruction: 'cloud-layer-transport',
  cloudResolve: 'cloud-layer-resolve',
  analyticFog: 'analytic-fog',
  volumeInject: 'volume-inject',
  volumeIntegrate: 'volume-integrate',
  volumeTemporal: 'volume-temporal',
  volumeComposite: 'volume-composite',
} as const;
export const CLOUD_SHADOW_SPATIAL_PASSES = [
  'cloud-layer-shadow-filter',
  'cloud-layer-shadow-filter-2',
  'cloud-layer-shadow-filter-3',
  'cloud-layer-shadow-filter-4',
] as const;
export type GpuPassTimingTickInput = Readonly<Record<'beginningTick' | 'endTick', string>> & {
  readonly timestampPeriodNanoseconds: number;
};
export type GpuPassTimingTickResult = Omit<
  GpuPassTimingMeasuredEntry,
  'passName' | 'passKind' | 'executionIndex' | 'measurementSource'
>;
function rangeFail(
  expected: string,
  hint: string,
  detail: { readonly [key: string]: null | boolean | number | string },
): Result<never, GpuPassTimingError> {
  return err({ code: 'timestamp-range-invalid', expected, hint, detail });
}
function decimal(value: string): bigint | undefined {
  return /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : undefined;
}
export function parseGpuPassTimingTicks(
  input: GpuPassTimingTickInput,
): Result<GpuPassTimingTickResult, GpuPassTimingError> {
  const period = input.timestampPeriodNanoseconds;
  if (!Number.isFinite(period) || period <= 0) {
    return err({
      code: 'timestamp-period-unavailable',
      expected: 'timestampPeriodNanoseconds is finite and greater than zero',
      hint: 'use a device with a trustworthy positive timestamp period',
      detail: { timestampPeriodNanoseconds: period },
    });
  }
  const ticks = { beginningTick: input.beginningTick, endTick: input.endTick };
  const beginning = decimal(input.beginningTick),
    end = decimal(input.endTick);
  if (beginning === undefined || end === undefined) {
    return rangeFail(
      'raw timestamp ticks are unsigned decimal strings',
      'retain the GPU u64 readback as a decimal string before parsing',
      ticks,
    );
  }
  if (end < beginning) {
    return rangeFail(
      'end tick is greater than or equal to beginning tick',
      'discard the readback and wait for a later receipt',
      ticks,
    );
  }
  const delta = end - beginning;
  if (delta > BigInt(Number.MAX_SAFE_INTEGER)) {
    return rangeFail(
      'tick delta converts to a safe finite duration',
      'use a bounded timestamp range or capture a later receipt',
      ticks,
    );
  }
  const durationNanoseconds = Number(delta) * period;
  if (
    !Number.isFinite(durationNanoseconds) ||
    !Number.isSafeInteger(Math.round(durationNanoseconds))
  ) {
    return rangeFail(
      'derived duration is finite and safely representable',
      'use a smaller tick range or a trustworthy timestamp period',
      { timestampPeriodNanoseconds: period },
    );
  }
  return ok({
    status: 'measured',
    beginningTick: input.beginningTick,
    endTick: input.endTick,
    durationNanoseconds,
    ...(delta === 0n ? { timerResolution: 'equal-ticks' as const } : {}),
  });
}
export type GpuPassTimingIntervalSummary = Readonly<
  Record<
    | 'measuredPassCount'
    | 'unmeasuredPassCount'
    | 'sumNanoseconds'
    | 'unionNanoseconds'
    | 'envelopeNanoseconds'
    | 'overlapNanoseconds',
    number
  >
>;
export function summarizeGpuPassTimingIntervals(
  passes: readonly GpuPassTimingEntry[],
  timestampPeriodNanoseconds: number,
): Result<GpuPassTimingIntervalSummary, GpuPassTimingError> {
  const ranges: { begin: bigint; end: bigint }[] = [];
  let sum = 0n;
  for (const pass of passes) {
    if (pass.status !== 'measured') continue;
    const parsed = parseGpuPassTimingTicks({ ...pass, timestampPeriodNanoseconds });
    if (!parsed.ok) return parsed;
    const begin = BigInt(pass.beginningTick),
      end = BigInt(pass.endTick);
    ranges.push({ begin, end });
    sum += end - begin;
  }
  ranges.sort((left, right) => (left.begin < right.begin ? -1 : left.begin > right.begin ? 1 : 0));
  let union = 0n,
    envelope = 0n;
  const first = ranges[0];
  if (first !== undefined) {
    let begin = first.begin,
      end = first.end;
    for (const range of ranges.slice(1)) {
      if (range.begin > end) {
        union += end - begin;
        begin = range.begin;
      }
      if (range.end > end) end = range.end;
    }
    union += end - begin;
    envelope = end - first.begin;
  }
  const durations: [number, number, number, number] = [0, 0, 0, 0];
  for (const [index, ticks] of [sum, union, envelope, sum - union].entries()) {
    const parsed = parseGpuPassTimingTicks({
      beginningTick: '0',
      endTick: ticks.toString(),
      timestampPeriodNanoseconds,
    });
    if (!parsed.ok) return parsed;
    durations[index] = parsed.value.durationNanoseconds;
  }
  return ok({
    measuredPassCount: ranges.length,
    unmeasuredPassCount: passes.length - ranges.length,
    sumNanoseconds: durations[0],
    unionNanoseconds: durations[1],
    envelopeNanoseconds: durations[2],
    overlapNanoseconds: durations[3],
  });
}

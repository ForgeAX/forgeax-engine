import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type { GpuPassTimingError } from './errors.js';

export const GPU_PASS_TIMING_SCHEMA_VERSION = '1.0' as const;

export interface GpuPassTimingOptions {
  readonly maxPassesPerFrame?: number | undefined;
  readonly maxFramesInFlight?: number | undefined;
  readonly retentionFrames?: number | undefined;
  /** Measure copy passes by bracketing them with marker compute passes (default: true). */
  readonly measureCopyPasses?: boolean | undefined;
}

export interface NormalizedGpuPassTimingOptions {
  readonly maxPassesPerFrame: number;
  readonly maxFramesInFlight: number;
  readonly retentionFrames: number;
  readonly measureCopyPasses: boolean;
}

export const DEFAULT_GPU_PASS_TIMING_OPTIONS: NormalizedGpuPassTimingOptions = Object.freeze({
  maxPassesPerFrame: 256,
  maxFramesInFlight: 3,
  retentionFrames: 8,
  measureCopyPasses: true,
});

export interface GpuPassTimingPassIdentity {
  /** Camera entity for view work; absent for shared simulation and composition. */
  readonly viewId?: number | undefined;
  readonly passName: string;
  readonly passKind: 'raster' | 'compute' | 'copy';
  readonly executionIndex: number;
}

export type GpuPassTimingMeasurementSource = 'pass-boundary' | 'copy-boundary-envelope';

export interface GpuPassTimingMeasuredEntry extends GpuPassTimingPassIdentity {
  readonly status: 'measured';
  readonly measurementSource: GpuPassTimingMeasurementSource;
  readonly beginningTick: string;
  readonly endTick: string;
  readonly durationNanoseconds: number;
  readonly timerResolution?: 'equal-ticks' | undefined;
}

export interface GpuPassTimingUnmeasuredEntry extends GpuPassTimingPassIdentity {
  readonly status: 'unmeasured';
  readonly reason: GpuPassTimingError;
}

export type GpuPassTimingEntry = GpuPassTimingMeasuredEntry | GpuPassTimingUnmeasuredEntry;

export interface GpuPassTimingFrame {
  readonly schemaVersion: typeof GPU_PASS_TIMING_SCHEMA_VERSION;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly backendKind: RhiCaps['backendKind'];
  readonly timestampPeriodNanoseconds: number;
  readonly passCapacity: number;
  readonly executedPassCount: number;
  readonly measuredPassCount: number;
  readonly droppedPassCount: number;
  readonly passes: readonly GpuPassTimingEntry[];
  /** Sum with repeated interval coverage; not frame latency or exclusive GPU cost. */
  readonly measuredPassNanoseconds: number;
}

export interface GpuPassTimingRef {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
}

export interface GpuPassTimingCapability {
  readonly timestampQuery: boolean;
  readonly timestampPeriodNanoseconds: number | null;
}

/**
 * Receipt-bound GPU pass facts. The four statuses are exhaustive: a caller can
 * branch on `status` without guessing whether a missing duration means that
 * the device lacks capability, the bounded capture failed, or a pass was
 * intentionally left unmeasured. A pass duration is not frame latency.
 */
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

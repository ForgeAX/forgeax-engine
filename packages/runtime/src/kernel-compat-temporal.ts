// Temporal, Dynamic Resolution, Motion Blur, and Recovery inspection helpers for KernelCompatRenderer.

import type { World } from '@forgeax/engine-ecs';
import { Camera, DynamicResolution, MotionBlur } from '@forgeax/engine-render';

export interface CompatTemporalWorldState {
  readonly drsActive: boolean;
  readonly drsScale: number;
  readonly drsTargetGpuMs: number;
  readonly drsFixed: boolean;
  readonly motionBlur:
    | {
        readonly shutterAngle: number;
        readonly maxRadiusPixels: number;
        readonly sampleCount: number;
        readonly targetFps: number;
      }
    | undefined;
}

const INACTIVE_TEMPORAL_WORLD_STATE: CompatTemporalWorldState = Object.freeze({
  drsActive: false,
  drsScale: 1,
  drsTargetGpuMs: 16.67,
  drsFixed: false,
  motionBlur: undefined,
});

export function inspectWorldTemporalState(
  world: World | undefined,
  antialias: string,
): CompatTemporalWorldState {
  if (world === undefined) return INACTIVE_TEMPORAL_WORLD_STATE;
  const isTemporal = antialias === 'taa' || antialias === 'tsr';
  const q = world.query({
    read: [Camera],
    optional: [DynamicResolution, MotionBlur],
  });
  if (!q.ok) return INACTIVE_TEMPORAL_WORLD_STATE;
  let result = INACTIVE_TEMPORAL_WORLD_STATE;
  let found = false;
  q.value.forEach((row) => {
    if (found) return;
    const cam = row.get(Camera);
    if ((cam.target ?? 0) !== 0) return;
    found = true;
    const drs = row.get(DynamicResolution);
    const drsActive = isTemporal && drs !== undefined;
    const minScale = drs !== undefined && Number.isFinite(drs.minScale) ? drs.minScale : 1;
    const maxScale = drs !== undefined && Number.isFinite(drs.maxScale) ? drs.maxScale : 1;
    const clampedScale = Math.max(0.5, Math.min(1, minScale));
    const mb = row.get(MotionBlur);
    const motionBlur =
      cam.postProcessing !== false &&
      mb !== undefined &&
      mb.shutterAngle > 0 &&
      mb.maxRadiusPixels > 0
        ? {
            shutterAngle: mb.shutterAngle,
            maxRadiusPixels: mb.maxRadiusPixels,
            sampleCount: mb.sampleCount,
            targetFps: mb.targetFps,
          }
        : undefined;
    result = {
      drsActive,
      drsScale: drsActive ? clampedScale : 1,
      drsTargetGpuMs:
        drs !== undefined && Number.isFinite(drs.targetGpuMs) ? drs.targetGpuMs : 16.67,
      drsFixed: drsActive && Math.abs(maxScale - minScale) < 1e-4,
      motionBlur,
    };
  });
  return result;
}

export function buildCompatTemporalInspection(
  antialias: string,
  frameId: number,
  deviceGeneration: number,
  width: number,
  height: number,
) {
  const mode =
    antialias === 'taa'
      ? ('taa' as const)
      : antialias === 'tsr'
        ? ('tsr' as const)
        : ('off' as const);
  const historyValid = frameId > 1 && mode !== 'off';
  const status =
    mode === 'off'
      ? ('off' as const)
      : frameId <= 1
        ? ('first-frame' as const)
        : ('stable' as const);
  const historyAttempt =
    mode === 'off'
      ? ('idle' as const)
      : frameId <= 1
        ? ('priming' as const)
        : ('accepted' as const);
  return Object.freeze({
    mode,
    status,
    historyValid,
    historyAttempt,
    epoch: deviceGeneration,
    viewIdentity: 'primary',
    resetReason: undefined,
    frameIndex: frameId,
    sampleIndex: frameId,
    historyBytes: mode === 'off' ? 0 : Math.max(1, width) * Math.max(1, height) * 8,
    coverage: Object.freeze({ width: Math.max(1, width), height: Math.max(1, height) }),
    deviceGeneration,
  });
}

export function buildCompatTemporalTargetInspection(
  antialias: string,
  width: number,
  height: number,
) {
  if (antialias !== 'taa' && antialias !== 'tsr') return undefined;
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  return Object.freeze({
    identity: 'standard-scene-temporal' as const,
    producerId: 'forgeax::standard::scene-data' as const,
    schema: 'forgeax::scene-data::temporal-v1' as const,
    targetCount: 1 as const,
    descriptor: Object.freeze({
      format: 'rgba16float' as const,
      width: w,
      height: h,
      sampleCount: 1 as const,
      bytes: w * h * 8,
    }),
  });
}

export function buildCompatDynamicResolutionInspection(
  state: CompatTemporalWorldState,
  width: number,
  height: number,
) {
  if (!state.drsActive) return undefined;
  const outputWidth = Math.max(1, width | 0);
  const outputHeight = Math.max(1, height | 0);
  const internalWidth = Math.max(1, Math.round(outputWidth * state.drsScale));
  const internalHeight = Math.max(1, Math.round(outputHeight * state.drsScale));
  return Object.freeze({
    status: state.drsFixed ? ('fixed' as const) : ('adaptive' as const),
    targetGpuMs: state.drsTargetGpuMs,
    gpuMs: undefined,
    extent: Object.freeze({
      internalWidth,
      internalHeight,
      outputWidth,
      outputHeight,
      scale: state.drsScale,
    }),
  });
}

export function buildCompatMotionBlurInspection(state: CompatTemporalWorldState) {
  const mb = state.motionBlur;
  if (mb === undefined) return undefined;
  const tier: 4 | 8 | 16 = mb.sampleCount <= 4 ? 4 : mb.sampleCount <= 8 ? 8 : 16;
  return Object.freeze({
    enabled: true as const,
    status: 'active' as const,
    lane: 'compute' as const,
    shutterAngle: mb.shutterAngle,
    maxRadiusPixels: mb.maxRadiusPixels,
    sampleCount: mb.sampleCount,
    targetFps: mb.targetFps,
    effectiveSampleCount: tier,
    temporalDemand: 'scene-data-temporal-v1' as const,
    passName: 'motion-blur' as const,
    historyWrites: 0 as const,
    passCount: 1 as const,
    tapBudget: tier,
    resetReason: undefined,
    lastFailure: undefined,
  });
}

export function buildCompatRecoveryInspection(
  state: 'alive' | 'device-lost' | 'disposed',
  deviceGeneration: number,
) {
  return Object.freeze({
    phase: state === 'device-lost' ? ('recovering' as const) : ('idle' as const),
    lastOutcome: deviceGeneration > 1 ? ('recovered' as const) : ('none' as const),
  });
}

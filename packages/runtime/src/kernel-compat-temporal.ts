// Temporal, Dynamic Resolution, Motion Blur, and Recovery inspection helpers for KernelCompatRenderer.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Camera, DynamicResolution, getActiveCamera, MotionBlur } from '@forgeax/engine-render';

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
  const isTemporal = antialias === 'taa' || antialias === 'temporal-upscaler';
  const q = world.query({
    read: [Camera],
    optional: [DynamicResolution, MotionBlur],
  });
  if (!q.ok) return INACTIVE_TEMPORAL_WORLD_STATE;
  let result = INACTIVE_TEMPORAL_WORLD_STATE;
  let found = false;
  q.value.forEach((row) => {
    if (found) return;
    if ((world[worldRead].getFieldValue(row.entity, Camera, 'target') ?? 0) !== 0) return;
    found = true;
    const drs = row.get(DynamicResolution);
    const drsActive = isTemporal && drs !== undefined;
    const minScale = drs !== undefined && Number.isFinite(drs.minScale) ? drs.minScale : 1;
    const maxScale = drs !== undefined && Number.isFinite(drs.maxScale) ? drs.maxScale : 1;
    const clampedScale = Math.max(0.5, Math.min(1, minScale));
    const mb = row.get(MotionBlur);
    const motionBlur =
      world[worldRead].getFieldValue(row.entity, Camera, 'postProcessing') !== 0 &&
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

export interface CompatTemporalSubmittedSnapshot {
  readonly active: boolean;
  readonly viewIdentity: string;
  readonly antialias: string;
  readonly frameIndex: number;
  readonly historyValid: boolean;
  readonly status: 'off' | 'first-frame' | 'stable' | 'reset';
  readonly historyAttempt: 'idle' | 'priming' | 'accepted';
  readonly resetReason: 'resize' | 'history-version' | 'view-switch' | undefined;
  readonly drsScale?: number | undefined;
}

export interface CompatTemporalTracker {
  resolveDrsScale(world: World | undefined, antialias: string): number;
  afterDraw(
    world: World | undefined,
    antialias: string,
    width: number,
    height: number,
    cameraEntityKey?: number | undefined,
    measuredMs?: number | undefined,
    preReadCamera?: { readonly viewIdentity: string; readonly historyVersion: number } | undefined,
  ): void;
  snapshot(): CompatTemporalSubmittedSnapshot | undefined;
  reset(): void;
}

const CAMERA_READ_QUERY = Object.freeze({ read: Object.freeze([Camera] as const) });
const CAMERA_DRS_QUERY = Object.freeze({
  read: Object.freeze([Camera, DynamicResolution] as const),
});

function isSameInactiveTemporalSnapshot(
  current: CompatTemporalSubmittedSnapshot | undefined,
  viewIdentity: string,
  antialias: string,
): boolean {
  return (
    current !== undefined &&
    !current.active &&
    current.viewIdentity === viewIdentity &&
    current.antialias === antialias &&
    current.frameIndex === 0 &&
    !current.historyValid &&
    current.status === 'off' &&
    current.historyAttempt === 'idle' &&
    current.resetReason === undefined
  );
}

function readCameraIdentityAndHistoryVersion(
  world: World | undefined,
  cameraEntityKey?: number | undefined,
): { readonly viewIdentity: string; readonly historyVersion: number } {
  if (world === undefined) return { viewIdentity: 'primary', historyVersion: 0 };
  const activeEntity =
    cameraEntityKey === undefined
      ? (getActiveCamera(world)?.entity as EntityHandle | undefined)
      : undefined;
  const targetKey =
    cameraEntityKey ??
    (activeEntity !== undefined && world.hasComponent(activeEntity, Camera)
      ? Number(activeEntity)
      : undefined);
  const q = world.query(CAMERA_READ_QUERY);
  if (!q.ok) return { viewIdentity: 'primary', historyVersion: 0 };
  let viewIdentity = targetKey !== undefined ? `camera:${targetKey}` : 'primary';
  let historyVersion = 0;
  let found = false;
  q.value.forEach((row) => {
    if (found) return;
    const entityNum = Number(row.entity);
    if (targetKey !== undefined) {
      if (entityNum !== targetKey) return;
    } else {
      if ((world[worldRead].getFieldValue(row.entity, Camera, 'target') ?? 0) !== 0) return;
    }
    found = true;
    viewIdentity = `camera:${entityNum}`;
    historyVersion = world[worldRead].getFieldValue(row.entity, Camera, 'historyVersion') ?? 0;
  });
  return { viewIdentity, historyVersion };
}

export function createCompatTemporalTracker(): CompatTemporalTracker {
  let wasTemporal = false;
  let lastViewIdentity: string | undefined;
  let lastHistoryVersion: number | undefined;
  let lastWidth = 0;
  let lastHeight = 0;
  let current: CompatTemporalSubmittedSnapshot | undefined;
  let drsActivePrev = false;
  let drsCurrentScale = 1;
  let drsCooldownFrames = 0;
  let drsUnderBudgetStreak = 0;

  function readDrsConfig(
    world: World | undefined,
    antialias: string,
  ):
    | { readonly minScale: number; readonly maxScale: number; readonly targetGpuMs: number }
    | undefined {
    if (world === undefined || (antialias !== 'taa' && antialias !== 'temporal-upscaler'))
      return undefined;
    const q = world.query(CAMERA_DRS_QUERY);
    if (!q.ok) return undefined;
    let found:
      | { readonly minScale: number; readonly maxScale: number; readonly targetGpuMs: number }
      | undefined;
    q.value.forEach((row) => {
      if (found !== undefined) return;
      if ((world[worldRead].getFieldValue(row.entity, Camera, 'target') ?? 0) !== 0) return;
      const drs = row.get(DynamicResolution);
      const minScale = Math.max(0.5, Math.min(1, Number.isFinite(drs.minScale) ? drs.minScale : 1));
      const maxScale = Math.max(
        minScale,
        Math.min(1, Number.isFinite(drs.maxScale) ? drs.maxScale : 1),
      );
      const targetGpuMs = Number.isFinite(drs.targetGpuMs)
        ? Math.max(1e-6, drs.targetGpuMs)
        : 16.67;
      found = { minScale, maxScale, targetGpuMs };
    });
    return found;
  }

  function stepDrsState(
    drsCfg:
      | { readonly minScale: number; readonly maxScale: number; readonly targetGpuMs: number }
      | undefined,
    measuredMs: number | undefined,
  ): void {
    if (drsCfg === undefined) {
      drsActivePrev = false;
      drsCurrentScale = 1;
      drsCooldownFrames = 0;
      drsUnderBudgetStreak = 0;
      return;
    }
    if (!drsActivePrev) {
      drsActivePrev = true;
      drsCurrentScale = drsCfg.maxScale;
      drsCooldownFrames = 2;
      drsUnderBudgetStreak = 0;
      return;
    }
    const frameMs =
      measuredMs !== undefined && Number.isFinite(measuredMs) && measuredMs > 0 ? measuredMs : 1.0;
    if (Math.abs(drsCfg.maxScale - drsCfg.minScale) < 1e-4) {
      drsCurrentScale = drsCfg.minScale;
      drsUnderBudgetStreak = 0;
    } else if (frameMs > drsCfg.targetGpuMs * 1.05) {
      drsUnderBudgetStreak = 0;
      if (drsCooldownFrames > 0) drsCooldownFrames -= 1;
      else if (drsCurrentScale > drsCfg.minScale) {
        drsCurrentScale = Math.max(
          drsCfg.minScale,
          Math.round((drsCurrentScale - 0.05) * 100) / 100,
        );
        drsCooldownFrames = 2;
      }
    } else if (frameMs < drsCfg.targetGpuMs * 0.85) {
      drsUnderBudgetStreak += 1;
      if (drsCooldownFrames > 0) drsCooldownFrames -= 1;
      else if (drsUnderBudgetStreak >= 4 && drsCurrentScale < drsCfg.maxScale) {
        drsCurrentScale = Math.min(
          drsCfg.maxScale,
          Math.round((drsCurrentScale + 0.05) * 100) / 100,
        );
        drsCooldownFrames = 4;
        drsUnderBudgetStreak = 0;
      }
    } else {
      drsUnderBudgetStreak = 0;
      if (drsCooldownFrames > 0) drsCooldownFrames -= 1;
    }
    drsCurrentScale = Math.max(drsCfg.minScale, Math.min(drsCfg.maxScale, drsCurrentScale));
  }

  return {
    resolveDrsScale(world, antialias) {
      const cfg = readDrsConfig(world, antialias);
      if (cfg === undefined) return 1;
      if (!drsActivePrev) return cfg.maxScale;
      return Math.max(cfg.minScale, Math.min(cfg.maxScale, drsCurrentScale));
    },
    afterDraw(world, antialias, width, height, cameraEntityKey, measuredMs, preReadCamera) {
      stepDrsState(readDrsConfig(world, antialias), measuredMs);
      const { viewIdentity, historyVersion: hv } =
        preReadCamera ?? readCameraIdentityAndHistoryVersion(world, cameraEntityKey);
      const isTemporal = antialias === 'taa' || antialias === 'temporal-upscaler';
      if (!isTemporal) {
        wasTemporal = false;
        lastViewIdentity = viewIdentity;
        lastHistoryVersion = undefined;
        lastWidth = width;
        lastHeight = height;
        if (!isSameInactiveTemporalSnapshot(current, viewIdentity, antialias)) {
          current = {
            active: false,
            viewIdentity,
            antialias,
            frameIndex: 0,
            historyValid: false,
            status: 'off',
            historyAttempt: 'idle',
            resetReason: undefined,
          };
        }
        return;
      }
      if (!wasTemporal) {
        wasTemporal = true;
        current = {
          active: true,
          viewIdentity,
          antialias,
          frameIndex: 0,
          historyValid: true,
          status: 'first-frame',
          historyAttempt: 'priming',
          resetReason: undefined,
        };
      } else if (lastViewIdentity !== undefined && viewIdentity !== lastViewIdentity) {
        current = {
          active: true,
          viewIdentity,
          antialias,
          frameIndex: 0,
          historyValid: true,
          status: 'reset',
          historyAttempt: 'priming',
          resetReason: 'view-switch',
        };
      } else if (lastHistoryVersion !== undefined && hv !== lastHistoryVersion) {
        current = {
          active: true,
          viewIdentity,
          antialias,
          frameIndex: 0,
          historyValid: true,
          status: 'reset',
          historyAttempt: 'priming',
          resetReason: 'history-version',
        };
      } else if (width !== lastWidth || height !== lastHeight) {
        current = {
          active: true,
          viewIdentity,
          antialias,
          frameIndex: 0,
          historyValid: true,
          status: 'reset',
          historyAttempt: 'priming',
          resetReason: 'resize',
        };
      } else {
        const nextIndex = (current?.frameIndex ?? 0) + 1;
        current = {
          active: true,
          viewIdentity,
          antialias,
          frameIndex: nextIndex,
          historyValid: true,
          status: 'stable',
          historyAttempt: 'accepted',
          resetReason: undefined,
        };
      }
      if (current !== undefined && drsActivePrev) {
        current = { ...current, drsScale: drsCurrentScale };
      }
      lastViewIdentity = viewIdentity;
      lastHistoryVersion = hv;
      lastWidth = width;
      lastHeight = height;
    },
    snapshot: () => current,
    reset() {
      wasTemporal = false;
      drsActivePrev = false;
      drsCurrentScale = 1;
      drsCooldownFrames = 0;
      drsUnderBudgetStreak = 0;
      lastViewIdentity = undefined;
      lastHistoryVersion = undefined;
      lastWidth = 0;
      lastHeight = 0;
      current = undefined;
    },
  };
}

export function buildCompatTemporalInspection(
  antialias: string,
  frameId: number,
  deviceGeneration: number,
  width: number,
  height: number,
  submitted?: CompatTemporalSubmittedSnapshot | undefined,
  resourceBytes?: { readonly activeBytes: number; readonly retiringBytes: number } | undefined,
  rasterTemporalUpscaler = false,
) {
  const mode = (antialias || 'none') as
    | 'none'
    | 'fxaa'
    | 'msaa'
    | 'taa'
    | 'smaa'
    | 'temporal-upscaler'
    | 'msaa-fxaa';
  const isTemporal = mode === 'taa' || mode === 'temporal-upscaler';
  const snap = isTemporal && submitted?.active ? submitted : undefined;
  const historyValid = snap !== undefined ? snap.historyValid : isTemporal && frameId > 1;
  const status = !isTemporal
    ? ('off' as const)
    : snap !== undefined
      ? snap.status
      : frameId <= 1
        ? ('first-frame' as const)
        : ('stable' as const);
  const historyAttempt = !isTemporal
    ? ('idle' as const)
    : snap !== undefined
      ? snap.historyAttempt
      : frameId <= 1
        ? ('priming' as const)
        : ('accepted' as const);
  const frameIndex = !isTemporal ? 0 : (snap?.frameIndex ?? Math.max(0, frameId - 1));
  // Compute TemporalUpscaler retains: 40B color/temporal/stability + 2*(8+8) guide/moire + 2*(8+8+4) resurrection + 2*8 dilated = 128 B/px.
  // Raster TemporalUpscaler omits the 2*8 dilated history pair = 112 B/px.
  // TAA retains: 34B temporal history + 8B flickering history = 42 B/px.
  const bytesPerPixel = !isTemporal
    ? 0
    : mode === 'temporal-upscaler'
      ? rasterTemporalUpscaler
        ? 112
        : 128
      : 42;
  const baseHistoryBytes = Math.max(1, width) * Math.max(1, height) * bytesPerPixel;
  const activeBytes = Math.max(baseHistoryBytes, resourceBytes?.activeBytes ?? 0);
  const retiringBytes = resourceBytes?.retiringBytes ?? 0;
  return Object.freeze({
    mode,
    status,
    historyValid,
    historyAttempt,
    epoch: deviceGeneration,
    viewIdentity: submitted?.viewIdentity ?? 'primary',
    resetReason: snap?.resetReason,
    frameIndex,
    sampleIndex: frameIndex,
    historyBytes: activeBytes,
    resources: Object.freeze({
      activeBytes,
      liveBytes: activeBytes,
      retiringBytes,
      totalBytes: activeBytes + retiringBytes,
    }),
    coverage: Object.freeze({ width: Math.max(1, width), height: Math.max(1, height) }),
    deviceGeneration,
  });
}

export function buildCompatTemporalTargetInspection(
  antialias: string,
  width: number,
  height: number,
) {
  if (antialias !== 'taa' && antialias !== 'temporal-upscaler') return undefined;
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
  submitted?: CompatTemporalSubmittedSnapshot | undefined,
) {
  if (!state.drsActive) return undefined;
  const scale = state.drsFixed ? state.drsScale : (submitted?.drsScale ?? state.drsScale);
  const outputWidth = Math.max(1, width | 0);
  const outputHeight = Math.max(1, height | 0);
  const internalWidth = Math.max(1, Math.round(outputWidth * scale));
  const internalHeight = Math.max(1, Math.round(outputHeight * scale));
  return Object.freeze({
    status: state.drsFixed ? ('fixed' as const) : ('adaptive' as const),
    targetGpuMs: state.drsTargetGpuMs,
    gpuMs: undefined,
    extent: Object.freeze({
      internalWidth,
      internalHeight,
      outputWidth,
      outputHeight,
      scale,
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
  state: 'alive' | 'device-lost' | 'recovering' | 'disposed',
  deviceGeneration: number,
  staleLossEvents = 0,
) {
  return Object.freeze({
    phase:
      state === 'device-lost' || state === 'recovering'
        ? ('recovering' as const)
        : ('idle' as const),
    lastOutcome: deviceGeneration > 0 ? ('succeeded' as const) : ('none' as const),
    ...(deviceGeneration > 0 ? { candidateGeneration: deviceGeneration } : {}),
    staleLossEvents,
  });
}

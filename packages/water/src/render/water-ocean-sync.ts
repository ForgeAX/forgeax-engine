// SI-metric ECS synchronization for OceanFFT subsystem:
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Public/FFTOceanPatchSubsystem.h:15-36
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/FFTOceanPatchSubsystem.cpp:25-138
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterRiverActor.cpp:82-90, 745-753

import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import type { KernelError, Result, TextureId } from '@forgeax/engine-render-kernel';
import { WATER_SYSTEM_RESOURCE, type WaterSimulationRecipeAsset } from '../contracts.js';
import {
  WATER_OCEAN_FFT_RESOURCE,
  WaterFluidSimulation,
  WaterOceanFftState,
  type WaterOceanFftWorldConfig,
  type WaterOceanFftWorldState,
} from '../scene/components.js';
import type { WaterSystem } from '../system.js';
import {
  OCEAN_PATCH_DEFAULTS,
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftConfig,
  type WaterOceanFftInput,
  type WaterOceanFftInspection,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftKernelFeatureOptions,
  type WaterOceanFftOutput,
} from './ocean-fft-kernel-feature.js';

export { WATER_OCEAN_FFT_RESOURCE, type WaterOceanFftWorldConfig, type WaterOceanFftWorldState };

/** Default  Grid2D_OceanPatch world config in SI units (m, m/s, m/s^2). */
export const OCEAN_PATCH_WORLD_CONFIG: WaterOceanFftWorldConfig = Object.freeze({
  fftResolution: OCEAN_PATCH_DEFAULTS.fftResolution,
  domainLengthM: OCEAN_PATCH_DEFAULTS.domainLengthM,
  normalDomainSizeM: OCEAN_PATCH_DEFAULTS.normalDomainSizeM,
  gravityMPerSec2: OCEAN_PATCH_DEFAULTS.gravityMPerSec2,
  phillipsAmplitude: OCEAN_PATCH_DEFAULTS.phillipsAmplitude,
  windAngleDegrees: OCEAN_PATCH_DEFAULTS.windAngleDegrees,
  windSpeedMPerSec: OCEAN_PATCH_DEFAULTS.windSpeedMPerSec,
  windAlignment: OCEAN_PATCH_DEFAULTS.windAlignment,
  timeScale: OCEAN_PATCH_DEFAULTS.timeScale,
});

export type WaterOceanSyncSource =
  | 'none'
  | 'configured'
  | 'resource'
  | 'replicated-component'
  | 'recipe';

export interface WaterOceanSyncHostAdapter {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture?: boolean | undefined;
  enableWaterOceanFft(
    name?: string,
    opts?: WaterOceanFftKernelFeatureOptions,
  ): Result<WaterOceanFftKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  waterOceanNoise?(world: World, guid: string): TextureId | undefined;
}

export interface WaterOceanSyncStatus {
  readonly active: boolean;
  readonly supported: boolean;
  readonly frameNumber: number;
  readonly source: WaterOceanSyncSource;
  readonly noiseReady: boolean;
  readonly error?: KernelError | undefined;
  readonly feature?: WaterOceanFftInspection | undefined;
}

interface ResolvedOceanDemand {
  readonly source: WaterOceanSyncSource;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly config: WaterOceanFftConfig;
  readonly timeSeconds: number;
  readonly revision: number;
  readonly noiseTextureGuid?: string | undefined;
  readonly outputNames?: readonly string[] | undefined;
}

function resolveAuthoritativeWaterClock(world: World, fallbackElapsedSeconds = 0): number {
  const fallback = Number.isFinite(fallbackElapsedSeconds) ? fallbackElapsedSeconds : 0;
  if (!world.hasResource(WATER_SYSTEM_RESOURCE)) return fallback;
  const waterSystem = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
  const timeSeconds = waterSystem.getWaterTimeSeconds();
  const sysClock = Number.isFinite(timeSeconds) ? timeSeconds : 0;
  if (
    waterSystem.getOverrideWavesTimeSeconds() >= 0 ||
    sysClock > 0 ||
    waterSystem.isWavesFrozen() ||
    waterSystem.isWaveTimePaused()
  ) {
    return sysClock;
  }
  return fallback;
}

function demandFromWorldState(
  state: WaterOceanFftWorldState,
  source: 'configured' | 'resource',
  world: World,
  fallbackElapsedSeconds = 0,
): ResolvedOceanDemand {
  const mergedConfig: WaterOceanFftConfig = {
    ...OCEAN_PATCH_WORLD_CONFIG,
    ...(state.config ?? {}),
    slosh: OCEAN_PATCH_DEFAULTS.slosh,
  };
  const timeSeconds =
    state.timeSeconds !== undefined && Number.isFinite(state.timeSeconds)
      ? state.timeSeconds
      : resolveAuthoritativeWaterClock(world, fallbackElapsedSeconds);
  return {
    source,
    enabled: state.enabled !== false,
    paused: state.paused === true,
    config: mergedConfig,
    timeSeconds,
    revision: (state.revision ?? 1) >>> 0,
    ...(state.noiseTextureGuid !== undefined && state.noiseTextureGuid.length > 0
      ? { noiseTextureGuid: state.noiseTextureGuid }
      : {}),
    ...(state.outputNames !== undefined ? { outputNames: state.outputNames } : {}),
  };
}

function resolveReplicatedComponentDemand(world: World): ResolvedOceanDemand | undefined {
  const query = world.query({ read: [WaterOceanFftState] });
  if (!query.ok) return undefined;

  let resolved: ResolvedOceanDemand | undefined;
  query.value.forEach((row) => {
    if (resolved !== undefined) return;
    const data = row.get(WaterOceanFftState);
    const outputNames =
      data.hasCustomOutputNames && data.outputNamesJoined.length > 0
        ? data.outputNamesJoined.split('\u0000')
        : data.hasCustomOutputNames
          ? []
          : undefined;
    resolved = {
      source: 'replicated-component',
      enabled: Boolean(data.enabled),
      paused: Boolean(data.paused),
      config: {
        fftResolution: Number(data.fftResolution),
        domainLengthM: Number(data.domainLengthM),
        normalDomainSizeM: Number(data.normalDomainSizeM),
        gravityMPerSec2: Number(data.gravityMPerSec2),
        phillipsAmplitude: Number(data.phillipsAmplitude),
        windAngleDegrees: Number(data.windAngleDegrees),
        windSpeedMPerSec: Number(data.windSpeedMPerSec),
        windAlignment: Number(data.windAlignment),
        timeScale: Number(data.timeScale),
        slosh: OCEAN_PATCH_DEFAULTS.slosh,
      },
      timeSeconds: Number.isFinite(data.timeSeconds) ? Number(data.timeSeconds) : 0,
      revision: Number(data.revision) >>> 0,
      ...(data.noiseTextureGuid.length > 0 ? { noiseTextureGuid: data.noiseTextureGuid } : {}),
      ...(outputNames !== undefined ? { outputNames } : {}),
    };
  });
  return resolved;
}

function resolveWaterAdvancedRecipeDemand(
  world: World,
  fallbackElapsedSeconds = 0,
): ResolvedOceanDemand | undefined {
  const registry = world.assets;
  if (registry === undefined) return undefined;
  const simQuery = world.query({ read: [WaterFluidSimulation] });
  if (!simQuery.ok) return undefined;

  const records = runtimeAssets(registry);
  let resolved: ResolvedOceanDemand | undefined;
  simQuery.value.forEach((row) => {
    if (resolved !== undefined) return;
    const sim = row.get(WaterFluidSimulation);
    if (!sim.enabled) return;
    const recipeHandle = Number(sim.recipe);
    if (!(recipeHandle > 0)) return;
    const recipeRes = records.resolveStoredAsset<WaterSimulationRecipeAsset>(recipeHandle);
    if (!recipeRes.ok || recipeRes.value.kind !== 'water-simulation-recipe') return;
    const recipe = recipeRes.value;
    if (
      recipe.system !== 'water-advanced' ||
      !recipe.enabledFeatures.includes('oceanPatch') ||
      recipe.oceanPatchConfig?.algorithm !== 'ocean-spectrum-fft/2'
    ) {
      return;
    }
    const patch = recipe.oceanPatchConfig;
    const verRes = records.version(recipeHandle);
    const assetVersion = verRes.ok ? verRes.value : 1;
    resolved = {
      source: 'recipe',
      enabled: true,
      paused: false,
      config: {
        fftResolution: patch.fftResolution,
        domainLengthM: patch.domainLengthM,
        normalDomainSizeM: patch.normalDomainSizeM,
        gravityMPerSec2: patch.gravityMPerSec2,
        phillipsAmplitude: patch.phillipsAmplitude,
        windAngleDegrees: patch.windAngleDegrees,
        windSpeedMPerSec: patch.windSpeedMPerSec,
        windAlignment: patch.windAlignment,
        timeScale: patch.timeScale,
        slosh: patch.slosh,
      },
      timeSeconds: resolveAuthoritativeWaterClock(world, fallbackElapsedSeconds),
      revision: ((Number(sim.resetRevision) >>> 0) + (assetVersion >>> 0)) >>> 0,
      ...(patch.noiseTextureGuid.length > 0 ? { noiseTextureGuid: patch.noiseTextureGuid } : {}),
    };
  });
  return resolved;
}

/**
 * Lazy on-demand GPU OceanFFT synchronizer for OceanFFT subsystem::GetOceanNormalRT
 * (FFTOceanPatchSubsystem.cpp:89-138): allocates zero GPU resources until an active OceanPatch consumer
 * exists, guards against duplicate same-frame advancement, and degrades cleanly on non-compute RHI tiers.
 */
export class EcsWaterOceanSync {
  private readonly featureName: string;
  private configuredState: WaterOceanFftWorldState | undefined;
  private handle: WaterOceanFftKernelFeatureHandle | undefined;
  private lastHost: WaterOceanSyncHostAdapter | undefined;
  private featureEnabled = false;
  private lastFrameNumber = -1;
  private lockedFrameTimeSeconds: number | undefined;
  private lastSupported = false;
  private lastSource: WaterOceanSyncSource = 'none';
  private lastNoiseReady = true;
  private lastError: KernelError | undefined;

  constructor(featureName: string = WATER_OCEAN_FFT_KERNEL_FEATURE) {
    this.featureName = featureName;
  }

  configure(state: WaterOceanFftWorldState | undefined): void {
    this.configuredState = state;
  }

  sync(
    world: World,
    host: WaterOceanSyncHostAdapter,
    frameNumber: number,
    isOffscreenView = false,
    fallbackElapsedSeconds = 0,
  ): void {
    if (isOffscreenView) {
      return;
    }
    this.lastHost = host;
    const supported = host.supportsCompute === true && host.supportsStorageTexture !== false;
    this.lastSupported = supported;

    const demand = this.resolveDemand(world, fallbackElapsedSeconds);
    const effectiveTimeSeconds = this.lockFrameTimeSeconds(frameNumber, demand);
    this.lastSource = demand?.source ?? 'none';

    if (!supported) {
      this.lastError = undefined;
      this.lastNoiseReady = false;
      this.deactivateFeature(host);
      return;
    }

    if (demand === undefined || !demand.enabled) {
      this.lastError = undefined;
      this.lastNoiseReady = true;
      this.deactivateFeature(host);
      return;
    }

    const handle = this.ensureFeatureHandle(host);
    if (handle === undefined) {
      return;
    }

    this.lastError = undefined;
    const resolvedNoise =
      demand.noiseTextureGuid !== undefined
        ? host.waterOceanNoise?.(world, demand.noiseTextureGuid)
        : undefined;
    this.lastNoiseReady = demand.noiseTextureGuid === undefined || resolvedNoise !== undefined;

    const input: WaterOceanFftInput = {
      config: demand.config,
      timeSeconds: effectiveTimeSeconds ?? demand.timeSeconds,
      revision: demand.revision,
      paused: demand.paused,
      ...(resolvedNoise !== undefined ? { noiseTexture: resolvedNoise } : {}),
      ...(demand.outputNames !== undefined ? { outputNames: demand.outputNames } : {}),
    };

    if (!handle.set(input)) {
      this.setGraphFeatureEnabled(host, false);
      return;
    }

    this.setGraphFeatureEnabled(host, handle.inspect().scheduled);
  }

  private lockFrameTimeSeconds(
    frameNumber: number,
    demand: ResolvedOceanDemand | undefined,
  ): number | undefined {
    const isRepeatSameFrame = frameNumber >= 0 && frameNumber === this.lastFrameNumber;
    if (!isRepeatSameFrame) {
      this.lastFrameNumber = frameNumber;
      this.lockedFrameTimeSeconds = demand?.timeSeconds;
      return demand?.timeSeconds;
    }
    if (this.lockedFrameTimeSeconds === undefined && demand !== undefined) {
      this.lockedFrameTimeSeconds = demand.timeSeconds;
    }
    return this.lockedFrameTimeSeconds ?? demand?.timeSeconds;
  }

  private ensureFeatureHandle(
    host: WaterOceanSyncHostAdapter,
  ): WaterOceanFftKernelFeatureHandle | undefined {
    if (this.handle !== undefined && !this.handle.disposed) {
      return this.handle;
    }
    const enabledRes = host.enableWaterOceanFft(this.featureName, {
      supportsCompute: host.supportsCompute,
      supportsStorageTexture: host.supportsStorageTexture,
    });
    if (!enabledRes.ok) {
      this.lastError = enabledRes.error;
      this.lastNoiseReady = false;
      this.setGraphFeatureEnabled(host, false);
      return undefined;
    }
    this.handle = enabledRes.value;
    return this.handle;
  }

  output(): WaterOceanFftOutput | undefined {
    return this.handle?.output();
  }

  status(): WaterOceanSyncStatus {
    const inspection = this.handle?.inspect();
    return {
      active: inspection?.active === true,
      supported: this.lastSupported,
      frameNumber: this.lastFrameNumber,
      source: this.lastSource,
      noiseReady: this.lastNoiseReady,
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
      ...(inspection !== undefined ? { feature: inspection } : {}),
    };
  }

  clear(): void {
    this.handle?.set(undefined);
    if (this.lastHost !== undefined) {
      this.setGraphFeatureEnabled(this.lastHost, false);
    } else {
      this.featureEnabled = false;
    }
    this.lockedFrameTimeSeconds = undefined;
    this.lastSource = 'none';
    this.lastNoiseReady = true;
    this.lastError = undefined;
  }

  dispose(): void {
    this.configuredState = undefined;
    this.handle?.dispose();
    if (this.lastHost !== undefined) {
      this.setGraphFeatureEnabled(this.lastHost, false);
    } else {
      this.featureEnabled = false;
    }
    this.handle = undefined;
    this.lastHost = undefined;
    this.lastFrameNumber = -1;
    this.lockedFrameTimeSeconds = undefined;
    this.lastSource = 'none';
    this.lastNoiseReady = true;
    this.lastError = undefined;
  }

  private resolveDemand(world: World, fallbackElapsedSeconds = 0): ResolvedOceanDemand | undefined {
    if (this.configuredState !== undefined) {
      return demandFromWorldState(
        this.configuredState,
        'configured',
        world,
        fallbackElapsedSeconds,
      );
    }
    if (world.hasResource(WATER_OCEAN_FFT_RESOURCE)) {
      return demandFromWorldState(
        world.getResource(WATER_OCEAN_FFT_RESOURCE),
        'resource',
        world,
        fallbackElapsedSeconds,
      );
    }
    const replicated = resolveReplicatedComponentDemand(world);
    if (replicated !== undefined) {
      return replicated;
    }
    return resolveWaterAdvancedRecipeDemand(world, fallbackElapsedSeconds);
  }

  private deactivateFeature(host: WaterOceanSyncHostAdapter): void {
    this.handle?.set(undefined);
    this.setGraphFeatureEnabled(host, false);
  }

  private setGraphFeatureEnabled(host: WaterOceanSyncHostAdapter, enabled: boolean): void {
    if (this.featureEnabled !== enabled) {
      host.setFeatureEnabled(this.featureName, enabled);
      this.featureEnabled = enabled;
    }
  }
}

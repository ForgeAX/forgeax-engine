// The water of a kernel host: hardware capability classification, WaterInfo capture, shallow fluid
// solver, spectral ocean patch, and Single-Layer Water surface draws.

import type { World } from '@forgeax/engine-ecs';
import type { RenderInspection } from '@forgeax/engine-render';
import type {
  CreateKernelWater,
  KernelWater,
  KernelWaterFrame,
  KernelWaterHost,
} from '@forgeax/engine-render/kernel';
import type {
  KernelError,
  KernelStandardExtraReadback,
  KernelStandardRenderObjectInput,
  Result,
} from '@forgeax/engine-render-kernel';
import {
  createWaterFluidKernelFeature,
  WATER_FLUID_FEATURE_IDENTITY,
  type WaterFluidField,
  type WaterFluidKernelFeatureHandle,
  type WaterFluidKernelFeatureOptions,
} from './fluid-kernel-feature';
import {
  createWaterOceanFftKernelFeature,
  WATER_OCEAN_FEATURE_IDENTITY,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftKernelFeatureOptions,
} from './ocean-fft-kernel-feature';
import { EcsWaterFluidSync, type WaterFluidSyncHostAdapter } from './water-fluid-sync';
import {
  createWaterInfoKernelFeature,
  WATER_INFO_FEATURE_IDENTITY,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoKernelFeatureOptions,
} from './water-info-kernel-feature';
import { EcsWaterInfoSync, type WaterInfoSyncHostAdapter } from './water-info-sync';
import { EcsWaterOceanSync, type WaterOceanSyncHostAdapter } from './water-ocean-sync';
import { EcsWaterSync } from './water-surface-sync';

export type WaterRenderCapabilityTier = 'high' | 'medium' | 'low' | 'disabled';
export type WaterGpuExecutionMode = 'compute' | 'raster' | 'disabled';

export interface WaterRenderCapabilities {
  readonly tier: WaterRenderCapabilityTier;
  readonly ready: boolean;
  readonly singleLayerOptics: boolean;
  readonly waterInfoExecutionMode: WaterGpuExecutionMode;
  readonly fluidExecutionMode: WaterGpuExecutionMode;
  readonly waterSurfaceTiledClassification: boolean;
  readonly waterSurfaceSsr: boolean;
  readonly oceanFft: boolean;
  readonly underwaterPostProcess: boolean;
}

export type WaterRenderCapabilityInput = Pick<RenderInspection, 'state' | 'capabilities'>;

function selectWaterTier(input: WaterRenderCapabilityInput): WaterRenderCapabilityTier {
  const caps = input.capabilities;
  if (input.state !== 'alive' || caps.backendKind === 'null' || !caps.rgba16floatRenderable) {
    return 'disabled';
  }
  const hasComputeStorage =
    caps.compute && caps.storageTexture && caps.storageBuffer && caps.rgba16floatStorage !== false;
  if (!hasComputeStorage) return 'low';
  if (caps.rgba32floatRenderable && caps.indirectDrawing && caps.depthTextureLoad) {
    return 'high';
  }
  return 'medium';
}

/** Classifies hardware RHI facts into four deterministic Water rendering capability tiers. */
export function inspectWaterRenderCapabilities(
  inspection: WaterRenderCapabilityInput,
): WaterRenderCapabilities {
  const tier = selectWaterTier(inspection);
  const ready = tier !== 'disabled';
  const hasCompute = tier === 'high' || tier === 'medium';
  const executionMode: WaterGpuExecutionMode = !ready
    ? 'disabled'
    : hasCompute
      ? 'compute'
      : 'raster';
  return Object.freeze({
    tier,
    ready,
    singleLayerOptics: ready,
    waterInfoExecutionMode: executionMode,
    fluidExecutionMode: executionMode,
    waterSurfaceTiledClassification: hasCompute,
    waterSurfaceSsr: hasCompute && Boolean(inspection.capabilities.depthTextureLoad),
    oceanFft: hasCompute,
    underwaterPostProcess: ready,
  });
}

function resolveDiagnosticStatus(
  active: boolean,
  hasBlockingIssue: boolean,
): 'active' | 'failed' | 'disabled' {
  if (active) return 'active';
  return hasBlockingIssue ? 'failed' : 'disabled';
}

/** How the water Scene plugin names a water body entity in fluid plans. */
const SCENE_BODY_PREFIX = 'scene-entity:';

export class KernelWaterSystems implements KernelWater {
  readonly info = new EcsWaterInfoSync();
  readonly fluid = new EcsWaterFluidSync();
  readonly ocean = new EcsWaterOceanSync();
  readonly surfaces: EcsWaterSync;
  private readonly infoAdapter: WaterInfoSyncHostAdapter;
  private readonly fluidAdapter: WaterFluidSyncHostAdapter;
  private readonly oceanAdapter: WaterOceanSyncHostAdapter;

  constructor(private readonly host: KernelWaterHost) {
    this.surfaces = new EcsWaterSync(host.source, {
      supportsScene4Bgl: host.supportsScene4Bgl,
      assets: host.assets,
      maxStorageBuffersPerShaderStage: host.maxStorageBuffersPerShaderStage,
      ensureOpaqueDepthTexture: (width, height) => host.opaqueDepthTexture(width, height),
    });
    this.surfaces.fluidField = (bodyEntity) => this.fluidField(bodyEntity);
    this.surfaces.oceanField = (name) => this.ocean.published(name);
    this.surfaces.zoneBed = (zoneGuid) => this.info.bed(zoneGuid);
    this.surfaces.zoneWaterInfo = (zoneGuid) => this.info.published(zoneGuid);

    const setFeatureEnabled = (name: string, enabled: boolean) =>
      host.setFeatureEnabled(name, enabled);
    this.infoAdapter = {
      get supportsCompute() {
        return host.capabilities().supportsCompute;
      },
      enableWaterInfo: (options) => this.enableInfo(options),
      setFeatureEnabled,
    };
    this.fluidAdapter = {
      get fluidCapabilities() {
        return host.capabilities();
      },
      enableWaterFluid: (options) => this.enableFluid(options),
      waterFluidBed: (bodyGuid) =>
        bodyGuid.startsWith(SCENE_BODY_PREFIX)
          ? this.surfaces.bathymetry(Number(bodyGuid.slice(SCENE_BODY_PREFIX.length)))
          : undefined,
      setFeatureEnabled,
    };
    this.oceanAdapter = {
      get supportsCompute() {
        return host.capabilities().supportsCompute;
      },
      enableWaterOceanFft: (name, options) => this.enableOceanFft(name, options),
      setFeatureEnabled,
      waterOceanNoise: (world, guid) => host.assetTexture(world, guid),
      readbackTicket: (ticketId) => host.readbackTicket(ticketId),
    };
  }

  /** Registers the WaterInfo capture passes; they start disabled. */
  enableInfo(
    options?: WaterInfoKernelFeatureOptions,
  ): Result<WaterInfoKernelFeatureHandle, KernelError> {
    const { supportsCompute, rgba32floatRenderable } = this.host.capabilities();
    return this.host.registerFeature(
      createWaterInfoKernelFeature(this.host.assets, {
        supportsCompute,
        rgba32floatRenderable,
        ...options,
      }),
    );
  }

  /** Registers the spectral ocean field passes; they start disabled. */
  enableOceanFft(
    name?: string,
    options?: WaterOceanFftKernelFeatureOptions,
  ): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
    const { supportsCompute } = this.host.capabilities();
    return this.host.registerFeature(
      createWaterOceanFftKernelFeature(this.host.assets, {
        ...(name === undefined ? {} : { name }),
        supportsCompute,
        ...options,
      }),
    );
  }

  /** Registers the water fluid simulation passes; they start disabled. */
  enableFluid(
    options?: WaterFluidKernelFeatureOptions,
  ): Result<WaterFluidKernelFeatureHandle, KernelError> {
    const {
      supportsCompute,
      supportsStorageTexture,
      rgba32floatRenderable,
      rgba16floatRenderable,
    } = this.host.capabilities();
    return this.host.registerFeature(
      createWaterFluidKernelFeature(this.host.assets, {
        supportsCompute,
        supportsStorageTexture,
        rgba32floatRenderable,
        rgba16floatRenderable,
        ...options,
      }),
    );
  }

  /** The fluid simulation field a water body entity samples, when one is running. */
  fluidField(bodyEntity: number): WaterFluidField | undefined {
    return this.fluid.field(`${SCENE_BODY_PREFIX}${bodyEntity}`);
  }

  get hasSurfaces(): boolean {
    return this.surfaces.hasActiveWater;
  }

  /** WaterInfo runs first so the fluid solver and water surfaces read its published GPU beds. */
  syncFeatures(world: World, frame: KernelWaterFrame): void {
    this.surfaces.setCameraPosition(frame.cameraPosition);
    if (frame.displayView !== undefined) {
      this.info.sync(
        world,
        this.infoAdapter,
        frame.frameNumber,
        frame.displayView,
        frame.cameraPosition,
      );
    }
    this.fluid.sync(
      world,
      this.fluidAdapter,
      frame.frameNumber,
      frame.elapsedSeconds,
      frame.deltaSeconds,
    );
    this.ocean.sync(world, this.oceanAdapter, frame.frameNumber);
  }

  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    this.surfaces.sync(world, elapsedSeconds, upserts, removed);
  }

  /** Ensures and binds the current-resolution opaque scene depth snapshot for SLW refraction. */
  syncOpaqueDepth(width: number, height: number): void {
    if (this.surfaces.hasActiveWater) {
      this.surfaces.syncOpaqueDepthTexture(width, height);
    }
  }

  bodyWaves(bodyEntity: number): ReturnType<EcsWaterSync['bodyWaves']> {
    return this.surfaces.bodyWaves(bodyEntity);
  }

  readbacks(): readonly KernelStandardExtraReadback[] {
    const fluidReadbacks = this.fluid.readbacks();
    const oceanReadbacks = this.ocean.readbacks();
    if (oceanReadbacks.length === 0) return fluidReadbacks;
    if (fluidReadbacks.length === 0) return oceanReadbacks;
    return [...fluidReadbacks, ...oceanReadbacks];
  }

  submitted(frame: KernelWaterFrame): void {
    this.fluid.submitted();
    this.ocean.submitted();
    if (frame.displayView !== undefined) {
      this.info.submitted(frame.frameNumber);
    }
  }

  diagnostics(): ReturnType<KernelWater['diagnostics']> {
    const fluidStatus = this.fluid.status();
    const oceanStatus = this.ocean.status();
    const infoStatus = this.info.status();
    return [
      {
        identity: WATER_FLUID_FEATURE_IDENTITY,
        status: resolveDiagnosticStatus(fluidStatus.active, fluidStatus.issues.length > 0),
        inspection: fluidStatus,
      },
      {
        identity: WATER_OCEAN_FEATURE_IDENTITY,
        status: resolveDiagnosticStatus(oceanStatus.active, oceanStatus.issues.length > 0),
        inspection: oceanStatus,
      },
      {
        identity: WATER_INFO_FEATURE_IDENTITY,
        status: resolveDiagnosticStatus(
          infoStatus.active,
          infoStatus.issues.some((issue) => issue.kind !== 'source-retry'),
        ),
        inspection: infoStatus,
      },
    ];
  }

  clear(): void {
    this.fluid.dispose();
    this.surfaces.clear();
  }
}

/** The water a kernel host renders, for `KernelRenderHostOptions.water`. */
export const kernelWater: CreateKernelWater = (host) => new KernelWaterSystems(host);

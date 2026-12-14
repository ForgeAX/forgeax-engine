// The water of a kernel host: the WaterInfo capture, the fluid solver, the ocean patch and
// the surface draws, wired to each other and to the services the host lends.

import type { World } from '@forgeax/engine-ecs';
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
import { EcsWaterFluidSync, type WaterFluidSyncHostAdapter } from './ecs-water-fluid-sync';
import { EcsWaterInfoSync, type WaterInfoSyncHostAdapter } from './ecs-water-info-sync';
import { EcsWaterOceanSync, type WaterOceanSyncHostAdapter } from './ecs-water-ocean-sync';
import { EcsWaterSync } from './ecs-water-sync';
import {
  createWaterFluidKernelFeature,
  WATER_FLUID_FEATURE_IDENTITY,
  type WaterFluidBed,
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
import {
  createWaterInfoKernelFeature,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoKernelFeatureOptions,
} from './water-info-kernel-feature';
import { WATER_INFO_FEATURE_IDENTITY } from './water-info-publication-work';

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
    this.surfaces.fluidField = (body) => this.fluidField(body);
    this.surfaces.oceanField = (name) => this.ocean.published(name);
    this.surfaces.zoneBed = (zoneGuid) => this.info.bed(zoneGuid);
    this.surfaces.zoneWaterInfo = (zoneGuid) => this.info.published(zoneGuid);
    this.infoAdapter = {
      get supportsCompute() {
        return host.capabilities().supportsCompute;
      },
      enableWaterInfo: (options) => this.enableInfo(options),
      setFeatureEnabled: (name, enabled) => host.setFeatureEnabled(name, enabled),
    };
    this.fluidAdapter = {
      get fluidCapabilities() {
        const caps = host.capabilities();
        return {
          supportsCompute: caps.supportsCompute,
          supportsStorageTexture: caps.supportsStorageTexture,
          rgba32floatRenderable: caps.rgba32floatRenderable,
          rgba16floatRenderable: caps.rgba16floatRenderable,
        };
      },
      enableWaterFluid: (options) => this.enableFluid(options),
      waterFluidBed: (bodyGuid) =>
        bodyGuid.startsWith(SCENE_BODY_PREFIX)
          ? this.fluidBed(Number(bodyGuid.slice(SCENE_BODY_PREFIX.length)))
          : undefined,
      readbackTicket: (ticketId) => host.readbackTicket(ticketId),
      setFeatureEnabled: (name, enabled) => host.setFeatureEnabled(name, enabled),
    };
    this.oceanAdapter = {
      get supportsCompute() {
        return host.capabilities().supportsCompute;
      },
      enableWaterOceanFft: (name, options) => this.enableOceanFft(name, options),
      setFeatureEnabled: (name, enabled) => host.setFeatureEnabled(name, enabled),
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

  /** The terrain bed under a water body entity, as the shallow fluid solver reads it. */
  private fluidBed(bodyEntity: number): WaterFluidBed | undefined {
    const baked = this.surfaces.bathymetry(bodyEntity);
    if (baked === undefined) return undefined;
    if ('captured' in baked) return baked.captured;
    const texture = this.host.sceneTexture(baked.bathy.textureKey);
    if (texture === undefined) return undefined;
    const { minX, minZ, invSpanX, invSpanZ } = baked.bathy;
    return { texture, minX, minZ, invSpanX, invSpanZ, levelY: baked.levelY };
  }

  get hasSurfaces(): boolean {
    return this.surfaces.hasActiveWater;
  }

  /** WaterInfo, then the fluid solver and the ocean patch that read the beds it holds. */
  syncFeatures(world: World, frame: KernelWaterFrame): void {
    // WaterInfo follows the display view; a render into a texture leaves it alone. It runs
    // first: the fluid solver and the water surfaces read the beds it holds this frame.
    if (frame.displayView !== undefined)
      this.info.sync(
        world,
        this.infoAdapter,
        frame.frameNumber,
        frame.displayView,
        frame.cameraPosition,
      );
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
    if (this.surfaces.hasActiveWater) this.surfaces.syncOpaqueDepthTexture(width, height);
  }

  bodyWaves(bodyEntity: number): ReturnType<EcsWaterSync['bodyWaves']> {
    return this.surfaces.bodyWaves(bodyEntity);
  }

  readbacks(): readonly KernelStandardExtraReadback[] {
    const fluid = this.fluid.readbacks();
    const ocean = this.ocean.readbacks();
    if (ocean.length === 0) return fluid;
    return fluid.length === 0 ? ocean : [...fluid, ...ocean];
  }

  submitted(frame: KernelWaterFrame): void {
    this.fluid.submitted();
    this.ocean.submitted();
    if (frame.displayView !== undefined) this.info.submitted(frame.frameNumber);
  }

  diagnostics(): ReturnType<KernelWater['diagnostics']> {
    const fluid = this.fluid.status();
    const ocean = this.ocean.status();
    const info = this.info.status();
    return [
      {
        identity: WATER_FLUID_FEATURE_IDENTITY,
        status: fluid.active ? 'active' : fluid.issues.length > 0 ? 'failed' : 'disabled',
        inspection: fluid,
      },
      {
        identity: WATER_OCEAN_FEATURE_IDENTITY,
        status: ocean.active ? 'active' : ocean.issues.length > 0 ? 'failed' : 'disabled',
        inspection: ocean,
      },
      {
        identity: WATER_INFO_FEATURE_IDENTITY,
        status: info.active
          ? 'active'
          : info.issues.some((issue) => issue.kind !== 'source-retry')
            ? 'failed'
            : 'disabled',
        inspection: info,
      },
    ];
  }

  clear(): void {
    this.surfaces.clear();
  }
}

/** The water a kernel host renders, for `KernelRenderHostOptions.water`. */
export const kernelWater: CreateKernelWater = (host) => new KernelWaterSystems(host);

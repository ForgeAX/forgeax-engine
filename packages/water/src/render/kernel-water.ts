// SI-metric (m, m/s, m^-1) & ForgeaX RH Y-up Thin Host Water Subsystem:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp (SetupViewFamily / SetupView / UpdateGPUBuffers, lines 107-367, 584-786)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp (ComputeUnderwaterPostProcess, lines 782-1012)

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { DirectionalLight } from '@forgeax/engine-render';
import type {
  KernelSurfaceSubmergedViewStatus,
  KernelSurfaceSubsystem,
  KernelSurfaceSubsystemFrame,
  KernelSurfaceSubsystemHost,
} from '@forgeax/engine-render/kernel';
import {
  type KernelError,
  type KernelStandardExtraReadback,
  type KernelStandardRenderObjectInput,
  ok,
  type Result,
  resolveDirectionalDirection,
  type TextureId,
  writeKernelPoseMatrixAt,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { err, type MaterialAsset, type MaterialValue } from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import {
  type Vec3,
  WATER_SYSTEM_RESOURCE,
  type WaterError,
  type WaterQueryField,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
} from '../contracts.js';
import type { WaterSystem } from '../system.js';
import { selectWaterView } from '../view-state.js';
import { evaluateWaterBodyWaveInfoAtPosition } from '../waves.js';
import {
  createWaterFluidKernelFeature,
  WATER_FLUID_FEATURE_IDENTITY,
  WATER_FLUID_KERNEL_FEATURE,
  type WaterFluidKernelFeatureHandle,
  type WaterFluidKernelFeatureOptions,
} from './fluid-kernel-feature.js';
import {
  createWaterOceanFftKernelFeature,
  WATER_OCEAN_FEATURE_IDENTITY,
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftKernelFeatureOptions,
} from './ocean-fft-kernel-feature.js';
import {
  createSingleLayerWaterSurfaceModelProvider,
  type SingleLayerWaterSurfaceModelProvider,
} from './slw-material-lowering.js';
import {
  createWaterAdvancedKernelFeature,
  UNDERWATER_POST_PROCESS_DEFAULTS,
  WATER_ADVANCED_KERNEL_FEATURE,
  WATER_UNDERWATER_PASS_NAME,
  type WaterAdvancedKernelFeatureHandle,
  type WaterAdvancedRuntimeParams,
  type WaterUnderwaterZoneDescriptor,
} from './water-advanced-feature.js';
import { EcsWaterFluidSync, type WaterFluidSyncHostAdapter } from './water-fluid-sync.js';
import {
  createWaterInfoKernelFeature,
  WATER_INFO_FEATURE_IDENTITY,
  WATER_INFO_KERNEL_FEATURE,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoKernelFeatureOptions,
  type WaterInfoPublished,
} from './water-info-kernel-feature.js';
import { EcsWaterInfoSync, type WaterInfoSyncHostAdapter } from './water-info-sync.js';
import {
  EcsWaterOceanSync,
  type WaterOceanFftWorldState,
  type WaterOceanSyncHostAdapter,
} from './water-ocean-sync.js';
import {
  type WaterRenderFrameSnapshot,
  WaterRenderWorldCollector,
} from './water-render-world-collector.js';
import {
  createWaterProceduralBakeFeature,
  EcsWaterSurfaceSync,
  readWaterRegistryAsset,
  WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
  type WaterProceduralBakeFeatureHandle,
  type WaterResolvedBodyFrameRecord,
} from './water-surface-sync.js';
import { hasSlwStorageSupport, WaterKernelMaterialFramePool } from './wave-material.js';

export type WaterRenderCapabilityTier = 'high' | 'medium' | 'low' | 'disabled';
export type WaterGpuExecutionMode = 'compute' | 'raster' | 'disabled';

export interface WaterRenderCapabilityInput {
  readonly state?: 'alive' | 'lost' | 'disposed' | string | undefined;
  readonly capabilities: RhiCaps;
}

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

const DISABLED_WATER_CAPABILITIES: WaterRenderCapabilities = Object.freeze({
  tier: 'disabled',
  ready: false,
  singleLayerOptics: false,
  waterInfoExecutionMode: 'disabled',
  fluidExecutionMode: 'disabled',
  waterSurfaceTiledClassification: false,
  waterSurfaceSsr: false,
  oceanFft: false,
  underwaterPostProcess: false,
});

/**
 * Classifies RHI device capabilities into Water hardware execution tiers (`high` / `medium` / `low` / `disabled`).
 */
export function inspectWaterRenderCapabilities(
  input: WaterRenderCapabilityInput,
): WaterRenderCapabilities {
  const { state, capabilities } = input;
  if (
    (state !== undefined && state !== 'alive') ||
    capabilities.backendKind === 'null' ||
    !capabilities.rgba16floatRenderable
  ) {
    return DISABLED_WATER_CAPABILITIES;
  }

  const supportsComputePipeline =
    capabilities.compute && capabilities.storageBuffer && capabilities.storageTexture;
  if (supportsComputePipeline) {
    const isHighTier =
      capabilities.indirectDrawing &&
      capabilities.depthTextureLoad &&
      capabilities.rgba32floatRenderable;
    return Object.freeze({
      tier: isHighTier ? 'high' : 'medium',
      ready: true,
      singleLayerOptics: true,
      waterInfoExecutionMode: 'compute',
      fluidExecutionMode: 'compute',
      waterSurfaceTiledClassification: false,
      waterSurfaceSsr: Boolean(capabilities.depthTextureLoad),
      oceanFft: true,
      underwaterPostProcess: true,
    });
  }

  return Object.freeze({
    tier: 'low',
    ready: true,
    singleLayerOptics: true,
    waterInfoExecutionMode: 'raster',
    fluidExecutionMode: 'raster',
    waterSurfaceTiledClassification: false,
    waterSurfaceSsr: false,
    oceanFft: false,
    underwaterPostProcess: true,
  });
}

export type KernelWaterHost = KernelSurfaceSubsystemHost;
export type KernelWaterFrame = KernelSurfaceSubsystemFrame;
export type KernelWaterUnderwaterStatus = KernelSurfaceSubmergedViewStatus;
export type KernelWater = KernelSurfaceSubsystem;
export type CreateKernelWater = (host: KernelWaterHost) => KernelWater;

const EMPTY_READBACKS: readonly KernelStandardExtraReadback[] = Object.freeze([]);
const DEFAULT_DRY_UNDERWATER_STATUS: KernelWaterUnderwaterStatus = Object.freeze({
  featureActive: false,
  cameraUnderwater: false,
  postProcessActive: false,
  waterLevelM: 0,
  activeBodyCount: 0,
});

function readFiniteScalar(value: MaterialValue | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readFiniteRgb(
  value: MaterialValue | null | undefined,
): readonly [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length < 3) return undefined;
  const r = Number(value[0]);
  const g = Number(value[1]);
  const b = Number(value[2]);
  return Number.isFinite(r + g + b) ? [r, g, b] : undefined;
}

interface ExtractedUnderwaterMaterialOverrides {
  readonly absorptionRgb?: readonly [number, number, number];
  readonly fogPerM?: number;
  readonly fogScatterColor?: readonly [number, number, number];
  readonly fogAmbientColor?: readonly [number, number, number];
  readonly bandColor?: readonly [number, number, number];
  readonly bandOpacity?: number;
  readonly bandWidthM?: number;
  readonly bandOffset?: number;
  readonly wetAlphaM?: number;
  readonly wetRadiusM?: number;
  readonly wetHardness?: number;
  readonly nearPlaneM?: number;
  readonly scatteringAniso?: number;
  readonly maxDepthM?: number;
  readonly fixedWaterDepthM?: number;
  readonly targetWaveMaskDepthM?: number;
  readonly velocityToMaskWavesMps?: number;
}

type MutableUnderwaterMaterialOverrides = {
  -readonly [K in keyof ExtractedUnderwaterMaterialOverrides]: ExtractedUnderwaterMaterialOverrides[K];
};

function assignUnderwaterOpticsOverrides(
  vals: Readonly<Record<string, MaterialValue | null | undefined>>,
  out: MutableUnderwaterMaterialOverrides,
): void {
  const absorptionRgb = readFiniteRgb(vals.absorptionPerM);
  if (absorptionRgb !== undefined) out.absorptionRgb = absorptionRgb;
  const fogPerM = readFiniteScalar(vals.fogPerM);
  if (fogPerM !== undefined) out.fogPerM = fogPerM;
  const fogScatterColor = readFiniteRgb(vals.fogScatterColor);
  if (fogScatterColor !== undefined) out.fogScatterColor = fogScatterColor;
  const fogAmbientColor = readFiniteRgb(vals.fogAmbientColor);
  if (fogAmbientColor !== undefined) out.fogAmbientColor = fogAmbientColor;
  const bandColor = readFiniteRgb(vals.bandColor);
  if (bandColor !== undefined) out.bandColor = bandColor;
  const bandOpacity = readFiniteScalar(vals.bandOpacity);
  if (bandOpacity !== undefined) out.bandOpacity = bandOpacity;
  const scatteringAniso = readFiniteScalar(vals.scatteringAniso);
  if (scatteringAniso !== undefined) out.scatteringAniso = scatteringAniso;
}

function assignUnderwaterLensAndDepthOverrides(
  vals: Readonly<Record<string, MaterialValue | null | undefined>>,
  out: MutableUnderwaterMaterialOverrides,
): void {
  const bandWidthM = readFiniteScalar(vals.bandWidthM);
  if (bandWidthM !== undefined) out.bandWidthM = bandWidthM;
  const bandOffset = readFiniteScalar(vals.bandOffset);
  if (bandOffset !== undefined) out.bandOffset = bandOffset;
  const wetAlphaM = readFiniteScalar(vals.wetAlphaM);
  if (wetAlphaM !== undefined) out.wetAlphaM = wetAlphaM;
  const wetRadiusM = readFiniteScalar(vals.wetRadiusM);
  if (wetRadiusM !== undefined) out.wetRadiusM = wetRadiusM;
  const wetHardness = readFiniteScalar(vals.wetHardness);
  if (wetHardness !== undefined) out.wetHardness = wetHardness;
  const nearPlaneM = readFiniteScalar(vals.nearPlaneM);
  if (nearPlaneM !== undefined) out.nearPlaneM = nearPlaneM;
  const maxDepthM = readFiniteScalar(vals.maxDepthM);
  if (maxDepthM !== undefined) out.maxDepthM = maxDepthM;
  const fixedWaterDepthM = readFiniteScalar(vals.fixedWaterDepthM);
  if (fixedWaterDepthM !== undefined) out.fixedWaterDepthM = fixedWaterDepthM;
  const targetWaveMaskDepthM = readFiniteScalar(vals.targetWaveMaskDepthM);
  if (targetWaveMaskDepthM !== undefined) out.targetWaveMaskDepthM = targetWaveMaskDepthM;
  const velocityToMaskWavesMps = readFiniteScalar(vals.velocityToMaskWavesMps);
  if (velocityToMaskWavesMps !== undefined) out.velocityToMaskWavesMps = velocityToMaskWavesMps;
}

function extractUnderwaterMaterialOverrides(
  world: World,
  materialGuid: string | undefined,
): ExtractedUnderwaterMaterialOverrides {
  if (!world.assets || !materialGuid) return {};
  const handle = runtimeAssetReference(world.assets, materialGuid);
  if (handle === undefined || handle <= 0) return {};
  const mat = readWaterRegistryAsset<MaterialAsset>(world.assets, handle);
  if (mat?.kind !== 'material' || !mat.values) return {};
  const out: MutableUnderwaterMaterialOverrides = {};
  assignUnderwaterOpticsOverrides(mat.values, out);
  assignUnderwaterLensAndDepthOverrides(mat.values, out);
  return out;
}

function readLightPoseMatrix(
  world: World,
  entity: Parameters<World['get']>[0],
  globalTransformComp: typeof GlobalTransform,
  transformComp: typeof Transform,
): Float32Array | undefined {
  const gt = world.get(entity, globalTransformComp);
  const tr = world.get(entity, transformComp);
  if (!gt.ok && !tr.ok) return undefined;
  const poseMat = new Float32Array(16);
  writeKernelPoseMatrixAt(gt.ok ? gt.value : undefined, tr.ok ? tr.value : undefined, poseMat, 0);
  return poseMat;
}

function hasExplicitLightDirection(rawDir: ArrayLike<number> | undefined): boolean {
  if (!rawDir || rawDir.length < 3) return false;
  const dx = Number(rawDir[0] ?? 0);
  const dy = Number(rawDir[1] ?? 0);
  const dz = Number(rawDir[2] ?? 0);
  return Math.hypot(dx, dy, dz) > 1e-8;
}

function extractPrimaryDirectionalSunLight(world: World): {
  readonly sunDirection?: readonly [number, number, number];
  readonly sunIlluminance?: readonly [number, number, number];
} {
  const dirLightComp =
    (world.components.resolve('DirectionalLight') as typeof DirectionalLight | undefined) ??
    DirectionalLight;
  const globalTransformComp =
    (world.components.resolve('GlobalTransform') as typeof GlobalTransform | undefined) ??
    GlobalTransform;
  const transformComp =
    (world.components.resolve('Transform') as typeof Transform | undefined) ?? Transform;
  const query = world.query({ read: [dirLightComp] });
  if (!query.ok) return {};

  let bestIntensity = Number.NEGATIVE_INFINITY;
  let bestDir: readonly [number, number, number] | undefined;
  let bestIllum: readonly [number, number, number] | undefined;

  query.value.forEach((row) => {
    const light = row.get(dirLightComp) as unknown as {
      readonly direction?: ArrayLike<number>;
      readonly color?: ArrayLike<number>;
      readonly intensity?: number;
    };
    const rawIntensity = typeof light.intensity === 'number' ? light.intensity : 1;
    if (!(rawIntensity > 0) || rawIntensity <= bestIntensity) return;
    const explicitDir = hasExplicitLightDirection(light.direction);
    const poseMat = explicitDir
      ? undefined
      : readLightPoseMatrix(world, row.entity, globalTransformComp, transformComp);
    if (!explicitDir && poseMat === undefined) return;
    const [dx, dy, dz] = resolveDirectionalDirection(
      explicitDir ? light.direction : undefined,
      poseMat,
    );

    const r = Number(light.color?.[0] ?? 1);
    const g = Number(light.color?.[1] ?? 1);
    const b = Number(light.color?.[2] ?? 1);

    bestIntensity = rawIntensity;
    // Negate ray propagation direction to obtain unit vector pointing toward the sun.
    bestDir = [-dx, -dy, -dz];
    bestIllum = [r * rawIntensity, g * rawIntensity, b * rawIntensity];
  });

  return {
    ...(bestDir !== undefined ? { sunDirection: bestDir } : {}),
    ...(bestIllum !== undefined ? { sunIlluminance: bestIllum } : {}),
  };
}

function evaluateStandaloneResolvedBodyQuery(
  record: WaterResolvedBodyFrameRecord,
  query: WaterQueryInput,
): Result<WaterQueryResult, WaterError> {
  const [px, py, pz] = query.positionM;
  const bounds = record.worldBoundsM;
  const outsideHorizontalBounds =
    record.asset.type !== 'ocean' &&
    (px < bounds.minM[0] - 0.1 ||
      px > bounds.maxM[0] + 0.1 ||
      pz < bounds.minM[2] - 0.1 ||
      pz > bounds.maxM[2] + 0.1);
  const belowCollisionFloor = py < bounds.minM[1] - Math.max(record.constantDepthM, 0.1);

  const planeYM = record.constantSurfaceYM;
  let surfaceYM = planeYM;
  let normalYUp: Vec3 = [0, 1, 0];
  let waveInfoOut: WaterQueryResult['waveInfo'];

  if ((query.flags & WaterQueryFlags.IncludeWaves) !== 0 && record.waveSet !== undefined) {
    const waveEval = evaluateWaterBodyWaveInfoAtPosition({
      bodyType: record.asset.type,
      waveSet: record.waveSet,
      worldPositionXZ: [px, pz],
      waterDepthM: record.constantDepthM,
      referenceTimeSeconds: query.timeSeconds,
      ...(record.asset.targetWaveMaskDepthM !== undefined
        ? { targetWaveMaskDepthM: record.asset.targetWaveMaskDepthM }
        : {}),
      ...(record.asset.maxWaveHeightOffsetM !== undefined
        ? { maxWaveHeightOffsetM: record.asset.maxWaveHeightOffsetM }
        : {}),
      simpleWaves: (query.flags & WaterQueryFlags.SimpleWaves) !== 0,
    });
    if (waveEval !== null) {
      surfaceYM += waveEval.heightM;
      normalYUp = waveEval.normalYUp;
      waveInfoOut = Object.freeze({
        timeSeconds: waveEval.referenceTimeSeconds,
        heightM: waveEval.heightM,
        maxHeightM: waveEval.maxHeightM,
        attenuation: waveEval.attenuationFactor,
        normalYUp: waveEval.normalYUp,
      });
    }
  }

  const valid = new Set<WaterQueryField>(['location', 'immersion', 'depth', 'normal']);
  if (waveInfoOut !== undefined) valid.add('waves');
  const excluded = outsideHorizontalBounds || belowCollisionFloor;
  const locationM: Vec3 = [px, planeYM, pz];
  const surfaceM: Vec3 = [px, surfaceYM, pz];

  return ok({
    bodyGuid: record.guid,
    bodyGeneration: record.snapshot.sceneGeneration,
    adjustedFlags: query.flags,
    valid,
    locationM,
    surfaceM,
    normalYUp,
    planeNormalYUp: [0, 1, 0],
    depthM: record.constantDepthM,
    planeDepthM: record.constantDepthM,
    surfaceDepthM: Math.max(0, record.constantDepthM + (surfaceYM - planeYM)),
    immersionM: excluded ? -0.01 : surfaceYM - py,
    excluded,
    source: 'plane',
    ...(waveInfoOut !== undefined ? { waveInfo: waveInfoOut } : {}),
  });
}

/**
 * ForgeaX `Water view orchestrator` + `WaterSystem` Thin Host Orchestrator:
 * - Enforces `ABI-7` (`isCameraUnderwater === false`, matching `SingleLayerWaterComposite:68-69`);
 * - Executes `surfaceSync.syncDraws` strictly BEFORE `syncUnderwater` so underwater post-process
 *   binds same-frame `WaterBodyData`, `WaterGerstnerWaves`, `WaterZoneUniform`, and `WaterInfoTexture`;
 * - Guards primary view sliding windows & underwater post-process from offscreen reflection/capture views;
 * - Reuses registered RenderGraph feature shells across `clear()` cycles and recovers safely from GPU Device Lost.
 */
export class KernelWaterSystems implements KernelSurfaceSubsystem {
  readonly collector = new WaterRenderWorldCollector();
  readonly waterInfoSync: EcsWaterInfoSync;
  readonly fluidSync: EcsWaterFluidSync;
  readonly oceanSync: EcsWaterOceanSync;
  readonly surfaceSync: EcsWaterSurfaceSync;
  readonly framePool: WaterKernelMaterialFramePool;
  readonly slwProvider: SingleLayerWaterSurfaceModelProvider;

  private boundNativeDevice: unknown;
  private waterInfoHandle: WaterInfoKernelFeatureHandle | undefined;
  private activeFrameWorld: World | undefined;
  private activePrimarySnapshot: WaterRenderFrameSnapshot | undefined;
  private waterFluidHandle: WaterFluidKernelFeatureHandle | undefined;
  private waterOceanHandle: WaterOceanFftKernelFeatureHandle | undefined;
  private waterFluidSyncHandleView: WaterFluidKernelFeatureHandle | undefined;
  private waterOceanSyncHandleView: WaterOceanFftKernelFeatureHandle | undefined;
  private waterAdvancedHandle: WaterAdvancedKernelFeatureHandle | undefined;
  private proceduralBakeHandle: WaterProceduralBakeFeatureHandle | undefined;

  private advancedFeatureEnabled = false;
  private currentUnderwaterStatus: KernelWaterUnderwaterStatus = DEFAULT_DRY_UNDERWATER_STATUS;
  private primaryDisplayView = 'main';
  private primaryCameraPositionM: Vec3 = [0, 0, 0];
  private traceGeneration = 0;

  private readonly infoAdapter: WaterInfoSyncHostAdapter;
  private readonly fluidAdapter: WaterFluidSyncHostAdapter;
  private readonly oceanAdapter: WaterOceanSyncHostAdapter;

  constructor(private readonly host: KernelWaterHost) {
    this.boundNativeDevice = host.assets.nativeGpuDevice?.();
    this.framePool = new WaterKernelMaterialFramePool();
    this.slwProvider = createSingleLayerWaterSurfaceModelProvider();
    host.registerSurfaceModelProvider?.(this.slwProvider);

    this.waterInfoSync = new EcsWaterInfoSync();
    this.fluidSync = new EcsWaterFluidSync();
    this.oceanSync = new EcsWaterOceanSync();

    const caps = host.capabilities();
    const supportsCompute = caps.supportsCompute === true;

    this.infoAdapter = {
      supportsCompute,
      supportsStorageTexture: caps.supportsStorageTexture,
      rgba32floatRenderable: caps.rgba32floatRenderable,
      rgba16floatRenderable: caps.rgba16floatRenderable,
      enableWaterInfo: (opts) => this.ensureWaterInfoFeature(opts),
      setFeatureEnabled: (name, enabled) => this.host.setFeatureEnabled(name, enabled),
    };

    this.fluidAdapter = {
      fluidCapabilities: {
        supportsCompute,
        supportsStorageTexture: caps.supportsStorageTexture,
        rgba32floatRenderable: caps.rgba32floatRenderable,
        rgba16floatRenderable: caps.rgba16floatRenderable,
      },
      enableWaterFluid: (opts) => this.ensureWaterFluidFeature(opts),
      setFeatureEnabled: (name, enabled) => this.host.setFeatureEnabled(name, enabled),
      waterFluidInfo: (bodyGuid) => this.resolveFluidWaterInfoForBody(bodyGuid),
    };

    this.oceanAdapter = {
      supportsCompute,
      enableWaterOceanFft: (name, opts) => this.ensureWaterOceanFeature(name, opts),
      setFeatureEnabled: (name, enabled) => this.host.setFeatureEnabled(name, enabled),
      waterOceanNoise: (world, guid) => this.resolveOceanNoiseTexture(world, guid),
    };

    this.surfaceSync = new EcsWaterSurfaceSync({
      host: this.host,
      framePool: this.framePool,
      slwProvider: this.slwProvider,
      enableProceduralBake: () => this.ensureProceduralBakeFeature(),
      publishedWaterInfo: (zoneGuid) => this.waterInfoSync.published(zoneGuid),
      publishedFluidField: (bodyGuid) => this.fluidSync.field(bodyGuid),
      publishedOceanField: () => this.oceanSync.output(),
    });
  }

  get hasSurfaces(): boolean {
    return this.surfaceSync.hasSurfaces;
  }

  get hasAnimatedSurfaces(): boolean {
    return this.surfaceSync.hasAnimatedSurfaces;
  }

  /**
   * ABI-7 & `SingleLayerWaterComposite:68-69` (`const bool CameraIsUnderWater = false;`):
   * Always returns `false` so Deferred Composite never activates `water-reflection-composite.wgsl:238-244`.
   * Underwater upward TIR/Snell optics (`Water_Underside`) and underwater fog/meniscus (`water-underwater.wgsl`)
   * execute orthogonally in SLW + `WATER_ADVANCED_KERNEL_FEATURE`.
   */
  get isCameraUnderwater(): boolean {
    return false;
  }

  get underwaterStatus(): KernelWaterUnderwaterStatus {
    return this.currentUnderwaterStatus;
  }

  waterInfoStatus() {
    return this.waterInfoSync.status();
  }

  configureOceanFft(state: WaterOceanFftWorldState | undefined): void {
    this.oceanSync.configure(state);
  }

  syncFeatures(world: World, frame: KernelWaterFrame): void {
    this.checkDeviceIdentity();
    this.surfaceSync.beginFrameView(world, frame.displayView, frame.cameraPosition);

    // Offscreen camera guard (WaterViewExtension.cpp:725-786):
    // Scene captures, planar reflections, and render-to-texture passes must not dirty primary WaterZone
    // sliding windows, advance fluid/FFT solvers, or overwrite primary underwater post-process state.
    if (frame.displayView === undefined) {
      return;
    }

    this.activeFrameWorld = world;
    this.primaryDisplayView = frame.displayView;
    this.primaryCameraPositionM = [
      Number(frame.cameraPosition[0] ?? 0),
      Number(frame.cameraPosition[1] ?? 0),
      Number(frame.cameraPosition[2] ?? 0),
    ];
    this.traceGeneration += 1;

    const frameSnapshot = this.collector.collect(world, {
      viewId: frame.displayView,
      cameraPosition: frame.cameraPosition,
      readOnlyWindows: false,
    });
    this.activePrimarySnapshot = frameSnapshot;

    // Skip GPU WaterInfo/Fluid/Ocean capture passes on backends without 4-BGL SLW storage
    // support (e.g., WebGL2) so unused 512x512 float render targets are never allocated.
    if (!hasSlwStorageSupport(this.host)) {
      return;
    }

    this.waterInfoSync.sync(
      world,
      this.infoAdapter,
      frame.frameNumber,
      frame.displayView,
      frame.cameraPosition,
      frameSnapshot,
    );
    const waterSystem = frameSnapshot.waterSystem;
    const frameElapsedSeconds = Number.isFinite(frame.elapsedSeconds)
      ? Number(frame.elapsedSeconds)
      : 0;
    const sysFluidTime = waterSystem?.getWaterTimeSeconds() ?? 0;
    const authoritativeFluidTime =
      waterSystem === undefined
        ? frameElapsedSeconds
        : waterSystem.getOverrideWavesTimeSeconds() >= 0 ||
            sysFluidTime > 0 ||
            waterSystem.isWavesFrozen() ||
            waterSystem.isWaveTimePaused()
          ? sysFluidTime
          : frameElapsedSeconds;
    this.fluidSync.sync(
      world,
      this.fluidAdapter,
      frame.frameNumber,
      authoritativeFluidTime,
      frame.deltaSeconds ?? 0,
      frameSnapshot,
    );
    this.oceanSync.sync(world, this.oceanAdapter, frame.frameNumber, false, authoritativeFluidTime);
  }

  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    this.checkDeviceIdentity();

    const frameSnapshot =
      !this.surfaceSync.isOffscreenFrame && this.activePrimarySnapshot?.world === world
        ? this.activePrimarySnapshot
        : this.collector.collect(world, {
            viewId: this.surfaceSync.primaryViewIdValue,
            cameraPosition: this.surfaceSync.primaryCameraPositionValue,
            readOnlyWindows: this.surfaceSync.isOffscreenFrame,
          });

    // 1. Upload WaterBodyData, GerstnerWaves, ZoneUniforms, DrawData, and 32B QuadTree instances FIRST.
    this.surfaceSync.syncDraws(world, elapsedSeconds, upserts, removed, frameSnapshot);

    // 2. Execute underwater post-process selection AFTER syncDraws (and ONLY for primary display views)
    // so WATER_ADVANCED_KERNEL_FEATURE receives same-frame GPU buffers, WaterBodyIndex, and WaterInfoTexture.
    if (!this.surfaceSync.isOffscreenFrame) {
      this.syncUnderwater(world, elapsedSeconds);
    }
  }

  syncOpaqueDepth(width: number, height: number): void {
    this.surfaceSync.syncOpaqueDepth(width, height);
  }

  readbacks(): readonly KernelStandardExtraReadback[] {
    return EMPTY_READBACKS;
  }

  submitted(frame: KernelWaterFrame): void {
    if (this.proceduralBakeHandle?.needsBake()) {
      this.proceduralBakeHandle.markSubmitted();
      this.host.setFeatureEnabled(WATER_PROCEDURAL_BAKE_KERNEL_FEATURE, false);
    }
    if (frame.displayView !== undefined) {
      this.waterInfoSync.submitted(frame.frameNumber);
      this.fluidSync.submitted();
    }
  }

  diagnostics() {
    const infoStatus = this.waterInfoSync.status();
    const fluidStatus = this.fluidSync.status();
    const oceanStatus = this.oceanSync.status();
    const underwaterActive = this.currentUnderwaterStatus.postProcessActive;
    const surfaceStatus = this.surfaceSync.diagnostics();

    return [
      {
        identity: WATER_INFO_FEATURE_IDENTITY,
        status: infoStatus.active ? ('active' as const) : ('disabled' as const),
        inspection: infoStatus,
      },
      {
        identity: WATER_FLUID_FEATURE_IDENTITY,
        status: fluidStatus.active ? ('active' as const) : ('disabled' as const),
        inspection: fluidStatus,
      },
      {
        identity: WATER_OCEAN_FEATURE_IDENTITY,
        status: oceanStatus.active ? ('active' as const) : ('disabled' as const),
        inspection: oceanStatus,
      },
      {
        identity: WATER_UNDERWATER_PASS_NAME,
        status: underwaterActive ? ('active' as const) : ('disabled' as const),
        inspection: this.currentUnderwaterStatus,
      },
      ...(surfaceStatus.unsupportedBackendReason !== undefined ||
      surfaceStatus.budgetClampedDraws > 0 ||
      surfaceStatus.budgetDroppedDraws > 0
        ? [
            {
              identity: 'kernel.water-slw-surface',
              status:
                surfaceStatus.unsupportedBackendReason !== undefined
                  ? ('disabled' as const)
                  : ('active' as const),
              inspection: surfaceStatus,
            },
          ]
        : []),
    ];
  }

  /**
   * Idempotent scene teardown: clears dynamic RTs, buffers, and draw state while keeping
   * registered `KernelRenderFeature` shells intact so subsequent scene loads never hit
   * `feature already registered` or double-free GPU resources.
   */
  clear(): void {
    this.activePrimarySnapshot = undefined;
    this.collector.clear();
    this.surfaceSync.clear();
    this.framePool.clear();
    this.waterInfoSync.clear();
    this.fluidSync.dispose();
    this.oceanSync.dispose();

    if (this.waterAdvancedHandle !== undefined) {
      this.waterAdvancedHandle.clear();
    }
    this.setAdvancedFeatureEnabled(false);
    if (this.proceduralBakeHandle !== undefined) {
      this.proceduralBakeHandle.clear();
      this.host.setFeatureEnabled(WATER_PROCEDURAL_BAKE_KERNEL_FEATURE, false);
    }
    this.currentUnderwaterStatus = DEFAULT_DRY_UNDERWATER_STATUS;
  }

  dispose(): void {
    this.clear();
    this.waterFluidHandle?.clear();
    this.waterOceanHandle?.set(undefined);
    this.surfaceSync.dispose();
    this.framePool.dispose();
  }

  private checkDeviceIdentity(): void {
    const currentDevice = this.host.assets.nativeGpuDevice?.();
    if (currentDevice === this.boundNativeDevice) return;
    this.boundNativeDevice = currentDevice;
    this.proceduralBakeHandle?.resetForDeviceLoss();
    this.waterFluidHandle?.resetForDeviceLoss();
  }

  private setAdvancedFeatureEnabled(enabled: boolean): void {
    if (this.advancedFeatureEnabled !== enabled) {
      this.host.setFeatureEnabled(WATER_ADVANCED_KERNEL_FEATURE, enabled);
      this.advancedFeatureEnabled = enabled;
    }
  }

  private ensureWaterInfoFeature(
    opts?: WaterInfoKernelFeatureOptions,
  ): Result<WaterInfoKernelFeatureHandle, KernelError> {
    if (this.waterInfoHandle !== undefined && !this.waterInfoHandle.disposed) {
      return ok(this.waterInfoHandle);
    }
    const created = createWaterInfoKernelFeature(this.host.assets, {
      ...opts,
      name: WATER_INFO_KERNEL_FEATURE,
    });
    const registered = this.host.registerFeature(created);
    if (registered.ok) {
      this.host.setFeatureEnabled(WATER_INFO_KERNEL_FEATURE, false);
      this.waterInfoHandle = registered.value;
    }
    return registered;
  }

  private ensureWaterFluidFeature(
    opts?: WaterFluidKernelFeatureOptions,
  ): Result<WaterFluidKernelFeatureHandle, KernelError> {
    if (this.waterFluidSyncHandleView !== undefined) {
      return ok(this.waterFluidSyncHandleView);
    }
    const created = createWaterFluidKernelFeature(this.host.assets, opts);
    const registered = this.host.registerFeature(created);
    if (!registered.ok) return registered;
    this.host.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
    const realHandle = registered.value;
    this.waterFluidHandle = realHandle;
    // Wrap dispose() for EcsWaterFluidSync so scene clear() releases dynamic solver RTs
    // while retaining the host-registered feature shell and compiled shader programs.
    this.waterFluidSyncHandleView = {
      ...realHandle,
      dispose: () => {
        realHandle.setFrames([], () => undefined);
      },
    };
    return ok(this.waterFluidSyncHandleView);
  }

  private ensureWaterOceanFeature(
    name?: string,
    opts?: WaterOceanFftKernelFeatureOptions,
  ): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
    if (this.waterOceanSyncHandleView !== undefined) {
      return ok(this.waterOceanSyncHandleView);
    }
    const created = createWaterOceanFftKernelFeature(
      this.host.assets,
      name ?? WATER_OCEAN_FFT_KERNEL_FEATURE,
      opts,
    );
    const registered = this.host.registerFeature(created);
    if (!registered.ok) return registered;
    this.host.setFeatureEnabled(WATER_OCEAN_FFT_KERNEL_FEATURE, false);
    const realHandle = registered.value;
    this.waterOceanHandle = realHandle;
    this.waterOceanSyncHandleView = {
      ...realHandle,
      dispose: () => {
        realHandle.set(undefined);
      },
    };
    return ok(this.waterOceanSyncHandleView);
  }

  private ensureWaterAdvancedFeature(): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
    if (this.waterAdvancedHandle !== undefined) {
      return ok(this.waterAdvancedHandle);
    }
    const caps = this.host.capabilities();
    const created = createWaterAdvancedKernelFeature(this.host.assets, {
      name: WATER_ADVANCED_KERNEL_FEATURE,
      stage: 'after-tonemap',
      supportsMsaaDepth: caps.supportsMsaaDepth !== false,
    });
    const registered = this.host.registerFeature(created);
    if (registered.ok) {
      this.host.setFeatureEnabled(WATER_ADVANCED_KERNEL_FEATURE, false);
      this.advancedFeatureEnabled = false;
      this.waterAdvancedHandle = registered.value;
    }
    return registered;
  }

  private ensureProceduralBakeFeature(): Result<WaterProceduralBakeFeatureHandle, KernelError> {
    if (this.proceduralBakeHandle !== undefined) {
      return ok(this.proceduralBakeHandle);
    }
    const created = createWaterProceduralBakeFeature(this.host.assets);
    const registered = this.host.registerFeature(created);
    if (registered.ok) {
      this.host.setFeatureEnabled(WATER_PROCEDURAL_BAKE_KERNEL_FEATURE, false);
      this.proceduralBakeHandle = registered.value;
    }
    return registered;
  }

  private resolveFluidWaterInfoForBody(bodyGuid: string): WaterInfoPublished | undefined {
    const collectedZoneGuid =
      this.activePrimarySnapshot?.bodiesByGuid.get(bodyGuid)?.assignedZoneGuid ??
      this.surfaceSync.resolvedBody(bodyGuid)?.zoneGuid;
    if (collectedZoneGuid !== undefined) {
      return this.waterInfoSync.published(collectedZoneGuid);
    }
    //  ShallowWaterSubsystem.cpp:1330-1406: syncFrame executes waterInfoSync before surfaceSync.syncDraws;
    // resolve owning zoneGuid directly on Frame 0 so SimStage[3] initializes against true WaterInfoTexture bathymetry.
    const world = this.activeFrameWorld;
    if (world?.hasResource(WATER_SYSTEM_RESOURCE)) {
      const waterSystem = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
      const snap = waterSystem.snapshot(bodyGuid);
      const candidateZoneGuid =
        snap?.binding.kind === 'bound' ? snap.binding.zoneGuid : snap?.asset.zoneGuid;
      if (candidateZoneGuid !== undefined) {
        return this.waterInfoSync.published(candidateZoneGuid);
      }
      const zones = waterSystem.zoneSnapshots();
      if (zones.length === 1 && zones[0] !== undefined) {
        return this.waterInfoSync.published(zones[0].guid);
      }
      return undefined;
    }
    const statusZones = this.waterInfoSync.status().feature?.zones;
    if (statusZones?.length === 1 && statusZones[0] !== undefined) {
      return this.waterInfoSync.published(statusZones[0].key);
    }
    return undefined;
  }

  private resolveOceanNoiseTexture(world: World, guid: string): TextureId | undefined {
    return this.host.assetTexture(world, guid);
  }

  private resolveUnderwaterTimeSeconds(
    waterSystem: WaterSystem | undefined,
    elapsedSeconds: number,
  ): number {
    const fallbackElapsed = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;
    if (waterSystem === undefined) return fallbackElapsed;
    const sysClock = waterSystem.getWaterTimeSeconds();
    const useSystemClock =
      waterSystem.getOverrideWavesTimeSeconds() >= 0 ||
      sysClock > 0 ||
      waterSystem.isWavesFrozen() ||
      waterSystem.isWaveTimePaused();
    return useSystemClock ? sysClock : fallbackElapsed;
  }

  private queryUnderwaterBody(
    waterSystem: WaterSystem | undefined,
    bodyGuid: string,
    query: WaterQueryInput,
  ): Result<WaterQueryResult, WaterError> {
    if (waterSystem !== undefined && waterSystem.snapshot(bodyGuid) !== undefined) {
      return waterSystem.queryBody(bodyGuid, query);
    }
    const record = this.surfaceSync.resolvedBody(bodyGuid);
    if (record !== undefined) {
      return evaluateStandaloneResolvedBodyQuery(record, query);
    }
    return err({
      code: 'body-unregistered',
      expected: 'registered WaterBody',
      hint: bodyGuid,
    });
  }

  private buildUnderwaterZoneDescriptor(
    zoneRecord: ReturnType<EcsWaterSurfaceSync['resolvedZone']>,
  ): WaterUnderwaterZoneDescriptor | undefined {
    if (!zoneRecord?.descriptor.hasWaterInfo) return undefined;
    return {
      sliceIndex: zoneRecord.zoneSliceIndex,
      widthPx: zoneRecord.waterInfoWidthPx,
      heightPx: zoneRecord.waterInfoHeightPx,
      centerX: zoneRecord.descriptor.locationXZ[0],
      centerZ: zoneRecord.descriptor.locationXZ[1],
      extentX: zoneRecord.descriptor.extentXZ[0],
      extentZ: zoneRecord.descriptor.extentXZ[1],
      waterYMinM: zoneRecord.descriptor.heightExtentM[0],
      waterYMaxM: zoneRecord.descriptor.heightExtentM[1],
      groundYMinM: zoneRecord.descriptor.groundMinYM,
      rightAxisXZ: zoneRecord.descriptor.rightAxisXZ,
      forwardAxisXZ: zoneRecord.descriptor.forwardAxisXZ,
      zoneRotationQuat: zoneRecord.zoneRotationQuat,
    };
  }

  private buildUnderwaterRuntimeParams(
    world: World,
    selectedRecord: WaterResolvedBodyFrameRecord,
    zoneRecord: ReturnType<EcsWaterSurfaceSync['resolvedZone']>,
    postProcess:
      | { readonly materialGuid?: string | undefined; readonly blendWeight?: number | undefined }
      | undefined,
    timeSeconds: number,
  ): WaterAdvancedRuntimeParams {
    const zoneDesc = this.buildUnderwaterZoneDescriptor(zoneRecord);
    const matOverrides = extractUnderwaterMaterialOverrides(world, postProcess?.materialGuid);
    const sunLight = extractPrimaryDirectionalSunLight(world);
    const bounds = selectedRecord.worldBoundsM;
    const bodyBoundsXZ: readonly [number, number, number, number] | undefined =
      selectedRecord.asset.type === 'ocean'
        ? undefined
        : [bounds.minM[0], bounds.minM[2], bounds.maxM[0], bounds.maxM[2]];

    return {
      ...matOverrides,
      active: true,
      baseWaterLevelM: selectedRecord.constantSurfaceYM,
      waterBodyIndex: selectedRecord.bodyRenderIndex,
      fixedWaterDepthM: matOverrides.fixedWaterDepthM ?? selectedRecord.constantDepthM,
      targetWaveMaskDepthM:
        matOverrides.targetWaveMaskDepthM ??
        selectedRecord.asset.targetWaveMaskDepthM ??
        UNDERWATER_POST_PROCESS_DEFAULTS.targetWaveMaskDepthM,
      velocityToMaskWavesMps:
        matOverrides.velocityToMaskWavesMps ??
        UNDERWATER_POST_PROCESS_DEFAULTS.velocityToMaskWavesMps,
      nearPlaneM: matOverrides.nearPlaneM ?? UNDERWATER_POST_PROCESS_DEFAULTS.nearPlaneM,
      maxDepthM:
        selectedRecord.asset.underwaterSettings?.maxDepthM ??
        matOverrides.maxDepthM ??
        UNDERWATER_POST_PROCESS_DEFAULTS.maxDepthM,
      timeSeconds,
      blendWeight: postProcess?.blendWeight ?? UNDERWATER_POST_PROCESS_DEFAULTS.blendWeight,
      ...(sunLight.sunDirection !== undefined ? { sunDirection: sunLight.sunDirection } : {}),
      ...(sunLight.sunIlluminance !== undefined ? { sunIlluminance: sunLight.sunIlluminance } : {}),
      aboveWaterSurfaceHandled: this.surfaceSync.hasSurfaces,
      ...(bodyBoundsXZ !== undefined ? { bodyBoundsXZ } : {}),
      waterInfoTextureId: zoneRecord?.waterInfoTextureId,
      waterInfoDescriptor: zoneDesc,
      waterBodyDataBufferId: this.framePool.getBodyDataBufferId(),
      waterGerstnerWavesBufferId: this.framePool.getWaveDataBufferId(),
    };
  }

  private deactivateUnderwaterStatus(
    activeBodyCount: number,
    cameraUnderwater: boolean,
    waterLevelM: number,
    clearParams: boolean,
    possiblyIntersecting = false,
  ): void {
    if (clearParams) {
      this.waterAdvancedHandle?.setParams({ active: false });
    }
    this.setAdvancedFeatureEnabled(false);
    this.currentUnderwaterStatus = {
      featureActive: false,
      cameraUnderwater,
      possiblyIntersecting,
      postProcessActive: false,
      waterLevelM,
      activeBodyCount,
    };
  }

  private syncUnderwater(world: World, elapsedSeconds: number): void {
    const resolvedBodies = this.surfaceSync.resolvedBodies();
    const activeBodyCount = resolvedBodies.length;
    if (activeBodyCount === 0) {
      this.waterAdvancedHandle?.setParams({ active: false });
      this.setAdvancedFeatureEnabled(false);
      this.currentUnderwaterStatus = DEFAULT_DRY_UNDERWATER_STATUS;
      return;
    }

    const waterSystem = world.hasResource(WATER_SYSTEM_RESOURCE)
      ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
      : undefined;
    const timeSeconds = this.resolveUnderwaterTimeSeconds(waterSystem, elapsedSeconds);
    const primaryCam = this.surfaceSync.primaryCamera;
    const snapshots = resolvedBodies.map((entry) => entry.snapshot);
    const sceneGeneration =
      waterSystem?.sceneGeneration ?? resolvedBodies[0]?.snapshot.sceneGeneration ?? 1;

    const viewInput = {
      viewId: this.primaryDisplayView,
      traceGeneration: this.traceGeneration,
      positionM: this.primaryCameraPositionM,
      timeSeconds,
      nearPlaneCornerDistanceM: primaryCam.nearPlaneCornerDistanceM,
      postProcessEnabled: primaryCam.postProcessEnabled,
    };

    const viewResult = selectWaterView({
      view: viewInput,
      sceneGeneration,
      bodies: snapshots,
      isBodyRendered: (snap) => this.surfaceSync.resolvedBody(snap.guid)?.rendered === true,
      queryBody: (bodyGuid, query) => this.queryUnderwaterBody(waterSystem, bodyGuid, query),
    });

    if (!viewResult.ok) {
      this.deactivateUnderwaterStatus(activeBodyCount, false, 0, true);
      return;
    }

    const viewState = viewResult.value;
    if (waterSystem !== undefined) {
      waterSystem.updateViewState(viewInput);
    }

    const selectedRecord =
      viewState.selectedBody !== undefined
        ? this.surfaceSync.resolvedBody(viewState.selectedBody)
        : undefined;
    // SceneView.h:IsUnderwater uses positive depth. Post processing can begin
    // earlier, while the near plane alone intersects the wave envelope.
    const cameraUnderwater = viewState.depthUnderwaterM > 0;
    const possiblyIntersecting = viewState.intersection === 'possibly-intersecting';
    const waterLevelM = selectedRecord?.constantSurfaceYM ?? 0;

    if (!viewState.visualPpActive || selectedRecord === undefined) {
      this.deactivateUnderwaterStatus(
        activeBodyCount,
        cameraUnderwater,
        waterLevelM,
        true,
        possiblyIntersecting,
      );
      return;
    }

    const ensuredAdv = this.ensureWaterAdvancedFeature();
    if (!ensuredAdv.ok) {
      this.deactivateUnderwaterStatus(
        activeBodyCount,
        cameraUnderwater,
        waterLevelM,
        false,
        possiblyIntersecting,
      );
      return;
    }

    const zoneRecord =
      selectedRecord.zoneGuid !== undefined
        ? this.surfaceSync.resolvedZone(selectedRecord.zoneGuid)
        : undefined;
    const runtimeParams = this.buildUnderwaterRuntimeParams(
      world,
      selectedRecord,
      zoneRecord,
      viewState.postProcess,
      timeSeconds,
    );

    ensuredAdv.value.setParams(runtimeParams);
    this.setAdvancedFeatureEnabled(true);
    this.currentUnderwaterStatus = {
      featureActive: true,
      cameraUnderwater,
      possiblyIntersecting,
      postProcessActive: true,
      waterLevelM,
      activeBodyCount,
    };
  }
}

export const kernelWater: CreateKernelWater = (host) => new KernelWaterSystems(host);

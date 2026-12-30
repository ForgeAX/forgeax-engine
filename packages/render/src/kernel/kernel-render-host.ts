import { runtimeMaterialShaderId, VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { Disabled } from '@forgeax/engine-ecs';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { copyMeshAttribute, meshAttributeWindow } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  type AtmosphereSkyKernelFeatureOptions,
  applyPostProcessQualityBudget,
  buildCompositeFrameInputFromHost,
  buildKernelSubsystemsStatus,
  buildSelectedViewFromCamera,
  buildViewportOrLitCameraInput,
  type CameraPostEffectsHostAdapter,
  collectExecutedPasses,
  cullFinitePunctualLightsByFrustum,
  DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
  DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
  DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
  DYNAMIC_GI_FEATURE_IDENTITY,
  decodeRadianceCacheStats,
  type EcsEnvFeatureHostAdapter,
  type EcsEnvFrameBinding,
  type EcsSkylightDiagnostics,
  type EcsSkylightSelection,
  EMPTY_OIT_INELIGIBLE,
  type FrameSubmitReceipt,
  type FroxelVolumetricFogFeatureOptions,
  type GiDiagnostics,
  isVirtualShadowMapOptionEnabled,
  type KernelAssetApi,
  KernelCameraPostEffectsSync,
  type KernelDynamicGiRuntimeStats,
  KernelEnvSync,
  type KernelError,
  KernelIdLightFunctionAtlas,
  KernelLightFunctionAtlas,
  type KernelLightModifierCandidate,
  KernelLightModifiers,
  type KernelOwnedAssetApi,
  KernelPointsLinesSync,
  type KernelRadianceCacheStats,
  type KernelReflectionSyncContext,
  KernelRenderHostBase,
  type KernelRenderWorldBaseOptions,
  type KernelResourceKey,
  type KernelSkinnedRtStats,
  KernelStableViewOrigin,
  type KernelStandardCameraInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardFogInput,
  type KernelStandardLightInput,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardRendererOptions,
  type KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  type KernelStandardTextureInput,
  type KernelSurfaceCacheStats,
  kernelErr,
  type LightFunctionPrepareHooks,
  type LightModifierAssetReader,
  mountRenderPluginsSync,
  ok,
  type PendingFrameSubmission,
  type PointsLinesKernelFeatureHandle,
  type PreparedKernelVisibleSurfaceFrame,
  pendingFrameSubmission,
  qualityAllowsAmbientOcclusion,
  type RenderKernelExecutionTarget,
  type Result,
  type KernelDisplayCameraView as RK_KernelDisplayCameraView,
  resolveAdaptedEnvironmentTextureId,
  resolveDirectionalShadowTargets,
  resolveHostViewportAndClusterPlan,
  resolveRenderScaledExtent,
  resolveVelocityPassPlan,
  type StandardGiProfile,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, MorphWeights, Transform } from '@forgeax/engine-scene';
import {
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
} from '@forgeax/engine-shader';
import type { AssetHandle } from '@forgeax/engine-types';
import {
  getKernelTerrainHostBridge,
  type KernelTerrainReceiptOwnerLike,
  type KernelTerrainSyncLike,
} from '@forgeax/engine-types/internal/domain-hooks';
import type { PublishedCanvasFrameInput } from '../bridge/asset-bridge';
import {
  createEcsSceneSource,
  type EcsSceneBridge,
  type EcsSceneSourceOptions,
} from '../bridge/ecs-scene-bridge';
import * as fsync from '../bridge/feature-syncers';
import { type ExtractedKernelWorldView, extractWorldViewToKernel } from '../bridge/view-extract';
import { type CloudHostDriverLike, getCloudHostDriverRegistration } from '../cloud/host-registry';
import type { SurfaceDynamicInputStats } from '../cloud/syncer';
import {
  Atmosphere,
  Camera,
  ClippingPlanes,
  CubeCamera,
  DynamicResolution,
  Instances,
  LightFunction,
  Lines,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  Points,
  publishLightFunctionAtlasStats,
  ReflectionProbe,
  readLightFunctionAtlasSettings,
  SkyboxBackground,
  Skylight,
} from '../components/index';
import { resolveVisibility } from '../components/visibility';
import { createClothFeature, createFleshFeature, EcsGpuVertexSync } from '../deformation/feature';
import type { SubmittedEditorAssistanceFrame } from '../features/editor-assistance/state';
import {
  AdaptedRenderFeatureHost,
  type RenderFeature,
  type RenderFeatureDiagnostics,
} from '../features/plan';
import type { FrameReceipt } from '../render-contract';
import { type PublishedCanvasFrame, PublishedHostExtrasStore } from '../resource-scope';
import { getActiveCamera } from '../systems/active-camera';
import type { SurfaceDynamicInputFrame } from '../water/dynamic-input';
import { ReceiptGeometryObservationStore, type ReceiptLookupKey } from './ecs-geometry-inventory';
import { EcsOutlineSync, type OutlineHostAdapter } from './ecs-outline-sync.js';
import {
  type CreateKernelSurfaceSubsystem,
  SurfaceSubsystemHostDriver,
} from './kernel-surface-subsystem';
export type KernelDisplayCameraView = RK_KernelDisplayCameraView;

/** Unified DynamicGi HWRT, Surface Cache, Skinned RT, and GPU Radiance Cache telemetry snapshot. */
export interface KernelDynamicGiTelemetry {
  readonly active: boolean;
  readonly diagnostics: GiDiagnostics;
  readonly runtime: KernelDynamicGiRuntimeStats | undefined;
  readonly surfaceCache: KernelSurfaceCacheStats | undefined;
  readonly skinnedRt: KernelSkinnedRtStats | undefined;
  readonly radianceCache: KernelRadianceCacheStats | undefined;
  readonly rtFarFieldInstanceCount: number;
  readonly atlasOccupancy: number;
  readonly oversubscribed: boolean;
  readonly warnings: readonly string[];
}

function buildDynamicGiTelemetryWarnings(
  diagnostics: GiDiagnostics,
  runtime: KernelDynamicGiRuntimeStats | undefined,
  radianceCache: KernelRadianceCacheStats | undefined,
): readonly string[] {
  const warnings: string[] = [];
  const sc = runtime?.surfaceCache;
  if (sc?.oversubscribed) {
    warnings.push(
      `DynamicGi surface cache atlas oversubscribed (occupancy=${(sc.atlasOccupancy * 100).toFixed(1)}%, downgraded=${sc.downgradedCards}, evicted=${sc.evictedPages}). Consider increasing Surface Cache atlas size.`,
    );
  }
  if (radianceCache !== undefined && radianceCache.overflowCount > 0) {
    warnings.push(
      `DynamicGi radiance cache probe pool overflowed (${radianceCache.overflowCount} probes, active=${radianceCache.activeProbes}/${radianceCache.maxProbes}).`,
    );
  }
  const sk = runtime?.skinnedRt;
  if (sk !== undefined && sk.totalDynamicBlasSkipped > 0) {
    warnings.push(
      `DynamicGi dynamic RT BLAS update budget exceeded (skippedBlas=${sk.totalDynamicBlasSkipped}, skippedPrims=${sk.totalDynamicPrimitivesSkipped}). Consider increasing maxDynamicBlasUpdatesPerFrame.`,
    );
  }
  if (
    diagnostics.requestedMode !== 'off' &&
    !diagnostics.active &&
    diagnostics.fallbackReason !== null
  ) {
    warnings.push(`DynamicGi GI requested but inactive (reason: ${diagnostics.fallbackReason}).`);
  }
  return warnings;
}

function formatDynamicGiSceneStatsDump(t: KernelDynamicGiTelemetry): string {
  const lines: string[] = [
    `[DynamicGiScene.DumpStats] active=${t.active} rayQuery=${t.runtime?.rayQuery ?? false}`,
  ];
  if (t.runtime !== undefined) {
    lines.push(
      `  HWRT: blas=${t.runtime.rtBlasCount} compacted=${t.runtime.rtCompactedBlasCount} nearTlas=${t.runtime.rtTlasInstanceCount} farFieldTlas=${t.runtime.rtFarFieldInstanceCount} tris=${t.runtime.rtTriangleCount}`,
    );
  }
  if (t.surfaceCache !== undefined) {
    const sc = t.surfaceCache;
    const vramMiB = (sc.estimatedAtlasVramBytes / (1024 * 1024)).toFixed(2);
    lines.push(
      `  SurfaceCache: atlas=${sc.atlasSize}x${sc.atlasSize} occ=${(sc.atlasOccupancy * 100).toFixed(1)}% (${sc.occupiedTexels}/${sc.totalTexels} texels) oversubscribed=${sc.oversubscribed} vram=${vramMiB}MiB`,
      `    cards: meshCards=${sc.meshCardsCount} cards=${sc.cardsCount} pages=${sc.pagesCount} captured=${sc.capturedThisFrame} culled=${sc.culledCards} downgraded=${sc.downgradedCards} evicted=${sc.evictedPages}`,
      `    feedback: reqs=${sc.feedbackRequestsReceived} upgrades=${sc.feedbackHiresUpgrades} downgrades=${sc.feedbackHiresDowngrades} exposureRecaches=${sc.exposureEpochRecaches}`,
    );
  }
  if (t.skinnedRt !== undefined) {
    const sk = t.skinnedRt;
    lines.push(
      `  SkinnedRT: poses=${sk.activePoseCount} vbBytes=${sk.skinnedVbBytes} vtxDispatches=${sk.totalVertexDispatches} triDispatches=${sk.totalTriangleDispatches} rawTri=${sk.totalRawTriDispatches} wpo=${sk.totalWpoDispatches} builds=${sk.totalDynamicBlasBuilds} refits=${sk.totalBlasRefits} rebuilds=${sk.totalPeriodicRebuilds} skippedBlas=${sk.totalDynamicBlasSkipped} skippedPrims=${sk.totalDynamicPrimitivesSkipped}`,
    );
  }
  if (t.radianceCache !== undefined) {
    const rc = t.radianceCache;
    lines.push(
      `  RadianceCache: frame=${rc.frameIndex} active=${rc.activeProbes}/${rc.maxProbes} free=${rc.freeProbes} alloc=${rc.allocatedThisFrame} freed=${rc.freedThisFrame} traced=${rc.tracedThisFrame} overflow=${rc.overflowCount} octRes=${rc.octRes}`,
    );
  }
  for (const w of t.warnings) {
    lines.push(`  WARNING: ${w}`);
  }
  return lines.join('\n');
}
type HostSyncOpts = Partial<
  Record<'autoSyncAssets' | 'autoSyncEcsFeatures', boolean | undefined>
> & {
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
  readonly dynamicGi?: fsync.EcsDynamicGiAutowireConfig | undefined;
  readonly gi?: StandardGiProfile | undefined;
  readonly water?: CreateKernelSurfaceSubsystem | undefined;
};
export type KernelRenderHostOptions = KernelStandardRendererOptions &
  HostSyncOpts & {
    readonly sceneSourceNamespace?: string | undefined;
    readonly renderPlugins?: readonly import('@forgeax/engine-plugin/core').Plugin[] | undefined;
    readonly targetCapabilities?:
      | readonly import('@forgeax/engine-plugin/core').TargetCapability[]
      | undefined;
  };
type AttachOpts = HostSyncOpts &
  Partial<Record<'hdrFormat' | 'outputFormat', GPUTextureFormat | undefined>> & {
    readonly namespace?: string | undefined;
  };
export type KernelRenderWorldOptions = KernelRenderWorldBaseOptions & {
  /** Compact ordinary instance depth and velocity streams for this single camera. */
  readonly cullInstanceDepth?: boolean | undefined;
  /** Reuse an active two-pass cluster HZB for rigid Deferred instance depth. Requires cullInstanceDepth. */
  readonly occludeStaticInstanceDepth?: boolean | undefined;
  readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
  readonly cameraEntity?: EntityHandle | undefined;
  readonly displayCameraViews?: readonly KernelDisplayCameraView[] | undefined;
  /** Hold a bounded render origin for a single distant ECS camera. Off by default. */
  readonly stablePreViewTranslation?: boolean | undefined;
  /** Borrow the unjittered camera before scene sync, e.g. for a display pick capture. */
  readonly onCameraExtracted?: (camera: KernelStandardCameraInput) => void;
};
const EMPTY_HANDLE_LIST: readonly number[] = Object.freeze([]);
const NOOP_TEXTURE_RESOLVER = () => undefined;
const NOOP_LIGHT_FN_SHADER_ID = (): string | undefined => undefined;
const MOTION_BLUR_SCENE_HOOKS = Object.freeze({
  MeshFilter,
  MeshRenderer,
  Transform,
  GlobalTransform,
  createIsHidden: (w: unknown) => {
    const vis = resolveVisibility(w as World);
    return (e: unknown) => vis.effective(e as EntityHandle) === 'hidden';
  },
});
const EMPTY_DECAL_INPUTS = Object.freeze([] as const);
const NOOP_GET_VELOCITY_DRAWS = () => [];
const REFLECTION_SYNC_COMPS = Object.freeze({
  Camera,
  PlanarReflection,
  CubeCamera,
  ReflectionProbe,
  Transform,
  GlobalTransform,
  ClippingPlanes,
});

export class KernelRenderHost extends KernelRenderHostBase<World> {
  private readonly autowireSync: fsync.EcsAutowireSync;
  private readonly envSync = new KernelEnvSync({
    Skylight,
    SkyboxBackground,
    Atmosphere,
    Transform,
    GlobalTransform,
    getWorldRead: (w) => (w as World)[worldRead],
  });
  private lastSkylightDiagnostics: EcsSkylightDiagnostics | undefined;
  private readonly envAdapter: EcsEnvFeatureHostAdapter;
  private readonly editorAssistanceSync = new fsync.EcsEditorAssistanceSync((m, k) =>
    meshAttributeWindow(m, k as keyof import('@forgeax/engine-types').MeshAsset['attributes']),
  );
  private readonly lightModifiers: KernelLightModifiers | undefined;
  private readonly lightFunctionAtlas: KernelIdLightFunctionAtlas | KernelLightFunctionAtlas;
  private readonly gpuVertexSync = new EcsGpuVertexSync();
  private terrainSync: KernelTerrainSyncLike | undefined;
  private readonly water: SurfaceSubsystemHostDriver;
  private readonly cloud: CloudHostDriverLike | undefined;
  private warnedMissingCloudPlugin = false;
  private readonly adapted = new AdaptedRenderFeatureHost();
  private readonly pubExtras = new PublishedHostExtrasStore<World, EntityHandle>(
    VIDEO_SOURCE_PROVIDER_KEY,
  );
  private terrainReceiptOwner: KernelTerrainReceiptOwnerLike | undefined;
  private readonly geometryReceiptStore = new ReceiptGeometryObservationStore();
  private lastRenderedWorld: World | undefined;
  private lastCameraPosition: readonly [number, number, number] = [0, 0, 0];
  private preOpaqueAoConfig: fsync.EcsAmbientOcclusionInput | undefined;
  private oitState: fsync.OitSubsurfaceSyncState = {
    subsurfaceActive: false,
    oitActive: false,
    oitEligibleCount: 0,
    oitWeightFormat: 'r16float',
    oitRequestedMode: 'sorted',
    oitAccumulatedDrawCount: 0,
    oitSortedDrawCount: 0,
    oitIneligible: EMPTY_OIT_INELIGIBLE,
  };
  private activeClusterLodEnabled = false;
  private hadFeatureShadowCasters = false;
  private readonly cameraPostEffectsSync = new KernelCameraPostEffectsSync();
  private pointsLinesSync: KernelPointsLinesSync | undefined;
  private pointsLinesHandle: PointsLinesKernelFeatureHandle | undefined;
  private pointsLinesEnabled = false;
  private frameNumber = 0;
  private temporalJitterFrame = 0;
  private stableOrigin?: KernelStableViewOrigin;
  private rcStatsTicketId: number | undefined;
  private lastRcStats: KernelRadianceCacheStats | undefined;
  private constructor(
    renderer: KernelStandardSceneRenderer,
    kernel: RenderKernelExecutionTarget,
    readonly ecsSource: EcsSceneBridge<World>,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    private readonly ownsRenderer: boolean,
    private readonly autoSyncEcsFeatures: boolean,
    dynamicGiCfg?: fsync.EcsDynamicGiAutowireConfig,
    giCfg?: StandardGiProfile,
    createWater?: CreateKernelSurfaceSubsystem,
  ) {
    super(renderer, kernel, assets, hdrFormat, outputFormat, DYNAMIC_GI_FEATURE_IDENTITY);
    ecsSource.setStreamingDevice(assets, () => kernel.onSubmittedWorkDone?.() ?? Promise.resolve());
    assets.sceneLighting?.setProjectionSource(
      `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`,
    );
    this.lightModifiers = assets.sceneLighting
      ? new KernelLightModifiers({ assets, lighting: assets.sceneLighting, renderer })
      : undefined;
    this.lightFunctionAtlas = assets.sceneLighting
      ? new KernelIdLightFunctionAtlas(assets, assets.sceneLighting, renderer)
      : new KernelLightFunctionAtlas(assets, renderer);
    const bootCaps = this.featureSuite.getCapabilities();
    const defAerial: 'rgb' | 'fast' =
      bootCaps.backendKind === 'wgpu-native' && !bootCaps.supportsStorageBuffer ? 'fast' : 'rgb';
    const selfHost = this;
    this.autowireSync = new fsync.EcsAutowireSync(dynamicGiCfg, defAerial);
    this.outlineAdapter = {
      assets,
      hdrFormat,
      get supportsMsaaDepth() {
        return selfHost.featureSuite.getCapabilities().rhiCaps.depthTextureLoad;
      },
      get rgba16floatRenderable() {
        return selfHost.featureSuite.getCapabilities().rhiCaps.rgba16floatRenderable === true;
      },
      createOutlineFeature: (a, opts) => {
        const factory = this.renderer.slots?.get('outline');
        return factory === undefined
          ? kernelErr(
              'kernel-capability-unsupported',
              'kernel-render-host',
              'outlinePlugin installed on renderer',
              'install outlinePlugin from @forgeax/engine/render-kernel/plugins/outline',
            )
          : factory(a, opts);
      },
      registerFeature: (feature) => this.renderer.registerFeature(feature),
      setFeatureEnabled: (name, enabled) => this.renderer.setFeatureEnabled(name, enabled),
      invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
    };
    this.envAdapter = {
      kernel: this.kernel,
      get rgba16floatRenderable() {
        return selfHost.featureSuite.getCapabilities().rhiCaps.rgba16floatRenderable === true;
      },
      resolveGeneratedTexture: (registry, handle) =>
        this.ecsSource.resolveGeneratedTexture(registry, handle),
      getIblPmrem: () => this.renderer.slots.get('ibl-pmrem'),
      installKernelFeature: (f) => this.installKernelFeature(f),
      uninstallKernelFeature: (n) => this.renderer.unregisterFeature(n),
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
    };
    this.cloud = getCloudHostDriverRegistration()?.createDriver({
      assets,
      renderer,
      ecsSource,
      hdrFormat,
      ensureHistoryPool: () => this.featureSuite.ensureHistoryPool(),
      getCapabilities: () => this.featureSuite.getCapabilities(),
      getAtmosphere: () => this.featureSuite.atmosphere,
      getVolumetricFog: () => this.featureSuite.volumetricFog,
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
      onOwnedDisposer: (n, fn) => this.featureSuite.ownedFeatureDisposers.set(n, fn),
    });
    this.water = new SurfaceSubsystemHostDriver({
      createWater,
      ecsSource,
      renderer,
      assets,
      getCapabilities: () => this.featureSuite.getCapabilities(),
      registerOwned: (cr) => this.featureSuite.registerOwned(cr),
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
      readbackTicket: (tid) => this.readbackTicket(tid),
    });
    ecsSource.registerFeature(
      fsync.createOitSubsurfaceFeatureSyncer(
        ecsSource,
        () => {
          const r16 = this.featureSuite.getCapabilities().rhiCaps.rg16floatRenderable === true;
          if (
            !this.featureSuite.subsurface &&
            (ecsSource.assets?.materialCache.subsurfaceMaterialCount ?? 0) > 0 &&
            this.renderer.slots.has('sss')
          ) {
            const r = this.featureSuite.enableSubsurfaceScatter();
            if (r.ok) this.featureSuite.subsurface = r.value;
          }
          if (!this.featureSuite.oit && this.renderer.slots.has('oit')) {
            const r = this.featureSuite.enableOit();
            if (r.ok) this.featureSuite.oit = r.value;
          }
          return {
            subsurface: this.featureSuite.subsurface,
            oit: this.featureSuite.oit,
            r16floatRenderable: r16,
          };
        },
        (st) => {
          this.oitState = st;
          if (this.featureSuite.oit)
            this.setFeatureEnabled(this.featureSuite.oit.feature.name, st.oitActive);
          if (this.featureSuite.subsurface)
            this.setFeatureEnabled(this.featureSuite.subsurface.feature.name, st.subsurfaceActive);
        },
      ),
    );
    const initGi = giCfg ?? fsync.standardGiFromDynamicGiConfig(dynamicGiCfg);
    if (initGi !== undefined) this.setGiConfig(initGi);
  }
  static create(
    kernel: RenderKernelExecutionTarget,
    options: KernelRenderHostOptions = {},
  ): Result<KernelRenderHost, KernelError> {
    const assets = kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    assets?.sceneLighting?.setProjectionSource(
      `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`,
    );
    const rr = KernelStandardSceneRenderer.create(kernel, {
      ...options,
      defaultAmbientColor: options.defaultAmbientColor ?? [0, 0, 0],
    });
    if (!rr.ok) return rr;
    if (options.renderPlugins !== undefined) {
      mountRenderPluginsSync(rr.value.slots, options.renderPlugins, options.targetCapabilities);
    }
    if (!assets) {
      rr.value.dispose();
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.create',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    }
    const er = createEcsSceneSource(rr.value, {
      namespace: options.sceneSourceNamespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
      autoSyncAssets: options.autoSyncAssets,
    });
    if (!er.ok) {
      rr.value.dispose();
      return er;
    }
    const host = new KernelRenderHost(
      rr.value,
      kernel,
      er.value,
      assets,
      options.hdrFormat ?? (rr.value.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm'),
      options.outputFormat ?? 'rgba8unorm',
      true,
      options.autoSyncEcsFeatures !== false,
      options.dynamicGi,
      options.gi,
      options.water,
    );
    if (kernel.gpuMemoryBytes) host.deviceMemory = () => kernel.gpuMemoryBytes?.();
    if (kernel.onSubmittedWorkDone) host.workDone = () => kernel.onSubmittedWorkDone?.();
    return ok(host);
  }
  static fromRenderer(
    renderer: KernelStandardSceneRenderer,
    options: AttachOpts = {},
  ): Result<KernelRenderHost, KernelError> {
    const assets = renderer.kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (!assets)
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.fromRenderer',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    const er = createEcsSceneSource(renderer, {
      namespace: options.namespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
      autoSyncAssets: options.autoSyncAssets,
    });
    return er.ok
      ? ok(
          new KernelRenderHost(
            renderer,
            renderer.kernel,
            er.value,
            assets,
            options.hdrFormat ?? (renderer.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm'),
            options.outputFormat ?? 'rgba8unorm',
            false,
            options.autoSyncEcsFeatures !== false,
            options.dynamicGi,
            options.gi,
            options.water,
          ),
        )
      : er;
  }
  static createClothFeature = (o?: Parameters<typeof createClothFeature>[0]) =>
    createClothFeature(o);
  static createFleshFeature = (o?: Parameters<typeof createFleshFeature>[0]) =>
    createFleshFeature(o);
  prepareEntityResources = (world: World, entity: EntityHandle): boolean =>
    this.ecsSource.prepareEntityResources(world, entity);
  registerMesh = (i: KernelStandardMeshInput) => this.ecsSource.registerMesh(i);
  registerTexture = (i: KernelStandardTextureInput) => this.ecsSource.registerTexture(i);
  registerMaterial = (i: KernelStandardMaterialInput) => this.ecsSource.registerMaterial(i);
  registerCustomShader = (k: KernelResourceKey, c: string, o?: KernelStandardCustomShaderOptions) =>
    this.ecsSource.registerCustomShader(k, c, o);
  setRenderTargetTextureResolver = (
    fn: ((t: unknown) => TextureId | string | undefined) | undefined,
  ) => this.ecsSource.setRenderTargetTextureResolver(fn as never);
  syncPublishedCanvasFrames = (
    f: readonly (PublishedCanvasFrameInput | PublishedCanvasFrame)[] | undefined,
  ) => this.ecsSource.syncPublishedCanvasFrames(f as never);
  setFallbackShaderRegistry = (r: unknown) => {
    this.adapted.fallbackShaderRegistry = r;
    this.ecsSource.setFallbackShaderRegistry(r);
  };
  setFeatureErrorListener = (fn: ((e: unknown) => void) | undefined) => {
    this.adapted.errorListener = fn;
    this.ecsSource.setMaterialErrorListener(fn);
  };
  setSkinPalette = (k: KernelResourceKey, m: Float32Array, c?: number): number =>
    this.ecsSource.setSkinPalette(k, m, c);
  setExternalTextureResolver = (r: unknown) => this.ecsSource.setExternalTextureResolver(r);
  private useAtmosphereSh = true;
  override setAtmosphereAerialQuality(
    q: 'rgb' | 'fast' | undefined,
    sampleCountMaxPerSlice?: number,
    skyAtmosphereAffectsHeightFog?: boolean,
    diffuseIrradiance?: 'cube' | 'sh',
  ): void {
    this.useAtmosphereSh = diffuseIrradiance !== 'cube';
    this.autowireSync.setAtmosphereAerialQuality(
      q,
      sampleCountMaxPerSlice,
      skyAtmosphereAffectsHeightFog,
    );
  }
  override getAtmosphereAerialQuality(): 'rgb' | 'fast' {
    return this.autowireSync.getAtmosphereAerialQuality();
  }
  protected override getAutowireAtmosphereAerial() {
    return this.autowireSync.getAtmosphereAerialInput();
  }
  enableAtmosphereSky(o?: AtmosphereSkyKernelFeatureOptions) {
    const r = this.featureSuite.enableAtmosphereSky({
      ...o,
      fastAerialDepth: o?.fastAerialDepth ?? this.qualityBudgets?.fastAerialDepth,
    });
    if (r.ok && this.cloud?.layer) {
      r.value.setCloudShadowSource(this.cloud.layer.atmosphereShadow as never);
      r.value.setCloudSkyCaptureSource?.(this.cloud.layer.skyCapture as never);
    }
    return r;
  }
  override enableVolumetricFog = (o?: FroxelVolumetricFogFeatureOptions) => {
    const r = this.featureSuite.enableVolumetricFog(o);
    if (r.ok && this.cloud?.layer) {
      r.value.setCloudShadowSource?.(this.cloud.layer.atmosphereShadow as never);
    }
    return r;
  };
  setSurfaceDynamicInput = (f: SurfaceDynamicInputFrame | undefined) =>
    this.cloud?.setSurfaceDynamicInput(f);
  getSurfaceDynamicInput = () => this.cloud?.getSurfaceDynamicInput();
  getSurfaceDynamicInputStats = (): SurfaceDynamicInputStats =>
    (this.cloud?.getSurfaceDynamicInputStats() as SurfaceDynamicInputStats | undefined) ??
    ({
      frameCount: 0,
      recordCount: 0,
      rangeCount: 0,
      totalBytes: 0,
      activeRangeCount: 0,
      activeRecordCount: 0,
      droppedCount: 0,
    } as unknown as SurfaceDynamicInputStats);
  setDeviceGeneration = (g: number) => {
    this.adapted.deviceGen = g;
  };
  getActiveMediumSurfaceArtifact = () => this.ecsSource.getActiveMediumSurfaceArtifact();
  enableCloudLayer = () => {
    if (this.cloud !== undefined) return this.cloud.enableLayer();
    const slotNote = this.renderer.slots.has('clouds')
      ? " (slot 'clouds' is mounted without a cloud host driver)"
      : '';
    return kernelErr(
      'kernel-capability-unsupported',
      'kernel-render-host',
      `cloudSyncPlugin installed${slotNote}`,
      'install cloudSyncPlugin from @forgeax/engine/render/cloud',
    );
  };
  private syncCloudOrWarnMissing(
    world: World,
    lights: readonly KernelStandardLightInput[],
    envBinding: EcsEnvFrameBinding,
    skylight: ExtractedKernelWorldView['skylight'],
  ): void {
    if (this.cloud !== undefined) {
      this.cloud.syncCloudFrame(
        world,
        lights,
        getCloudHostDriverRegistration()?.resolveSkyRadiance(envBinding, skylight),
        this.qualityBudgets,
      );
      return;
    }
    this.warnIfCloudPluginMissing(world);
  }
  private warnIfCloudPluginMissing(world: World): void {
    if (this.cloud !== undefined || this.warnedMissingCloudPlugin) return;
    let needed = this.renderer.slots.has('clouds') || this.ecsSource.hasSingleLayerMediumMaterials;
    if (!needed) {
      const cloudComp = world.components.resolve('VolumetricCloudLayer');
      if (cloudComp !== undefined) {
        const q = world.query({ read: [cloudComp] });
        if (q.ok) {
          q.value.forEach(() => {
            needed = true;
          });
        }
      }
    }
    if (!needed) return;
    this.warnedMissingCloudPlugin = true;
    const detail = this.renderer.slots.has('clouds')
      ? "slot 'clouds' is mounted without cloudSyncPlugin host driver"
      : 'VolumetricCloudLayer or single-layer-medium material detected without cloudSyncPlugin';
    console.warn(
      `[forgeax/render] ${detail}; clouds stay inactive (install cloudSyncPlugin from @forgeax/engine/render/cloud).`,
    );
  }
  resolveCloudTexture = (w: World, h: AssetHandle<'texture' | 'gpu-texture'>) =>
    this.cloud?.resolveTexture(w, h);
  getLastEditorAssistance = (): SubmittedEditorAssistanceFrame | undefined =>
    this.editorAssistanceSync.getLastSubmitted();
  setPublishedEditorAssistance = (
    s: unknown,
    r?: (h: number, rev?: number) => import('@forgeax/engine-types').MeshAsset | undefined,
  ) => this.editorAssistanceSync.setPublishedSource(s, r);
  setPendingPublishedFeatures = (p: ReadonlyMap<string, unknown> | undefined) => {
    this.adapted.pendingPublished = p;
  };
  hasAdaptedFeature = (id: string): boolean => this.adapted.map.has(id);
  hasPendingEncodedTextures = (): boolean =>
    this.ecsSource.hasPendingEncodedTextures() ||
    (this.terrainSync?.hasPendingEncodedTextures() ?? false);
  clearSubmittedTerrainReceipts = () => void this.terrainReceiptOwner?.clear();
  syncPublishedVideoFrames = (
    world: World,
    frames: readonly { readonly clip: number; readonly frame: unknown }[],
  ) => this.pubExtras.syncVideo(world, frames);
  clearPublishedVideoFrames = () => this.pubExtras.clearVideo();
  syncPublishedEntityExtras = (
    world: World,
    entity: EntityHandle,
    ex: Parameters<PublishedHostExtrasStore['syncEntityExtras']>[2],
  ) => {
    const terrainComponent = getKernelTerrainHostBridge()?.component;
    return this.pubExtras.syncEntityExtras(world, entity, ex, {
      Terrain: terrainComponent ?? null,
      Instances,
      MorphWeights,
      Skin,
    });
  };
  private pollAndRefreshRcStats(): KernelRadianceCacheStats | undefined {
    if (this.rcStatsTicketId !== undefined) {
      const polled = this.assets.pollReadBuffer?.(this.rcStatsTicketId);
      if (polled !== undefined) {
        const decoded = decodeRadianceCacheStats(polled);
        if (decoded !== undefined) this.lastRcStats = decoded;
        this.rcStatsTicketId = undefined;
      }
    }
    if (
      this.rcStatsTicketId === undefined &&
      this.featureSuite.dynamicGiActive &&
      this.featureSuite.dynamicGi !== undefined
    ) {
      const bufId = this.featureSuite.dynamicGi.getRcStatsBufferId?.();
      if (bufId !== undefined && this.assets.beginReadBuffer !== undefined) {
        this.rcStatsTicketId = this.assets.beginReadBuffer(bufId, 64);
      }
    }
    return this.lastRcStats;
  }

  /** Asynchronously reads the latest 64-byte GPU `rc_stats` counters from the active DynamicGi Radiance Cache. */
  async readRadianceCacheStats(): Promise<KernelRadianceCacheStats | undefined> {
    if (!this.featureSuite.dynamicGiActive || this.featureSuite.dynamicGi === undefined)
      return undefined;
    const bufId = this.featureSuite.dynamicGi.getRcStatsBufferId?.();
    if (bufId === undefined) return undefined;
    if (this.assets.readBuffer !== undefined) {
      const bytes = await this.assets.readBuffer(bufId, 64);
      if (bytes !== undefined) {
        const decoded = decodeRadianceCacheStats(bytes);
        if (decoded !== undefined) this.lastRcStats = decoded;
      }
      return this.lastRcStats;
    }
    const begin = this.assets.beginReadBuffer;
    const poll = this.assets.pollReadBuffer;
    if (begin === undefined || poll === undefined) return this.pollAndRefreshRcStats();
    const ticket = this.rcStatsTicketId ?? begin(bufId, 64);
    if (ticket === undefined) return this.lastRcStats;
    this.rcStatsTicketId = ticket;
    const flushKernel = (this.kernel as { flush?: () => void }).flush;
    for (let attempt = 0; attempt < 25; attempt++) {
      flushKernel?.call(this.kernel);
      const polled = poll(ticket);
      if (polled !== undefined) {
        const decoded = decodeRadianceCacheStats(polled);
        if (decoded !== undefined) this.lastRcStats = decoded;
        this.rcStatsTicketId = undefined;
        return this.lastRcStats;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return this.lastRcStats;
  }

  /**
   * Returns a live DynamicGi telemetry snapshot covering Surface Cache (15 fields + occupancy/oversubscription),
   * Skinned RT (11 fields), FarField TLAS instance count, non-blocking GPU `rc_stats`, and
   * `DynamicGi::WriteWarnings`-aligned diagnostics.
   */
  getDynamicGiTelemetry(): KernelDynamicGiTelemetry {
    const diagnostics = this.getGiDiagnostics();
    const runtime = this.kernel.getDynamicGiRuntimeStats?.();
    const radianceCache = this.pollAndRefreshRcStats();
    const surfaceCache = runtime?.surfaceCache;
    const skinnedRt = runtime?.skinnedRt;
    const warnings = buildDynamicGiTelemetryWarnings(diagnostics, runtime, radianceCache);
    return {
      active: diagnostics.active,
      diagnostics,
      runtime,
      surfaceCache,
      skinnedRt,
      radianceCache,
      rtFarFieldInstanceCount: runtime?.rtFarFieldInstanceCount ?? 0,
      atlasOccupancy: surfaceCache?.atlasOccupancy ?? 0,
      oversubscribed: surfaceCache?.oversubscribed ?? false,
      warnings,
    };
  }

  /** Formats a config parameter + `DynamicGi:WriteWarnings` diagnostic report. */
  dumpDynamicGiSceneStats(): string {
    return formatDynamicGiSceneStatsDump(this.getDynamicGiTelemetry());
  }

  getFeatureDiagnostics(): readonly RenderFeatureDiagnostics[] & { readonly gi: GiDiagnostics } {
    const gi = this.getGiDiagnostics();
    const out: RenderFeatureDiagnostics[] = [
      ...this.water.diagnostics(),
      ...(this.cloud ? [this.cloud.diagnostic(this.water.hasInstance ? 3 : 0)] : []),
      {
        identity: DYNAMIC_GI_FEATURE_IDENTITY,
        order: 4,
        status: gi.active
          ? 'active'
          : gi.fallbackReason === 'feature-init-failed'
            ? 'failed'
            : 'disabled',
        latestError: undefined,
        inspection: gi,
      },
    ];
    let ord = out.length;
    for (const ad of this.adapted.map.values()) out.push(ad.getDiagnostics(ord++));
    Object.defineProperty(out, 'gi', { value: gi, enumerable: false });
    return Object.freeze(out) as readonly RenderFeatureDiagnostics[] & {
      readonly gi: GiDiagnostics;
    };
  }
  private syncFrameLightShafts(
    world: World,
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    fog: KernelStandardFogInput | undefined,
    isDirect: boolean,
    isComp: boolean,
    visActive: boolean,
  ): void {
    if (!this.autoSyncEcsFeatures) return;
    this.autowireSync.syncLightShafts(world, this.autowireAdapter, {
      camera,
      lights,
      fog,
      lightShafts: this.featureSuite.getLightShaftsProfile(),
      directOutput: isDirect || isComp || visActive,
    });
  }
  inspectLightShafts = (graphGeneration = 0, deviceGeneration = this.adapted.deviceGen) =>
    this.featureSuite.inspectLightShafts(graphGeneration, deviceGeneration);
  getSubsystemsStatus = () =>
    buildKernelSubsystemsStatus(
      this.water.subsystemsStatus,
      this.cloud?.status() ?? {
        active: false,
        issue: undefined,
        feature: undefined,
      },
      this.oitState,
      this.autowireSync.getSubsystemsAutowireFlags(),
    );
  installRenderFeature<FD>(feature: RenderFeature<FD>): Result<void, KernelError> {
    return this.adapted.install(
      feature,
      this.renderer,
      this.assets,
      this.hdrFormat,
      this.outputFormat,
      this.featureSuite.getCapabilities(),
    );
  }
  uninstallFeature(name: string): boolean {
    this.adapted.uninstall(name, this.renderer);
    const removed = this.featureSuite.uninstallOwned(name);
    if (removed) this.autowireSync.detachLightShaftFeature(name);
    return removed;
  }
  collectFeatureSourceFeedback = () => this.adapted.collectFeedback();
  prepareBatchFeatures(
    world: World,
    views: readonly (Readonly<Record<'width' | 'height', number>> & {
      readonly cameraEntity: EntityHandle;
      readonly render: boolean;
    })[],
    frameNumber: number,
  ): void {
    if (!this.adapted.map.size || !views.length) return;
    this.adapted.prepareBatch(
      world,
      this.renderer,
      views.map((v) => ({
        identity: `camera:${Number(v.cameraEntity)}`,
        render: v.render,
        width: v.width,
        height: v.height,
        selectedView: buildSelectedViewFromCamera(
          extractWorldViewToKernel(world, {
            defaultDirectionalShadowFilter: this.qualityBudgets?.defaultDirectionalShadowFilter,
            postProcessQuality: this.qualityBudgets?.postProcess,
            defaultAntialias: this.defaultAntialias,
            width: v.width,
            height: v.height,
            cameraEntity: v.cameraEntity,
          }).camera,
        ),
      })),
      frameNumber,
    );
    this.featureSuite.batchFeaturesPrepared = true;
  }
  private rtCullConfigBound = false;

  private buildRtCullCardParams(
    dynamicGiRt: ReturnType<
      NonNullable<NonNullable<typeof this.featureSuite.dynamicGi>['getRtCullParams']>
    >,
    dynamicGiBudget: NonNullable<typeof this.qualityBudgets>['dynamicGi'],
  ) {
    return {
      tlasBuildMode:
        dynamicGiRt?.tlasBuildMode ?? dynamicGiBudget?.tlasBuildMode ?? ('fast-build' as const),
      skeletalMeshCards:
        dynamicGiRt?.skeletalMeshCards ?? dynamicGiBudget?.skeletalMeshCards ?? true,
      cardTexelDensityScale:
        dynamicGiRt?.cardTexelDensityScale ?? dynamicGiBudget?.cardTexelDensityScale ?? 100.0,
      cardMinResolution: dynamicGiRt?.cardMinResolution ?? dynamicGiBudget?.cardMinResolution ?? 4,
      cardMaxResolution:
        dynamicGiRt?.cardMaxResolution ?? dynamicGiBudget?.cardMaxResolution ?? 512,
      cardClipSphereRadius:
        dynamicGiRt?.cardClipSphereRadius ?? dynamicGiBudget?.cardClipSphereRadius ?? 0.0,
    };
  }

  private syncRtCullConfigForFrame(
    cameraPos: readonly [number, number, number],
    viewMatrix: ArrayLike<number> | undefined,
  ): void {
    const setRtCull = this.kernel.setRtCullConfig;
    if (setRtCull === undefined) return;
    if (!this.featureSuite.dynamicGiActive || this.featureSuite.dynamicGi === undefined) {
      if (this.rtCullConfigBound) {
        setRtCull.call(this.kernel, undefined);
        this.rtCullConfigBound = false;
      }
      return;
    }
    const dynamicGiRt = this.featureSuite.dynamicGi.getRtCullParams?.();
    const dynamicGiBudget = this.qualityBudgets?.dynamicGi;
    const viewDir: readonly [number, number, number] | undefined =
      viewMatrix !== undefined && viewMatrix.length >= 11
        ? [-(viewMatrix[2] ?? 0), -(viewMatrix[6] ?? 0), -(viewMatrix[10] ?? 0)]
        : undefined;
    setRtCull.call(this.kernel, {
      cameraPos,
      maxDistance: dynamicGiRt?.maxDistance ?? DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
      minSolidAngleRad: DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
      farFieldMaxDistance:
        dynamicGiRt?.farFieldMaxDistance ?? DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
      useDistanceToBox: true,
      perInstanceCulling: true,
      cullingMode: 3,
      ...(viewDir !== undefined ? { viewDir } : {}),
      rtSkinningEnabled:
        dynamicGiRt?.rtSkinningEnabled ?? dynamicGiBudget?.rtSkinningEnabled ?? true,
      maxDynamicBlasUpdatesPerFrame:
        dynamicGiRt?.maxDynamicBlasUpdatesPerFrame ??
        dynamicGiBudget?.maxDynamicBlasUpdatesPerFrame ??
        0,
      ...this.buildRtCullCardParams(dynamicGiRt, dynamicGiBudget),
    });
    this.rtCullConfigBound = true;
  }

  private readonly autowireAdapter: fsync.EcsAutowireHostAdapter = {
    supportsCompute: this.renderer.supportsCompute,
    enableAtmosphereSky: (o) =>
      this.featureSuite.atmosphere ? ok(this.featureSuite.atmosphere) : this.enableAtmosphereSky(o),
    ...(this.renderer.supportsForwardExtras
      ? {
          setPreOpaqueAoConfig: (cfg) => {
            this.preOpaqueAoConfig = cfg;
            this.featureSuite.syncPreOpaqueAoConfig(cfg);
          },
        }
      : {}),
    enableAutoExposure: (o) =>
      this.featureSuite.autoExposure
        ? ok(this.featureSuite.autoExposure)
        : this.enableAutoExposure(o),
    setInAutowireSync: (a) => {
      this.featureSuite.inAutowireSync = a;
    },
    releaseRetiredCameraHistory: (vk) => {
      this.featureSuite.temporalUpscaler?.releaseHistory(vk);
    },
    enableGtao: (o) => this.enableGtao(o),
    enableSsr: (o) => (this.featureSuite.ssr ? ok(this.featureSuite.ssr) : this.enableSsr(o)),
    enableSmaa: (o) => (this.featureSuite.smaa ? ok(this.featureSuite.smaa) : this.enableSmaa(o)),
    enableTaa: (o) => (this.featureSuite.taa ? ok(this.featureSuite.taa) : this.enableTaa(o)),
    enableTemporalUpscaler: (o) =>
      this.featureSuite.temporalUpscaler
        ? ok(this.featureSuite.temporalUpscaler)
        : this.enableTemporalUpscaler(o),
    enableVolumetricFog: (o) =>
      this.featureSuite.volumetricFog
        ? ok(this.featureSuite.volumetricFog)
        : this.enableVolumetricFog(o),
    enableLightShaftOcclusion: (o) => this.featureSuite.enableLightShaftOcclusion(o),
    enableLightShaftBloom: (o) => this.featureSuite.enableLightShaftBloom(o),
    enableDynamicGi: (o) => this.enableDynamicGi(o),
    setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
    invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
    resolveVolumeTextureId: (w, h) =>
      this.ecsSource.resolveMaterialTextureId(
        w,
        this.renderer,
        { texture: h as AssetHandle<'texture'> },
        h,
      ),
  };
  private readonly outlineSync = new EcsOutlineSync();
  private readonly outlineAdapter: OutlineHostAdapter;
  private readonly cameraPostEffectsAdapter: CameraPostEffectsHostAdapter = {
    hdrFormat: this.hdrFormat,
    registerFeature: (f) => {
      this.renderer.registerFeature(f);
    },
    unregisterFeature: (n) => this.featureSuite.uninstallOwned(n),
    readCameraPostEffectHandles: (rawWorld) => {
      const w = rawWorld as World;
      const q = w.query({ read: [Camera] });
      if (!q.ok) return EMPTY_HANDLE_LIST;
      let handles: readonly number[] = EMPTY_HANDLE_LIST;
      let found = false;
      const read = w[worldRead];
      q.value.forEach((row) => {
        if (found) return;
        found = true;
        if (read.getFieldValue(row.entity, Camera, 'postProcessing') === 0) return;
        const len = read.getArrayLength(row.entity, Camera, 'postEffects') ?? 0;
        if (len <= 0) return;
        const arr = readRenderArrayView(w, row.entity, Camera, 'postEffects');
        if (arr && arr.length > 0) handles = Array.from(arr, Number);
      });
      return handles;
    },
  };
  private syncPointsLinesForFrame(world: World, suppress: boolean): void {
    if (suppress) {
      if (this.pointsLinesHandle !== undefined) {
        const changed = this.pointsLinesHandle.setDraws([]);
        if (this.pointsLinesEnabled || changed) {
          this.pointsLinesEnabled = false;
          this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, false);
        }
      }
      return;
    }
    if (this.pointsLinesHandle === undefined) {
      const hasL = world.query({ with: [MeshFilter, MeshRenderer, Lines] });
      let any = false;
      if (hasL.ok)
        hasL.value.forEach(() => {
          any = true;
        });
      if (!any) {
        const hasP = world.query({ with: [MeshFilter, MeshRenderer, Points] });
        if (hasP.ok)
          hasP.value.forEach(() => {
            any = true;
          });
      }
      if (!any) return;
      const factory = this.renderer.slots.get('points-lines');
      if (factory === undefined) return;
      const created = factory(this.assets, { hdrFormat: this.hdrFormat });
      if (!created.ok) return;
      this.pointsLinesHandle = created.value;
      this.pointsLinesSync = new KernelPointsLinesSync(this.assets, {
        copyMeshAttribute,
        comps: { MeshFilter, MeshRenderer, Lines, Points, GlobalTransform, Transform },
        isEntityHidden: (w, e) =>
          resolveVisibility(w as World).effective(e as EntityHandle) === 'hidden',
      });
      this.renderer.registerFeature(this.pointsLinesHandle.feature);
      this.pointsLinesEnabled = true;
    }
    if (!this.pointsLinesSync) return;
    const changed = this.pointsLinesSync.sync(world, this.pointsLinesHandle);
    const active = this.pointsLinesHandle.isActive();
    if (active !== this.pointsLinesEnabled) {
      this.pointsLinesEnabled = active;
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, active);
    } else if (changed) {
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, false);
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, active);
    }
  }
  private syncVolumetricFogRuntimeForFrame(vw: number, vh: number): void {
    const lfBindings = this.lightFunctionAtlas.getVolumeLightFunctionBindings();
    if (this.autoSyncEcsFeatures && this.autowireSync.getVolumetricFogHandle() !== undefined) {
      this.autowireSync.syncVolumetricRuntime(this.autowireAdapter, vw, vh, lfBindings);
    } else if (this.featureSuite.volumetricFog !== undefined) {
      const extChanged = this.featureSuite.volumetricFog.configureExtent(vw, vh);
      this.featureSuite.volumetricFog.setLightFunctionAtlas(lfBindings);
      if (extChanged) {
        this.featureSuite.setFeatureEnabled(this.featureSuite.volumetricFog.featureName, false);
        this.featureSuite.setFeatureEnabled(this.featureSuite.volumetricFog.featureName, true);
      }
    }
  }
  private resolveLightFunctionFeatureTexture = (s: {
    readonly owner: string;
    readonly name?: string | undefined;
  }) => resolveAdaptedEnvironmentTextureId(this.adapted.map, s);
  private prepareSceneLights(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    lights: readonly KernelStandardLightInput[],
    cameraPosition: KernelStandardCameraInput['position'],
    options: KernelRenderWorldOptions,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    const lfCandidates = view.lightFunctionCandidates;
    const hasAssets = world.assets !== undefined;
    let atlas: Result<readonly KernelStandardLightInput[], KernelError>;
    if (lfCandidates === undefined) {
      // LightFunctionAtlasFrame.prepare only reads settings/publishStats if an earlier frame populated state.
      const fallbackHooks: LightFunctionPrepareHooks = {
        hasAssets,
        settings: readLightFunctionAtlasSettings(world),
        publishStats: (st) => publishLightFunctionAtlasStats(world, st),
        resolveMaterial: NOOP_TEXTURE_RESOLVER,
        resolveSampler: NOOP_TEXTURE_RESOLVER,
        resolveRuntimeShaderId: NOOP_LIGHT_FN_SHADER_ID,
        findMaterialArtifact: NOOP_TEXTURE_RESOLVER,
      };
      atlas = this.lightFunctionAtlas.prepare(
        fallbackHooks,
        lights,
        undefined,
        cameraPosition,
        options.frameId ?? this.frameNumber,
        options.elapsedSeconds ?? 0,
        options.lightFunctionCameraPositions,
        NOOP_TEXTURE_RESOLVER,
      );
    } else {
      const reg = hasAssets ? runtimeAssetRegistry(world.assets) : undefined;
      const store = hasAssets ? runtimeAssets(world.assets) : undefined;
      const hooks: LightFunctionPrepareHooks = {
        hasAssets,
        settings: readLightFunctionAtlasSettings(world),
        publishStats: (st) => publishLightFunctionAtlasStats(world, st),
        resolveMaterial: (h) => {
          const r = store?.resolveAsset<import('@forgeax/engine-types').MaterialAsset>(
            h as AssetHandle<'material'>,
          );
          return r?.ok ? r.value : undefined;
        },
        resolveSampler: (h) => {
          const r = store?.resolveAsset<import('@forgeax/engine-types').SamplerAsset>(
            h as AssetHandle<'sampler'>,
          );
          return r?.ok ? r.value : undefined;
        },
        resolveRuntimeShaderId: (mod, passName) => runtimeMaterialShaderId(mod, passName),
        findMaterialArtifact: (k) => reg?.shaderRegistry?.findMaterialArtifact(k) as never,
      };
      atlas = this.lightFunctionAtlas.prepare(
        hooks,
        lights,
        lfCandidates,
        cameraPosition,
        options.frameId ?? this.frameNumber,
        options.elapsedSeconds ?? 0,
        options.lightFunctionCameraPositions,
        (texture, type, _entity, materialHandle) =>
          texture.source?.source === 'feature' && (type === 'texture' || type === 'texture2d')
            ? this.resolveLightFunctionFeatureTexture(texture.source)
            : this.ecsSource.resolveMaterialTextureId(
                world,
                this.renderer,
                texture,
                materialHandle,
              ),
        options.outputTextureId === undefined && options.cameraEntity === undefined
          ? { width: options.width, height: options.height, format: this.outputFormat }
          : undefined,
        {
          deferredScreenSpaceAvailable:
            options.renderPath === 'deferred' && options.compositeOnly !== true,
          screenView: {
            viewProj: view.camera.viewProj,
            proj: view.camera.proj,
            width: options.width,
            height: options.height,
          },
        },
      );
    }
    if (!atlas.ok) return atlas;
    if (view.lightModifiers === undefined) {
      this.lightModifiers?.prepare(undefined, lights, undefined, NOOP_TEXTURE_RESOLVER);
    } else {
      const store = hasAssets ? runtimeAssets(world.assets) : undefined;
      this.lightModifiers?.prepare(
        store as LightModifierAssetReader | undefined,
        lights,
        view.lightModifiers as readonly KernelLightModifierCandidate[],
        (handle) =>
          this.ecsSource.resolveMaterialTextureId(
            world,
            this.renderer,
            { texture: handle as AssetHandle<'texture'> },
            handle,
          ),
        (errObj) => routeWorldError(world, errObj, { systemName: 'KernelRenderHost.ies-profile' }),
      );
    }
    return atlas;
  }
  private cullFrameLights(
    world: World,
    view: unknown,
    viewProj: Float32Array,
    lights: readonly KernelStandardLightInput[],
    isComp: boolean,
    options: KernelRenderWorldOptions,
  ): readonly KernelStandardLightInput[] {
    if (
      this.featureSuite.frameBatchDepth > 0 ||
      isComp ||
      options.displayCameraViews?.length ||
      this.featureSuite.dynamicGiActive
    ) {
      return lights;
    }
    if (this.indexedLightIds.size > 0) this.indexedLightIds.clear();
    const v = view as {
      readonly lightModifiers?: readonly { readonly lightId: number }[];
      readonly lightEntities?: readonly (number | undefined)[];
    };
    const mods = v.lightModifiers;
    if (mods !== undefined) {
      for (let i = 0; i < mods.length; i++) {
        const m = mods[i];
        if (m !== undefined) this.indexedLightIds.add(m.lightId);
      }
    }
    const les = v.lightEntities;
    if (les !== undefined && les.length > 0) {
      const lfComp =
        (world.components.resolve(LightFunction.name) as typeof LightFunction) ?? LightFunction;
      for (let i = 0; i < les.length; i++) {
        const le = les[i];
        const lid = lights[i]?.id;
        if (le !== undefined && lid !== undefined && world.hasComponent(le as EntityHandle, lfComp))
          this.indexedLightIds.add(lid);
      }
    }
    return cullFinitePunctualLightsByFrustum(
      lights,
      viewProj,
      this.frustumPlanesScratch,
      this.indexedLightIds,
    );
  }
  private preparePostSceneFrameState(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    preparedLights: readonly KernelStandardLightInput[],
    cam: KernelStandardCameraInput,
    options: KernelRenderWorldOptions,
    sceneWidth: number,
    sceneHeight: number,
    isComp: boolean,
    visActive: boolean,
  ) {
    const wantVel =
      cam.skipTemporal === true ? false : this.shouldRecordSceneVelocity(isComp, visActive, cam);
    const suppress = isComp || visActive;
    this.featureSuite.syncCapsuleShadows(
      this.ecsSource.getCapsuleShadowState(),
      preparedLights,
      view.skylight,
      suppress,
    );
    this.featureSuite.syncDecalDraws(
      suppress
        ? (EMPTY_DECAL_INPUTS as never)
        : fsync.collectProjectedDecalInputs(world, this.ecsSource, this.renderer),
      suppress,
    );
    this.syncPointsLinesForFrame(world, suppress);
    if (this.autoSyncEcsFeatures) {
      this.cameraPostEffectsSync.sync(world, this.assets, this.cameraPostEffectsAdapter);
    }
    if (!isComp) {
      const scaledScene = sceneWidth !== options.width || sceneHeight !== options.height;
      this.featureSuite.syncVelocityDraws(
        wantVel,
        scaledScene,
        wantVel
          ? (emitMatClass) => {
              const velocityPlan = resolveVelocityPassPlan({
                deferredGbufferEnabled:
                  options.renderPath === 'deferred' &&
                  !visActive &&
                  options.directOutput !== true &&
                  this.renderer.supportsScene4Bgl,
                forwardPath: options.renderPath !== 'deferred',
                basePassOutputsVelocity:
                  options.renderPath === 'deferred' &&
                  options.visibleSurface === true &&
                  !visActive,
                clusterLodTwoPass:
                  typeof options.clusterLod === 'object' &&
                  options.clusterLod?.twoPassOcclusion === true,
                hasExternalDepthTarget: options.outputDepthTextureId !== undefined,
                visibilityBuffer: options.visibilityBuffer === true,
                sampleCount: cam.sampleCount,
                gpuDrivenVelocity: this.sceneVelocityGpuDriven,
                earlyMaskingOrCoverage:
                  emitMatClass === true ||
                  (!this.featureSuite.temporalUpscalerFeatureActive && scaledScene),
                hasPreBasePassDepthConsumer: this.renderer
                  .listFeatures()
                  .some((f) => f.enabled && f.stage === 'after-depth'),
              });
              const draws = this.ecsSource.collectVelocityDraws(
                (k) => this.renderer.getMeshRecord(k) as never,
                this.assets,
                this.renderer.supportsCompute,
                this.activeClusterLodEnabled,
                this.sceneVelocityGpuDriven,
                emitMatClass === true,
                options.cullInstanceDepth &&
                  !options.displayCameraViews?.length &&
                  !this.featureSuite.frameBatchDepth
                  ? cam.viewProj
                  : undefined,
                options.occludeStaticInstanceDepth === true &&
                  options.renderPath === 'deferred' &&
                  typeof options.clusterLod === 'object' &&
                  options.clusterLod?.twoPassOcclusion === true,
                options.displayCameraViews?.length || this.featureSuite.frameBatchDepth
                  ? undefined
                  : {
                      viewProj: cam.viewProj,
                      width: sceneWidth,
                      height: sceneHeight,
                    },
                velocityPlan.movingOnlyCollection,
              );
              const raw = this.ecsSource.rawSource;
              this.terrainSync?.collectVelocityDraws?.(
                (k) => this.renderer.getMeshRecord(k as KernelResourceKey) as never,
                (k) => (raw ? raw.scopeKey(k as KernelResourceKey) : k),
                draws,
              );
              return draws;
            }
          : NOOP_GET_VELOCITY_DRAWS,
        this.sceneVelocityGpuDriven,
        cam.skipTemporal === true,
      );
      this.editorAssistanceSync.sync(
        world,
        {
          enableEditorAssistance: () => this.enableEditorAssistance({ enabled: true }),
          setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
        },
        {
          width: options.width,
          height: options.height,
          viewProjection: cam.viewProj,
          frameId: this.frameNumber,
          deviceGeneration: this.adapted.deviceGen,
          viewIdentity:
            options.cameraEntity !== undefined ? `camera:${Number(options.cameraEntity)}` : 'main',
          cameraEntity: options.cameraEntity,
        },
      );
    }
    this.syncVolumetricFogRuntimeForFrame(sceneWidth, sceneHeight);
    const dispRes = this.displayCameraViews.configure(options.displayCameraViews);
    const wantsVisibleSurface =
      options.renderPath === 'deferred' && options.visibleSurface === true && !visActive;
    let preparedVs: PreparedKernelVisibleSurfaceFrame | undefined;
    if (wantsVisibleSurface) {
      const effCam = isComp ? { ...cam, cullMask: 0 } : cam;
      const visSnap = resolveVisibility(world);
      preparedVs = this.visibleSurfaceTracker.prepare(
        world,
        this.ecsSource,
        {
          comps: {
            MeshFilter,
            MeshRenderer,
            GlobalTransform,
            Transform,
            Instances,
            Skin,
            MorphWeights,
          },
          isEntityHidden: (_w, e) => visSnap.effective(e as EntityHandle) === 'hidden',
        },
        effCam,
        options.geometryLane === 'direct' ? 'direct' : 'automatic',
      );
    } else if (this.wasVisibleSurfaceActive) {
      this.resetVisibleSurfaceHistory();
    }
    return { dispRes, wantsVisibleSurface, preparedVs };
  }

  private forwardPrepassDisabled(options: KernelRenderWorldOptions, isDirect: boolean): boolean {
    return (
      isDirect ||
      (options.forwardPrepass === false &&
        (options.renderPath !== 'deferred' || !this.renderer.supportsScene4Bgl))
    );
  }

  private setViewportFrameParams(
    camera: KernelStandardCameraInput,
    options: KernelRenderWorldOptions,
  ): void {
    this.viewportOutput.setFrameParams({
      width: options.width,
      height: options.height,
      near: camera.near ?? 0.1,
      far: camera.far ?? 1000,
      isOrtho: (camera as { isOrtho?: boolean }).isOrtho === true,
      exposure: camera.exposure ?? 1,
    });
  }

  private resetOnWorldSwitch(): void {
    if (!this.lastRenderedWorld) return;
    this.autowireSync.resetTemporalHistory();
    this.featureSuite.temporalUpscaler?.resetHistory();
    this.featureSuite.sceneVelocity?.resetHistory();
    this.ecsSource.resetVelocityHistory();
    this.motionBlurSync.reset();
    this.terrainSync?.clear();
    this.terrainSync = undefined;
    this.temporalJitterFrame = 0;
  }
  private resolveWorldDefaultAntialias(override: number | undefined): number | undefined {
    return override ?? this.defaultAntialias;
  }
  private shouldDisableAutowireGtao(options: KernelRenderWorldOptions): boolean {
    return (
      !qualityAllowsAmbientOcclusion(this.qualityBudgets) ||
      options.forwardFullDepthSsao?.enabled === true
    );
  }
  private applyQualityCameraBudgets(view: ExtractedKernelWorldView): ExtractedKernelWorldView {
    const budgetedCam = applyPostProcessQualityBudget(view.camera, this.qualityBudgets);
    return budgetedCam === view.camera ? view : { ...view, camera: budgetedCam };
  }
  private prepareWorldView(
    world: World,
    options: KernelRenderWorldOptions,
    selection: EcsSkylightSelection,
    defaultAntialias: number | undefined,
  ) {
    const previousOrigin = this.stableOrigin?.generation;
    if (this.lastRenderedWorld !== world) {
      this.resetOnWorldSwitch();
      this.stableOrigin?.reset();
    }
    // Composite views share one scene. The optional visible-surface tracker
    // consumes absolute ECS transforms, so keep its existing camera contract.
    const stabilize =
      options.stablePreViewTranslation === true &&
      this.featureSuite.frameBatchDepth === 0 &&
      !options.displayCameraViews?.length &&
      !options.compositeOnly &&
      !options.visibleSurface;
    if (stabilize) this.stableOrigin ??= new KernelStableViewOrigin();
    else this.stableOrigin?.reset();
    this.lastRenderedWorld = world;
    this.frameNumber += 1;
    this.temporalJitterFrame += 1;
    const view = this.applyQualityCameraBudgets(
      extractWorldViewToKernel(
        world,
        options,
        selection,
        stabilize ? this.stableOrigin : undefined,
        this.qualityBudgets,
        defaultAntialias,
      ),
    );
    if (this.stableOrigin?.generation !== previousOrigin) {
      // Do not combine new-basis VP with old-basis model or joint history.
      this.ecsSource.resetVelocityHistory();
      this.terrainSync?.resetVelocityHistory?.();
      this.motionBlurSync.reset();
      this.resetVisibleSurfaceHistory();
    }
    options.onCameraExtracted?.(view.camera);
    return view;
  }
  // Callers that project this method with ReturnType keep the ordinary
  // synchronous contract. A pending receipt requires an explicit opt-in.
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
    allowQueue: boolean,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError>;
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
  ): Result<FrameSubmitReceipt, KernelError>;
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
    allowQueue = false,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError> {
    // Validate before advancing camera history, uploading or admitting GPU work.
    const selection = this.envSync.selectSkylight(world);
    (this.renderer as { beginObserverFrame?(): void }).beginObserverFrame?.();
    try {
      const defaultAntialias = this.resolveWorldDefaultAntialias(options.defaultAntialias);
      const view = this.prepareWorldView(world, options, selection, defaultAntialias);
      const lights = this.applyQualityShadowBudgets(
        resolveDirectionalShadowTargets(
          options.extraLights?.length ? [...view.lights, ...options.extraLights] : view.lights,
          view.camera.position,
        ),
      );
      const isComp =
        Boolean(options.displayCameraViews?.length) && options.cameraEntity === undefined;
      this.prepareAdaptedFrameFeatures(world, view.camera, isComp, options);
      const isDirect = options.directOutput === true && options.renderPath !== 'deferred';
      const fwdPreDisabled = this.forwardPrepassDisabled(options, isDirect);
      if (this.autoSyncEcsFeatures) {
        this.autowireSync.sync(
          world,
          this.autowireAdapter,
          isComp ? 'composite-only' : options.cameraEntity,
          {
            disablePrepassEffects: fwdPreDisabled,
            disableSsr: options.forwardInlineSsr?.enabled === true,
            disableGtao: this.shouldDisableAutowireGtao(options),
            defaultAntialias,
          },
        );
        this.preOpaqueAoConfig = this.autowireSync.getAmbientOcclusionInput();
      }
      const selectedEnv = this.envSync.sync(world, this.assets, this.envAdapter, selection);
      // Publish the current cloud layer before resolving the shared cube and SH key.
      // Physical sky radiance comes from the atmosphere LUT, never this capture's own SH.
      if (this.autoSyncEcsFeatures) {
        this.water.syncFeatures(world, this.frameNumber, options, view.camera.position);
        this.syncCloudOrWarnMissing(world, lights, selectedEnv, view.skylight);
      }
      const envBinding = this.featureSuite.syncPhysicalSkyIbl(
        selectedEnv,
        this.autoSyncEcsFeatures,
        this.autowireSync.getAtmosphereIblSignature(),
        this.useAtmosphereSh,
      );
      this.lastSkylightDiagnostics = envBinding.skylightDiagnostics;
      if (this.adapted.map.size && this.gpuVertexSync.hasComponents(world)) {
        this.gpuVertexSync.sync(world, this.ecsSource, (f, rn) =>
          this.adapted.map.get(f)?.getResourceBufferId?.(rn),
        );
      }
      this.ensureMorphOnDemand(world);
      const visActive = this.viewportOutput.isActive();
      const vpPlan = resolveHostViewportAndClusterPlan(
        {
          ...options,
          forwardInlineSsrEnabled: options.forwardInlineSsr?.enabled,
          requiresGBuffer: this.featureSuite.requiresGBuffer,
          hasDisplayCameraViews: Boolean(options.displayCameraViews?.length),
        },
        this.viewportOutput.getMode(),
        visActive,
      );
      this.activeClusterLodEnabled = vpPlan.clusterLodEnabled;
      const queueFrame = allowQueue && this.featureSuite.frameBatchDepth === 0 && !isComp;
      const sr = this.ecsSource.sync(world, {
        deferCommitDelta: queueFrame,
        deltaSeconds: options.deltaSeconds,
        elapsedSeconds: options.elapsedSeconds,
        excludedEntities: options.excludedEntities,
        lights,
        forwardPrepassDisabled: fwdPreDisabled,
        cameraEntity: options.cameraEntity,
        keepMeshLevels: isComp,
        clusterLodEnabled: vpPlan.clusterLodEnabled,
        virtualShadowMapEnabled: isVirtualShadowMapOptionEnabled(options.virtualShadowMap),
        forceCpuMorph: options.geometryLane === 'direct',
        preViewTranslation: view.camera.preViewTranslation,
        stableViewOrigin: this.stableOrigin?.generation !== undefined,
      });
      if (!sr.ok) return sr;
      this.syncTerrainCameraAndWorld(world, view.camera, isComp, options.elapsedSeconds);
      this.displayCameraViews.configure(undefined);
      this.ecsSource.prepareTextureBakes();
      this.terrainSync?.prepareFrame?.();
      const preparedAtlas = this.prepareSceneLights(
        world,
        view,
        lights,
        view.camera.position,
        options,
      );
      if (!preparedAtlas.ok) {
        if (queueFrame) {
          const committed = this.renderer.flushStagedSceneDelta();
          if (!committed.ok) return committed;
        }
        return preparedAtlas;
      }
      const preparedLights = preparedAtlas.value;
      this.renderer.prepareShadowAtlas(view.camera, preparedLights, options.virtualShadowMap);
      const hasCasters = this.adapted.hasShadowCasters();
      const forceShadow = hasCasters || this.hadFeatureShadowCasters || this.qualityShadowDirty;
      this.hadFeatureShadowCasters = hasCasters;
      this.qualityShadowDirty = false;
      if (!isComp && this.autoSyncEcsFeatures) {
        this.syncFrameReflections(
          world,
          view,
          preparedLights,
          envBinding,
          options,
          forceShadow ? this.frameNumber + 1 : undefined,
        );
      }
      this.cloud?.bindMediumFallback(options.width, options.height);
      const deferredLightFunctions =
        options.renderPath === 'deferred' && view.lightFunctionCandidates !== undefined;
      const mrtGBuffer = vpPlan.mrtGBuffer || deferredLightFunctions;
      const { gbufNorm } = vpPlan;
      const ecsDrs = this.readEcsDynamicResolutionScale(
        world,
        options.cameraEntity,
        options.compositeOnly,
      );
      const { temporalUpscalerActive, renderScale, outPolicy } =
        this.resolveFrameScaleAndOutputPolicy(options, visActive, ecsDrs);
      if (visActive) {
        this.setViewportFrameParams(view.camera, options);
      }
      if (this.autoSyncEcsFeatures) {
        const outline = this.outlineSync.sync(
          world,
          this.outlineAdapter,
          view,
          options.cameraEntity,
          isComp || visActive || options.outputTextureId !== undefined,
        );
        if (!outline.ok) return outline;
      }
      const viewCam = this.motionBlurSync.augmentCamera(
        world,
        this.ecsSource,
        MOTION_BLUR_SCENE_HOOKS,
        view.camera,
        options.deltaSeconds,
      );
      let cam = buildViewportOrLitCameraInput({
        viewCam,
        visActive,
        clusterOrVisMode: vpPlan.clusterOrVisMode,
        hasTrans: this.ecsSource.hasTransmissiveMaterials,
        hasTransGlass: this.ecsSource.hasTransmissiveGlassMaterials,
        hasTransBack: this.ecsSource.hasTransmissionBackMaterials,
        hasRoughTrans: this.roughRefractionEnabled && this.ecsSource.hasRoughTransmissiveMaterials,
        hasLodTransition: this.ecsSource.lastLodStats.hasActiveTransition,
        unlitOnly: this.ecsSource.hasUnlitOnlyMaterials,
        outputColorSpace: options.outputColorSpace,
        outPolicy,
        surfaceMipBias: options.surfaceMipBias,
      });
      cam = this.featureSuite.applyTemporalAndDof({
        cam,
        viewCam,
        width: options.width,
        height: options.height,
        renderScale,
        fixedSceneScale: options.fixedSceneScale,
        temporalUpscalerActive,
        visActive,
        isComp,
        temporalJitterFrame: this.temporalJitterFrame,
        cameraEntity: options.cameraEntity,
        worldAssets: (world as { readonly assets?: unknown }).assets,
        motionBlurActive: this.motionBlurSync.isActive(),
        hasCameraPostEffects: this.cameraPostEffectsSync.hasActiveEffects(),
      });
      this.syncFrameLightShafts(world, cam, lights, view.fog, isDirect, isComp, visActive);
      const { width: scaledW, height: scaledH } = resolveRenderScaledExtent(
        options.width,
        options.height,
        renderScale,
        options.fixedSceneScale,
      );
      this.cloud?.syncMediumFrame(
        world,
        cam,
        scaledW,
        scaledH,
        this.frameNumber,
        this.reflectionSync.getActivePlanarBinding(
          options.cameraEntity === undefined ? undefined : Number(options.cameraEntity),
        ),
      );
      this.water.syncOpaqueDepth(scaledW, scaledH);
      this.ecsSource.prepareTextureBakes();
      this.envSync.prepareGeneratedEnvBakes(this.assets, this.envAdapter);
      this.terrainSync?.prepareFrame?.();
      const { dispRes, wantsVisibleSurface, preparedVs } = this.preparePostSceneFrameState(
        world,
        view,
        preparedLights,
        cam,
        options,
        scaledW,
        scaledH,
        isComp,
        visActive,
      );
      if (!dispRes.ok) {
        // No composite submission will consume the staged partition on this path.
        if (queueFrame) {
          const committed = this.renderer.flushStagedSceneDelta();
          if (!committed.ok) {
            this.ecsSource.notifyFrameReceipt('failed');
            return committed;
          }
        }
        this.ecsSource.notifyFrameReceipt('failed');
        return dispRes;
      }
      const occRb = this.featureSuite.takeOcclusionReadback();
      const extraReadbacks = this.gatherFrameReadbacks(options.extraReadbacks, occRb);
      this.syncRtCullConfigForFrame(cam.position, cam.view);
      const submitEpochs = this.featureSuite.temporalSubmits.beginSubmission(
        this.featureSuite.historyPool,
      );
      const receipt = this.renderer.renderCompositeFrame(
        buildCompositeFrameInputFromHost({
          view,
          cam,
          lights: this.cullFrameLights(world, view, cam.viewProj, preparedLights, isComp, options),
          options: (this.ecsSource.hasInstancedBatches
            ? { ...options, geometryLane: 'direct' }
            : options) as unknown as Record<string, unknown>,
          envBinding,
          outPolicy,
          aerial: this.autowireSync.getAtmosphereAerialInput(),
          preAo: this.preOpaqueAoConfig,
          forwardSsaoScale: this.qualityBudgets?.ambientOcclusion.resolutionScale,
          extraReadbacks,
          occlusionCandidates: this.featureSuite.occlusionCull !== undefined,
          occlusionIndirect: this.featureSuite.occlusionCull?.compactedThisFrame,
          mrtGBuffer,
          gbufNorm,
          isComp,
          isDirect,
          visActive,
          fwdPreDisabled,
          supportsForwardExtras: this.renderer.supportsForwardExtras,
          supportsScene4Bgl: this.renderer.supportsScene4Bgl,
          forceShadow,
          frameNumber: this.frameNumber,
          renderScale,
          hasSingleLayerMedium: this.ecsSource.hasSingleLayerMediumMaterials,
          hasActiveWater: this.ecsSource.hasActiveWater,
          waterUnderwater: this.water.isCameraUnderwater,
          waterPossiblyIntersecting: this.water.isPossiblyIntersectingWater,
          volumetricFogMaxDist: this.featureSuite.volumetricFog?.getActiveMaxDistance?.(),
          oitActive: this.oitState.oitActive,
          visibleSurface: preparedVs?.kernelData,
          wantsVisibleSurface,
          stencilRef: this.ecsSource.activeStencilRef,
          extraCompositeFields: this.featureSuite.mergeHwrtDirectionalShadow(
            vpPlan.extraCompositeFields,
            options.hwrtDirectionalShadow,
          ),
        }),
        queueFrame,
      );
      if (!receipt.ok)
        return this.finishWorldSubmission(receipt, occRb?.ticketId, preparedVs, submitEpochs);
      const submission = receipt.value;
      if ('finish' in submission) {
        return ok(
          pendingFrameSubmission((wait) => {
            const frame = submission.finish(wait);
            return (
              frame && this.finishWorldSubmission(frame, occRb?.ticketId, preparedVs, submitEpochs)
            );
          }),
        );
      }
      return this.finishWorldSubmission(
        receipt as Result<FrameSubmitReceipt, KernelError>,
        occRb?.ticketId,
        preparedVs,
        submitEpochs,
      );
    } finally {
      (this.renderer as { endObserverFrame?(): void }).endObserverFrame?.();
    }
  }
  private gatherFrameReadbacks(
    extraReadbacks: KernelRenderWorldOptions['extraReadbacks'],
    occRb: ReturnType<typeof this.featureSuite.takeOcclusionReadback>,
  ) {
    const wRbs = this.water.readbacks();
    return !occRb && !wRbs.length
      ? extraReadbacks
      : [...(extraReadbacks ?? []), ...wRbs, ...(occRb ? [occRb] : [])];
  }

  private finishWorldSubmission(
    receipt: Result<FrameSubmitReceipt, KernelError>,
    occlusionTicket: number | undefined,
    preparedVs: PreparedKernelVisibleSurfaceFrame | undefined,
    submitEpochs: readonly number[],
  ): Result<FrameSubmitReceipt, KernelError> {
    this.featureSuite.settleOcclusion(occlusionTicket, receipt.ok);
    if (receipt.ok) {
      if (preparedVs !== undefined) {
        this.visibleSurfaceTracker.commitPreparedFrame();
        this.lastVisibleSurfaceRecords = preparedVs.records;
        this.wasVisibleSurfaceActive = true;
      }
      this.ecsSource.activeStreaming?.notifyFrameSubmitted(
        () => this.kernel.onSubmittedWorkDone?.() ?? Promise.resolve(),
      );
      this.lightFunctionAtlas.submitted();
      this.water.submitted();
      this.featureSuite.recordSubmittedFrame(
        receipt.value.status,
        collectExecutedPasses(
          this.renderer.getExecutedPassNames(),
          this.reflectionSync.getStatus().planarCapturedFacesThisFrame,
        ),
        (st) => this.notifySubmitted(st),
        submitEpochs,
      );
    } else {
      this.ecsSource.notifyFrameReceipt('failed');
      this.featureSuite.temporalSubmits.discardImmediate(
        this.featureSuite.historyPool,
        submitEpochs,
      );
      if (preparedVs !== undefined) this.visibleSurfaceTracker.discardPreparedFrame();
    }
    return receipt;
  }

  private readEcsDynamicResolutionScale(
    world: World,
    cameraEntity: EntityHandle | undefined,
    compositeOnly: boolean | undefined,
  ): number | undefined {
    if (compositeOnly) return undefined;
    const tk = cameraEntity ?? (getActiveCamera(world)?.entity as EntityHandle | undefined);
    const read = world[worldRead];
    if (tk !== undefined) {
      // The fallback query requires Camera and DynamicResolution and excludes Disabled by default.
      if (
        !world.hasComponent(tk, Camera) ||
        !world.hasComponent(tk, DynamicResolution) ||
        world.hasComponent(tk, Disabled)
      ) {
        return undefined;
      }
      const minScale = read.getFieldValue(tk, DynamicResolution, 'minScale');
      const maxScale = read.getFieldValue(tk, DynamicResolution, 'maxScale');
      if (
        minScale !== undefined &&
        maxScale !== undefined &&
        Number.isFinite(minScale) &&
        Number.isFinite(maxScale)
      ) {
        const cl = Math.max(0.5, Math.min(1, maxScale));
        return cl < 0.999 ? cl : 1;
      }
      return undefined;
    }
    const dq = world.query({ read: [Camera, DynamicResolution] });
    if (!dq.ok) return undefined;
    let ecsDrs: number | undefined;
    dq.value.forEach((r) => {
      if (ecsDrs === undefined) {
        const minScale = read.getFieldValue(r.entity, DynamicResolution, 'minScale');
        const maxScale = read.getFieldValue(r.entity, DynamicResolution, 'maxScale');
        if (
          minScale !== undefined &&
          maxScale !== undefined &&
          Number.isFinite(minScale) &&
          Number.isFinite(maxScale)
        ) {
          const cl = Math.max(0.5, Math.min(1, maxScale));
          ecsDrs = cl < 0.999 ? cl : 1;
        }
      }
    });
    return ecsDrs;
  }
  private prepareAdaptedFrameFeatures(
    world: World,
    camera: ReturnType<typeof extractWorldViewToKernel>['camera'],
    isComp: boolean,
    options: KernelRenderWorldOptions,
  ): void {
    if (this.featureSuite.batchFeaturesPrepared) {
      const run = !this.featureSuite.batchScopeConsumed;
      const vid =
        isComp || options.cameraEntity === undefined
          ? undefined
          : `camera:${Number(options.cameraEntity)}`;
      for (const ad of this.adapted.map.values()) ad.selectExecution?.(run, vid);
      this.featureSuite.batchScopeConsumed = true;
    } else if (isComp) {
      for (const ad of this.adapted.map.values()) ad.selectExecution?.(false, undefined);
    } else if (this.adapted.map.size) {
      this.adapted.prepareSingle(
        world,
        this.renderer,
        this.frameNumber,
        options.width,
        options.height,
        options.cameraEntity !== undefined ? `camera:${Number(options.cameraEntity)}` : 'main',
        buildSelectedViewFromCamera(camera),
      );
    }
  }
  private ensureMorphOnDemand(world: World): void {
    if (this.featureSuite.morphGeometry) return;
    const mq = world.query({ with: [MorphWeights] });
    let hasMorph = false;
    if (mq.ok) {
      mq.value.forEach(() => {
        hasMorph = true;
      });
    }
    if (hasMorph) {
      const mr = this.featureSuite.enableMorphGeometry();
      if (mr.ok) this.ecsSource.morphSync.setMorphFeature(mr.value);
    }
  }
  getSkylightDiagnostics(): EcsSkylightDiagnostics | undefined {
    return this.lastSkylightDiagnostics;
  }
  private syncFrameReflections(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    lights: readonly KernelStandardLightInput[],
    envBinding: EcsEnvFrameBinding,
    options: KernelRenderWorldOptions,
    shadowCastersRevision?: number,
  ): void {
    const adapter = this.buildReflectionAdapter();
    const activeCam = options.cameraEntity === undefined ? getActiveCamera(world) : undefined;
    const reflectionCamera: KernelStandardCameraInput = this.ecsSource.hasTransmissiveMaterials
      ? {
          ...view.camera,
          hasTransmission: true,
          hasRoughTransmission:
            this.roughRefractionEnabled && this.ecsSource.hasRoughTransmissiveMaterials,
          transparentQueueCount: 3,
          transmissionPreEnd: this.ecsSource.hasTransmissiveGlassMaterials ? 1 : 0,
          transmissionBackEnd: this.ecsSource.hasTransmissionBackMaterials
            ? 2
            : this.ecsSource.hasTransmissiveGlassMaterials
              ? 1
              : 0,
        }
      : view.camera;
    const ctx: KernelReflectionSyncContext = {
      width: options.width,
      height: options.height,
      camera: reflectionCamera,
      cameraEntity: options.cameraEntity === undefined ? undefined : Number(options.cameraEntity),
      ...(activeCam === undefined ? {} : { activeCameraEntity: Number(activeCam.entity) }),
      ...(activeCam?.viewEntity === undefined
        ? {}
        : { activeViewEntity: Number(activeCam.viewEntity) }),
      lights,
      skylight: view.skylight,
      fog: view.fog,
      skybox: view.skybox,
      envBinding,
      frameNumber: this.frameNumber,
      deferGpuProbeCapture: this.frameNumber === 1,
      ...(shadowCastersRevision === undefined ? {} : { shadowCastersRevision }),
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
      comps: REFLECTION_SYNC_COMPS,
    };
    if (this.featureSuite.frameBatchDepth > 0 && this.batchReflectionSynced) {
      if (options.cameraEntity !== undefined)
        this.reflectionSync.syncPlanarOnly(world, this.assets, adapter, ctx, true);
    } else {
      this.reflectionSync.sync(world, this.assets, adapter, ctx, false);
      if (this.featureSuite.frameBatchDepth > 0) this.batchReflectionSynced = true;
    }
  }
  captureSubmittedGeometryReceipt(args: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly width: number;
    readonly height: number;
    readonly world?: World | undefined;
    readonly captureGpuCounters: boolean;
    readonly freezeSnapshot?: boolean | undefined;
  }): void {
    this.geometryReceiptStore.captureSubmittedFrame({
      frameId: args.frameId,
      deviceGeneration: args.deviceGeneration,
      graphGeneration: args.graphGeneration,
      width: args.width,
      height: args.height,
      world: args.world ?? this.lastRenderedWorld,
      ecsSource: this.ecsSource,
      renderer: this.renderer,
      captureGpuCounters: args.captureGpuCounters,
      freezeSnapshot: args.freezeSnapshot,
    });
  }

  resolveReceiptGeometryRoutingObservation(args: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly routingPixels: import('@forgeax/engine-render-kernel').DecodedGeometryRoutingPixels;
  }): Promise<boolean> {
    return this.geometryReceiptStore.resolveObservationForReceipt(args);
  }

  getSceneGeometryInventory(opts?: {
    readonly world?: World | undefined;
    readonly receipt?: ReceiptLookupKey | undefined;
    readonly routingPixels?:
      | import('@forgeax/engine-render-kernel').DecodedGeometryRoutingPixels
      | undefined;
    readonly clusterLodGpuReadback?:
      | import('@forgeax/engine-render-kernel').ClusterLodGpuReadbackSnapshot
      | undefined;
  }): import('@forgeax/engine-render-kernel').SceneGeometryInventory {
    return this.geometryReceiptStore.queryInventory({
      ecsSource: this.ecsSource,
      renderer: this.renderer,
      fallbackWorld: opts?.world ?? this.lastRenderedWorld,
      receipt: opts?.receipt,
      explicitRoutingPixels: opts?.routingPixels,
      explicitClusterLodGpuReadback: opts?.clusterLodGpuReadback,
    });
  }

  private usesGpuTerrain(): boolean {
    if (this.renderer.supportsScene4Bgl) return true;
    return (
      this.featureSuite.getCapabilities().rhiCaps.rgba16floatRenderable === true &&
      this.renderer.float16Filterable
    );
  }

  private syncTerrainCameraAndWorld(
    world: World,
    camera: KernelStandardCameraInput,
    isComp: boolean,
    elapsedSeconds = 0,
  ): void {
    const pvt = camera.preViewTranslation;
    this.lastCameraPosition = pvt
      ? [
          (camera.position[0] ?? 0) - pvt[0],
          (camera.position[1] ?? 0) - pvt[1],
          (camera.position[2] ?? 0) - pvt[2],
        ]
      : camera.position;
    if (!isComp) this.syncTerrainForFrame(world, pvt, elapsedSeconds);
  }

  private syncTerrainForFrame(
    world: World,
    preViewTranslation?: readonly [number, number, number],
    elapsedSeconds = 0,
  ): void {
    const raw = this.ecsSource.rawSource;
    if (!raw) return;
    const bridge = getKernelTerrainHostBridge();
    if (!this.terrainSync && (bridge === undefined || !bridge.hasTerrainEntities(world))) return;
    if (!this.terrainSync && bridge !== undefined) {
      const caps = this.featureSuite.getCapabilities();
      this.terrainSync = bridge.createSync(
        raw,
        {
          assets: this.assets,
          supportsCompute: this.renderer.supportsCompute,
          rgba16floatRenderable: caps.rhiCaps.rgba16floatRenderable === true,
          float16Filterable: this.renderer.float16Filterable,
          registerExternalTexture: (k: string, tid: TextureId) =>
            this.renderer.registerExternalTexture(k, tid),
          unregisterExternalTexture: (k: string) => this.renderer.unregisterExternalTexture(k),
          installKernelFeature: (f: unknown) => this.renderer.registerFeature(f as never),
          uninstallKernelFeature: (n: string) => this.renderer.unregisterFeature(n),
        },
        this.renderer.supportsScene4Bgl,
      );
    }
    if (!this.terrainSync) return;
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    this.terrainSync.sync(
      world as never,
      upserts,
      removed,
      this.lastCameraPosition,
      preViewTranslation,
      elapsedSeconds,
    );
    if (upserts.length > 0 || removed.length > 0) {
      raw.syncIncremental({
        ...(upserts.length > 0 ? { upserts } : {}),
        ...(removed.length > 0 ? { removedEntityIds: removed } : {}),
        ...(preViewTranslation !== undefined ? { preViewTranslation } : {}),
      });
    }
  }
  private notifySubmitted(st: FrameSubmitReceipt['status']): void {
    this.lightModifiers?.submitted();
    this.ecsSource.notifyFrameReceipt(st);
    if (st === 'ready') {
      this.envSync.notifyFrameSubmitted(this.assets, this.envAdapter);
      this.terrainSync?.notifyFrameSubmitted();
    }
    this.adapted.notifySubmitted();
  }
  override abortFrameBatch = () => {
    this.featureSuite.abortFrameBatch();
    this.ecsSource.notifyFrameReceipt('failed');
  };
  endFrameBatch = () => {
    const result = this.featureSuite.endFrameBatch((st) => this.notifySubmitted(st));
    if (!result.ok) this.ecsSource.notifyFrameReceipt('failed');
    return result;
  };
  registerSubmittedTerrainReceipt(
    world: World,
    receipt: FrameReceipt,
    isCurrent: (r: FrameReceipt) => boolean,
  ): void {
    const bridge = getKernelTerrainHostBridge();
    if (bridge === undefined) return;
    const sections = bridge.collectSubmittedSectionsWithLod(
      world,
      this.lastCameraPosition,
      this.terrainSync?.gpuTerrainActive ?? this.usesGpuTerrain(),
    );
    if (!sections.length) return;
    this.terrainReceiptOwner ??= bridge.createReceiptOwner(isCurrent as (r: unknown) => boolean);
    this.terrainReceiptOwner.register(receipt, [{ view: 'main', sections }]);
  }
  dispose(): void {
    this.rcStatsTicketId = undefined;
    this.lastRcStats = undefined;
    this.geometryReceiptStore.clear();
    this.displayCameraViews.dispose();
    this.adapted.dispose(this.renderer);
    this.featureSuite.dispose();
    this.clearPublishedVideoFrames();
    this.terrainReceiptOwner?.clear();
    this.terrainReceiptOwner = undefined;
    this.gpuVertexSync.clear(this.ecsSource);
    this.terrainSync?.clear();
    this.terrainSync = undefined;
    this.water.clear();
    this.cloud?.dispose();
    this.cameraPostEffectsSync.dispose(this.cameraPostEffectsAdapter);
    this.motionBlurSync.reset();
    this.pointsLinesSync?.dispose();
    this.pointsLinesSync = undefined;
    if (this.pointsLinesHandle !== undefined) {
      this.renderer.unregisterFeature(this.pointsLinesHandle.feature.name);
      this.pointsLinesHandle.dispose();
      this.pointsLinesHandle = undefined;
      this.pointsLinesEnabled = false;
    }
    this.outlineSync.dispose();
    this.editorAssistanceSync.dispose();
    this.lightModifiers?.dispose();
    this.lightFunctionAtlas.dispose();
    this.reflectionSync.dispose(this.assets, this.buildReflectionAdapter());
    this.renderer.unregisterFeature('kernel.cubemap-skybox');
    this.envSync.dispose(this.assets, this.envAdapter);
    this.renderer.unregisterFeature('kernel.viewport-output');
    this.viewportOutput.dispose();
    this.ecsSource.dispose();
    if (this.ownsRenderer) this.renderer.dispose();
  }
}
export const createKernelRenderHost = (
  kernel: RenderKernelExecutionTarget,
  options?: KernelRenderHostOptions,
) => KernelRenderHost.create(kernel, options);

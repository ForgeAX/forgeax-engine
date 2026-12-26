import { runtimeMaterialShaderId, VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { copyMeshAttribute, meshAttributeWindow } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import * as K from '@forgeax/engine-render-kernel';
import { GlobalTransform, MorphWeights, Transform } from '@forgeax/engine-scene';
import {
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
} from '@forgeax/engine-shader';
import { Terrain } from '@forgeax/engine-terrain';
import type { AssetHandle } from '@forgeax/engine-types';
import type { PublishedCanvasFrameInput } from '../bridge/asset-bridge';
import {
  createEcsSceneSource,
  type EcsSceneBridge,
  type EcsSceneSourceOptions,
} from '../bridge/ecs-scene-bridge';
import * as fsync from '../bridge/feature-syncers';
import { type ExtractedKernelWorldView, extractWorldViewToKernel } from '../bridge/view-extract';
import type { ExtractedCloudLayer } from '../cloud/extract';
import type { SurfaceDynamicInputStats } from '../cloud/syncer';
import { CloudHostDriver, resolveCloudSkyRadiance } from '../cloud/syncer/host-driver';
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
import {
  collectSubmittedTerrainSectionsWithLod,
  createTerrainReceiptOwner,
  EcsTerrainSync,
} from '../terrain/submitted';
import type { SurfaceDynamicInputFrame } from '../water/dynamic-input';
import { ReceiptGeometryObservationStore, type ReceiptLookupKey } from './ecs-geometry-inventory';
import { EcsOutlineSync, type OutlineHostAdapter } from './ecs-outline-sync.js';
import {
  type CreateKernelSurfaceSubsystem,
  SurfaceSubsystemHostDriver,
} from './kernel-surface-subsystem';
export type KernelDisplayCameraView = K.KernelDisplayCameraView;
type HostSyncOpts = Partial<
  Record<'autoSyncAssets' | 'autoSyncEcsFeatures', boolean | undefined>
> & {
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
  readonly lumenHwrt?: fsync.EcsLumenAutowireConfig | undefined;
  readonly gi?: K.StandardGiProfile | undefined;
  readonly water?: CreateKernelSurfaceSubsystem | undefined;
};
export type KernelRenderHostOptions = K.KernelStandardRendererOptions &
  HostSyncOpts & { readonly sceneSourceNamespace?: string | undefined };
type AttachOpts = HostSyncOpts &
  Partial<Record<'hdrFormat' | 'outputFormat', GPUTextureFormat | undefined>> & {
    readonly namespace?: string | undefined;
  };
export type KernelRenderWorldOptions = K.KernelRenderWorldBaseOptions & {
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
  readonly onCameraExtracted?: (camera: K.KernelStandardCameraInput) => void;
};
export class KernelRenderHost extends K.KernelSrpHostBase<World> {
  private readonly autowireSync: fsync.EcsAutowireSync;
  private readonly envSync = new K.KernelEnvSync({ Skylight, SkyboxBackground, Atmosphere });
  private lastSkylightDiagnostics: K.EcsSkylightDiagnostics | undefined;
  private readonly envAdapter: K.EcsEnvFeatureHostAdapter;
  private readonly editorAssistanceSync = new fsync.EcsEditorAssistanceSync((m, k) =>
    meshAttributeWindow(m, k as keyof import('@forgeax/engine-types').MeshAsset['attributes']),
  );
  private readonly lightModifiers: K.KernelLightModifiers | undefined;
  private readonly lightFunctionAtlas: K.KernelIdLightFunctionAtlas | K.KernelLightFunctionAtlas;
  private readonly gpuVertexSync = new EcsGpuVertexSync();
  private terrainSync: EcsTerrainSync | undefined;
  private readonly water: SurfaceSubsystemHostDriver;
  private readonly cloud: CloudHostDriver;
  private readonly adapted = new AdaptedRenderFeatureHost();
  private readonly pubExtras = new PublishedHostExtrasStore<World, EntityHandle>(
    VIDEO_SOURCE_PROVIDER_KEY,
  );
  private terrainReceiptOwner: ReturnType<typeof createTerrainReceiptOwner> | undefined;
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
    oitIneligible: K.EMPTY_OIT_INELIGIBLE,
  };
  private activeClusterLodEnabled = false;
  private hadFeatureShadowCasters = false;
  private readonly cameraPostEffectsSync = new K.KernelCameraPostEffectsSync();
  private pointsLinesSync: K.KernelPointsLinesSync | undefined;
  private pointsLinesHandle: K.PointsLinesKernelFeatureHandle | undefined;
  private pointsLinesEnabled = false;
  private frameNumber = 0;
  private temporalJitterFrame = 0;
  private stableOrigin?: K.KernelStableViewOrigin;
  private constructor(
    renderer: K.KernelStandardSceneRenderer,
    kernel: K.RenderKernelExecutionTarget,
    readonly ecsSource: EcsSceneBridge<World>,
    assets: K.KernelAssetApi & K.KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    private readonly ownsRenderer: boolean,
    private readonly autoSyncEcsFeatures: boolean,
    lumenCfg?: fsync.EcsLumenAutowireConfig,
    giCfg?: K.StandardGiProfile,
    createWater?: CreateKernelSurfaceSubsystem,
  ) {
    super(renderer, kernel, assets, hdrFormat, outputFormat, K.LUMEN_HWRT_FEATURE_IDENTITY);
    ecsSource.setStreamingDevice(assets, () => kernel.onSubmittedWorkDone?.() ?? Promise.resolve());
    assets.sceneLighting?.setProjectionSource(
      `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`,
    );
    this.lightModifiers = assets.sceneLighting
      ? new K.KernelLightModifiers({ assets, lighting: assets.sceneLighting, renderer })
      : undefined;
    this.lightFunctionAtlas = assets.sceneLighting
      ? new K.KernelIdLightFunctionAtlas(assets, assets.sceneLighting, renderer)
      : new K.KernelLightFunctionAtlas(assets, renderer);
    const bootCaps = this.srp.getCapabilities();
    const defAerial: 'rgb' | 'fast' =
      bootCaps.backendKind === 'wgpu-native' && !bootCaps.supportsStorageBuffer ? 'fast' : 'rgb';
    const selfHost = this;
    this.autowireSync = new fsync.EcsAutowireSync(lumenCfg, defAerial);
    this.outlineAdapter = {
      assets,
      hdrFormat,
      get supportsMsaaDepth() {
        return selfHost.srp.getCapabilities().rhiCaps.depthTextureLoad;
      },
      get rgba16floatRenderable() {
        return selfHost.srp.getCapabilities().rhiCaps.rgba16floatRenderable === true;
      },
      registerFeature: (feature) => this.renderer.registerFeature(feature),
      setFeatureEnabled: (name, enabled) => this.renderer.setFeatureEnabled(name, enabled),
      invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
    };
    this.envAdapter = {
      kernel: this.kernel,
      get rgba16floatRenderable() {
        return selfHost.srp.getCapabilities().rhiCaps.rgba16floatRenderable === true;
      },
      installKernelFeature: (f) => this.installKernelFeature(f),
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
    };
    this.cloud = new CloudHostDriver({
      assets,
      renderer,
      ecsSource,
      hdrFormat,
      ensureHistoryPool: () => this.srp.ensureHistoryPool(),
      getAtmosphere: () => this.srp.atmosphere,
      getVolumetricFog: () => this.srp.volumetricFog,
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
      onOwnedDisposer: (n, fn) => this.srp.ownedFeatureDisposers.set(n, fn),
    });
    this.water = new SurfaceSubsystemHostDriver({
      createWater,
      ecsSource,
      renderer,
      assets,
      getCapabilities: () => this.srp.getCapabilities(),
      registerOwned: (cr) => this.srp.registerOwned(cr),
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
      readbackTicket: (tid) => this.readbackTicket(tid),
    });
    ecsSource.registerFeature(
      fsync.createOitSubsurfaceFeatureSyncer(
        ecsSource,
        () => {
          const r16 = this.srp.getCapabilities().rhiCaps.rg16floatRenderable === true;
          if (
            !this.srp.subsurface &&
            (ecsSource.assets?.materialCache.subsurfaceMaterialCount ?? 0) > 0
          ) {
            const r = this.srp.enableSubsurfaceScatter();
            if (r.ok) this.srp.subsurface = r.value;
          }
          if (!this.srp.oit) {
            const r = this.srp.enableOit();
            if (r.ok) this.srp.oit = r.value;
          }
          return { subsurface: this.srp.subsurface, oit: this.srp.oit, r16floatRenderable: r16 };
        },
        (st) => {
          this.oitState = st;
          if (this.srp.oit) this.setFeatureEnabled(this.srp.oit.feature.name, st.oitActive);
          if (this.srp.subsurface)
            this.setFeatureEnabled(this.srp.subsurface.feature.name, st.subsurfaceActive);
        },
      ),
    );
    const initGi = giCfg ?? fsync.standardGiFromLumenConfig(lumenCfg);
    if (initGi !== undefined) this.setGiConfig(initGi);
  }
  static create(
    kernel: K.RenderKernelExecutionTarget,
    options: KernelRenderHostOptions = {},
  ): K.Result<KernelRenderHost, K.KernelError> {
    const assets = kernel.assets as (K.KernelAssetApi & K.KernelOwnedAssetApi) | undefined;
    assets?.sceneLighting?.setProjectionSource(
      `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`,
    );
    const rr = K.KernelStandardSceneRenderer.create(kernel, {
      ...options,
      defaultAmbientColor: options.defaultAmbientColor ?? [0, 0, 0],
    });
    if (!rr.ok) return rr;
    if (!assets) {
      rr.value.dispose();
      return K.kernelErr(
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
      options.lumenHwrt,
      options.gi,
      options.water,
    );
    if (kernel.gpuMemoryBytes) host.deviceMemory = () => kernel.gpuMemoryBytes?.();
    if (kernel.onSubmittedWorkDone) host.workDone = () => kernel.onSubmittedWorkDone?.();
    return K.ok(host);
  }
  static fromRenderer(
    renderer: K.KernelStandardSceneRenderer,
    options: AttachOpts = {},
  ): K.Result<KernelRenderHost, K.KernelError> {
    const assets = renderer.kernel.assets as (K.KernelAssetApi & K.KernelOwnedAssetApi) | undefined;
    if (!assets)
      return K.kernelErr(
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
      ? K.ok(
          new KernelRenderHost(
            renderer,
            renderer.kernel,
            er.value,
            assets,
            options.hdrFormat ?? (renderer.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm'),
            options.outputFormat ?? 'rgba8unorm',
            false,
            options.autoSyncEcsFeatures !== false,
            options.lumenHwrt,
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
  registerMesh = (i: K.KernelStandardMeshInput) => this.ecsSource.registerMesh(i);
  registerTexture = (i: K.KernelStandardTextureInput) => this.ecsSource.registerTexture(i);
  registerMaterial = (i: K.KernelStandardMaterialInput) => this.ecsSource.registerMaterial(i);
  registerCustomShader = (
    k: K.KernelResourceKey,
    c: string,
    o?: K.KernelStandardCustomShaderOptions,
  ) => this.ecsSource.registerCustomShader(k, c, o);
  setRenderTargetTextureResolver = (
    fn: ((t: unknown) => K.TextureId | string | undefined) | undefined,
  ) => this.ecsSource.setRenderTargetTextureResolver(fn as never);
  syncPublishedCanvasFrames = (
    f: readonly (PublishedCanvasFrameInput | PublishedCanvasFrame)[] | undefined,
  ) => this.ecsSource.syncPublishedCanvasFrames(f as never);
  syncPublishedCloudLayer = (world: World, layer: ExtractedCloudLayer | undefined) =>
    this.cloud.syncPublished(world, layer);
  setFallbackShaderRegistry = (r: unknown) => {
    this.adapted.fallbackShaderRegistry = r;
    this.ecsSource.setFallbackShaderRegistry(r);
  };
  setFeatureErrorListener = (fn: ((e: unknown) => void) | undefined) => {
    this.adapted.errorListener = fn;
    this.ecsSource.setMaterialErrorListener(fn);
  };
  setSkinPalette = (k: K.KernelResourceKey, m: Float32Array, c?: number): number =>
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
  enableAtmosphereSky(o?: K.AtmosphereSkyKernelFeatureOptions) {
    const r = this.srp.enableAtmosphereSky({
      fastAerialDepth: this.qualityBudgets?.fastAerialDepth,
      ...o,
    });
    if (r.ok && this.cloud.layer) {
      r.value.setCloudShadowSource(this.cloud.layer.atmosphereShadow);
      r.value.setCloudSkyCaptureSource?.(this.cloud.layer.skyCapture);
    }
    return r;
  }
  override enableVolumetricFog = (o?: K.FroxelVolumetricFogFeatureOptions) => {
    const r = this.srp.enableVolumetricFog(o);
    if (r.ok && this.cloud.layer) {
      r.value.setCloudShadowSource?.(this.cloud.layer.atmosphereShadow);
    }
    return r;
  };
  setSurfaceDynamicInput = (f: SurfaceDynamicInputFrame | undefined) =>
    this.cloud.setSurfaceDynamicInput(f);
  getSurfaceDynamicInput = () => this.cloud.getSurfaceDynamicInput();
  getSurfaceDynamicInputStats = (): SurfaceDynamicInputStats =>
    this.cloud.getSurfaceDynamicInputStats();
  setDeviceGeneration = (g: number) => {
    this.adapted.deviceGen = g;
  };
  getActiveMediumSurfaceArtifact = () => this.ecsSource.getActiveMediumSurfaceArtifact();
  enableCloudLayer = () => this.cloud.enableLayer();
  resolveCloudTexture = (w: World, h: AssetHandle<'texture' | 'gpu-texture'>) =>
    this.cloud.resolveTexture(w, h);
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
  ) =>
    this.pubExtras.syncEntityExtras(world, entity, ex, {
      Terrain,
      Instances,
      MorphWeights,
      Skin,
    });
  getFeatureDiagnostics(): readonly RenderFeatureDiagnostics[] & { readonly gi: K.GiDiagnostics } {
    const gi = this.getGiDiagnostics();
    const out: RenderFeatureDiagnostics[] = [
      ...this.water.diagnostics(),
      this.cloud.diagnostic(this.water.hasInstance ? 3 : 0),
      {
        identity: K.LUMEN_HWRT_FEATURE_IDENTITY,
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
      readonly gi: K.GiDiagnostics;
    };
  }
  private syncFrameLightShafts(
    world: World,
    camera: K.KernelStandardCameraInput,
    lights: readonly K.KernelStandardLightInput[],
    fog: K.KernelStandardFogInput | undefined,
    isDirect: boolean,
    isComp: boolean,
    visActive: boolean,
  ): void {
    if (!this.autoSyncEcsFeatures) return;
    this.autowireSync.syncLightShafts(world, this.autowireAdapter, {
      camera,
      lights,
      fog,
      lightShafts: this.srp.getLightShaftsProfile(),
      directOutput: isDirect || isComp || visActive,
    });
  }
  inspectLightShafts = (graphGeneration = 0, deviceGeneration = this.adapted.deviceGen) =>
    this.srp.inspectLightShafts(graphGeneration, deviceGeneration);
  getSubsystemsStatus = () =>
    K.buildKernelSubsystemsStatus(
      this.water.subsystemsStatus,
      this.cloud.status(),
      this.oitState,
      this.autowireSync.getSubsystemsAutowireFlags(),
    );
  installRenderFeature<FD>(feature: RenderFeature<FD>): K.Result<void, K.KernelError> {
    return this.adapted.install(
      feature,
      this.renderer,
      this.assets,
      this.hdrFormat,
      this.outputFormat,
      this.srp.getCapabilities(),
    );
  }
  uninstallFeature(name: string): boolean {
    this.adapted.uninstall(name, this.renderer);
    const removed = this.srp.uninstallOwned(name);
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
        selectedView: K.buildSelectedViewFromCamera(
          extractWorldViewToKernel(world, {
            defaultDirectionalShadowFilter: this.qualityBudgets?.defaultDirectionalShadowFilter,
            defaultAntialias: this.defaultAntialias,
            width: v.width,
            height: v.height,
            cameraEntity: v.cameraEntity,
          }).camera,
        ),
      })),
      frameNumber,
    );
    this.srp.batchFeaturesPrepared = true;
  }
  private rtCullConfigBound = false;

  private buildRtCullCardParams(
    lumenRt: ReturnType<NonNullable<NonNullable<typeof this.srp.lumen>['getRtCullParams']>>,
    lumenBudget: NonNullable<typeof this.qualityBudgets>['lumen'],
  ) {
    return {
      tlasBuildMode:
        lumenRt?.tlasBuildMode ?? lumenBudget?.tlasBuildMode ?? ('fast-build' as const),
      skeletalMeshCards: lumenRt?.skeletalMeshCards ?? lumenBudget?.skeletalMeshCards ?? true,
      cardTexelDensityScale:
        lumenRt?.cardTexelDensityScale ?? lumenBudget?.cardTexelDensityScale ?? 100.0,
      cardMinResolution: lumenRt?.cardMinResolution ?? lumenBudget?.cardMinResolution ?? 4,
      cardMaxResolution: lumenRt?.cardMaxResolution ?? lumenBudget?.cardMaxResolution ?? 512,
      cardClipSphereRadius:
        lumenRt?.cardClipSphereRadius ?? lumenBudget?.cardClipSphereRadius ?? 0.0,
    };
  }

  private syncRtCullConfigForFrame(
    cameraPos: readonly [number, number, number],
    viewMatrix: ArrayLike<number> | undefined,
  ): void {
    const setRtCull = this.kernel.setRtCullConfig?.bind(this.kernel);
    if (setRtCull === undefined) return;
    if (!this.srp.lumenActive || this.srp.lumen === undefined) {
      if (this.rtCullConfigBound) {
        setRtCull(undefined);
        this.rtCullConfigBound = false;
      }
      return;
    }
    const lumenRt = this.srp.lumen.getRtCullParams?.();
    const lumenBudget = this.qualityBudgets?.lumen;
    const viewDir: readonly [number, number, number] | undefined =
      viewMatrix !== undefined && viewMatrix.length >= 11
        ? [-(viewMatrix[2] ?? 0), -(viewMatrix[6] ?? 0), -(viewMatrix[10] ?? 0)]
        : undefined;
    setRtCull({
      cameraPos,
      maxDistance: lumenRt?.maxDistance ?? K.DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
      minSolidAngleRad: K.DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
      farFieldMaxDistance:
        lumenRt?.farFieldMaxDistance ?? K.DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
      useDistanceToBox: true,
      perInstanceCulling: true,
      cullingMode: 3,
      ...(viewDir !== undefined ? { viewDir } : {}),
      rtSkinningEnabled: lumenRt?.rtSkinningEnabled ?? lumenBudget?.rtSkinningEnabled ?? true,
      maxDynamicBlasUpdatesPerFrame:
        lumenRt?.maxDynamicBlasUpdatesPerFrame ?? lumenBudget?.maxDynamicBlasUpdatesPerFrame ?? 0,
      ...this.buildRtCullCardParams(lumenRt, lumenBudget),
    });
    this.rtCullConfigBound = true;
  }

  private readonly autowireAdapter: fsync.EcsAutowireHostAdapter = {
    supportsCompute: this.renderer.supportsCompute,
    enableAtmosphereSky: (o) =>
      this.srp.atmosphere ? K.ok(this.srp.atmosphere) : this.enableAtmosphereSky(o),
    ...(this.renderer.supportsForwardExtras
      ? {
          setPreOpaqueAoConfig: (cfg) => {
            this.preOpaqueAoConfig = cfg;
            this.srp.syncPreOpaqueAoConfig(cfg);
          },
        }
      : {}),
    enableAutoExposure: (o) =>
      this.srp.autoExposure ? K.ok(this.srp.autoExposure) : this.enableAutoExposure(o),
    setInAutowireSync: (a) => {
      this.srp.inAutowireSync = a;
    },
    releaseRetiredCameraHistory: (vk) => {
      this.srp.tsr?.releaseHistory(vk);
    },
    enableGtao: (o) => this.enableGtao(o),
    enableSsr: (o) => (this.srp.ssr ? K.ok(this.srp.ssr) : this.enableSsr(o)),
    enableSmaa: (o) => (this.srp.smaa ? K.ok(this.srp.smaa) : this.enableSmaa(o)),
    enableTaa: (o) => (this.srp.taa ? K.ok(this.srp.taa) : this.enableTaa(o)),
    enableTsr: (o) => (this.srp.tsr ? K.ok(this.srp.tsr) : this.enableTsr(o)),
    enableVolumetricFog: (o) =>
      this.srp.volumetricFog ? K.ok(this.srp.volumetricFog) : this.enableVolumetricFog(o),
    enableLightShaftOcclusion: (o) => this.srp.enableLightShaftOcclusion(o),
    enableLightShaftBloom: (o) => this.srp.enableLightShaftBloom(o),
    enableLumenHwrt: (o) => this.enableLumenHwrt(o),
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
  private readonly cameraPostEffectsAdapter: K.CameraPostEffectsHostAdapter = {
    hdrFormat: this.hdrFormat,
    registerFeature: (f) => {
      this.renderer.registerFeature(f);
    },
    unregisterFeature: (n) => this.srp.uninstallOwned(n),
    readCameraPostEffectHandles: (rawWorld) => {
      const w = rawWorld as World;
      const q = w.query({ read: [Camera] });
      if (!q.ok) return [];
      let handles: readonly number[] = [];
      let found = false;
      q.value.forEach((row) => {
        if (found) return;
        found = true;
        if (w[worldRead].getFieldValue(row.entity, Camera, 'postProcessing') === 0) return;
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
      const [hasL, hasP] = [
        world.query({ read: [MeshFilter, MeshRenderer, Lines] }),
        world.query({ read: [MeshFilter, MeshRenderer, Points] }),
      ];
      let any = false;
      if (hasL.ok)
        hasL.value.forEach(() => {
          any = true;
        });
      if (!any && hasP.ok)
        hasP.value.forEach(() => {
          any = true;
        });
      if (!any) return;
      const created = K.createPointsLinesKernelFeature(this.assets, { hdrFormat: this.hdrFormat });
      if (!created.ok) return;
      this.pointsLinesHandle = created.value;
      this.pointsLinesSync = new K.KernelPointsLinesSync(this.assets, {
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
  private syncVolumetricFogRuntimeForFrame(
    width: number,
    height: number,
    renderScale: number,
  ): void {
    const [vw, vh] = [
      Math.max(1, Math.round(width * renderScale)),
      Math.max(1, Math.round(height * renderScale)),
    ];
    const lfBindings = this.lightFunctionAtlas.getVolumeLightFunctionBindings();
    if (this.autoSyncEcsFeatures && this.autowireSync.getVolumetricFogHandle() !== undefined) {
      this.autowireSync.syncVolumetricRuntime(this.autowireAdapter, vw, vh, lfBindings);
    } else if (this.srp.volumetricFog !== undefined) {
      const extChanged = this.srp.volumetricFog.configureExtent(vw, vh);
      this.srp.volumetricFog.setLightFunctionAtlas(lfBindings);
      if (extChanged) {
        this.srp.setFeatureEnabled(this.srp.volumetricFog.featureName, false);
        this.srp.setFeatureEnabled(this.srp.volumetricFog.featureName, true);
      }
    }
  }
  private resolveLightFunctionFeatureTexture = (s: {
    readonly owner: string;
    readonly name?: string | undefined;
  }) => K.resolveAdaptedEnvironmentTextureId(this.adapted.map, s);
  private prepareSceneLights(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    lights: readonly K.KernelStandardLightInput[],
    cameraPosition: K.KernelStandardCameraInput['position'],
    options: KernelRenderWorldOptions,
  ): K.Result<readonly K.KernelStandardLightInput[], K.KernelError> {
    const hasAssets = world.assets !== undefined;
    const reg = hasAssets ? runtimeAssetRegistry(world.assets) : undefined;
    const store = hasAssets ? runtimeAssets(world.assets) : undefined;
    const hooks: K.LightFunctionPrepareHooks = {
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
    const atlas = this.lightFunctionAtlas.prepare(
      hooks,
      lights,
      view.lightFunctionCandidates,
      cameraPosition,
      options.frameId ?? this.frameNumber,
      options.elapsedSeconds ?? 0,
      options.lightFunctionCameraPositions,
      (texture, type, _entity, materialHandle) =>
        texture.source?.source === 'feature' && (type === 'texture' || type === 'texture2d')
          ? this.resolveLightFunctionFeatureTexture(texture.source)
          : this.ecsSource.resolveMaterialTextureId(world, this.renderer, texture, materialHandle),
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
    if (!atlas.ok) return atlas;
    this.lightModifiers?.prepare(
      store as K.LightModifierAssetReader | undefined,
      lights,
      view.lightModifiers as readonly K.KernelLightModifierCandidate[] | undefined,
      (handle) =>
        this.ecsSource.resolveMaterialTextureId(
          world,
          this.renderer,
          { texture: handle as AssetHandle<'texture'> },
          handle,
        ),
      (errObj) => routeWorldError(world, errObj, { systemName: 'KernelRenderHost.ies-profile' }),
    );
    return atlas;
  }
  private cullFrameLights(
    world: World,
    view: unknown,
    viewProj: Float32Array,
    lights: readonly K.KernelStandardLightInput[],
    isComp: boolean,
    options: KernelRenderWorldOptions,
  ): readonly K.KernelStandardLightInput[] {
    if (
      this.srp.frameBatchDepth > 0 ||
      isComp ||
      options.displayCameraViews?.length ||
      this.srp.lumenActive
    ) {
      return lights;
    }
    this.indexedLightIds.clear();
    const v = view as {
      readonly lightModifiers?: readonly { readonly lightId: number }[];
      readonly lightEntities?: readonly (number | undefined)[];
    };
    for (const m of v.lightModifiers ?? []) this.indexedLightIds.add(m.lightId);
    const lfComp =
      (world.components.resolve(LightFunction.name) as typeof LightFunction) ?? LightFunction;
    v.lightEntities?.forEach((le, i) => {
      const lid = lights[i]?.id;
      if (le !== undefined && lid !== undefined && world.hasComponent(le as EntityHandle, lfComp))
        this.indexedLightIds.add(lid);
    });
    return K.cullFinitePunctualLightsByFrustum(
      lights,
      viewProj,
      this.frustumPlanesScratch,
      this.indexedLightIds,
    );
  }
  private preparePostSceneFrameState(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    preparedLights: readonly K.KernelStandardLightInput[],
    cam: K.KernelStandardCameraInput,
    options: KernelRenderWorldOptions,
    renderScale: number,
    isComp: boolean,
    visActive: boolean,
  ) {
    const wantVel =
      cam.skipTemporal === true ? false : this.shouldRecordSceneVelocity(isComp, visActive, cam);
    const suppress = isComp || visActive;
    this.srp.syncCapsuleShadows(
      this.ecsSource.getCapsuleShadowState(),
      preparedLights,
      view.skylight,
      suppress,
    );
    this.srp.syncDecalDraws(
      suppress ? [] : fsync.collectProjectedDecalInputs(world, this.ecsSource, this.renderer),
      suppress,
    );
    this.syncPointsLinesForFrame(world, suppress);
    if (this.autoSyncEcsFeatures) {
      this.cameraPostEffectsSync.sync(world, this.assets, this.cameraPostEffectsAdapter);
    }
    if (!isComp) {
      this.srp.syncVelocityDraws(
        wantVel,
        renderScale < 0.999,
        (emitMatClass) =>
          this.ecsSource.collectVelocityDraws(
            (k) => this.renderer.getMeshRecord(k) as never,
            this.assets,
            this.renderer.supportsCompute,
            this.activeClusterLodEnabled,
            this.sceneVelocityGpuDriven,
            emitMatClass === true,
            options.cullInstanceDepth &&
              !options.displayCameraViews?.length &&
              !this.srp.frameBatchDepth
              ? cam.viewProj
              : undefined,
            options.occludeStaticInstanceDepth === true &&
              options.renderPath === 'deferred' &&
              typeof options.clusterLod === 'object' &&
              options.clusterLod?.twoPassOcclusion === true,
            options.displayCameraViews?.length || this.srp.frameBatchDepth
              ? undefined
              : {
                  viewProj: cam.viewProj,
                  width: Math.max(1, Math.floor(options.width * renderScale)),
                  height: Math.max(1, Math.floor(options.height * renderScale)),
                },
          ),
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
    this.syncVolumetricFogRuntimeForFrame(options.width, options.height, renderScale);
    const dispRes = this.displayCameraViews.configure(options.displayCameraViews);
    const wantsVisibleSurface =
      options.renderPath === 'deferred' && options.visibleSurface === true && !visActive;
    let preparedVs: K.PreparedKernelVisibleSurfaceFrame | undefined;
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
    camera: K.KernelStandardCameraInput,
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
    this.srp.tsr?.resetHistory();
    this.srp.sceneVelocity?.resetHistory();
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
      !K.qualityAllowsAmbientOcclusion(this.qualityBudgets) ||
      options.forwardFullDepthSsao?.enabled === true
    );
  }
  private applyQualityCameraBudgets(view: ExtractedKernelWorldView): ExtractedKernelWorldView {
    const budgetedCam = K.applyPostProcessQualityBudget(view.camera, this.qualityBudgets);
    return budgetedCam === view.camera ? view : { ...view, camera: budgetedCam };
  }
  private prepareWorldView(
    world: World,
    options: KernelRenderWorldOptions,
    selection: K.EcsSkylightSelection,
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
      this.srp.frameBatchDepth === 0 &&
      !options.displayCameraViews?.length &&
      !options.compositeOnly &&
      !options.visibleSurface;
    if (stabilize) this.stableOrigin ??= new K.KernelStableViewOrigin();
    else this.stableOrigin?.reset();
    this.lastRenderedWorld = world;
    this.frameNumber += 1;
    this.temporalJitterFrame += 1;
    const view = this.applyQualityCameraBudgets(
      extractWorldViewToKernel(
        world,
        {
          width: options.width,
          height: options.height,
          skybox: options.skybox,
          readbackTicketId: options.readbackTicketId,
          userData: options.userData,
          cameraEntity: options.cameraEntity,
          contactShadows: options.contactShadows,
          defaultDirectionalShadowFilter: this.qualityBudgets?.defaultDirectionalShadowFilter,
          defaultAntialias,
        },
        selection,
        stabilize ? this.stableOrigin : undefined,
      ),
    );
    if (this.stableOrigin?.generation !== previousOrigin) {
      // Do not combine new-basis VP with old-basis model or joint history.
      this.ecsSource.resetVelocityHistory();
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
  ): K.Result<K.FrameSubmitReceipt | K.PendingFrameSubmission, K.KernelError>;
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
  ): K.Result<K.FrameSubmitReceipt, K.KernelError>;
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
    allowQueue = false,
  ): K.Result<K.FrameSubmitReceipt | K.PendingFrameSubmission, K.KernelError> {
    // Validate before advancing camera history, uploading or admitting GPU work.
    const selection = this.envSync.selectSkylight(world);
    (this.renderer as { beginObserverFrame?(): void }).beginObserverFrame?.();
    try {
      const defaultAntialias = this.resolveWorldDefaultAntialias(options.defaultAntialias);
      const view = this.prepareWorldView(world, options, selection, defaultAntialias);
      const lights = this.applyQualityShadowBudgets(
        K.resolveDirectionalShadowTargets(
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
      const envBinding = this.srp.syncPhysicalSkyIbl(
        this.envSync.sync(world, this.assets, this.envAdapter, selection),
        this.autoSyncEcsFeatures,
        this.autowireSync.getAtmosphereIblSignature(),
        this.useAtmosphereSh,
      );
      this.lastSkylightDiagnostics = envBinding.skylightDiagnostics;
      if (this.autoSyncEcsFeatures) {
        this.water.syncFeatures(world, this.frameNumber, options, view.camera.position);
        this.cloud.syncCloudFrame(
          world,
          lights,
          resolveCloudSkyRadiance(envBinding, view.skylight),
          this.qualityBudgets,
        );
        this.srp.atmosphere?.refreshIblIfCloudChanged?.(view.camera.position);
      }
      if (this.adapted.map.size && this.gpuVertexSync.hasComponents(world)) {
        this.gpuVertexSync.sync(world, this.ecsSource, (f, rn) =>
          this.adapted.map.get(f)?.getResourceBufferId?.(rn),
        );
      }
      this.ensureMorphOnDemand(world);
      const visActive = this.viewportOutput.isActive();
      const vpPlan = K.resolveHostViewportAndClusterPlan(
        {
          ...options,
          forwardInlineSsrEnabled: options.forwardInlineSsr?.enabled,
          requiresGBuffer: this.srp.requiresGBuffer,
          hasDisplayCameraViews: Boolean(options.displayCameraViews?.length),
        },
        this.viewportOutput.getMode(),
        visActive,
      );
      this.activeClusterLodEnabled = vpPlan.clusterLodEnabled;
      const queueFrame = allowQueue && this.srp.frameBatchDepth === 0 && !isComp;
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
        virtualShadowMapEnabled: K.isVirtualShadowMapOptionEnabled(options.virtualShadowMap),
        forceCpuMorph: options.geometryLane === 'direct',
        preViewTranslation: view.camera.preViewTranslation,
        stableViewOrigin: this.stableOrigin?.generation !== undefined,
      });
      if (!sr.ok) return sr;
      this.syncTerrainForFrame(world);
      this.lastCameraPosition = view.camera.position;
      this.displayCameraViews.configure(undefined);
      this.ecsSource.prepareTextureBakes();
      this.terrainSync?.prepareFrame();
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
      this.cloud.bindMediumFallback(options.width, options.height);
      const deferredLightFunctions =
        options.renderPath === 'deferred' && view.lightFunctionCandidates !== undefined;
      const mrtGBuffer = vpPlan.mrtGBuffer || deferredLightFunctions;
      const { gbufNorm } = vpPlan;
      const ecsDrs = this.readEcsDynamicResolutionScale(
        world,
        options.cameraEntity,
        options.compositeOnly,
      );
      const { tsrActive, renderScale, outPolicy } = this.resolveFrameScaleAndOutputPolicy(
        options,
        visActive,
        ecsDrs,
      );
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
        {
          MeshFilter,
          MeshRenderer,
          Transform,
          GlobalTransform,
          createIsHidden: (w) => {
            const vis = resolveVisibility(w as World);
            return (e) => vis.effective(e as EntityHandle) === 'hidden';
          },
        },
        view.camera,
        options.deltaSeconds,
      );
      let cam = K.buildViewportOrLitCameraInput({
        viewCam,
        visActive,
        clusterOrVisMode: vpPlan.clusterOrVisMode,
        hasTrans: this.ecsSource.hasTransmissiveMaterials,
        hasRoughTrans: this.roughRefractionEnabled && this.ecsSource.hasRoughTransmissiveMaterials,
        hasLodTransition: this.ecsSource.lastLodStats.hasActiveTransition,
        unlitOnly: this.ecsSource.hasUnlitOnlyMaterials,
        outputColorSpace: options.outputColorSpace,
        outPolicy,
        surfaceMipBias: options.surfaceMipBias,
      });
      cam = this.srp.applyTemporalAndDof({
        cam,
        viewCam,
        width: options.width,
        height: options.height,
        renderScale,
        fixedSceneScale: options.fixedSceneScale,
        tsrActive,
        visActive,
        isComp,
        temporalJitterFrame: this.temporalJitterFrame,
        cameraEntity: options.cameraEntity,
        worldAssets: (world as { readonly assets?: unknown }).assets,
        motionBlurActive: this.motionBlurSync.isActive(),
        hasCameraPostEffects: this.cameraPostEffectsSync.hasActiveEffects(),
      });
      this.syncFrameLightShafts(world, cam, lights, view.fog, isDirect, isComp, visActive);
      const { width: scaledW, height: scaledH } = K.resolveRenderScaledExtent(
        options.width,
        options.height,
        renderScale,
        options.fixedSceneScale,
      );
      this.cloud.syncMediumFrame(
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
      this.terrainSync?.prepareFrame();
      const { dispRes, wantsVisibleSurface, preparedVs } = this.preparePostSceneFrameState(
        world,
        view,
        preparedLights,
        cam,
        options,
        renderScale,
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
      const occRb = this.srp.takeOcclusionReadback();
      const extraReadbacks = this.gatherFrameReadbacks(options.extraReadbacks, occRb);
      this.syncRtCullConfigForFrame(cam.position, cam.view);
      const submitEpochs = this.srp.temporalSubmits.beginSubmission(this.srp.historyPool);
      const receipt = this.renderer.renderCompositeFrame(
        K.buildCompositeFrameInputFromHost({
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
          occlusionCandidates: this.srp.occlusionCull !== undefined,
          occlusionIndirect: this.srp.occlusionCull?.compactedThisFrame,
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
          volumetricFogMaxDist: this.srp.volumetricFog?.getActiveMaxDistance?.(),
          oitActive: this.oitState.oitActive,
          visibleSurface: preparedVs?.kernelData,
          wantsVisibleSurface,
          stencilRef: this.ecsSource.activeStencilRef,
          extraCompositeFields: this.srp.mergeHwrtDirectionalShadow(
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
        return K.ok(
          K.pendingFrameSubmission((wait) => {
            const frame = submission.finish(wait);
            return (
              frame && this.finishWorldSubmission(frame, occRb?.ticketId, preparedVs, submitEpochs)
            );
          }),
        );
      }
      return this.finishWorldSubmission(
        K.ok(submission),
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
    occRb: ReturnType<typeof this.srp.takeOcclusionReadback>,
  ) {
    const wRbs = this.water.readbacks();
    return !occRb && !wRbs.length
      ? extraReadbacks
      : [...(extraReadbacks ?? []), ...wRbs, ...(occRb ? [occRb] : [])];
  }

  private finishWorldSubmission(
    receipt: K.Result<K.FrameSubmitReceipt, K.KernelError>,
    occlusionTicket: number | undefined,
    preparedVs: K.PreparedKernelVisibleSurfaceFrame | undefined,
    submitEpochs: readonly number[],
  ): K.Result<K.FrameSubmitReceipt, K.KernelError> {
    this.srp.settleOcclusion(occlusionTicket, receipt.ok);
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
      this.srp.recordSubmittedFrame(
        receipt.value.status,
        K.collectExecutedPasses(
          this.renderer.getExecutedPassNames(),
          this.reflectionSync.getStatus().planarCapturedFacesThisFrame,
        ),
        (st) => this.notifySubmitted(st),
        submitEpochs,
      );
    } else {
      this.ecsSource.notifyFrameReceipt('failed');
      this.srp.temporalSubmits.discardImmediate(this.srp.historyPool, submitEpochs);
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
    const [tk, dq] = [
      cameraEntity ?? getActiveCamera(world)?.entity,
      world.query({ read: [Camera, DynamicResolution] }),
    ];
    if (!dq.ok) return undefined;
    let ecsDrs: number | undefined;
    dq.value.forEach((r) => {
      if (ecsDrs === undefined && (tk === undefined || Number(r.entity) === Number(tk))) {
        const d = r.get(DynamicResolution);
        if (Number.isFinite(d.minScale) && Number.isFinite(d.maxScale)) {
          const cl = Math.max(0.5, Math.min(1, d.maxScale));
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
    if (this.srp.batchFeaturesPrepared) {
      const run = !this.srp.batchScopeConsumed;
      const vid =
        isComp || options.cameraEntity === undefined
          ? undefined
          : `camera:${Number(options.cameraEntity)}`;
      for (const ad of this.adapted.map.values()) ad.selectExecution?.(run, vid);
      this.srp.batchScopeConsumed = true;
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
        K.buildSelectedViewFromCamera(camera),
      );
    }
  }
  private ensureMorphOnDemand(world: World): void {
    if (this.srp.morphGeometry) return;
    const mq = world.query({ with: [MorphWeights] });
    let hasMorph = false;
    if (mq.ok) {
      mq.value.forEach(() => {
        hasMorph = true;
      });
    }
    if (hasMorph) {
      const mr = this.srp.enableMorphGeometry();
      if (mr.ok) this.ecsSource.morphSync.setMorphFeature(mr.value);
    }
  }
  getSkylightDiagnostics(): K.EcsSkylightDiagnostics | undefined {
    return this.lastSkylightDiagnostics;
  }
  private syncFrameReflections(
    world: World,
    view: ReturnType<typeof extractWorldViewToKernel>,
    lights: readonly K.KernelStandardLightInput[],
    envBinding: K.EcsEnvFrameBinding,
    options: KernelRenderWorldOptions,
    shadowCastersRevision?: number,
  ): void {
    const adapter = this.buildReflectionAdapter();
    const activeCam = options.cameraEntity === undefined ? getActiveCamera(world) : undefined;
    const ctx: K.KernelReflectionSyncContext = {
      width: options.width,
      height: options.height,
      camera: view.camera,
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
      comps: {
        Camera,
        PlanarReflection,
        CubeCamera,
        ReflectionProbe,
        Transform,
        GlobalTransform,
        ClippingPlanes,
      },
    };
    if (this.srp.frameBatchDepth > 0 && this.batchReflectionSynced) {
      if (options.cameraEntity !== undefined)
        this.reflectionSync.syncPlanarOnly(world, this.assets, adapter, ctx, true);
    } else {
      this.reflectionSync.sync(world, this.assets, adapter, ctx, false);
      if (this.srp.frameBatchDepth > 0) this.batchReflectionSynced = true;
    }
  }
  private hasTerrainEntities(world: World): boolean {
    const tc = (world.components.resolve(Terrain.name) as typeof Terrain | undefined) ?? Terrain;
    const q = world.query({ with: [tc] });
    if (!q.ok) return false;
    let found = false;
    q.value.forEach(() => {
      found = true;
    });
    return found;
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

  private syncTerrainForFrame(world: World): void {
    const raw = this.ecsSource.rawSource;
    if (!raw) return;
    if (!this.terrainSync && !this.hasTerrainEntities(world)) return;
    this.terrainSync ??= new EcsTerrainSync(
      raw,
      {
        assets: this.assets,
        supportsCompute: this.renderer.supportsCompute,
        registerExternalTexture: (k, tid) => this.renderer.registerExternalTexture(k, tid),
        unregisterExternalTexture: (k) => this.renderer.unregisterExternalTexture(k),
        installKernelFeature: (f) => this.renderer.registerFeature(f),
        uninstallKernelFeature: (n) => this.renderer.unregisterFeature(n),
      },
      this.renderer.supportsScene4Bgl,
    );
    const upserts: K.KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    this.terrainSync.sync(world as never, upserts, removed);
    if (upserts.length > 0 || removed.length > 0) {
      raw.syncIncremental({
        ...(upserts.length > 0 ? { upserts } : {}),
        ...(removed.length > 0 ? { removedEntityIds: removed } : {}),
      });
    }
  }
  private notifySubmitted(st: K.FrameSubmitReceipt['status']): void {
    this.lightModifiers?.submitted();
    this.ecsSource.notifyFrameReceipt(st);
    if (st === 'ready') this.terrainSync?.notifyFrameSubmitted();
    this.adapted.notifySubmitted();
  }
  override abortFrameBatch = () => {
    this.srp.abortFrameBatch();
    this.ecsSource.notifyFrameReceipt('failed');
  };
  endFrameBatch = () => {
    const result = this.srp.endFrameBatch((st) => this.notifySubmitted(st));
    if (!result.ok) this.ecsSource.notifyFrameReceipt('failed');
    return result;
  };
  registerSubmittedTerrainReceipt(
    world: World,
    receipt: FrameReceipt,
    isCurrent: (r: FrameReceipt) => boolean,
  ): void {
    const sections = collectSubmittedTerrainSectionsWithLod(world, this.lastCameraPosition);
    if (!sections.length) return;
    this.terrainReceiptOwner ??= createTerrainReceiptOwner(isCurrent);
    this.terrainReceiptOwner.register(receipt, [{ view: 'main', sections }]);
  }
  dispose(): void {
    this.geometryReceiptStore.clear();
    this.displayCameraViews.dispose();
    this.adapted.dispose(this.renderer);
    this.srp.dispose();
    this.clearPublishedVideoFrames();
    this.terrainReceiptOwner?.clear();
    this.terrainReceiptOwner = undefined;
    this.gpuVertexSync.clear(this.ecsSource);
    this.terrainSync?.clear();
    this.terrainSync = undefined;
    this.water.clear();
    this.cloud.dispose();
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
    this.envSync.dispose(this.assets);
    this.renderer.unregisterFeature('kernel.viewport-output');
    this.viewportOutput.dispose();
    this.ecsSource.dispose();
    if (this.ownsRenderer) this.renderer.dispose();
  }
}
export const createKernelRenderHost = (
  kernel: K.RenderKernelExecutionTarget,
  options?: KernelRenderHostOptions,
) => KernelRenderHost.create(kernel, options);

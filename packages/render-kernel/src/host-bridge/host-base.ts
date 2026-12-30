import type {
  AtmosphereSkyRuntimeParams,
  DynamicGiRuntimeParams,
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  type AutoExposureKernelFeatureOptions,
  type CapsuleShadowInspection,
  createRenderUiCompositor,
  type DebugDrawBatchSource,
  type DebugDrawKernelFeatureOptions,
  type DepthPyramidKernelFeatureOptions,
  type DynamicGiKernelFeatureOptions,
  type FroxelVolumetricFogFeatureOptions,
  type GtaoKernelFeatureHandle,
  type GtaoKernelFeatureOptions,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelResourceKey,
  type KernelRtCullConfig,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  type OcclusionCullKernelFeatureOptions,
  type RenderKernelExecutionTarget,
  type SsrKernelFeatureOptions,
  type SubsurfaceScatterKernelFeatureOptions,
  type TaaKernelFeatureOptions,
  type TemporalHistoryPool,
  type TemporalUpscalerKernelFeatureOptions,
  type TextureFormatCode,
  type TextureId,
} from '../core-index.js';
import {
  applyDynamicGiScalabilityToOptions,
  DEFAULT_STANDARD_PROFILE,
  dynamicGiOptionsFromStandardGi,
  type GiDiagnostics,
  type RenderQualityBudgets,
  type StandardGiProfile,
  type StandardLightShaftsProfile,
  type ViewportOutputInspection,
  type ViewportOutputMode,
} from './contracts/index.js';
import type { ViewportHitCapture } from './contracts/viewport-hit-proxy.js';
import {
  createEditorAssistanceOverlayFeature,
  type EditorAssistanceOverlayFeatureOptions,
} from './editor-assistance-overlay.js';
import { KernelRenderFeatureSuite } from './feature-suite.js';
import { KernelMotionBlurSync } from './motion-blur-sync.js';
import {
  type KernelReflectionHostAdapter,
  KernelReflectionSync,
  type ResolvedKernelRenderTarget,
} from './reflection-sync.js';
import {
  collectExecutedPasses,
  cullFinitePunctualLightsByFrustum,
  resolveKernelHwrtCapability,
} from './scene-helpers.js';
import type { UiCompositorHandle } from './ui-raster.js';
import {
  KernelDisplayCameraViews,
  KernelViewportOutputController,
  kernelTextureFormatCode,
} from './viewport-output.js';
import { KernelVisibleSurfaceTracker } from './visible-surface.js';

export class KernelRenderHostBase<TWorld = unknown> {
  protected readonly featureSuite: KernelRenderFeatureSuite;
  protected readonly displayCameraViews: KernelDisplayCameraViews;
  protected readonly viewportOutput: KernelViewportOutputController;
  protected readonly emptyVisibleSurface = new Uint32Array(0);
  protected roughRefractionEnabled = true;
  protected sceneVelocityGpuDriven = false;
  protected deviceMemory: (() => number | undefined) | undefined;
  protected workDone: (() => Promise<void> | undefined) | undefined;
  protected qualityBudgets: RenderQualityBudgets | undefined;
  protected authoredGiProfile: StandardGiProfile | undefined;
  protected savedRtCullConfig: KernelRtCullConfig | undefined;
  protected defaultAntialias: number | undefined;
  protected qualityShadowDirty = false;
  protected readonly reflectionSync = new KernelReflectionSync();
  protected renderTargetResolver:
    | ((w: TWorld, ref: number) => ResolvedKernelRenderTarget | undefined)
    | undefined;
  protected batchReflectionSynced = false;
  protected readonly frustumPlanesScratch = new Float64Array(24);
  protected readonly indexedLightIds = new Set<number>();
  protected atmoOverrideSaved: AtmosphereSkyRuntimeParams | undefined;
  protected atmoOverrideAerial: KernelStandardFrameInput['atmosphereAerial'] | undefined;
  protected atmoOverrideActive = false;
  protected readonly visibleSurfaceTracker = new KernelVisibleSurfaceTracker();
  protected readonly motionBlurSync = new KernelMotionBlurSync();
  protected lastVisibleSurfaceRecords: Uint32Array = new Uint32Array(0);
  protected wasVisibleSurfaceActive = false;

  protected constructor(
    readonly renderer: KernelStandardSceneRenderer,
    protected readonly kernel: RenderKernelExecutionTarget,
    protected readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    protected readonly hdrFormat: GPUTextureFormat,
    protected readonly outputFormat: GPUTextureFormat,
    dynamicGiIdentity: string,
  ) {
    this.featureSuite = new KernelRenderFeatureSuite(
      renderer,
      kernel,
      assets,
      hdrFormat,
      outputFormat,
      dynamicGiIdentity,
    );
    this.displayCameraViews = new KernelDisplayCameraViews(renderer);
    this.viewportOutput = new KernelViewportOutputController(hdrFormat);
  }

  get temporalUpscalerHandle() {
    return this.featureSuite.temporalUpscaler;
  }

  createOwnedTexture = (
    desc: Omit<Parameters<KernelOwnedAssetApi['createTexture']>[0], 'format'> & {
      readonly format: TextureFormatCode | GPUTextureFormat;
    },
  ) => this.assets.createTexture({ ...desc, format: kernelTextureFormatCode(desc.format) });
  destroyOwnedTexture = (id: TextureId): boolean => this.assets.destroyTexture(id).ok;
  registerExternalTexture = (k: KernelResourceKey, id: TextureId) =>
    this.renderer.registerExternalTexture(k, id);
  unregisterExternalTexture = (k: KernelResourceKey): boolean =>
    this.renderer.unregisterExternalTexture(k);
  setSkinJoints = (off: number, m: Float32Array) => this.renderer.setSkinJoints(off, m);
  setUiOverlayRgba = (w: number, h: number, b: Uint8Array) =>
    this.renderer.setUiOverlayRgba(w, h, b);
  clearUiOverlay = () => this.renderer.clearUiOverlay();
  setDebugLines = (v: Float32Array | null) => this.renderer.setDebugLines(v);
  clearDebugLines = () => this.renderer.clearDebugLines();
  installKernelFeature = (f: KernelRenderFeature<KernelStandardPipelineFrame>) => {
    const r = this.renderer.registerFeature(f);
    if (r.ok) this.featureSuite.temporalSubmits.trackFeature(f);
    return r;
  };
  bindOverlayLineSource = (
    src: DebugDrawBatchSource | null,
    opts?: Omit<DebugDrawKernelFeatureOptions, 'source'>,
  ) => this.featureSuite.bindOverlayLineSource(src, opts);
  setAtmosphereAerialQuality(q: 'rgb' | 'fast' | undefined): void {
    if (q !== undefined) this.featureSuite.atmosphere?.setParams?.({ aerialPerspectiveQuality: q });
  }
  getAtmosphereAerialQuality(): 'rgb' | 'fast' {
    return 'rgb';
  }
  enableSsr = (o?: SsrKernelFeatureOptions) => this.featureSuite.enableSsr(o);
  enableSubsurfaceScatter = (o?: SubsurfaceScatterKernelFeatureOptions) =>
    this.featureSuite.enableSubsurfaceScatter(o);
  enableDepthPyramid = (o?: DepthPyramidKernelFeatureOptions) =>
    this.featureSuite.enableDepthPyramid(o);
  enableOcclusionCull = (o?: OcclusionCullKernelFeatureOptions) =>
    this.featureSuite.enableOcclusionCull(o);
  disableOcclusionCull = () => this.featureSuite.disableOcclusionCull();
  deviceMemoryBytes = () => this.deviceMemory?.();
  submittedWorkDone = () => this.workDone?.();
  occlusionStatistics = () => this.featureSuite.occlusionStatistics();
  enableEditorAssistance = (o?: EditorAssistanceOverlayFeatureOptions) => {
    const cr = createEditorAssistanceOverlayFeature(this.assets, {
      outputFormat: this.outputFormat,
      supportsMsaaDepth: this.renderer.supportsScene4Bgl,
      ...o,
    });
    if (cr.ok) {
      this.renderer.registerFeature(cr.value.feature);
      this.featureSuite.ownedFeatureDisposers.set(cr.value.featureName, () => cr.value.dispose());
    }
    return cr;
  };
  enableSmaa = (o?: import('../pipeline/features/smaa-feature.js').SmaaKernelFeatureOptions) =>
    this.featureSuite.enableSmaa(o);
  enableTaa = (o?: TaaKernelFeatureOptions) => this.featureSuite.enableTaa(o);
  enableGtao = (o?: GtaoKernelFeatureOptions) => this.featureSuite.enableGtao(o);
  setGtaoParams = (p: Parameters<GtaoKernelFeatureHandle['setParams']>[0]) =>
    void this.featureSuite.gtao?.setParams(p);
  invalidateGtaoGraph = () => {
    if (this.featureSuite.gtao) this.renderer.invalidateFeatureGraph();
  };
  enableDynamicGi = (o?: Omit<DynamicGiKernelFeatureOptions, 'historyPool'>) =>
    this.featureSuite.enableDynamicGi(
      applyDynamicGiScalabilityToOptions(o, this.qualityBudgets?.dynamicGi),
    );
  setLightShaftsProfile = (input?: Partial<StandardLightShaftsProfile>): void =>
    this.featureSuite.setLightShaftsProfile(input);
  inspectDepthOfField = () => this.featureSuite.inspectDepthOfField();
  inspectCapsuleShadow = (): CapsuleShadowInspection | undefined =>
    this.featureSuite.inspectCapsuleShadow();
  enableAutoExposure = (o?: AutoExposureKernelFeatureOptions) =>
    this.featureSuite.enableAutoExposure(o);
  enableTemporalUpscaler = (
    o?: Omit<TemporalUpscalerKernelFeatureOptions, 'historyPool'> & {
      readonly historyPool?: TemporalHistoryPool;
    },
  ) => this.featureSuite.enableTemporalUpscaler(o);
  enableVolumetricFog = (o?: FroxelVolumetricFogFeatureOptions) =>
    this.featureSuite.enableVolumetricFog(o);
  inspectVolumetricFog = (slots?: number) =>
    this.featureSuite.volumetricFog?.inspect(this.inspectGraph(), slots);
  setFeatureEnabled = (name: string, enabled: boolean): boolean =>
    this.featureSuite.setFeatureEnabled(name, enabled);
  getRhiDevice = (): GPUDevice | undefined => undefined;
  createSparseUiCompositor = (
    o: Parameters<typeof createRenderUiCompositor>[0],
  ): Promise<UiCompositorHandle> => createRenderUiCompositor(o);
  beginViewportHitCapture = (c: ViewportHitCapture) => c.reject('geometry-coverage');
  endViewportHitCapture = () => {};
  setRoughRefractionEnabled = (e: boolean) => {
    this.roughRefractionEnabled = e;
  };
  setSceneVelocityGpuDriven = (e: boolean) => {
    this.sceneVelocityGpuDriven = e;
  };
  getSceneVelocityTextureId = (): TextureId | undefined =>
    this.featureSuite.sceneVelocity?.getVelocityTextureId();
  readbackTicket = (tid: number) => this.renderer.readbackTicket(tid);
  abortInFlightReadbacks = () => this.renderer.abortInFlightReadbacks();
  get extendedLightingResourceCount(): number {
    return 2;
  }
  inspectGraph = () => this.renderer.inspectGraph();
  getInstalledRenderPluginSlots = () => this.renderer.slots.listSlots();
  getVisibilityBufferDiagnostics = () => this.renderer.getVisibilityBufferDiagnostics();
  getClusterLodDiagnostics = () => this.renderer.getClusterLodDiagnostics();
  readClusterLodGpuCounters = () => this.renderer.readClusterLodGpuCounters();
  getVisibilityBufferInspectionBuffers = () => this.renderer.getVisibilityBufferInspectionBuffers();
  getGraphTarget = (_n: string) => undefined;
  setPostRenderSurfaceHook = (_h: unknown, _t?: number) => {};
  stats = () => this.renderer.stats();
  getLastForwardScreenShadowState = () => this.renderer.getLastForwardScreenShadowState();
  getLastVisibleSurfaceRecords = (): Uint32Array => this.lastVisibleSurfaceRecords;
  resetVisibleSurfaceHistory = (): void => {
    this.visibleSurfaceTracker.resetHistory();
    this.renderer.resetVisibleSurfaceHzb();
    this.wasVisibleSurfaceActive = false;
  };
  discardReadbackTicket = (tid: number) => this.renderer.discardReadbackTicket(tid);
  getLastClusterLightingStats = () => this.renderer.getLastClusterLightingStats();
  getLastClusterFallbackUpload = () => this.renderer.getLastClusterFallbackUpload();

  setQualityBudgets(budgets: RenderQualityBudgets | undefined): void {
    const prev = this.qualityBudgets;
    if (
      prev?.shadowMapSize !== budgets?.shadowMapSize ||
      prev?.defaultDirectionalShadowFilter !== budgets?.defaultDirectionalShadowFilter ||
      prev?.shadowCascades !== budgets?.shadowCascades
    ) {
      this.qualityShadowDirty = true;
    }
    this.qualityBudgets = budgets;
    if (budgets !== undefined && budgets.shadowMapSize > 0) {
      this.renderer.setDefaultShadowMapSize?.(Math.min(budgets.shadowMapSize, 2048));
    }
    this.syncDynamicGiQualityBudgets(budgets?.dynamicGi, prev?.dynamicGi);
  }
  private buildAuthoredDynamicGiOverridesForBudget(
    dynamicGiBudget: NonNullable<RenderQualityBudgets['dynamicGi']>,
  ): DynamicGiRuntimeParams | undefined {
    const gi = this.authoredGiProfile;
    if (gi === undefined) return undefined;
    if (gi.mode === 'off' || dynamicGiBudget.gather === 'off') {
      return { mode: 'off', giEnabled: false, reflectionsEnabled: false };
    }
    const raw = gi as Record<string, unknown>;
    const mapped = dynamicGiOptionsFromStandardGi(gi);
    if (mapped === undefined) return undefined;
    const overrides: Record<string, unknown> = { ...mapped };
    // Strip synthetic defaults injected by dynamicGiOptionsFromStandardGi so tier budgets still
    // govern unspecified gather/reflection fields while explicit authored overrides survive.
    delete overrides.giEnabled;
    if (gi.gather === undefined) delete overrides.mode;
    if (raw.reflections === undefined && raw.reflectionsEnabled === undefined) {
      delete overrides.reflectionsEnabled;
    }
    return overrides as DynamicGiRuntimeParams;
  }
  private syncDynamicGiQualityBudgets(
    dynamicGiBudget: RenderQualityBudgets['dynamicGi'],
    prevDynamicGiBudget: RenderQualityBudgets['dynamicGi'],
  ): void {
    const dynamicGi = this.featureSuite.dynamicGi;
    if (dynamicGi === undefined || dynamicGiBudget === undefined) return;
    const prevActive = this.featureSuite.dynamicGiActive;
    const authoredOverrides = this.buildAuthoredDynamicGiOverridesForBudget(dynamicGiBudget);
    const updated = applyDynamicGiScalabilityToOptions<DynamicGiRuntimeParams>(
      authoredOverrides,
      dynamicGiBudget,
    );
    if (updated !== undefined) {
      dynamicGi.setParams(updated);
    }
    const nextActive = this.featureSuite.syncDynamicGiState(
      updated !== undefined
        ? updated.mode !== 'off' && updated.giEnabled !== false
        : dynamicGiBudget.gather !== 'off',
    );
    const rtKernel = this.kernel as {
      getRtCullConfig?: () => KernelRtCullConfig | undefined;
      setRtCullConfig?: (cfg: KernelRtCullConfig | undefined) => void;
    };
    const existingRtCull = rtKernel.getRtCullConfig?.();
    if (existingRtCull !== undefined) {
      this.savedRtCullConfig = existingRtCull;
    }
    const baseRtCull = existingRtCull ?? this.savedRtCullConfig;
    if (baseRtCull !== undefined && typeof rtKernel.setRtCullConfig === 'function') {
      if (!nextActive) {
        rtKernel.setRtCullConfig(undefined);
      } else {
        const rtSnap = dynamicGi.getRtCullParams();
        const nextRtCull: KernelRtCullConfig = {
          ...baseRtCull,
          rtSkinningEnabled: rtSnap.rtSkinningEnabled,
          maxDynamicBlasUpdatesPerFrame: rtSnap.maxDynamicBlasUpdatesPerFrame,
          cardTexelDensityScale: rtSnap.cardTexelDensityScale,
          cardMinResolution: rtSnap.cardMinResolution,
          cardMaxResolution: rtSnap.cardMaxResolution,
          cardClipSphereRadius: rtSnap.cardClipSphereRadius,
          tlasBuildMode: rtSnap.tlasBuildMode,
          skeletalMeshCards: rtSnap.skeletalMeshCards,
        };
        this.savedRtCullConfig = nextRtCull;
        rtKernel.setRtCullConfig(nextRtCull);
      }
    }
    if (
      prevActive !== nextActive ||
      prevDynamicGiBudget?.gather !== dynamicGiBudget.gather ||
      prevDynamicGiBudget?.reflectionsEnabled !== dynamicGiBudget.reflectionsEnabled ||
      prevDynamicGiBudget?.reflectionsDownsampleFactor !==
        dynamicGiBudget.reflectionsDownsampleFactor
    ) {
      this.renderer.invalidateFeatureGraph();
    }
  }
  getQualityBudgets(): RenderQualityBudgets | undefined {
    return this.qualityBudgets;
  }
  setDefaultAntialias(antialias: number | undefined): void {
    this.defaultAntialias = antialias;
  }
  getDefaultAntialias(): number | undefined {
    return this.defaultAntialias;
  }
  private applyQualityShadowBudgetToLight(
    l: KernelStandardLightInput,
    b: RenderQualityBudgets,
    defaultMap: number | undefined,
    maxMap: number | undefined,
  ): KernelStandardLightInput {
    if (b.shadowMapSize === 0) {
      if (l.castShadow !== true && (l.contactShadowLength ?? 0) <= 0) return l;
      return {
        ...l,
        castShadow: false,
        ...(l.kind === 'directional' ? { cascadeCount: 0, contactShadowLength: 0 } : {}),
      };
    }
    if (l.castShadow !== true) return l;
    const nm =
      maxMap !== undefined && l.kind !== 'point'
        ? l.shadowMapSize === undefined
          ? defaultMap
          : Math.min(l.shadowMapSize, maxMap)
        : l.shadowMapSize;
    const nc =
      l.kind === 'directional' ? Math.min(l.cascadeCount ?? 1, b.shadowCascades) : l.cascadeCount;
    const disableCsm = l.kind === 'directional' && nc === 0;
    if (!disableCsm && nm === l.shadowMapSize && nc === l.cascadeCount) return l;
    return {
      ...l,
      ...(disableCsm ? { castShadow: false } : {}),
      ...(nm === undefined ? {} : { shadowMapSize: nm }),
      ...(nc === undefined ? {} : { cascadeCount: nc }),
    };
  }

  protected applyQualityShadowBudgets(
    lights: readonly KernelStandardLightInput[],
  ): readonly KernelStandardLightInput[] {
    const b = this.qualityBudgets;
    if (!b || !lights.length) return lights;
    const defaultMap = b.shadowMapSize > 0 ? b.shadowMapSize : undefined;
    const maxMap =
      defaultMap !== undefined
        ? defaultMap >= 2048
          ? Math.max(defaultMap, 4096)
          : defaultMap
        : undefined;
    let mut: KernelStandardLightInput[] | undefined;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (!l) continue;
      const next = this.applyQualityShadowBudgetToLight(l, b, defaultMap, maxMap);
      if (next !== l) {
        mut ??= lights.slice();
        mut[i] = next;
      }
    }
    return mut ?? lights;
  }

  setRenderTargetResolver = (
    r: ((w: TWorld, ref: number) => ResolvedKernelRenderTarget | undefined) | undefined,
  ) => {
    this.renderTargetResolver = r;
  };
  getReflectionStatus = () => this.reflectionSync.getStatus();
  getGiDiagnostics = (): GiDiagnostics =>
    this.featureSuite.getGiDiagnostics() as unknown as GiDiagnostics;
  setGiConfig(gi: StandardGiProfile | undefined) {
    this.authoredGiProfile = gi;
    const p = gi ?? DEFAULT_STANDARD_PROFILE.gi ?? { mode: 'off' };
    const hw = resolveKernelHwrtCapability(this.kernel);
    return this.featureSuite.setGiProfile(
      p.mode,
      p.mode === 'off' ? undefined : p.gather,
      hw.supported,
      hw.supported ? undefined : hw.reason,
      dynamicGiOptionsFromStandardGi(p),
    );
  }
  getViewportOutputInspection(): ViewportOutputInspection {
    return this.viewportOutput.getInspection();
  }
  setViewportOutputMode(mode: ViewportOutputMode): ViewportOutputInspection {
    return this.viewportOutput.setMode(
      mode,
      this.assets,
      this,
      resolveKernelHwrtCapability(this.kernel).supported,
      this.renderer.slots.get('dynamic-gi')?.surfaceCacheDebugWgsl,
      this.renderer.slots.get('cluster-lod')?.buildClusterVisibilityViewportWgsl,
    );
  }
  protected shouldRecordSceneVelocity(
    isComp: boolean,
    visActive: boolean,
    cam: KernelStandardCameraInput,
  ): boolean {
    if (isComp) return false;
    if (visActive) return this.viewportOutput.getMode() === 'velocity';
    if (cam.motionBlur !== undefined) return true;
    if (cam.sampleCount === 4) return false;
    return (
      this.featureSuite.taaFeatureActive ||
      this.featureSuite.temporalUpscalerFeatureActive ||
      this.featureSuite.dynamicGiActive ||
      cam.jitterNdc !== undefined
    );
  }
  protected getAutowireAtmosphereAerial():
    | KernelStandardFrameInput['atmosphereAerial']
    | undefined {
    return undefined;
  }
  protected renderReflectionCapture = (
    cap: Parameters<KernelReflectionHostAdapter['renderCaptureView']>[0],
  ) => {
    const velName = this.featureSuite.sceneVelocityEnabled
      ? this.featureSuite.sceneVelocity?.feature.name
      : undefined;
    if (velName) this.renderer.setFeatureEnabled(velName, false);
    const aerial = this.atmoOverrideActive
      ? this.atmoOverrideAerial
      : this.getAutowireAtmosphereAerial();
    const lights =
      this.featureSuite.frameBatchDepth > 0
        ? cap.lights
        : cullFinitePunctualLightsByFrustum(
            cap.lights,
            cap.camera.viewProj,
            this.frustumPlanesScratch,
            this.indexedLightIds,
          );
    try {
      return this.renderer.renderCompositeFrame({
        width: cap.width,
        height: cap.height,
        camera: cap.camera,
        lights,
        ...(cap.skylight === undefined ? {} : { skylight: cap.skylight }),
        ...(cap.fog === undefined ? {} : { fog: cap.fog }),
        ...(cap.skybox === undefined ? {} : { skybox: cap.skybox }),
        ...(aerial ? { atmosphereAerial: aerial } : {}),
        ...cap.envBinding,
        ...(cap.outputTextureId === undefined ? {} : { outputTextureId: cap.outputTextureId }),
        ...(cap.outputTextureFormats === undefined
          ? {}
          : { outputTextureFormats: cap.outputTextureFormats }),
        ...(cap.outputColorLayer === undefined ? {} : { outputColorLayer: cap.outputColorLayer }),
        ...(cap.postMipGenTextureIds === undefined
          ? {}
          : { postMipGenTextureIds: cap.postMipGenTextureIds }),
        ...(cap.postPrefilterMipGens === undefined
          ? {}
          : { postPrefilterMipGens: cap.postPrefilterMipGens }),
        ...(cap.shadowCastersRevision === undefined
          ? {}
          : { shadowCastersRevision: cap.shadowCastersRevision }),
        ...(cap.readbackTicketId === undefined ? {} : { readbackTicketId: cap.readbackTicketId }),
        mrtGBuffer: false,
        deltaSeconds: cap.deltaSeconds,
        elapsedSeconds: cap.elapsedSeconds,
      } as never);
    } finally {
      if (velName) this.renderer.setFeatureEnabled(velName, true);
    }
  };
  protected buildReflectionAdapter(): KernelReflectionHostAdapter {
    return {
      hdrFormat: this.hdrFormat,
      kernel: this.kernel,
      getIblPmremWgsl: () => this.renderer.slots.get('ibl-pmrem')?.iblPrefilterPmremWgsl,
      outputFormat: this.outputFormat,
      inlinePlanarReflection: this.featureSuite.hasScenePlanarReflectionBinding(this.kernel),
      setScenePlanarReflection: (t, b) => {
        (
          this.renderer as { setPlanarReflectionBinding?: (tid: number, bid: number) => void }
        ).setPlanarReflectionBinding?.(t, b);
        const fn =
          (this.assets as { setScenePlanarReflection?: (tid: number, bid: number) => void })
            .setScenePlanarReflection ??
          (this.kernel as { setScenePlanarReflection?: (tid: number, bid: number) => void })
            .setScenePlanarReflection;
        fn?.(t, b);
      },
      resolveRenderTarget: (w, ref) => this.renderTargetResolver?.(w as TWorld, ref),
      enablePlanarReflection: (o) => this.featureSuite.enablePlanarReflection(o),
      setFeatureEnabled: (n, e) => this.setFeatureEnabled(n, e),
      snapshotAtmosphere: () =>
        this.featureSuite.atmosphere
          ? {
              params: this.featureSuite.atmosphere.getSnapshot?.(),
              aerial: this.getAutowireAtmosphereAerial(),
            }
          : undefined,
      pushAtmosphereOverride: (raw) => {
        const snap = raw as
          | {
              readonly params?: AtmosphereSkyRuntimeParams;
              readonly aerial?: KernelStandardFrameInput['atmosphereAerial'];
            }
          | undefined;
        if (!snap || !this.featureSuite.atmosphere) return;
        this.atmoOverrideSaved = this.featureSuite.atmosphere.getSnapshot?.();
        if (snap.params) this.featureSuite.atmosphere.setParams(snap.params);
        this.atmoOverrideAerial = snap.aerial;
        this.atmoOverrideActive = true;
      },
      popAtmosphereOverride: () => {
        if (!this.atmoOverrideActive) return;
        if (this.featureSuite.atmosphere && this.atmoOverrideSaved)
          this.featureSuite.atmosphere.setParams(this.atmoOverrideSaved);
        this.atmoOverrideSaved = undefined;
        this.atmoOverrideAerial = undefined;
        this.atmoOverrideActive = false;
      },
      renderCaptureView: this.renderReflectionCapture,
      readbackTicket: (tid) => this.readbackTicket(tid),
    };
  }
  beginFrameBatch = () => {
    this.batchReflectionSynced = false;
    this.featureSuite.beginFrameBatch();
  };
  abortFrameBatch = () => this.featureSuite.abortFrameBatch();
  getExecutedPassNames = (): readonly string[] =>
    this.featureSuite.frameBatchDepth === 0 && this.featureSuite.batchExecutedPassNames.length > 0
      ? this.featureSuite.batchExecutedPassNames
      : collectExecutedPasses(
          this.renderer.getExecutedPassNames(),
          this.reflectionSync.getStatus().planarCapturedFacesThisFrame,
        );
  getVirtualShadowMapDiagnostics = () => this.renderer.getVirtualShadowMapDiagnostics();
  readVirtualShadowMapTelemetry = () => this.renderer.readVirtualShadowMapTelemetry();
  readVirtualShadowMapOwnership = () => this.renderer.readVirtualShadowMapOwnership();
  readVirtualShadowMapAttribution = () => this.renderer.readVirtualShadowMapAttribution();
  invalidateVirtualShadowMap = (
    target: import('../core-index.js').VirtualShadowMapDirtyTarget = 'all',
  ) => this.renderer.invalidateVirtualShadowMap(target);
  protected resolveFrameScaleAndOutputPolicy(
    options: {
      readonly width: number;
      readonly height: number;
      readonly outputTextureId?: unknown;
      readonly renderScale?: number | undefined;
      readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
      readonly portableOutputContract?: boolean | undefined;
      readonly outputDither?: boolean | undefined;
      readonly premultipliedAlpha?: boolean | undefined;
    },
    visActive: boolean,
    ecsDrs: number | undefined,
  ) {
    const temporalUpscalerActive =
      !visActive &&
      Boolean(
        this.featureSuite.temporalUpscaler &&
          this.renderer
            .listFeatures()
            .find((f) => f.name === this.featureSuite.temporalUpscaler?.feature.name)?.enabled,
      );
    const qualityScale =
      !visActive && options.outputTextureId === undefined && this.qualityBudgets !== undefined
        ? this.qualityBudgets.resolutionScale
        : 1;
    const renderScale =
      options.renderScale !== undefined
        ? options.renderScale
        : Math.min(
            ecsDrs ??
              (temporalUpscalerActive && this.featureSuite.temporalUpscaler
                ? this.featureSuite.temporalUpscaler.getRenderScale()
                : 1),
            qualityScale,
          );
    const aeEntry =
      this.featureSuite.autoExposure !== undefined
        ? this.renderer
            .listFeatures()
            .find((f) => f.name === this.featureSuite.autoExposure?.feature.name)
        : undefined;
    if (
      aeEntry?.enabled === true &&
      this.featureSuite.autoExposure?.setViewport?.(options.width, options.height) === true
    ) {
      this.renderer.invalidateFeatureGraph();
    }
    const outContract =
      options.outputContract ??
      (options.portableOutputContract === true ? ('standard-output-v1' as const) : undefined);
    const outPolicy = {
      ...(outContract ? { outputContract: outContract } : {}),
      ...(options.outputDither !== undefined ? { outputDither: options.outputDither } : {}),
      ...(options.premultipliedAlpha !== undefined
        ? { premultipliedAlpha: options.premultipliedAlpha }
        : {}),
    };
    return { temporalUpscalerActive, renderScale, outPolicy };
  }
}

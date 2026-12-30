import {
  type AtmosphereSkyKernelFeatureHandle,
  type AtmosphereSkyKernelFeatureOptions,
  type AutoExposureKernelFeatureHandle,
  type AutoExposureKernelFeatureOptions,
  applyTemporalUpscalerJitterToCamera,
  type CapsuleShadowKernelFeatureHandle,
  type CapsuleShadowKernelFeatureOptions,
  createTemporalUpscalerCameraJitterScratch,
  type DebugDrawBatchSource,
  type DebugDrawKernelFeatureHandle,
  type DebugDrawKernelFeatureOptions,
  type DepthOfFieldKernelFeatureHandle,
  type DepthOfFieldKernelFeatureOptions,
  type DepthOfFieldKernelInspection,
  type DepthPyramidKernelFeatureHandle,
  type DepthPyramidKernelFeatureOptions,
  type DynamicGiKernelFeatureHandle,
  type DynamicGiKernelFeatureOptions,
  type FroxelVolumetricFogFeatureHandle,
  type FroxelVolumetricFogFeatureOptions,
  type GtaoKernelFeatureHandle,
  type GtaoKernelFeatureOptions,
  HostTemporalSubmissionTracker,
  type KernelStandardCameraInput,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  type LightShaftBloomKernelFeatureHandle,
  type LightShaftBloomKernelFeatureOptions,
  type LightShaftOcclusionKernelFeatureHandle,
  type LightShaftOcclusionKernelFeatureOptions,
  type MorphGeometryKernelFeatureHandle,
  type MorphGeometryKernelFeatureOptions,
  normalizeSceneScale,
  type OcclusionCullKernelFeatureHandle,
  type OcclusionCullKernelFeatureOptions,
  type OitCompositeKernelFeatureHandle,
  type OitCompositeKernelFeatureOptions,
  type PlanarReflectionKernelFeatureHandle,
  type PlanarReflectionKernelFeatureOptions,
  type ProjectedDecalDrawInput,
  type ProjectedDecalKernelFeatureHandle,
  type ProjectedDecalKernelFeatureOptions,
  resolveLightShaftBloomFormat,
  resolveLightShaftOcclusionFormat,
  resolveRenderScaledExtent,
  type SceneVelocityDrawItem,
  type SceneVelocityKernelFeatureHandle,
  type SsrKernelFeatureHandle,
  type SsrKernelFeatureOptions,
  type SubsurfaceScatterKernelFeatureHandle,
  type SubsurfaceScatterKernelFeatureOptions,
  type TaaKernelFeatureHandle,
  type TaaKernelFeatureOptions,
  type TemporalUpscalerKernelFeatureHandle,
  type TemporalUpscalerKernelFeatureOptions,
  temporalMaterialTextureMipBias,
} from '@forgeax/engine-shader/kernel-frame';
import type {
  KernelAssetApi,
  KernelOwnedAssetApi,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import type { RenderPluginSlotName } from '../graph/render-plugin-host.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { TextureId } from '../handles.js';
import type {
  SmaaKernelFeatureHandle,
  SmaaKernelFeatureOptions,
} from '../pipeline/features/smaa-feature.js';
import type { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import {
  type CapsuleShadowFallbackReason,
  type CapsuleShadowInspection,
  type LightShaftsInspection,
  resolveLightShaftsProfile,
  type StandardLightShaftsProfile,
} from './contracts/index.js';
import type { EcsEnvFrameBinding } from './env-sync.js';
import { KernelColorLutCache } from './external-texture-sync.js';
import { resolveKernelCapabilities } from './viewport-output.js';

export type KernelOcclusionStats = Partial<
  Record<
    | 'visibleObjects'
    | 'culledObjects'
    | 'culled'
    | 'candidates'
    | 'rejectedByFirstTest'
    | 'visible',
    number
  >
> & { readonly tested?: boolean; readonly [k: string]: unknown };

interface TemporalViewParams {
  readonly cam: KernelStandardCameraInput;
  readonly viewCam: KernelStandardCameraInput;
  readonly width: number;
  readonly height: number;
  readonly renderScale: number;
  readonly fixedSceneScale?: boolean | undefined;
  readonly temporalUpscalerActive: boolean;
  readonly visActive: boolean;
  readonly isComp: boolean;
  readonly temporalJitterFrame: number;
  readonly cameraEntity?: unknown;
  readonly worldAssets?: unknown;
  readonly motionBlurActive?: boolean;
  readonly hasCameraPostEffects?: boolean;
}

export class KernelRenderFeatureSuite {
  readonly ownedFeatureDisposers = new Map<string, () => void>();
  readonly temporalUpscalerJitterScratch = createTemporalUpscalerCameraJitterScratch();
  historyPool: TemporalHistoryPool | undefined;
  readonly temporalSubmits = new HostTemporalSubmissionTracker();
  private colorLutCache: KernelColorLutCache | undefined;
  debugDraw: DebugDrawKernelFeatureHandle | undefined;
  atmosphere: AtmosphereSkyKernelFeatureHandle | undefined;
  morphGeometry: MorphGeometryKernelFeatureHandle | undefined;
  gtao: GtaoKernelFeatureHandle | undefined;
  ssr: SsrKernelFeatureHandle | undefined;
  smaa: SmaaKernelFeatureHandle | undefined;
  taa: TaaKernelFeatureHandle | undefined;
  temporalUpscaler: TemporalUpscalerKernelFeatureHandle | undefined;
  autoExposure: AutoExposureKernelFeatureHandle | undefined;
  volumetricFog: FroxelVolumetricFogFeatureHandle | undefined;
  dof: DepthOfFieldKernelFeatureHandle | undefined;
  private shaftProfile: StandardLightShaftsProfile = resolveLightShaftsProfile();
  private shaftOcclusion: LightShaftOcclusionKernelFeatureHandle | undefined;
  private shaftBloom: LightShaftBloomKernelFeatureHandle | undefined;
  subsurface: SubsurfaceScatterKernelFeatureHandle | undefined;
  oit: OitCompositeKernelFeatureHandle | undefined;
  sceneVelocity: SceneVelocityKernelFeatureHandle | undefined;
  projectedDecal: ProjectedDecalKernelFeatureHandle | undefined;
  capsuleShadow: CapsuleShadowKernelFeatureHandle | undefined;
  capsuleShadowEnabled = false;
  lastCapsuleShadowState: KernelCapsuleShadowFrameState | undefined;
  lastCapsuleShadowInspection: CapsuleShadowInspection | undefined;
  depthPyramid: DepthPyramidKernelFeatureHandle | undefined;
  occlusionCull: OcclusionCullKernelFeatureHandle | undefined;
  occlusionPyramidName: string | undefined;
  dynamicGi: DynamicGiKernelFeatureHandle | undefined;
  lastOcclusionStatistics: KernelOcclusionStats | undefined;
  private dynamicGiActiveFlag = false;
  get dynamicGiActive(): boolean {
    if (!this.dynamicGiActiveFlag) return false;
    const live = this.dynamicGi?.getParams?.();
    if (live !== undefined && (live.mode === 'off' || live.giEnabled === false)) return false;
    return true;
  }
  set dynamicGiActive(value: boolean) {
    this.dynamicGiActiveFlag = value;
  }
  dynamicGiFrameObserved = false;
  projectedDecalEnabled = false;
  readonly gbufferFeatureNames = new Set<string>();
  get requiresGBuffer(): boolean {
    if (this.gbufferFeatureNames.size === 0) return false;
    for (const e of this.renderer.listFeatures()) {
      if (e.enabled && this.gbufferFeatureNames.has(e.name)) return true;
    }
    return false;
  }
  autoExposureHalfRes = false;
  taaFeatureActive = false;
  temporalUpscalerFeatureActive = false;
  inAutowireSync = false;
  dofEnabled = false;
  sceneVelocityEnabled = false;
  occStatsWanted = false;
  occStatsPending = false;
  occTicket = 0x7000_0000;
  readonly batchExecutedPassNames: string[] = [];
  pendingBatchNotifyStatus: 'submitted' | 'skipped' | string | undefined;
  batchScopeConsumed = false;
  batchFeaturesPrepared = false;
  frameBatchDepth = 0;
  giMode: string = 'off';
  giGather: string | null = null;
  giFallbackReason: string | null = 'disabled-by-config';
  giInitError: string | undefined;

  constructor(
    readonly renderer: KernelStandardSceneRenderer,
    readonly kernel: RenderKernelExecutionTarget,
    readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    readonly hdrFormat: GPUTextureFormat,
    readonly outputFormat: GPUTextureFormat,
    readonly dynamicGiIdentity = 'dynamic-gi',
  ) {}

  getCapabilities() {
    return resolveKernelCapabilities(this.kernel, this.renderer, this.hdrFormat);
  }
  ensureHistoryPool(): TemporalHistoryPool {
    this.historyPool ??= new TemporalHistoryPool(this.assets);
    return this.historyPool;
  }
  registerOwned<
    T extends {
      readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(cr: Result<T, KernelError>, gbuf = false): Result<T, KernelError> {
    if (!cr.ok) return cr;
    const r = this.renderer.registerFeature(cr.value.feature);
    if (!r.ok) {
      cr.value.dispose();
      return r;
    }
    const fname = cr.value.feature.name;
    this.ownedFeatureDisposers.set(fname, () => {
      this.gbufferFeatureNames.delete(fname);
      cr.value.dispose();
    });
    if (gbuf) this.gbufferFeatureNames.add(fname);
    return cr;
  }
  private missingSlot(slot: RenderPluginSlotName, op: string): Result<never, KernelError> {
    return kernelErr(
      'kernel-capability-unsupported',
      op,
      `render plugin slot '${slot}' installed on RenderPluginSlotRegistry`,
      `slot '${slot}' is not registered`,
    );
  }
  bindOverlayLineSource(
    src: DebugDrawBatchSource | null,
    opts?: Omit<DebugDrawKernelFeatureOptions, 'source'>,
  ): Result<DebugDrawKernelFeatureHandle | undefined, KernelError> {
    if (this.debugDraw) {
      this.debugDraw.bindSource(src);
      return ok(this.debugDraw);
    }
    if (src === null) return ok(undefined);
    const factory = this.renderer.slots?.get('debug-draw');
    if (factory === undefined) return ok(undefined);
    const cr = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        ...opts,
        source: src,
      }),
    );
    if (cr.ok) this.debugDraw = cr.value;
    return cr;
  }
  enableAtmosphereSky(o?: AtmosphereSkyKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('atmosphere-sky')?.createFeature;
    if (factory === undefined) return this.missingSlot('atmosphere-sky', 'enableAtmosphereSky');
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsCompute: this.renderer.supportsCompute,
        ...o,
      }),
    );
    if (r.ok) {
      this.atmosphere = r.value;
      if (r.value.iblFeature) this.renderer.registerFeature(r.value.iblFeature);
      if (r.value.aerialFeature) this.renderer.registerFeature(r.value.aerialFeature);
    }
    return r;
  }
  enableMorphGeometry(
    o?: MorphGeometryKernelFeatureOptions,
  ): Result<MorphGeometryKernelFeatureHandle, KernelError> {
    if (this.morphGeometry) return ok(this.morphGeometry);
    const factory = this.renderer.slots?.get('morph-geometry');
    if (factory === undefined) return this.missingSlot('morph-geometry', 'enableMorphGeometry');
    const r = this.registerOwned(
      factory(this.assets, {
        supportsCompute: this.renderer.supportsCompute,
        ...o,
      }),
    );
    if (r.ok) this.morphGeometry = r.value;
    return r;
  }
  hasScenePlanarReflectionBinding(kernel?: { setScenePlanarReflection?: unknown }): boolean {
    const r = this.renderer as { setPlanarReflectionBinding?: unknown };
    if (typeof r.setPlanarReflectionBinding === 'function') return true;
    return (
      this.renderer.supportsScene4Bgl &&
      (typeof (this.assets as { setScenePlanarReflection?: unknown }).setScenePlanarReflection ===
        'function' ||
        typeof kernel?.setScenePlanarReflection === 'function')
    );
  }
  enablePlanarReflection(
    o?: PlanarReflectionKernelFeatureOptions,
  ): Result<PlanarReflectionKernelFeatureHandle, KernelError> {
    const factory = this.renderer.slots?.get('planar-reflection')?.createFeature;
    if (factory === undefined)
      return this.missingSlot('planar-reflection', 'enablePlanarReflection');
    return this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        inlineBinding: this.hasScenePlanarReflectionBinding(),
        ...o,
      }),
      false,
    );
  }
  syncPhysicalSkyIbl(
    envBinding: EcsEnvFrameBinding,
    autoSyncEcsFeatures: boolean,
    atmosphereSignature: string | undefined,
    useSh = true,
  ): EcsEnvFrameBinding {
    if (!autoSyncEcsFeatures || this.atmosphere?.syncIbl === undefined) return envBinding;
    const active =
      envBinding.envCubeSource === 'physical-atmosphere' &&
      (envBinding.envCubeIntensity ?? 0) > 0 &&
      atmosphereSignature !== undefined;
    const tint = envBinding.envCubeTint;
    let signature = atmosphereSignature;
    if (active && signature !== undefined) {
      if (tint) signature = `${signature}|rgb:${tint[0]},${tint[1]},${tint[2]}`;
      if (this.dynamicGiActive) signature = `${signature}|gi:1`;
    }
    const synced = this.atmosphere.syncIbl(
      active,
      signature,
      useSh && envBinding.envSkySh === undefined,
      envBinding.skyCapture,
    );
    if (!active || synced.binding === undefined) return envBinding;
    if (synced.needsEnable && this.atmosphere.iblFeature !== undefined) {
      this.renderer.setFeatureEnabled(this.atmosphere.iblFeature.name, true);
    }
    const diag = envBinding.skylightDiagnostics;
    return {
      ...envBinding,
      envCubeTextureId: synced.binding.textureId,
      envCubeIntensity: (envBinding.envCubeIntensity ?? 0) * (synced.binding.inverseExposure ?? 1),
      envCubeMipCount: synced.binding.mipCount,
      ...(synced.binding.skySh === undefined ? {} : { envSkySh: synced.binding.skySh }),
      envCubePrefiltered: true,
      envCubeYInverted: false,
      skylightDiagnostics: diag && { ...diag, status: 'ready' },
    };
  }
  syncPreOpaqueAoConfig(
    cfg:
      | {
          readonly enabled?: boolean | undefined;
          readonly radius: number;
          readonly intensity: number;
        }
      | undefined,
  ): void {
    const want = cfg !== undefined && cfg.enabled !== false;
    if (want) {
      if (!this.gtao) {
        const factory = this.renderer.slots?.get('ssao')?.createFeature;
        if (factory === undefined) return;
        const res = this.registerOwned(
          factory(this.assets, {
            mode: 'bridge',
            enabled: true,
            radius: cfg.radius,
            intensity: cfg.intensity,
          }),
          true,
        );
        if (res.ok) this.gtao = res.value;
      } else {
        this.gtao.setParams({ radius: cfg.radius, intensity: cfg.intensity });
        this.setFeatureEnabled(this.gtao.feature.name, true);
      }
    } else if (this.gtao?.isRetiredPostTransparent === true) {
      this.setFeatureEnabled(this.gtao.feature.name, false);
    }
  }
  enableSsr(o?: SsrKernelFeatureOptions): Result<SsrKernelFeatureHandle, KernelError> {
    const factory = this.renderer.slots?.get('ssr')?.createFeature;
    if (factory === undefined) return this.missingSlot('ssr', 'enableSsr');
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: this.ensureHistoryPool(),
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        ...o,
      }),
      true,
    );
    if (r.ok) this.ssr = r.value;
    return r;
  }
  enableDepthPyramid(
    o?: DepthPyramidKernelFeatureOptions,
  ): Result<DepthPyramidKernelFeatureHandle, KernelError> {
    if (this.depthPyramid !== undefined) return ok(this.depthPyramid);
    const factory = this.renderer.slots?.get('hzb')?.createFeature;
    if (factory === undefined) return this.missingSlot('hzb', 'enableDepthPyramid');
    const made = this.registerOwned(
      factory(this.assets, {
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        ...o,
      }),
    );
    if (made.ok) this.depthPyramid = made.value;
    return made;
  }
  enableOcclusionCull(
    o?: OcclusionCullKernelFeatureOptions,
  ): Result<
    OcclusionCullKernelFeatureHandle & { readonly pyramid: DepthPyramidKernelFeatureHandle },
    KernelError
  > {
    const hzbFactory = this.renderer.slots?.get('hzb')?.createFeature;
    if (hzbFactory === undefined) return this.missingSlot('hzb', 'enableOcclusionCull');
    const occFactory = this.renderer.slots?.get('occlusion-cull');
    if (occFactory === undefined) return this.missingSlot('occlusion-cull', 'enableOcclusionCull');
    const pyr = this.registerOwned(
      hzbFactory(this.assets, {
        name: 'kernel.occlusion-cull.depth-pyramid',
        stage: 'after-opaque-visible',
        when: (f) => f.occlusionCandidates,
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
      }),
    );
    if (!pyr.ok) return pyr;
    const made = this.registerOwned(occFactory(this.assets, pyr.value, o));
    if (!made.ok) {
      this.uninstallOwned(pyr.value.feature.name);
      return made;
    }
    if (made.value.retestFeature) {
      const rt = this.renderer.registerFeature(made.value.retestFeature);
      if (!rt.ok) {
        this.uninstallOwned(made.value.feature.name);
        this.uninstallOwned(pyr.value.feature.name);
        return rt;
      }
    }
    [this.occlusionCull, this.occlusionPyramidName] = [made.value, pyr.value.feature.name];
    return ok({ ...made.value, pyramid: pyr.value });
  }
  disableOcclusionCull(): void {
    const c = this.occlusionCull;
    if (!c) return;
    [this.occlusionCull, this.lastOcclusionStatistics, this.occStatsWanted] = [
      undefined,
      undefined,
      false,
    ];
    if (c.retestFeature) this.renderer.unregisterFeature(c.retestFeature.name);
    this.uninstallOwned(c.feature.name);
    if (this.occlusionPyramidName) {
      this.uninstallOwned(this.occlusionPyramidName);
      this.occlusionPyramidName = undefined;
    }
  }
  occlusionStatistics(): KernelOcclusionStats | undefined {
    if (this.occlusionCull?.statisticsTexture !== undefined) this.occStatsWanted = true;
    return this.lastOcclusionStatistics;
  }
  takeOcclusionReadback():
    | { readonly textureId: TextureId; readonly ticketId: number; readonly format: 'r32float' }
    | undefined {
    if (
      this.occlusionCull?.statisticsTexture === undefined ||
      !this.occStatsWanted ||
      this.occStatsPending
    )
      return undefined;
    [this.occStatsWanted, this.occStatsPending] = [false, true];
    this.occlusionCull.requestStatistics();
    return {
      textureId: this.occlusionCull.statisticsTexture,
      ticketId: this.occTicket++,
      format: 'r32float',
    };
  }
  settleOcclusion(tid: number | undefined, okSub: boolean): void {
    if (tid === undefined) return;
    if (!okSub) {
      this.occStatsPending = false;
      return;
    }
    void this.renderer.readbackTicket(tid).then((res) => {
      this.occStatsPending = false;
      if (!res.ok || !this.occlusionCull || res.value.pixels.byteLength < 16) return;
      const v = new Float32Array(
        res.value.pixels.buffer.slice(
          res.value.pixels.byteOffset,
          res.value.pixels.byteOffset + 16,
        ),
      );
      const [cands, culled] = [v[0] ?? 0, v[2] ?? 0];
      this.lastOcclusionStatistics = {
        tested: (v[3] ?? 0) > 0.5,
        candidates: cands,
        rejectedByFirstTest: v[1] ?? 0,
        culled,
        visible: cands - culled,
      };
    });
  }
  enableSubsurfaceScatter(o?: SubsurfaceScatterKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('sss');
    if (factory === undefined) return this.missingSlot('sss', 'enableSubsurfaceScatter');
    return this.registerOwned(factory(this.assets, { hdrFormat: this.hdrFormat, ...o }), true);
  }
  enableOit(o?: OitCompositeKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('oit')?.createFeature;
    if (factory === undefined) return this.missingSlot('oit', 'enableOit');
    return this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        r16floatRenderable: this.getCapabilities().rhiCaps.rg16floatRenderable === true,
        ...o,
      }),
    );
  }
  getLightShaftsProfile(): StandardLightShaftsProfile {
    return this.shaftProfile;
  }
  setLightShaftsProfile(input?: Partial<StandardLightShaftsProfile>): void {
    this.shaftProfile = resolveLightShaftsProfile(input);
  }
  enableLightShaftOcclusion(
    o?: LightShaftOcclusionKernelFeatureOptions,
  ): Result<LightShaftOcclusionKernelFeatureHandle, KernelError> {
    const factory = this.renderer.slots?.get('light-shafts')?.createOcclusionFeature;
    if (factory === undefined) return this.missingSlot('light-shafts', 'enableLightShaftOcclusion');
    const r = this.registerOwned(
      factory(this.assets, {
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        r16floatRenderable: this.renderer.r16floatRenderable,
        ...o,
      }),
    );
    if (r.ok) this.shaftOcclusion = r.value;
    return r;
  }
  enableLightShaftBloom(
    o?: LightShaftBloomKernelFeatureOptions,
  ): Result<LightShaftBloomKernelFeatureHandle, KernelError> {
    const factory = this.renderer.slots?.get('light-shafts')?.createBloomFeature;
    if (factory === undefined) return this.missingSlot('light-shafts', 'enableLightShaftBloom');
    const r = this.registerOwned(
      factory(this.assets, {
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        rg11b10ufloatRenderable: this.getCapabilities().rhiCaps.rg11b10ufloatRenderable === true,
        eyeAdaptationSource: () => this.autoExposure?.getCandidateBufferId(),
        ...o,
      }),
    );
    if (r.ok) this.shaftBloom = r.value;
    return r;
  }
  inspectLightShafts(graphGeneration: number, deviceGeneration: number): LightShaftsInspection {
    const profile = this.shaftProfile;
    const caps = this.getCapabilities().rhiCaps;
    const occlusionHandle = this.shaftOcclusion;
    const bloomHandle = this.shaftBloom;
    const idle = {
      status: 'skipped' as const,
      skipReason: profile.enabled ? ('disabled' as const) : ('profile-disabled' as const),
      extent: { width: 0, height: 0 },
      passNames: [],
      estimatedTransientBytes: 0,
    };
    const { estimatedTransientBytes: occBytes, ...occlusion } = (profile.enabled
      ? occlusionHandle?.inspect()
      : undefined) ?? {
      ...idle,
      format: resolveLightShaftOcclusionFormat(this.renderer.r16floatRenderable),
      lightEntityId: null,
      consumers: { atmosphere: false, analyticFog: false, volumetricFog: false },
    };
    const { estimatedTransientBytes: bloomBytes, ...bloom } = (profile.enabled
      ? bloomHandle?.inspect()
      : undefined) ?? {
      ...idle,
      format: resolveLightShaftBloomFormat(caps.rg11b10ufloatRenderable === true),
      activeLightCount: 0,
      exposureSource: 'manual' as const,
    };
    return {
      profile: { ...profile },
      occlusion,
      bloom,
      estimatedTransientBytes: occBytes + bloomBytes,
      deviceGeneration,
      graphGeneration,
    };
  }
  enableSmaa(o?: SmaaKernelFeatureOptions): Result<SmaaKernelFeatureHandle, KernelError> {
    if (this.smaa) {
      if (
        o?.quality !== undefined ||
        o?.edgeMode !== undefined ||
        o?.subsampleIndices !== undefined
      ) {
        this.smaa.setParams({
          quality: o.quality,
          edgeMode: o.edgeMode,
          subsampleIndices: o.subsampleIndices,
        });
      }
      if (o?.enabled !== undefined) this.setFeatureEnabled(this.smaa.feature.name, o.enabled);
      return ok(this.smaa);
    }
    const factory = this.renderer.slots?.get('smaa');
    if (factory === undefined) return this.missingSlot('smaa', 'enableSmaa');
    const r = this.registerOwned(
      factory(this.assets, {
        outputFormat: this.outputFormat,
        ...o,
      }),
    );
    if (r.ok) this.smaa = r.value;
    return r;
  }
  enableTaa(o?: TaaKernelFeatureOptions): Result<TaaKernelFeatureHandle, KernelError> {
    const factory = this.renderer.slots?.get('taa');
    if (factory === undefined) return this.missingSlot('taa', 'enableTaa');
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: o?.historyPool ?? this.ensureHistoryPool(),
        sceneVelocityProvider: () => this.sceneVelocity,
        ...o,
      }),
    );
    if (r.ok) {
      this.taa = r.value;
      if (o?.enabled !== false) this.taaFeatureActive = true;
    }
    return r;
  }
  enableGtao(o?: GtaoKernelFeatureOptions) {
    if (this.gtao) {
      this.gtao.setParams({
        radius: o?.radius,
        thickness: o?.thickness,
        intensity: o?.intensity,
        strength: o?.strength,
        temporalBlend: o?.temporalBlend,
        spatialFilter: o?.spatialFilter,
        sliceCount: o?.sliceCount,
        stepsPerSide: o?.stepsPerSide,
      });
      this.setFeatureEnabled(this.gtao.feature.name, o?.enabled !== false);
      return ok(this.gtao);
    }
    const factory = this.renderer.slots?.get('ssao')?.createFeature;
    if (factory === undefined) return this.missingSlot('ssao', 'enableGtao');
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: o?.historyPool ?? this.ensureHistoryPool(),
        normalEncoding: o?.normalEncoding ?? 'world',
        scale: o?.scale ?? 0.5,
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        ...o,
      }),
      true,
    );
    if (r.ok) this.gtao = r.value;
    return r;
  }
  syncDynamicGiState(fallbackActive?: boolean): boolean {
    const live = this.dynamicGi?.getParams?.();
    const active =
      live !== undefined
        ? live.mode !== 'off' && live.giEnabled !== false
        : (fallbackActive ?? this.dynamicGiActiveFlag);
    const prev = this.dynamicGiActiveFlag;
    this.dynamicGiActiveFlag = active;
    if (prev !== active) this.dynamicGiFrameObserved = false;
    this.giMode = active ? 'dynamic-gi' : 'off';
    if (live?.mode !== undefined && live.mode !== 'off') {
      this.giGather = live.mode;
    }
    this.giFallbackReason = active ? null : 'disabled-by-config';
    const featureName = this.dynamicGi?.feature?.name;
    if (featureName !== undefined) {
      this.renderer.setFeatureEnabled?.(featureName, active);
    }
    return active;
  }
  private resolveDynamicGiActiveFromOptions(
    live: ReturnType<NonNullable<DynamicGiKernelFeatureHandle['getParams']>> | undefined,
    o: Omit<DynamicGiKernelFeatureOptions, 'historyPool'> | undefined,
    preserveCurrentWhenUnset: boolean,
  ): boolean {
    if (live !== undefined) return live.mode !== 'off' && live.giEnabled !== false;
    if (preserveCurrentWhenUnset && o?.mode === undefined && o?.giEnabled === undefined) {
      return this.dynamicGiActiveFlag;
    }
    return o?.mode !== 'off' && o?.giEnabled !== false;
  }
  private applyDynamicGiEnableState(
    handle: DynamicGiKernelFeatureHandle,
    o: Omit<DynamicGiKernelFeatureOptions, 'historyPool'> | undefined,
    isInitial: boolean,
  ): void {
    const live = handle.getParams?.();
    const active = this.resolveDynamicGiActiveFromOptions(live, o, !isInitial);
    this.dynamicGiActiveFlag = active;
    this.giMode = active ? 'dynamic-gi' : 'off';
    const nextGather = live?.mode ?? o?.mode;
    if (isInitial) {
      this.giGather = nextGather === 'irradiance-field' ? 'irradiance-field' : 'screen-probe';
    } else if (nextGather !== undefined && nextGather !== 'off') {
      this.giGather = nextGather;
    }
    this.giFallbackReason = active ? null : 'disabled-by-config';
    if (handle.feature?.name !== undefined) {
      this.renderer.setFeatureEnabled?.(handle.feature.name, active);
    }
  }
  enableDynamicGi(o?: Omit<DynamicGiKernelFeatureOptions, 'historyPool'>) {
    if (this.dynamicGi) {
      if (o !== undefined) {
        this.dynamicGi.setParams(o);
        this.applyDynamicGiEnableState(this.dynamicGi, o, false);
      }
      return ok(this.dynamicGi);
    }
    const factory = this.renderer.slots?.get('dynamic-gi')?.createFeature;
    if (factory === undefined) return this.missingSlot('dynamic-gi', 'enableDynamicGi');
    const r = this.registerOwned(
      factory(this.assets, {
        name: this.dynamicGiIdentity,
        hdrFormat: this.hdrFormat,
        historyPool: this.ensureHistoryPool(),
        prevSceneColorProvider: (frame) => this.temporalUpscaler?.getPrevSceneColorTexture?.(frame),
        ...o,
      }),
      true,
    );
    if (r.ok) {
      this.dynamicGi = r.value;
      this.applyDynamicGiEnableState(r.value, o, true);
    }
    return r;
  }
  enableDepthOfField(o?: DepthOfFieldKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('dof');
    if (factory === undefined) return this.missingSlot('dof', 'enableDepthOfField');
    const c = this.getCapabilities();
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsCompute: c.supportsCompute,
        supportsStorageTexture: c.rhiCaps.storageTexture,
        supportsMsaaDepth: this.renderer.supportsScene4Bgl,
        rg16floatRenderable: c.rhiCaps.rg16floatRenderable === true,
        rgba16floatRenderable: c.rhiCaps.rgba16floatRenderable !== false,
        ...o,
      }),
    );
    if (r.ok) this.dof = r.value;
    return r;
  }
  inspectDepthOfField(): DepthOfFieldKernelInspection {
    if (!this.dof) {
      return Object.freeze({
        enabled: false,
        status: 'off' as const,
        blurSide: 'both' as const,
        passCount: 0,
        outputExtent: Object.freeze({ width: 0, height: 0 }),
        workExtent: Object.freeze({ width: 0, height: 0 }),
        passNames: Object.freeze([]),
      });
    }
    return this.dof.inspect(this.dofEnabled);
  }
  enableProjectedDecals(o?: ProjectedDecalKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('decals');
    if (factory === undefined) return this.missingSlot('decals', 'enableProjectedDecals');
    const r = this.registerOwned(factory(this.assets, { hdrFormat: this.hdrFormat, ...o }));
    if (r.ok) this.projectedDecal = r.value;
    return r;
  }
  enableAutoExposure(o?: AutoExposureKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('auto-exposure')?.createFeature;
    if (factory === undefined) return this.missingSlot('auto-exposure', 'enableAutoExposure');
    const c = this.getCapabilities();
    const cr = factory(this.assets, {
      hdrFormat: this.hdrFormat,
      supportsCompute: c.supportsCompute,
      storageBuffersPerShaderStage:
        c.deviceLimits?.maxStorageBuffersPerShaderStage ?? (c.supportsStorageBuffer ? 8 : 0),
      rgba32floatRenderable: c.rhiCaps.rgba32floatRenderable === true,
      ...o,
    });
    if (!cr.ok) return cr;
    this.autoExposureHalfRes = o?.mode === 'auto';
    Object.defineProperty(cr.value.feature, 'autoExposureHalfRes', {
      get: () => this.autoExposureHalfRes,
      enumerable: true,
      configurable: true,
    });
    const r = this.registerOwned(cr);
    if (r.ok) {
      this.autoExposure = r.value;
      this.temporalUpscaler?.setEyeAdaptationSource(() =>
        this.autoExposure?.getCandidateBufferId(),
      );
    }
    return r;
  }
  enableTemporalUpscaler(
    o?: Omit<TemporalUpscalerKernelFeatureOptions, 'historyPool'> & {
      readonly historyPool?: TemporalHistoryPool;
    },
  ) {
    const factory = this.renderer.slots?.get('temporal-upscaler');
    if (factory === undefined)
      return this.missingSlot('temporal-upscaler', 'enableTemporalUpscaler');
    const c = this.getCapabilities();
    const cr = factory(this.assets, {
      hdrFormat: this.hdrFormat,
      supportsCompute: c.supportsCompute,
      rgba16floatRenderable: c.rhiCaps.rgba16floatRenderable === true,
      maxColorAttachments: c.rhiCaps.maxColorAttachments,
      maxColorAttachmentBytesPerSample: c.deviceLimits?.maxColorAttachmentBytesPerSample ?? 32,
      maxStorageBuffersPerShaderStage:
        c.deviceLimits?.maxStorageBuffersPerShaderStage ?? (c.supportsStorageBuffer ? 8 : 0),
      maxStorageBufferBindingSize: c.deviceLimits?.maxStorageBufferBindingSize,
      maxBufferSize: c.deviceLimits?.maxBufferSize,
      maxTextureDimension2D: c.deviceLimits?.maxTextureDimension2D,
      historyPool: o?.historyPool ?? this.ensureHistoryPool(),
      sceneVelocityProvider: () => this.sceneVelocity,
      eyeAdaptationSource: () => this.autoExposure?.getCandidateBufferId(),
      onGraphInvalidate: () => this.renderer.invalidateFeatureGraph(),
      ...o,
    });
    if (!cr.ok) return cr;
    const op = this.renderer.registerFeature(cr.value.opaqueFeature);
    if (!op.ok) {
      cr.value.dispose();
      return op;
    }
    const r = this.registerOwned(cr);
    if (!r.ok) {
      this.renderer.unregisterFeature(cr.value.opaqueFeature.name);
      return r;
    }
    this.temporalUpscaler = r.value;
    this.dynamicGi?.setPrevSceneColorProvider?.((frame) =>
      this.temporalUpscaler?.getPrevSceneColorTexture?.(frame),
    );
    this.temporalSubmits.trackPool(o?.historyPool, this.historyPool);
    this.temporalSubmits.trackFeature(r.value.feature);
    if (o?.enabled !== false) this.temporalUpscalerFeatureActive = true;
    return r;
  }
  enableVolumetricFog(o?: FroxelVolumetricFogFeatureOptions) {
    const factory = this.renderer.slots?.get('volumetric-fog');
    if (factory === undefined) return this.missingSlot('volumetric-fog', 'enableVolumetricFog');
    const cr = factory(this.assets, {
      hdrFormat: this.hdrFormat,
      supportsCompute: this.renderer.supportsCompute,
      historyPool: o?.historyPool ?? this.ensureHistoryPool(),
      ...o,
    });
    if (!cr.ok) return cr;
    const comp = this.renderer.registerFeature(cr.value.computeFeature);
    if (!comp.ok) {
      cr.value.dispose();
      return comp;
    }
    const opComp = this.renderer.registerFeature(cr.value.opaqueCompositeFeature);
    if (!opComp.ok) {
      this.renderer.unregisterFeature(cr.value.computeFeature.name);
      cr.value.dispose();
      return opComp;
    }
    const r = this.registerOwned(cr);
    if (!r.ok) {
      this.renderer.unregisterFeature(cr.value.opaqueCompositeFeature.name);
      this.renderer.unregisterFeature(cr.value.computeFeature.name);
      return r;
    }
    this.volumetricFog = r.value;
    return r;
  }
  setFeatureEnabled(name: string, enabled: boolean): boolean {
    if (
      name === 'kernel.auto-exposure.half' ||
      (this.autoExposure && name === `${this.autoExposure.feature.name}.half`)
    ) {
      if (this.autoExposureHalfRes !== enabled) {
        this.autoExposureHalfRes = enabled;
        this.renderer.invalidateFeatureGraph();
      }
      return true;
    }
    if (name === 'kernel.taa') this.taaFeatureActive = enabled;
    if (
      name === 'kernel.temporalUpscaler' ||
      (this.temporalUpscaler && name === this.temporalUpscaler.feature.name)
    ) {
      this.temporalUpscalerFeatureActive = enabled;
      if (this.temporalUpscaler) {
        this.renderer.setFeatureEnabled(this.temporalUpscaler.opaqueFeature.name, enabled);
        if (!enabled && !this.inAutowireSync) this.temporalUpscaler.releaseHistory();
      }
    }
    if (name === this.dynamicGiIdentity) {
      this.dynamicGiActive = enabled;
      this.dynamicGiFrameObserved = false;
    }
    if (this.volumetricFog && name === this.volumetricFog.feature.name) {
      this.renderer.setFeatureEnabled(this.volumetricFog.computeFeature.name, enabled);
      this.renderer.setFeatureEnabled(this.volumetricFog.opaqueCompositeFeature.name, enabled);
    }
    return this.renderer.setFeatureEnabled(name, enabled);
  }
  uninstallOwned(name: string): boolean {
    const own = this.ownedFeatureDisposers.get(name);
    if (own) {
      own();
      this.ownedFeatureDisposers.delete(name);
      if (this.shaftOcclusion?.feature.name === name) this.shaftOcclusion = undefined;
      if (this.shaftBloom?.feature.name === name) this.shaftBloom = undefined;
      if (this.debugDraw?.feature.name === name) this.debugDraw = undefined;
      if (this.temporalUpscaler?.feature.name === name) {
        this.renderer.unregisterFeature(this.temporalUpscaler.opaqueFeature.name);
        this.temporalUpscaler = undefined;
      }
      if (this.autoExposure?.feature.name === name) {
        [this.autoExposure, this.autoExposureHalfRes] = [undefined, false];
        this.temporalUpscaler?.setEyeAdaptationSource(undefined);
      }
      if (this.dof?.featureName === name) [this.dof, this.dofEnabled] = [undefined, false];
      if (this.gtao?.feature.name === name) this.gtao = undefined;
      if (this.atmosphere?.feature.name === name) this.atmosphere = undefined;
      if (this.ssr?.feature.name === name) this.ssr = undefined;
      if (this.smaa?.feature.name === name) this.smaa = undefined;
      if (this.taa?.feature.name === name) [this.taa, this.taaFeatureActive] = [undefined, false];
      if (this.volumetricFog?.feature.name === name) {
        this.renderer.unregisterFeature(this.volumetricFog.opaqueCompositeFeature.name);
        this.renderer.unregisterFeature(this.volumetricFog.computeFeature.name);
        this.volumetricFog = undefined;
      }
      if (this.dynamicGi?.feature.name === name) {
        [this.dynamicGi, this.dynamicGiActive, this.dynamicGiFrameObserved] = [
          undefined,
          false,
          false,
        ];
      }
    }
    return this.renderer.unregisterFeature(name);
  }
  syncDecalDraws(inputs: readonly ProjectedDecalDrawInput[], suppress: boolean): void {
    const off = () => {
      this.projectedDecal?.setDecals([]);
      if (this.projectedDecal && this.projectedDecalEnabled) {
        this.setFeatureEnabled(this.projectedDecal.feature.name, false);
        this.projectedDecalEnabled = false;
      }
    };
    if (suppress || !inputs.length) {
      if (this.projectedDecalEnabled) off();
      return;
    }
    if (!this.projectedDecal) {
      if (!this.enableProjectedDecals({ enabled: true }).ok) return;
      this.projectedDecalEnabled = true;
    } else if (!this.projectedDecalEnabled) {
      this.setFeatureEnabled(this.projectedDecal.feature.name, true);
      this.projectedDecalEnabled = true;
    }
    this.projectedDecal?.setDecals(inputs);
  }
  syncVelocityDraws(
    active: boolean,
    drs: boolean,
    getDraws: (emitMaterialClassification?: boolean) => SceneVelocityDrawItem[],
    gpuDriven = false,
    preserveTemporalHistory = false,
  ): void {
    if (!active) {
      if (this.sceneVelocity && this.sceneVelocityEnabled) {
        if (this.frameBatchDepth === 0 && !preserveTemporalHistory) {
          this.sceneVelocity.setActive(false);
          this.sceneVelocity.setDraws([], false);
        }
        this.sceneVelocityEnabled = false;
        this.renderer.setFeatureEnabled(this.sceneVelocity.feature.name, false);
        this.renderer.setMotionBlurVelocityViewProvider(undefined);
      }
      return;
    }
    if (!this.sceneVelocity) {
      const factory = this.renderer.slots?.get('scene-velocity');
      if (factory === undefined) return;
      const cr = factory(this.assets, {
        supportsCompute: this.renderer.supportsCompute,
      });
      if (!cr.ok) return;
      this.sceneVelocity = cr.value;
      cr.value.setActive(true);
      this.renderer.registerFeature(cr.value.feature);
      this.sceneVelocityEnabled = true;
    }
    const emitMatClass =
      this.temporalUpscalerFeatureActive &&
      this.temporalUpscaler?.getThinGeometryDetection() === true;
    const [ch, cov, depthVel, matClass] = [
      this.sceneVelocity.setActive(true),
      this.sceneVelocity.setEmitCoverage(!this.temporalUpscalerFeatureActive && drs),
      this.sceneVelocity.setEmitDepthVelocity?.(
        this.temporalUpscalerFeatureActive || this.dynamicGiActive,
      ) ?? false,
      this.sceneVelocity.setEmitMaterialClassification?.(emitMatClass) ?? false,
    ];
    if (!this.sceneVelocityEnabled || ch) {
      this.sceneVelocityEnabled = true;
      this.renderer.setFeatureEnabled(this.sceneVelocity.feature.name, true);
    }
    this.renderer.setMotionBlurVelocityViewProvider(() =>
      this.sceneVelocity?.isActive() ? this.sceneVelocity.getVelocityViewBytes() : undefined,
    );
    const prevReactive = this.sceneVelocity.hasReactiveDraws();
    this.sceneVelocity.setDraws(getDraws(emitMatClass), gpuDriven);
    const nextReactive = this.sceneVelocity.hasReactiveDraws();
    if (cov || depthVel || matClass || prevReactive !== nextReactive) {
      this.renderer.invalidateFeatureGraph();
    }
  }
  private syncDofTopology(
    cam: KernelStandardCameraInput,
    width: number,
    height: number,
    suppress: boolean,
  ): void {
    const dof = suppress ? undefined : cam.depthOfField;
    if (dof && dof.maxRadiusPixels > 0) {
      const dc = {
        blurSide: dof.blurSide,
        isMsaaDepth: cam.sampleCount === 4,
        outputWidth: width,
        outputHeight: height,
      };
      if (!this.dof) {
        if (this.enableDepthOfField(dc).ok) this.dofEnabled = true;
      } else {
        const ch = this.dof.configureTopology(dc);
        if (ch) this.renderer.invalidateFeatureGraph();
        if (ch || !this.dofEnabled) {
          this.setFeatureEnabled(this.dof.featureName, true);
          this.dofEnabled = true;
        }
      }
    } else if (this.dof && this.dofEnabled) {
      this.setFeatureEnabled(this.dof.featureName, false);
      this.dofEnabled = false;
    }
  }
  private prepareTemporalView(
    cam: KernelStandardCameraInput,
    params: TemporalViewParams,
    rw: number,
    rh: number,
  ): KernelStandardCameraInput {
    const taaActive =
      !params.visActive &&
      !params.temporalUpscalerActive &&
      this.taaFeatureActive &&
      this.taa !== undefined &&
      this.renderer.listFeatures().find((f) => f.name === 'kernel.taa')?.enabled === true;
    if (params.temporalUpscalerActive || taaActive) {
      cam = applyTemporalUpscalerJitterToCamera(
        cam,
        params.temporalJitterFrame,
        rw,
        rh,
        params.renderScale,
        params.temporalUpscalerActive,
        this.temporalUpscalerJitterScratch,
      );
      // Temporal upscaling uses the rasterized view width, including DRS alignment.
      // Publish once on the jittered view so material and masked velocity agree.
      if (params.temporalUpscalerActive && cam.surfaceMipBias === undefined) {
        this.temporalUpscalerJitterScratch.cameraOut.surfaceMipBias =
          temporalMaterialTextureMipBias(rw / Math.max(1, params.width));
      }
    }
    return cam;
  }

  applyTemporalAndDof(params: TemporalViewParams): KernelStandardCameraInput {
    this.colorLutCache ??= new KernelColorLutCache(this.assets);
    let cam = this.colorLutCache.applyToCamera(
      params.cam,
      params.viewCam,
      params.worldAssets,
      params.visActive,
    );
    if (params.temporalUpscalerActive && this.temporalUpscaler) {
      this.temporalUpscaler.setActiveViewKey(
        params.cameraEntity !== undefined
          ? `camera:${Number(params.cameraEntity)}`
          : (params.viewCam.viewHistoryKey ?? ''),
      );
      if (Math.abs(this.temporalUpscaler.getRenderScale() - params.renderScale) > 1e-4)
        this.temporalUpscaler.setRenderScale(params.renderScale);
      if (
        this.temporalUpscaler.setEmitHalfOutput(
          (params.viewCam.bloom?.enabled === true ||
            params.viewCam.localExposure !== undefined ||
            params.viewCam.autoExposure?.mode === 'auto' ||
            params.viewCam.lensFlare !== undefined) &&
            this.renderer.supportsCompute &&
            !params.motionBlurActive &&
            !params.hasCameraPostEffects,
        )
      ) {
        this.renderer.invalidateFeatureGraph();
      }
    }
    const { width: scaledW, height: scaledH } = resolveRenderScaledExtent(
      params.width,
      params.height,
      normalizeSceneScale(params.renderScale, params.fixedSceneScale),
      params.fixedSceneScale,
    );
    cam = this.prepareTemporalView(cam, params, scaledW, scaledH);
    this.syncDofTopology(cam, scaledW, scaledH, params.isComp || params.visActive);
    if (this.volumetricFog?.configureExtent(scaledW, scaledH)) {
      this.setFeatureEnabled(this.volumetricFog.featureName, false);
      this.setFeatureEnabled(this.volumetricFog.featureName, true);
    }
    return cam;
  }
  beginFrameBatch(): void {
    if (this.frameBatchDepth === 0)
      [this.batchScopeConsumed, this.batchFeaturesPrepared, this.batchExecutedPassNames.length] = [
        false,
        false,
        0,
      ];
    this.frameBatchDepth += 1;
    this.renderer.beginFrameBatch();
  }
  endFrameBatch(onSubmitted: (st: never) => void): Result<void, KernelError> {
    this.frameBatchDepth = Math.max(0, this.frameBatchDepth - 1);
    const r = this.renderer.endFrameBatch();
    if (this.frameBatchDepth === 0)
      [this.batchScopeConsumed, this.batchFeaturesPrepared] = [false, false];
    if (r.ok && this.frameBatchDepth === 0 && this.pendingBatchNotifyStatus !== undefined) {
      const st = this.pendingBatchNotifyStatus;
      this.pendingBatchNotifyStatus = undefined;
      if (st === 'ready') this.temporalSubmits.commitBatch(this.historyPool);
      else this.temporalSubmits.discardBatch(this.historyPool);
      onSubmitted(st as never);
    } else if (!r.ok) {
      this.pendingBatchNotifyStatus = undefined;
      this.temporalSubmits.discardBatch(this.historyPool);
    }
    return r;
  }
  abortFrameBatch(): void {
    [
      this.frameBatchDepth,
      this.batchScopeConsumed,
      this.batchFeaturesPrepared,
      this.batchExecutedPassNames.length,
      this.pendingBatchNotifyStatus,
    ] = [0, false, false, 0, undefined];
    this.temporalSubmits.discardBatch(this.historyPool);
    this.renderer.abortFrameBatch();
  }
  enableCapsuleShadows(o?: CapsuleShadowKernelFeatureOptions) {
    const factory = this.renderer.slots?.get('capsule-shadow');
    if (factory === undefined) return this.missingSlot('capsule-shadow', 'enableCapsuleShadows');
    const r = this.registerOwned(
      factory(this.assets, {
        hdrFormat: this.hdrFormat,
        useUniformFallback: !this.renderer.supportsScene4Bgl,
        ...o,
      }),
    );
    if (r.ok) [this.capsuleShadow, this.capsuleShadowEnabled] = [r.value, true];
    return r;
  }
  inspectCapsuleShadow = (): CapsuleShadowInspection | undefined =>
    this.lastCapsuleShadowInspection;
  private disableCapsuleHandle(caps: Float32Array, dir: readonly [number, number, number]): void {
    if (!this.capsuleShadow || !this.capsuleShadowEnabled) return;
    this.capsuleShadow.setParams({
      active: false,
      capsules: caps,
      capsuleCount: 0,
      lightDirection: dir,
    });
    this.setFeatureEnabled(this.capsuleShadow.feature.name, false);
    this.capsuleShadowEnabled = false;
  }
  syncCapsuleShadows(
    state: KernelCapsuleShadowFrameState,
    lights: readonly KernelStandardLightInput[],
    skylight: { readonly intensity?: number | undefined } | undefined,
    suppress: boolean,
  ): void {
    this.lastCapsuleShadowState = state;
    if (suppress || state.requested === 0) {
      this.lastCapsuleShadowInspection = undefined;
      this.disableCapsuleHandle(state.capsules, [0, -1, 0]);
      return;
    }
    const sun = lights.find((l) => l.kind === 'directional' && l.castShadow === true);
    if (state.admitted === 0 || state.capsuleCount === 0 || !sun) {
      this.lastCapsuleShadowInspection = makeZeroCapsuleInspection(state, 0);
      this.disableCapsuleHandle(state.capsules, [0, -1, 0]);
      return;
    }
    const dir = sun.direction ?? ([0, -1, 0] as const);
    if (state.hasShadowReceiver === false) {
      this.disableCapsuleHandle(state.capsules, dir);
      this.lastCapsuleShadowInspection = makeZeroCapsuleInspection(state, state.capsuleCount);
      return;
    }
    if (!this.capsuleShadow) {
      if (!this.enableCapsuleShadows().ok) return;
    } else if (!this.capsuleShadowEnabled) {
      this.setFeatureEnabled(this.capsuleShadow.feature.name, true);
      this.capsuleShadowEnabled = true;
    }
    const sunInt = Math.max(sun.intensity ?? 1, 0.01);
    const skyInt = Math.max(skylight?.intensity ?? 0.15, 0);
    const ambientFloor = Math.max(0.05, Math.min(0.4, (skyInt * 0.6) / (sunInt + skyInt * 0.6)));
    this.capsuleShadow?.setParams({
      active: true,
      capsules: state.capsules,
      capsuleCount: state.capsuleCount,
      lightDirection: dir,
      lightAngularRadius: sun.shadowAngularRadius ?? 0,
      ambientFloor,
    });
  }
  private updatePostSubmitCapsuleShadow(): void {
    const st = this.lastCapsuleShadowState;
    if (!st || st.requested === 0) {
      this.lastCapsuleShadowInspection = undefined;
      return;
    }
    if (st.admitted === 0 || !this.capsuleShadow || !this.capsuleShadowEnabled) return;
    const s = this.capsuleShadow.getLastStats();
    this.lastCapsuleShadowInspection = {
      requested: st.requested,
      admitted: st.admitted,
      capsuleCount: s.capsuleCount,
      droppedCapsules: s.droppedCapsules,
      fallbacks: st.fallbacks,
      tileCount: s.tileCount,
      tileOverflow: s.tileOverflow,
    };
  }
  recordSubmittedFrame(
    status: string,
    executedPasses: readonly string[],
    onSubmitted: (st: never) => void,
    submitEpochs?: readonly number[],
  ): void {
    this.updatePostSubmitCapsuleShadow();
    if (this.dynamicGiActive && executedPasses.length > 0) this.dynamicGiFrameObserved = true;
    if (this.frameBatchDepth > 0) {
      if (submitEpochs) this.temporalSubmits.stageForBatch(submitEpochs);
      for (const p of executedPasses)
        if (!this.batchExecutedPassNames.includes(p)) this.batchExecutedPassNames.push(p);
      this.pendingBatchNotifyStatus =
        this.pendingBatchNotifyStatus === 'pending-pipelines' ? 'pending-pipelines' : status;
    } else {
      this.batchExecutedPassNames.length = 0;
      if (status === 'ready') this.temporalSubmits.commitImmediate(this.historyPool, submitEpochs);
      else this.temporalSubmits.discardImmediate(this.historyPool, submitEpochs);
      onSubmitted(status as never);
    }
  }
  getGiDiagnostics() {
    const liveActive = this.dynamicGiActive;
    const liveMode = this.dynamicGi?.getParams?.()?.mode;
    const executedPasses = this.renderer.getExecutedPassNames();
    const activePasses = liveActive
      ? executedPasses.filter((p) => p.startsWith('kernel.dynamic-gi.'))
      : [];
    const skippedByPipeline =
      liveActive &&
      this.dynamicGiFrameObserved &&
      executedPasses.length > 0 &&
      activePasses.length === 0;
    const active = liveActive && !skippedByPipeline;
    const effectiveRequestedMode = liveMode === 'off' ? 'off' : this.giMode;
    return Object.freeze({
      requestedMode: effectiveRequestedMode,
      effectiveMode: active ? 'dynamic-gi' : 'off',
      gather:
        effectiveRequestedMode === 'off'
          ? null
          : liveMode !== undefined && liveMode !== 'off'
            ? liveMode
            : (this.giGather ?? 'screen-probe'),
      fallbackReason: active
        ? null
        : skippedByPipeline
          ? 'pipeline-missing-gbuffer'
          : liveMode === 'off'
            ? 'disabled-by-config'
            : (this.giFallbackReason ?? 'disabled-by-config'),
      active,
      activePasses,
      ...(this.giInitError ? { error: this.giInitError } : {}),
    });
  }
  setGiProfile(
    mode: string,
    gather: string | undefined,
    hwSupported: boolean,
    hwReason: string | undefined,
    dynamicGiOpts: Omit<DynamicGiKernelFeatureOptions, 'historyPool'> | undefined,
  ): Result<DynamicGiKernelFeatureHandle | undefined, KernelError> {
    [this.giMode, this.giGather, this.giInitError] = [mode, gather ?? 'screen-probe', undefined];
    this.dynamicGiFrameObserved = false;
    if (mode === 'off') {
      [this.dynamicGiActive, this.giFallbackReason] = [false, 'disabled-by-config'];
      if (this.dynamicGi) this.setFeatureEnabled(this.dynamicGi.feature.name, false);
      return ok(undefined);
    }
    if (!hwSupported) {
      [this.dynamicGiActive, this.giFallbackReason] = [
        false,
        hwReason ?? 'backend-has-no-ray-query',
      ];
      if (this.dynamicGi) this.setFeatureEnabled(this.dynamicGi.feature.name, false);
      return ok(undefined);
    }
    const r = this.enableDynamicGi(dynamicGiOpts);
    if (!r.ok) {
      [this.dynamicGiActive, this.giFallbackReason, this.giInitError] = [
        false,
        'feature-init-failed',
        r.error.message,
      ];
      return r;
    }
    [this.dynamicGi, this.dynamicGiActive, this.giFallbackReason] = [r.value, true, null];
    this.setFeatureEnabled(r.value.feature.name, true);
    return ok(r.value);
  }
  mergeHwrtDirectionalShadow(
    fields: Record<string, unknown> | undefined,
    explicit: boolean | undefined,
  ): Record<string, unknown> | undefined {
    const on = explicit ?? this.dynamicGiActive;
    return on ? { ...fields, hwrtDirectionalShadow: true } : fields;
  }
  dispose(): void {
    for (const [n, fn] of this.ownedFeatureDisposers) {
      this.renderer.unregisterFeature(n);
      fn();
    }
    this.ownedFeatureDisposers.clear();
    if (this.atmosphere?.iblFeature)
      this.renderer.unregisterFeature(this.atmosphere.iblFeature.name);
    if (this.atmosphere?.aerialFeature)
      this.renderer.unregisterFeature(this.atmosphere.aerialFeature.name);
    this.atmosphere = undefined;
    this.morphGeometry = undefined;
    if (this.temporalUpscaler)
      this.renderer.unregisterFeature(this.temporalUpscaler.opaqueFeature.name);
    if (this.volumetricFog) {
      this.renderer.unregisterFeature(this.volumetricFog.opaqueCompositeFeature.name);
      this.renderer.unregisterFeature(this.volumetricFog.computeFeature.name);
    }
    this.shaftOcclusion = undefined;
    this.shaftBloom = undefined;
    [
      this.temporalUpscaler,
      this.autoExposure,
      this.debugDraw,
      this.ssr,
      this.taa,
      this.volumetricFog,
    ] = [undefined, undefined, undefined, undefined, undefined, undefined];
    if (this.sceneVelocity) {
      this.renderer.unregisterFeature(this.sceneVelocity.feature.name);
      this.sceneVelocity.dispose();
      [this.sceneVelocity, this.sceneVelocityEnabled] = [undefined, false];
    }
    this.colorLutCache?.dispose();
    this.colorLutCache = undefined;
    this.historyPool?.dispose();
    this.historyPool = undefined;
  }
}

export interface KernelCapsuleShadowFrameState {
  readonly requested: number;
  readonly admitted: number;
  readonly capsules: Float32Array;
  readonly capsuleCount: number;
  readonly fallbacks: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>>;
  readonly hasShadowReceiver?: boolean;
}

function makeZeroCapsuleInspection(
  st: KernelCapsuleShadowFrameState,
  capsuleCount: number,
): CapsuleShadowInspection {
  return {
    requested: st.requested,
    admitted: st.admitted,
    capsuleCount,
    droppedCapsules: 0,
    fallbacks: st.fallbacks,
    tileCount: 0,
    tileOverflow: 0,
  };
}

function materialAssetHasShadowCaster(asset: unknown): boolean {
  if (!asset || typeof asset !== 'object' || !('passes' in asset)) return true;
  const passes = (asset as { readonly passes?: unknown }).passes;
  if (!Array.isArray(passes) || passes.length === 0) return true;
  return passes.some((p) => {
    if (!p || typeof p !== 'object') return false;
    const rec = p as {
      readonly passKind?: unknown;
      readonly renderState?: { readonly tags?: Readonly<Record<string, unknown>> };
    };
    return rec.passKind === 'shadow-caster' || rec.renderState?.tags?.LightMode === 'ShadowCaster';
  });
}

function entityHasCasterMaterial(
  materials: readonly unknown[],
  readAsset: ((h: unknown) => unknown) | undefined,
  ensureMaterial: ((h: unknown) => void) | undefined,
): boolean {
  if (materials.length === 0) return true;
  let okMat = false;
  for (let i = 0; i < materials.length; i++) {
    const h = materials[i];
    if (h === undefined || Number(h) <= 0) {
      okMat = true;
      continue;
    }
    ensureMaterial?.(h);
    if (!readAsset || materialAssetHasShadowCaster(readAsset(h))) okMat = true;
  }
  return okMat;
}

interface CapsuleQueryWorldLike {
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value?: {
      forEach(fn: (row: { readonly entity: unknown; get(c: unknown): unknown }) => void): void;
    };
  };
  get(entity: unknown, comp: unknown): { readonly ok: boolean; readonly value?: unknown };
  readonly assets?: { read?(h: unknown): { readonly ok: boolean; readonly value?: unknown } };
}

const EMPTY_CHANGED_IDS: readonly number[] = Object.freeze([]);
const EMPTY_FALLBACKS: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>> =
  Object.freeze({});

export class KernelCapsuleShadowTracker {
  private readonly suppressed = new Set<number>();
  private scratch = new Float32Array(64 * 8);
  state: KernelCapsuleShadowFrameState = {
    requested: 0,
    admitted: 0,
    capsules: new Float32Array(0),
    capsuleCount: 0,
    fallbacks: {},
  };

  isSuppressed(eNum: number): boolean {
    return this.suppressed.has(eNum);
  }

  clear(): void {
    this.suppressed.clear();
    this.state = {
      requested: 0,
      admitted: 0,
      capsules: this.scratch.subarray(0, 0),
      capsuleCount: 0,
      fallbacks: {},
    };
  }

  private appendCapsules(caps: Float32Array, total: number): number {
    const count = Math.floor(caps.length / 8);
    const needed = (total + count) * 8;
    if (this.scratch.length < needed) {
      const grown = new Float32Array(Math.max(needed, this.scratch.length * 2));
      grown.set(this.scratch.subarray(0, total * 8));
      this.scratch = grown;
    }
    this.scratch.set(caps.subarray(0, count * 8), total * 8);
    return total + count;
  }

  private diffSuppressed(next: ReadonlySet<number> | undefined): number[] {
    const changed: number[] = [];
    for (const prev of this.suppressed) if (!next?.has(prev)) changed.push(prev);
    if (next) for (const curr of next) if (!this.suppressed.has(curr)) changed.push(curr);
    this.suppressed.clear();
    if (next) for (const e of next) this.suppressed.add(e);
    return changed;
  }

  sync(params: {
    readonly world: unknown;
    readonly comps: {
      readonly CapsuleShadow: unknown;
      readonly MeshFilter: unknown;
      readonly MeshRenderer: unknown;
      readonly ShadowParticipation: unknown;
    };
    readonly isExcluded: (entity: unknown) => boolean;
    readonly hasDirectionalShadow: boolean;
    readonly forwardPrepassDisabled: boolean;
    readonly ensureMaterial?: ((h: unknown) => void) | undefined;
    readonly hasActiveSkin: (eNum: number) => boolean;
    readonly getCapsules: (eNum: number) => Float32Array | undefined;
  }): readonly number[] {
    const w = params.world as CapsuleQueryWorldLike;
    const q = w.query({
      with: [params.comps.CapsuleShadow],
      read: [params.comps.MeshFilter, params.comps.MeshRenderer],
    });
    let fallbacks: Partial<Record<CapsuleShadowFallbackReason, number>> | undefined;
    let [requested, admitted, totalCapsules] = [0, 0, 0];
    let nextSuppressed: Set<number> | undefined;
    if (q.ok && q.value) {
      q.value.forEach((row) => {
        const ent = row.entity;
        if (params.isExcluded(ent)) return;
        const sp = w.get(ent, params.comps.ShadowParticipation);
        if (sp.ok && (sp.value as { readonly cast?: boolean })?.cast === false) return;
        const mr = row.get(params.comps.MeshRenderer) as { readonly materials: readonly unknown[] };
        const hasCaster = entityHasCasterMaterial(
          mr.materials,
          (h) => {
            const r = w.assets?.read?.(h);
            return r?.ok ? r.value : undefined;
          },
          params.ensureMaterial,
        );
        requested += 1;
        const eNum = Number(ent);
        const reason = this.classifyEntity(params, hasCaster, eNum);
        if (reason) {
          fallbacks ??= {};
          fallbacks[reason] = (fallbacks[reason] ?? 0) + 1;
          return;
        }
        const caps = params.getCapsules(eNum);
        if (!caps || caps.length < 8) {
          fallbacks ??= {};
          fallbacks['no-shadow-capsules'] = (fallbacks['no-shadow-capsules'] ?? 0) + 1;
          return;
        }
        totalCapsules = this.appendCapsules(caps, totalCapsules);
        admitted += 1;
        nextSuppressed ??= new Set<number>();
        nextSuppressed.add(eNum);
      });
    }
    if (requested === 0 && this.suppressed.size === 0) {
      if (this.state.requested !== 0 || this.state.admitted !== 0) this.clear();
      return EMPTY_CHANGED_IDS;
    }
    const changed = this.diffSuppressed(nextSuppressed);
    const hasShadowReceiver = admitted > 0 ? this.hasReceiver(w, params) : true;
    this.state = {
      requested,
      admitted,
      capsules: this.scratch.subarray(0, totalCapsules * 8),
      capsuleCount: totalCapsules,
      fallbacks: fallbacks ?? EMPTY_FALLBACKS,
      hasShadowReceiver,
    };
    return changed;
  }

  private classifyEntity(
    params: {
      readonly forwardPrepassDisabled: boolean;
      readonly hasDirectionalShadow: boolean;
      readonly hasActiveSkin: (eNum: number) => boolean;
    },
    hasCaster: boolean,
    eNum: number,
  ): CapsuleShadowFallbackReason | undefined {
    if (params.forwardPrepassDisabled) return 'forward-prepass-disabled';
    if (!hasCaster) return 'no-shadow-caster-pass';
    if (!params.hasDirectionalShadow) return 'no-directional-shadow';
    if (!params.hasActiveSkin(eNum)) return 'not-skinned';
    return undefined;
  }

  private hasReceiver(
    w: CapsuleQueryWorldLike,
    params: {
      readonly comps: {
        readonly MeshFilter: unknown;
        readonly MeshRenderer: unknown;
        readonly ShadowParticipation: unknown;
      };
      readonly isExcluded: (entity: unknown) => boolean;
    },
  ): boolean {
    let found = false;
    const rq = w.query({
      read: [params.comps.MeshFilter, params.comps.MeshRenderer],
      optional: [params.comps.ShadowParticipation],
    });
    if (rq.ok && rq.value) {
      rq.value.forEach((row) => {
        if (found || params.isExcluded(row.entity)) return;
        const sp = row.get(params.comps.ShadowParticipation) as
          | { readonly receive?: boolean }
          | undefined;
        if (!sp || sp.receive !== false) found = true;
      });
    }
    return found;
  }
}

// Thin RenderGraph Slot Host & Typed Blackboard for optional pure-ESM Cordis render plugins.
// Holds ZERO static imports of optional render features or WGSL slices: unused plugins stay 0 B.

import {
  Context,
  type DescribedPlugin,
  definePlugin,
  PLUGIN_DESCRIPTOR,
  type Plugin,
  readPluginDescriptor,
  selectFallbackPlugin,
  type TargetCapability,
} from '@forgeax/engine-plugin/core';
import type { createOpaqueFogShaderCache } from '@forgeax/engine-shader/feature-atmosphere-sky';
import type {
  addLocalExposurePasses,
  LocalExposureResources,
} from '@forgeax/engine-shader/feature-auto-exposure';
import type { buildBloomDownsampleComputeShader } from '@forgeax/engine-shader/feature-bloom';
import type {
  addLensFlarePasses,
  LensPostResources,
} from '@forgeax/engine-shader/feature-camera-post-effects';
import type {
  addClusterLodDebugRasterPass,
  addClusterLodSelectPass,
  addGeometryRoutingDebugPass,
  buildClusterVisibilityViewportWgsl,
  RendererClusterLodState,
  resolveClusterLodTopologyOverlay,
} from '@forgeax/engine-shader/feature-cluster-lod';
import type {
  addStandardTypedShadowPasses,
  createForwardDirectionalShadowRouteAShaders,
  createForwardScreenDataShaders,
  evaluateTypedShadowFrameCache,
  importTypedShadowArrayTargets,
  KernelTypedShadowArrayPool,
} from '@forgeax/engine-shader/feature-csm-shadow';
import type {
  addDeferredForwardOnlyGbufferPass,
  addDeferredForwardOpaquePass,
  addDeferredGBufferPass,
  addDeferredLightingPass,
  addDeferredSceneDataPass,
  buildKernelDeferredGbufferWgsl,
  buildKernelDeferredLightingWgsl,
  downgradeDeferredGbufferTemporalToScene4Bgl,
} from '@forgeax/engine-shader/feature-deferred';
import type {
  addKernelDepthPyramidPasses,
  destroyKernelDepthPyramidShaders,
  extractProjectionNearFar,
} from '@forgeax/engine-shader/feature-hzb';
import type {
  computeEnvPmremMipCount,
  pmremCubeUvExtent,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
} from '@forgeax/engine-shader/feature-ibl-pmrem';
import type {
  addStandardOitPasses,
  buildKernel4BglPbrOitWgsl,
  buildKernelUniformPbrOitWgsl,
  createOitAccumulateColorTargets,
  createOitAccumulateDepthStencil,
  partitionFallbackTransparentOitDraws,
  registerOitCompositeShader,
} from '@forgeax/engine-shader/feature-oit';
import type {
  createPlanarMipDownsampleShader,
  recordPlanarPrefilterMipPasses,
} from '@forgeax/engine-shader/feature-planar-reflection';
import type {
  addMotionBlurPass,
  MotionBlurCapabilityOptions,
  MotionBlurResources,
} from '@forgeax/engine-shader/feature-scene-velocity';
import type {
  addKernelDeferredSsrPasses,
  addKernelSsrSceneColorHistoryCapturePass,
  importKernelForwardInlineSsrHistory,
  packSsrViewUbo,
} from '@forgeax/engine-shader/feature-ssr';
import type {
  addVisibilityBufferGBufferPasses,
  VisibilityBufferController,
} from '@forgeax/engine-shader/feature-vis-buffer';
import type {
  addVirtualShadowMapDebugViewportPass,
  addVirtualShadowMapPasses,
  RendererVirtualShadowMapState,
  resolveVirtualShadowMapTopologyOverlay,
} from '@forgeax/engine-shader/feature-vsm';
import type {
  AtmosphereSkyKernelFeatureHandle,
  AtmosphereSkyKernelFeatureOptions,
  AutoExposureKernelFeatureHandle,
  AutoExposureKernelFeatureOptions,
  BakedFieldKernelFeatureHandle,
  BakedFieldKernelFeatureOptions,
  CapsuleShadowKernelFeatureHandle,
  CapsuleShadowKernelFeatureOptions,
  DebugDrawKernelFeatureHandle,
  DebugDrawKernelFeatureOptions,
  DepthOfFieldKernelFeatureHandle,
  DepthOfFieldKernelFeatureOptions,
  DepthPyramidKernelFeatureHandle,
  DepthPyramidKernelFeatureOptions,
  DynamicGiKernelFeatureHandle,
  DynamicGiKernelFeatureOptions,
  FroxelVolumetricFogFeatureHandle,
  FroxelVolumetricFogFeatureOptions,
  GtaoKernelFeatureHandle,
  GtaoKernelFeatureOptions,
  KernelAssetApi,
  KernelDeferredSsrShaders,
  KernelDepthPyramidShaders,
  KernelOwnedAssetApi,
  KernelScreenAoShaders,
  LightShaftBloomKernelFeatureHandle,
  LightShaftBloomKernelFeatureOptions,
  LightShaftOcclusionKernelFeatureHandle,
  LightShaftOcclusionKernelFeatureOptions,
  MorphGeometryKernelFeatureHandle,
  MorphGeometryKernelFeatureOptions,
  OcclusionCullKernelFeatureHandle,
  OcclusionCullKernelFeatureOptions,
  OitCompositeKernelFeatureHandle,
  OitCompositeKernelFeatureOptions,
  PlanarReflectionKernelFeatureHandle,
  PlanarReflectionKernelFeatureOptions,
  PointsLinesKernelFeatureHandle,
  ProjectedDecalKernelFeatureHandle,
  ProjectedDecalKernelFeatureOptions,
  RenderKernelExecutionTarget,
  SceneVelocityKernelFeatureHandle,
  SceneVelocityKernelFeatureOptions,
  SsgiKernelFeatureHandle,
  SsgiKernelFeatureOptions,
  SsrKernelFeatureHandle,
  SsrKernelFeatureOptions,
  StereoCompositeKernelFeatureHandle,
  StereoCompositeKernelFeatureOptions,
  SubsurfaceScatterKernelFeatureHandle,
  SubsurfaceScatterKernelFeatureOptions,
  TaaKernelFeatureHandle,
  TaaKernelFeatureOptions,
  TemporalUpscalerKernelFeatureHandle,
  TemporalUpscalerKernelFeatureOptions,
  VfxKernelFeatureHandle,
  VfxKernelFeatureOptions,
} from '@forgeax/engine-shader/kernel-frame';
import {
  resolveFloat16Filterable,
  resolveR16FloatRenderable,
  resolveRg16FloatRenderable,
  resolveRgba16FloatRenderable,
  resolveSupportsCubeArrayDepth,
  resolveSupportsStorageTexture,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelAssetApi as ContractKernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_R8_UNORM, TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import type { KernelError, Result } from '../errors.js';
import type { TextureId } from '../handles.js';
import type {
  OutlineKernelFeatureHandle,
  OutlineKernelFeatureOptions,
} from '../pipeline/features/outline-feature.js';
import type {
  SmaaKernelFeatureHandle,
  SmaaKernelFeatureOptions,
} from '../pipeline/features/smaa-feature.js';

export interface SurfaceCacheDebugWgsl {
  readonly common: string;
  readonly directCommon: string;
  readonly cards3dVis?: string | undefined;
}

export interface HzbCoreWgsl {
  readonly seed: string;
  readonly seedMsaa: string;
  readonly reduce: string;
}

export interface HzbSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: DepthPyramidKernelFeatureOptions,
  ) => Result<DepthPyramidKernelFeatureHandle, KernelError>;
  readonly createShaders: (
    assets: KernelAssetApi,
    supportsCompute: boolean,
  ) => Result<KernelDepthPyramidShaders, KernelError>;
  readonly destroyShaders?: typeof destroyKernelDepthPyramidShaders | undefined;
  readonly addDepthPyramidPasses?: typeof addKernelDepthPyramidPasses | undefined;
  readonly extractProjectionNearFar?: typeof extractProjectionNearFar | undefined;
  readonly hzbCoreWgsl?: HzbCoreWgsl | undefined;
}

export interface SsaoSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: GtaoKernelFeatureOptions,
  ) => Result<GtaoKernelFeatureHandle, KernelError>;
  readonly createScreenAoShaders: (
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    supportsCompute: boolean,
  ) => Result<KernelScreenAoShaders, KernelError>;
  readonly ssaoFullDepthWgsl?: string | undefined;
}

export interface SsrSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: SsrKernelFeatureOptions,
  ) => Result<SsrKernelFeatureHandle, KernelError>;
  readonly createDeferredSsrShaders: (
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    supportsCompute: boolean,
  ) => Result<KernelDeferredSsrShaders, KernelError>;
  readonly addDeferredSsrPasses?: typeof addKernelDeferredSsrPasses | undefined;
  readonly addSceneColorHistoryCapturePass?:
    | typeof addKernelSsrSceneColorHistoryCapturePass
    | undefined;
  readonly importForwardInlineSsrHistory?: typeof importKernelForwardInlineSsrHistory | undefined;
  readonly packSsrViewUbo?: typeof packSsrViewUbo | undefined;
  readonly ssrHistoryCopyWgsl?: string | undefined;
}

export interface BloomWgslBundle {
  readonly prefilter: string;
  readonly extractH: string;
  readonly blurH: string;
  readonly blurV: string;
  readonly downsample4: string;
  readonly buildDownsampleCompute: typeof buildBloomDownsampleComputeShader;
}

export interface BloomSlotFactory {
  readonly enabled: true;
  readonly addLensFlarePasses?: typeof addLensFlarePasses | undefined;
  readonly createLensPostResources?:
    | ((assets: KernelAssetApi, hdrFormat: GPUTextureFormat) => LensPostResources)
    | undefined;
  readonly bloomWgsl?: BloomWgslBundle | undefined;
}

export interface MotionBlurSlotFactory {
  readonly enabled: true;
  readonly addPass?: typeof addMotionBlurPass | undefined;
  readonly createResources?:
    | ((
        assets: KernelAssetApi,
        hdrFormat: GPUTextureFormat,
        options?: MotionBlurCapabilityOptions,
      ) => MotionBlurResources)
    | undefined;
}

export interface VisBufferSlotFactory {
  readonly enabled: true;
  readonly addGBufferPasses?: typeof addVisibilityBufferGBufferPasses | undefined;
  readonly createController?:
    | ((
        kernel: ConstructorParameters<typeof VisibilityBufferController>[0],
        assets: KernelAssetApi,
      ) => VisibilityBufferController)
    | undefined;
}

export interface AtmosphereSkySlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: AtmosphereSkyKernelFeatureOptions,
  ) => Result<AtmosphereSkyKernelFeatureHandle, KernelError>;
  readonly createOpaqueFogShaderCache?: typeof createOpaqueFogShaderCache | undefined;
}

export interface AutoExposureSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: AutoExposureKernelFeatureOptions,
  ) => Result<AutoExposureKernelFeatureHandle, KernelError>;
  readonly addLocalExposurePasses?: typeof addLocalExposurePasses | undefined;
  readonly createLocalExposureResources?:
    | ((assets: KernelOwnedAssetApi) => LocalExposureResources)
    | undefined;
}

export interface OitProvidersBundle {
  readonly build4BglOit: typeof buildKernel4BglPbrOitWgsl;
  readonly buildUniformOit: typeof buildKernelUniformPbrOitWgsl;
  readonly unlitOitWgsl: string;
  readonly fragmentEntry: string;
  readonly premulFragmentEntry: string;
  readonly createAccumulateColorTargets: typeof createOitAccumulateColorTargets;
  readonly createAccumulateDepthStencil: typeof createOitAccumulateDepthStencil;
  readonly registerComposite: typeof registerOitCompositeShader;
}

export interface OitSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: OitCompositeKernelFeatureOptions,
  ) => Result<OitCompositeKernelFeatureHandle, KernelError>;
  readonly addStandardOitPasses?: typeof addStandardOitPasses | undefined;
  readonly partitionFallbackTransparentOitDraws?:
    | typeof partitionFallbackTransparentOitDraws
    | undefined;
  readonly oitProviders?: OitProvidersBundle | undefined;
}

export interface PlanarReflectionSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: PlanarReflectionKernelFeatureOptions,
  ) => Result<PlanarReflectionKernelFeatureHandle, KernelError>;
  readonly createMipDownsampleShader?: typeof createPlanarMipDownsampleShader | undefined;
  readonly recordPrefilterMipPasses?: typeof recordPlanarPrefilterMipPasses | undefined;
  readonly depthPrefilterWgsl?: string | undefined;
}

export interface LightShaftsSlotFactory {
  readonly createOcclusionFeature: (
    assets: KernelOwnedAssetApi,
    options?: LightShaftOcclusionKernelFeatureOptions,
  ) => Result<LightShaftOcclusionKernelFeatureHandle, KernelError>;
  readonly createBloomFeature: (
    assets: KernelOwnedAssetApi,
    options?: LightShaftBloomKernelFeatureOptions,
  ) => Result<LightShaftBloomKernelFeatureHandle, KernelError>;
}

export interface CustomRtWgslBuilders {
  readonly buildHitEval: (spec: {
    readonly helperWgsl: string;
    readonly extraTexWgsl?: string | undefined;
    readonly extraVec4Count: number;
    readonly timeSlot?: number | undefined;
    readonly hasFinishSurface: boolean;
    readonly hasSubsurfaceField: boolean;
  }) => string | undefined;
  readonly buildWpoDeform: (spec: {
    readonly vertexHelperWgsl: string;
    readonly extraVec4Count: number;
    readonly timeSlot?: number | undefined;
  }) => string | undefined;
}

export interface DynamicGiSlotFactory {
  readonly createFeature: (
    assets: KernelAssetApi,
    options: DynamicGiKernelFeatureOptions,
  ) => Result<DynamicGiKernelFeatureHandle, KernelError>;
  readonly surfaceCacheDebugWgsl?: SurfaceCacheDebugWgsl | undefined;
  readonly hwrtDirShadowWgsl?: { readonly trace: string; readonly filter: string } | undefined;
  readonly customRtBuilders?: CustomRtWgslBuilders | undefined;
}

export interface MarkerSlotFactory {
  readonly enabled: true;
}

export interface WaterSlwSlotFactory {
  readonly createShaders: (
    assets: Pick<KernelAssetApi, 'registerShaderProgram' | 'destroyShaderProgram'>,
    hdrFormat: GPUTextureFormat,
  ) => Result<import('../render-paths/stages/targets.js').KernelWaterSlwShaders, KernelError>;
}

export interface DeferredPipelineSlotFactory {
  readonly addGBufferPass: typeof addDeferredGBufferPass;
  readonly addLightingPass: typeof addDeferredLightingPass;
  readonly addForwardOpaquePass: typeof addDeferredForwardOpaquePass;
  readonly addForwardOnlyGbufferPass: typeof addDeferredForwardOnlyGbufferPass;
  readonly addSceneDataPass: typeof addDeferredSceneDataPass;
  readonly buildDeferredLightingWgsl: typeof buildKernelDeferredLightingWgsl;
  readonly buildDeferredGbufferWgsl?: typeof buildKernelDeferredGbufferWgsl | undefined;
  readonly downgradeDeferredGbufferTemporal?:
    | typeof downgradeDeferredGbufferTemporalToScene4Bgl
    | undefined;
}

export interface CsmShadowSlotFactory {
  readonly addTypedShadowPasses: typeof addStandardTypedShadowPasses;
  readonly importTypedShadowTargets: typeof importTypedShadowArrayTargets;
  readonly evaluateTypedShadowFrameCache: typeof evaluateTypedShadowFrameCache;
  readonly createTypedShadowArrayPool: () => KernelTypedShadowArrayPool;
  readonly forwardShadowProjectionWgsl?: string | undefined;
  readonly createForwardRouteAShaders?:
    | typeof createForwardDirectionalShadowRouteAShaders
    | undefined;
  readonly createForwardRouteBShaders?: typeof createForwardScreenDataShaders | undefined;
}

export interface VsmSlotFactory {
  readonly enabled: true;
  readonly createRendererState?:
    | ((
        kernel: ConstructorParameters<typeof RendererVirtualShadowMapState>[0],
        assets: ConstructorParameters<typeof RendererVirtualShadowMapState>[1],
      ) => RendererVirtualShadowMapState)
    | undefined;
  readonly addPasses?: typeof addVirtualShadowMapPasses | undefined;
  readonly addDebugViewportPass?: typeof addVirtualShadowMapDebugViewportPass | undefined;
  readonly resolveTopologyOverlay?: typeof resolveVirtualShadowMapTopologyOverlay | undefined;
}

export interface IblPmremSlotFactory {
  readonly prefilterEnvironmentCubemapRgb32f: typeof prefilterEnvironmentCubemapRgb32f;
  readonly prefilterEnvironmentCubemapRgba16f: typeof prefilterEnvironmentCubemapRgba16f;
  readonly computeEnvPmremMipCount: typeof computeEnvPmremMipCount;
  readonly pmremCubeUvExtent: typeof pmremCubeUvExtent;
  readonly iblPrefilterPmremWgsl: string;
}

export interface PhysicalMaterialLobeSlotFactory {
  readonly wgsl: string;
}

export interface TransmissionMaterialSlotFactory {
  readonly thinTranslucentWgsl: string;
  readonly transmissionWgsl: string;
}

export interface HairEyeClothMaterialSlotFactory {
  readonly hairWgsl: string;
  readonly eyeWgsl: string;
  readonly clothWgsl: string;
  readonly subsurfaceWgsl: string;
  readonly preintegratedSkinWgsl: string;
}

export interface ClusterLodSlotFactory {
  readonly enabled: true;
  readonly createRendererState: (
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    supportsGpu: () => boolean,
  ) => RendererClusterLodState;
  readonly addSelectPass: typeof addClusterLodSelectPass;
  readonly addDebugRasterPass: typeof addClusterLodDebugRasterPass;
  readonly addGeometryRoutingDebugPass: typeof addGeometryRoutingDebugPass;
  readonly resolveTopologyOverlay: typeof resolveClusterLodTopologyOverlay;
  readonly buildClusterVisibilityViewportWgsl: typeof buildClusterVisibilityViewportWgsl;
}

/** Closed union of optional rendering slots hosted by the Thin RenderGraph Slot Host. */
export interface RenderPluginSlotMap {
  readonly hzb: HzbSlotFactory;
  readonly ssao: SsaoSlotFactory;
  readonly 'dynamic-gi': DynamicGiSlotFactory;
  readonly ssgi: (
    assets: KernelAssetApi,
    options?: SsgiKernelFeatureOptions,
  ) => Result<SsgiKernelFeatureHandle, KernelError>;
  readonly 'temporal-upscaler': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: TemporalUpscalerKernelFeatureOptions,
  ) => Result<TemporalUpscalerKernelFeatureHandle, KernelError>;
  readonly taa: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: TaaKernelFeatureOptions,
  ) => Result<TaaKernelFeatureHandle, KernelError>;
  readonly smaa: (
    assets: ContractKernelAssetApi,
    options?: SmaaKernelFeatureOptions,
  ) => Result<SmaaKernelFeatureHandle, KernelError>;
  readonly ssr: SsrSlotFactory;
  readonly 'volumetric-fog': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: FroxelVolumetricFogFeatureOptions,
  ) => Result<FroxelVolumetricFogFeatureHandle, KernelError>;
  readonly 'atmosphere-sky': AtmosphereSkySlotFactory;
  readonly 'auto-exposure': AutoExposureSlotFactory;
  readonly dof: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: DepthOfFieldKernelFeatureOptions,
  ) => Result<DepthOfFieldKernelFeatureHandle, KernelError>;
  readonly 'light-shafts': LightShaftsSlotFactory;
  readonly 'capsule-shadow': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: CapsuleShadowKernelFeatureOptions,
  ) => Result<CapsuleShadowKernelFeatureHandle, KernelError>;
  readonly decals: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: ProjectedDecalKernelFeatureOptions,
  ) => Result<ProjectedDecalKernelFeatureHandle, KernelError>;
  readonly 'planar-reflection': PlanarReflectionSlotFactory;
  readonly sss: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: SubsurfaceScatterKernelFeatureOptions,
  ) => Result<SubsurfaceScatterKernelFeatureHandle, KernelError>;
  readonly oit: OitSlotFactory;
  readonly 'occlusion-cull': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    pyramid: DepthPyramidKernelFeatureHandle,
    options?: OcclusionCullKernelFeatureOptions,
  ) => Result<OcclusionCullKernelFeatureHandle, KernelError>;
  readonly 'morph-geometry': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: MorphGeometryKernelFeatureOptions,
  ) => Result<MorphGeometryKernelFeatureHandle, KernelError>;
  readonly 'debug-draw': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options: DebugDrawKernelFeatureOptions,
  ) => Result<DebugDrawKernelFeatureHandle, KernelError>;
  readonly 'scene-velocity': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: SceneVelocityKernelFeatureOptions,
  ) => Result<SceneVelocityKernelFeatureHandle, KernelError>;
  readonly outline: (
    assets: ContractKernelAssetApi,
    options?: OutlineKernelFeatureOptions,
  ) => Result<OutlineKernelFeatureHandle, KernelError>;
  readonly 'stereo-xr': (
    assets: KernelAssetApi,
    options?: StereoCompositeKernelFeatureOptions,
  ) => Result<StereoCompositeKernelFeatureHandle, KernelError>;
  readonly 'baked-field': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: BakedFieldKernelFeatureOptions,
  ) => Result<BakedFieldKernelFeatureHandle, KernelError>;
  readonly vfx: (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: VfxKernelFeatureOptions,
  ) => Result<VfxKernelFeatureHandle, KernelError>;
  readonly 'points-lines': (
    assets: KernelAssetApi & KernelOwnedAssetApi,
    options?: { readonly hdrFormat?: GPUTextureFormat | undefined },
  ) => Result<PointsLinesKernelFeatureHandle, KernelError>;
  readonly bloom: BloomSlotFactory;
  readonly 'motion-blur': MotionBlurSlotFactory;
  readonly clouds: MarkerSlotFactory;
  readonly vsm: VsmSlotFactory;
  readonly 'cluster-lod': ClusterLodSlotFactory;
  readonly 'vis-buffer': VisBufferSlotFactory;
  readonly 'water-slw': WaterSlwSlotFactory;
  readonly deferred: DeferredPipelineSlotFactory;
  readonly 'csm-shadow': CsmShadowSlotFactory;
  readonly 'ibl-pmrem': IblPmremSlotFactory;
  readonly 'material-clearcoat': PhysicalMaterialLobeSlotFactory;
  readonly 'material-sheen': PhysicalMaterialLobeSlotFactory;
  readonly 'material-anisotropy': PhysicalMaterialLobeSlotFactory;
  readonly 'material-iridescence': PhysicalMaterialLobeSlotFactory;
  readonly 'material-transmission': TransmissionMaterialSlotFactory;
  readonly 'material-hair-eye-cloth': HairEyeClothMaterialSlotFactory;
  readonly 'physical-material-extensions': MarkerSlotFactory;
}

export type RenderPluginSlotName = keyof RenderPluginSlotMap;
export type FallbackTextureKind = 'white-r8' | 'white-rgba8' | 'black-rgba8';

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    renderSlots: RenderPluginSlotRegistry;
  }
}

/** Per-renderer slot registry and lazy 1x1 fallback texture owner. */
export class RenderPluginSlotRegistry {
  private readonly factories = new Map<RenderPluginSlotName, unknown>();
  private readonly slotListeners = new Map<RenderPluginSlotName, Array<() => void>>();
  private readonly fallbackTextures = new Map<FallbackTextureKind, TextureId>();
  private readonly pluginIds = new Set<string>();
  private readonly disposers: Array<() => void> = [];
  private attachedContext: Context | undefined;
  private fallbackOwner: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'> | undefined;

  register<K extends RenderPluginSlotName>(slot: K, factory: RenderPluginSlotMap[K]): void {
    this.factories.set(slot, factory);
    const listeners = this.slotListeners.get(slot);
    if (listeners !== undefined) {
      this.slotListeners.delete(slot);
      for (const fn of listeners) fn();
    }
  }

  onSlotRegistered(slot: RenderPluginSlotName, fn: () => void): void {
    if (this.factories.has(slot)) {
      fn();
      return;
    }
    const list = this.slotListeners.get(slot);
    if (list !== undefined) list.push(fn);
    else this.slotListeners.set(slot, [fn]);
  }

  get<K extends RenderPluginSlotName>(slot: K): RenderPluginSlotMap[K] | undefined {
    return this.factories.get(slot) as RenderPluginSlotMap[K] | undefined;
  }

  has(slot: RenderPluginSlotName): boolean {
    return this.factories.has(slot);
  }

  unregister(slot: RenderPluginSlotName): boolean {
    return this.factories.delete(slot);
  }

  markPluginInstalled(id: string): void {
    this.pluginIds.add(id);
  }

  hasPlugin(id: string): boolean {
    return this.pluginIds.has(id);
  }

  listSlots(): readonly RenderPluginSlotName[] {
    return [...this.factories.keys()].sort();
  }

  listPlugins(): readonly string[] {
    return [...this.pluginIds].sort();
  }

  /** Attach an externally owned Cordis root Context so `dispose()` tears down its Fiber tree. */
  attachPluginContext(ctx: Context): void {
    this.attachedContext = ctx;
  }

  /** Return the attached Cordis root Context (lazily created for synchronous mounts). */
  get pluginContext(): Context {
    if (this.attachedContext === undefined) {
      const ctx = new Context();
      ctx.provide('renderSlots', this);
      this.attachedContext = ctx;
    }
    return this.attachedContext;
  }

  onDispose(cleanup: () => void): void {
    this.disposers.push(cleanup);
  }

  /** Lazily creates and caches a 1x1 fallback binding texture for absent optional plugins. */
  ensureFallbackTexture(
    assets: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'>,
    kind: FallbackTextureKind,
  ): TextureId | undefined {
    const existing = this.fallbackTextures.get(kind);
    if (existing !== undefined) return existing;
    this.fallbackOwner = assets;
    const isR8 = kind === 'white-r8';
    const data = isR8
      ? new Uint8Array([255])
      : kind === 'white-rgba8'
        ? new Uint8Array([255, 255, 255, 255])
        : new Uint8Array([0, 0, 0, 255]);
    const res = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: isR8 ? TEXTURE_FORMAT_R8_UNORM : TEXTURE_FORMAT_RGBA8_UNORM,
        usage: 0x06,
        label: `kernel.slot-fallback.${kind}`,
      },
      data,
    );
    if (!res.ok) return undefined;
    this.fallbackTextures.set(kind, res.value);
    return res.value;
  }

  dispose(): void {
    const ctx = this.attachedContext;
    this.attachedContext = undefined;
    if (ctx !== undefined) {
      void ctx.fiber.dispose();
    }
    for (let i = this.disposers.length - 1; i >= 0; i -= 1) {
      this.disposers[i]?.();
    }
    this.disposers.length = 0;
    const assets = this.fallbackOwner;
    if (assets !== undefined) {
      for (const texId of this.fallbackTextures.values()) {
        assets.destroyTexture(texId);
      }
    }
    this.fallbackTextures.clear();
    this.fallbackOwner = undefined;
    this.factories.clear();
    this.pluginIds.clear();
  }
}

/** L0 kernel-level Cordis plugin providing `ctx.renderSlots` for unified `definePlugin` render plugins. */
export function renderKernelPlugin(
  slots: RenderPluginSlotRegistry,
): DescribedPlugin<Plugin.Object> {
  return definePlugin(
    {
      id: 'forgeax.kernel.render-kernel',
      displayName: 'Render Kernel',
      realm: 'render',
      tier: 'kernel',
      origin: 'engine',
    },
    {
      name: 'forgeax.kernel.render-kernel',
      apply(ctx) {
        ctx.provide('renderSlots', slots);
      },
    },
  );
}

/** Browser baseline capabilities: no hardware `'ray-query'` or `'xr'`. */
export const DEFAULT_BROWSER_TARGET_CAPABILITIES: readonly TargetCapability[] = Object.freeze([
  'webgpu',
  'compute',
  'workers',
  'webaudio',
  'dom',
]);

/** WeChat Mini Game baseline capabilities: no `'ray-query'`, no `'xr'`, no DOM. */
export const DEFAULT_WECHAT_TARGET_CAPABILITIES: readonly TargetCapability[] = Object.freeze([
  'webgpu',
  'wechat-minigame',
]);

/** Desktop native baseline capabilities including hardware `'ray-query'`. */
export const DEFAULT_DESKTOP_TARGET_CAPABILITIES: readonly TargetCapability[] = Object.freeze([
  'webgpu',
  'compute',
  'ray-query',
  'native-fs',
  'webaudio',
]);

/** Attach lazy slot-backed WGSL lookups for optional features (`dynamic-gi`, `ssao`, `hzb`). */
export function withSlotWgslProviders<T extends object>(
  slots: RenderPluginSlotRegistry,
  base: T,
): T & {
  readonly getHwrtDirShadowWgsl: () =>
    | { readonly trace: string; readonly filter: string }
    | undefined;
  readonly getSsaoFullDepthWgsl: () => string | undefined;
  readonly getHzbCoreWgsl: () => HzbCoreWgsl | undefined;
  readonly getBloomWgsl: () => BloomWgslBundle | undefined;
  readonly getSsrHistoryCopyWgsl: () => string | undefined;
  readonly getForwardShadowProjectionWgsl: () => string | undefined;
  readonly getBuildDeferredLightingWgsl: () => typeof buildKernelDeferredLightingWgsl | undefined;
  readonly getBuildDeferredGbufferWgsl: () => typeof buildKernelDeferredGbufferWgsl | undefined;
  readonly getDowngradeDeferredGbufferTemporal: () =>
    | typeof downgradeDeferredGbufferTemporalToScene4Bgl
    | undefined;
  readonly getOitProviders: () => OitProvidersBundle | undefined;
} {
  return {
    ...base,
    getHwrtDirShadowWgsl: () => slots.get('dynamic-gi')?.hwrtDirShadowWgsl,
    getSsaoFullDepthWgsl: () => slots.get('ssao')?.ssaoFullDepthWgsl,
    getHzbCoreWgsl: () => slots.get('hzb')?.hzbCoreWgsl,
    getBloomWgsl: () => slots.get('bloom')?.bloomWgsl,
    getSsrHistoryCopyWgsl: () => slots.get('ssr')?.ssrHistoryCopyWgsl,
    getForwardShadowProjectionWgsl: () => slots.get('csm-shadow')?.forwardShadowProjectionWgsl,
    getBuildDeferredLightingWgsl: () => slots.get('deferred')?.buildDeferredLightingWgsl,
    getBuildDeferredGbufferWgsl: () => slots.get('deferred')?.buildDeferredGbufferWgsl,
    getDowngradeDeferredGbufferTemporal: () =>
      slots.get('deferred')?.downgradeDeferredGbufferTemporal,
    getOitProviders: () => slots.get('oit')?.oitProviders,
  };
}

/** Build `StandardResourceCapabilities` directly from a kernel target with lazy slot WGSL providers. */
export function resolveStandardSlotCapabilities(
  slots: RenderPluginSlotRegistry,
  kernel: Parameters<typeof resolveSupportsCubeArrayDepth>[0] & {
    readonly prefersSpecializedOpaquePbr?: boolean | undefined;
    readonly supportsShaderF16?: boolean | undefined;
  },
) {
  return createStandardSlotCapabilities(slots, kernel, {
    supportsCubeArrayDepth: resolveSupportsCubeArrayDepth(kernel),
    float16Filterable: resolveFloat16Filterable(kernel),
    r16floatRenderable: resolveR16FloatRenderable(kernel),
    rg16floatRenderable: resolveRg16FloatRenderable(kernel),
    rgba16floatRenderable: resolveRgba16FloatRenderable(kernel),
    supportsStorageTexture: resolveSupportsStorageTexture(kernel),
  });
}

/** Build `StandardResourceCapabilities` with lazy slot-backed WGSL providers. */
export function createStandardSlotCapabilities(
  slots: RenderPluginSlotRegistry,
  kernel: {
    readonly prefersSpecializedOpaquePbr?: boolean | undefined;
    readonly supportsShaderF16?: boolean | undefined;
  },
  flags: {
    readonly supportsCubeArrayDepth: boolean;
    readonly float16Filterable: boolean;
    readonly r16floatRenderable: boolean;
    readonly rg16floatRenderable: boolean;
    readonly rgba16floatRenderable: boolean;
    readonly supportsStorageTexture: boolean;
  },
) {
  return withSlotWgslProviders(slots, {
    specializeOpaquePbr: kernel.prefersSpecializedOpaquePbr,
    shaderF16: kernel.supportsShaderF16,
    supportsCubeArrayDepth: flags.supportsCubeArrayDepth,
    float16Filterable: flags.float16Filterable,
    r16floatRenderable: flags.r16floatRenderable,
    rg16floatRenderable: flags.rg16floatRenderable,
    rgba16floatRenderable: flags.rgba16floatRenderable,
    supportsStorageTexture: flags.supportsStorageTexture,
  });
}

function registerSyncPluginFiber(ctx: Context, plugin: Plugin): void {
  const descriptor = readPluginDescriptor(plugin);
  const name =
    typeof plugin === 'object' && plugin !== null && 'name' in plugin
      ? String((plugin as { readonly name?: unknown }).name ?? '')
      : typeof plugin === 'function'
        ? plugin.name
        : (descriptor?.id ?? 'anonymous');
  const marker: Plugin.Object = {
    name: name || descriptor?.id || 'anonymous',
    inject: ['renderSlots'],
    apply() {},
  };
  if (descriptor !== undefined) {
    Object.defineProperty(marker, PLUGIN_DESCRIPTOR, {
      value: descriptor,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  ctx.plugin(marker);
}

/**
 * Synchronously apply pure Cordis `definePlugin` render plugins into `slots` for hosts whose
 * factory API cannot return a Promise (`KernelRenderHost.create`, `ThinRendererFacade`), while
 * recording matching Fiber descriptors on `slots.pluginContext`. Async callers should prefer
 * `mountPlugins(ctx, plugins, capabilities)` directly from `@forgeax/engine-plugin/core`.
 */
export function mountRenderPluginsSync(
  slots: RenderPluginSlotRegistry,
  plugins: readonly Plugin[],
  capabilities:
    | ReadonlySet<TargetCapability>
    | readonly TargetCapability[] = DEFAULT_BROWSER_TARGET_CAPABILITIES,
): readonly Plugin[] {
  const selected = selectFallbackPlugin(plugins, capabilities);
  const rootCtx = slots.pluginContext;
  const applyOne = (plugin: Plugin): void => {
    const syncCtx = {
      renderSlots: slots,
      plugin(child: Plugin) {
        applyOne(child);
        return undefined as never;
      },
      effect(cleanup: () => void) {
        slots.onDispose(cleanup);
      },
    };
    const res =
      typeof plugin === 'function'
        ? (plugin as (ctx: unknown) => unknown)(syncCtx)
        : (plugin as Plugin.Object).apply(syncCtx as never, undefined);
    if (res !== null && typeof res === 'object' && 'catch' in res) {
      void (res as Promise<unknown>).catch(() => undefined);
    }
    const id = readPluginDescriptor(plugin)?.id;
    if (id !== undefined) slots.markPluginInstalled(id);
    registerSyncPluginFiber(rootCtx, plugin);
  };
  for (const plugin of selected) {
    applyOne(plugin);
  }
  return selected;
}

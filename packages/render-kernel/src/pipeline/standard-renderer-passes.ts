import { clusterTriangleIds } from './cluster-triangle-ids.js';
import { activeForwardDecals, resolveDecalRoute } from './forward-decal-route.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
import {
  buildStandardTopologyMemoInput,
  StandardTopologyMemoizer,
} from './standard-topology-memo.js';
// Internal pass preparation, shadow planning, uniform packing, format-shader cache,
// and planar capture helpers for KernelStandardSceneRenderer.

import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type {
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
  KernelStandardPlanarCaptureInput,
  KernelStandardPointShadowState,
  KernelStandardShadowAtlasState,
  KernelStandardSpotShadowState,
  KernelUniformFallbackDraw,
} from '@forgeax/engine-shader/kernel-srp';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  type BloomBlurUboBank,
  buildPlanarExtraBindings,
  buildStandardTopologyKey,
  CONTACT_SHADOW_UBO_FLOATS,
  canMergeDirectForwardOutput,
  computeCascadeSplitBounds,
  computePointShadowFaceMatricesReverseZ,
  computeSingleCascadeMatrix,
  computeSpotShadowMatrixReverseZ,
  computeTexelSnappedCascades,
  createBloomBlurUboBank,
  createCsmRetainedState,
  createForwardDirectionalShadowRouteAShaders,
  createForwardScreenDataShaders,
  createKernelDeferredSsrShaders,
  createKernelDepthPyramidShaders,
  createOpaqueFogShaderCache,
  createTexelSnappedCsmScratch,
  EMPTY_LENS_POST_HANDLES,
  EMPTY_MOTION_BLUR_HANDLES,
  encodeDirectOutputClearColor,
  encodePlanarCaptureGeometryPass,
  evaluateTypedShadowFrameCache,
  extractCameraFrustumRays,
  FALLBACK_SCENE_UBO_FLOATS,
  FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS,
  FORWARD_SHADOW_PROJ_UBO_FLOATS,
  type ForwardDirectionalShadowRouteAShaders,
  type ForwardScreenDataShaders,
  type ForwardScreenShadowConfig,
  formatClusterLodShadowCacheKey,
  forwardShadowFilter,
  getOrRegisterFallbackBiasedOrCustomShader,
  HWRT_DIR_SHADOW_UBO_FLOATS,
  hasRenderableDebugLines,
  isCameraReflected,
  isDirectionalShadowCaster,
  isSimpleMobileView,
  isVirtualShadowMapOptionEnabled,
  type KernelDeferredSsrShaders,
  type KernelDepthPyramidShaders,
  KernelShadowCacheController,
  KernelTypedShadowArrayCache,
  KernelTypedShadowArrayPool,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  type LensPostFrameHandles,
  LensPostResources,
  LocalExposureResources,
  MAX_CSM_ARRAY_LAYERS,
  type MotionBlurFrameHandles,
  MotionBlurResources,
  needsForwardInDeferred,
  normalizeSceneScale,
  type OpaqueFogShaderCache,
  overlayFrameShaders,
  packBackgroundCubeUniform,
  packContactShadowUniform,
  packFallbackSceneUniform,
  packForwardScreenSkylightUbo,
  packHwrtDirShadowUniform,
  packStandardCascadeSplits,
  packStandardOutputV2FrameUniforms,
  packStandardViewTailUniforms,
  packViewUnprojectParams,
  partitionFallbackTransparentOitDraws,
  planForwardPunctualShadows,
  populateFallbackLightingInto,
  recordPlanarCaptureBackground,
  recordPreviousUnjitteredViewProj,
  resolveBloomQualityLevel,
  resolveClusterLodTopologyOverlay,
  resolveContactShadowLight,
  resolveForwardVisibility,
  resolveRenderScaledExtent,
  resolveSceneFormatShaderOverrides,
  resolveStandardOutputV2Route,
  resolveStandardSampleCount,
  resolveStandardShadowBiases,
  resolveVirtualShadowMapTopologyOverlay,
  type ShadowCacheInspection,
  syncHostVisibleAndTemporalFrame,
  WGSL_FORWARD_SHADOW_PROJECTION,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
} from '@forgeax/engine-shader/kernel-srp';
import type { FrameRecorder } from '../command-stream.js';
import { gpuTextureFormatToCode, TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../handles.js';
import {
  LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
  LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
  LAYOUT_FAMILY_SCENE_4BGL,
  VIEW_UNIFORM_SLOT_STRIDE,
} from '../pso-key.js';
import { compileOrReuseSrpKernelGraph } from '../srp/index.js';
import { resolveStandardDepthFormat } from '../srp/stages/targets.js';
import type {
  KernelClusterFallbackTextureMeta,
  KernelClusterLightingStats,
} from './cluster-lighting.js';
import { createKernelHdrpAoShaders, type KernelHdrpAoShaders } from './features/gtao-feature.js';
import { packPlanarDepthPrefilterUbo } from './features/planar-reflection-feature.js';
import { packForwardScreenShadowUniformBuffer } from './forward-shadow-uniform-pack.js';
import {
  createStandardOutputV2ParamsBuffer,
  packTonemapOutputUbo,
  type StandardOutputV2ParamsScratch,
  type StandardOutputV2RoutePlan,
  supportsPackedSceneHdrFormat,
  TONEMAP_OUTPUT_UBO_FLOATS,
} from './output-effects.js';
import {
  resolveBackgroundPassExposure,
  resolveViewUniformExposure,
  StandardPreExposureController,
} from './pre-exposure.js';
import {
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
} from './shaders.js';
import {
  KERNEL_VIEW_LUMEN_OPAQUE_GI_BIT,
  KERNEL_VIEW_LUMEN_OPAQUE_REFL_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_SSR_BIT,
  KernelViewUniform,
} from './shared-shaders.js';
import {
  resolveStandardFormatShaderSource,
  type StandardFormatShaderKind,
} from './standard-format-shaders.js';
import type { KernelStandardGraphTopology } from './standard-graph.js';
import {
  disposeStandardPassShaderCaches,
  StandardClusterLightingController,
  selectStandardFallbackDraws,
} from './standard-renderer-cluster.js';
import {
  CachedDepthTextureSlot,
  computeShadowAtlasLayout,
  copyPrevShadowStateForPlanar,
  DEBUG_LINES_LAYOUT,
  DEFAULT_GROUND,
  DEFAULT_SKY,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
  resolveEffectiveShadowTileDim,
  resolveSupportsDepth32FloatStencil8,
  resolveSupportsRg11b10ufloatRenderable,
  resolveTopologyCsmArrayLayers,
  type ShadowAtlasLayout,
  scanStandardMaterialFlags,
  tonemapModeToCode,
  writeUnjitteredViewUniformSlice,
} from './standard-renderer-resources.js';

const VIEW_UBO_BYTES = VIEW_UNIFORM_SLOT_STRIDE;
const SHADOW_VIEW_UBO_BYTES = 208;

export type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
export { needsForwardInDeferred };

export type PreparedStandardFrameGraph = Extract<
  ReturnType<StandardRendererPasses['prepareFrameGraph']>,
  { ok: true }
>['value'];

type PipelineFrameScratch = {
  -readonly [Key in keyof KernelStandardPipelineFrame]: KernelStandardPipelineFrame[Key];
};

type DeferredVisibleSurfaceShaderSet = {
  readonly rigid: ShaderProgramId;
  readonly rigidUntextured: ShaderProgramId;
  readonly skinned: ShaderProgramId;
  readonly skinnedUntextured: ShaderProgramId;
};

function hasCubemapOnlyForwardIbl(input: Omit<KernelStandardFrameInput, 'objects'>): boolean {
  return (
    input.envPrefilter2dTextureId === undefined &&
    (input.envCubeIntensity ?? 0) > 0 &&
    (input.envCubeTextureId !== undefined || input.envCubeSource === 'physical-atmosphere')
  );
}

export class StandardRendererPasses {
  private readonly host: StandardRendererPassHost;
  private readonly preExposureController = new StandardPreExposureController();
  private temporalFrameCounter = 0;
  private lastShadowClippingSig = '';
  private cachedMatFlagsRev = -1;
  private cachedHasTexturedMat = false;
  private cachedHasCustomMaskedMat = false;
  private cachedHasForwardOnlyDeferredMat = false;
  private cachedHasDeferredGbufferMat = false;
  private cachedHasUncoveredForwardScreenShadowMat = false;
  private cachedSupportsSceneSunReceiver = false;
  private cachedHasFullDeferredContextYMat = false;
  private readonly topologyMemo = new StandardTopologyMemoizer();
  private readonly savedViewProjScratch = new Float32Array(16);
  private readonly fallbackLightDirScratch: [number, number, number] = [-0.5, -1, -0.3];
  private readonly fallbackLightColorIntensityScratch: [number, number, number, number] = [
    1, 1, 1, 2.5,
  ];
  private cachedFrameShadersBase: KernelStandardPipelineFrame['shaders'] | undefined;
  private cachedFrameShadersFlags = -1;
  private cachedFrameShadersSceneFmt: GPUTextureFormat | undefined;
  private cachedFrameShadersResult: KernelStandardPipelineFrame['shaders'] | undefined;
  private readonly fallbackAmbientScratch: [number, number, number, number] = [
    0.2, 0.22, 0.25, 0.35,
  ];
  private readonly fallbackFog0Scratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly fallbackFog1Scratch: [number, number, number, number] = [0.02, 0, 10, 100];
  private readonly forwardAoConfigScratch = { radius: 0, bias: 0, intensity: 0 };
  private readonly emptyCustomShadowDraws: KernelStandardPipelineFrame['customShadowDraws'] = [];
  private readonly boundGetFallbackBiasedShader = (
    draw: KernelUniformFallbackDraw,
    flags: number,
    routeB = false,
    filter?: number,
  ): ShaderProgramId =>
    getOrRegisterFallbackBiasedOrCustomShader(
      this.formatMatchedShaders,
      this.host,
      draw,
      flags,
      routeB,
      filter,
    );
  private readonly forwardShadowPunctualShaders = new Map<string, ShaderProgramId>();
  private deferredVisibleSurfaceShaders: DeferredVisibleSurfaceShaderSet | undefined;
  private deferredVisibleSurfaceSssShaders: DeferredVisibleSurfaceShaderSet | undefined;
  private readonly forwardShadowProjUboF32 = new Float32Array(FORWARD_SHADOW_PROJ_UBO_FLOATS);
  private readonly forwardShadowProjUboBytes = new Uint8Array(this.forwardShadowProjUboF32.buffer);
  private readonly forwardScreenSkylightF32 = new Float32Array(FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS);
  private readonly forwardScreenSkylightU32 = new Uint32Array(this.forwardScreenSkylightF32.buffer);
  private readonly forwardScreenSkylightBytes = new Uint8Array(
    this.forwardScreenSkylightF32.buffer,
  );
  private readonly forwardShadowSpotVols: Float32Array[] = Array.from(
    { length: 4 },
    () => new Float32Array(16),
  );
  private readonly forwardShadowInvProjScratch = new Float32Array(16);
  private readonly forwardShadowTmpMat = new Float32Array(16);
  private lastForwardScreenShadowConfig: ForwardScreenShadowConfig | undefined;
  private lastForwardScreenShadowFallbackReason:
    | 'channel-overflow'
    | 'coverage'
    | 'shadow-family'
    | 'no-shadow-lights'
    | undefined;
  private readonly formatMatchedShaders = new Map<string, ShaderProgramId>();
  readonly visibleFallbackDraws: KernelUniformFallbackDraw[] = [];
  readonly transparentFallbackDraws: KernelUniformFallbackDraw[] = [];
  private readonly typedShadowPool = new KernelTypedShadowArrayPool();
  readonly typedShadowCache = new KernelTypedShadowArrayCache();
  private readonly labeledSceneDepth = new CachedDepthTextureSlot();
  private readonly labeledVisibleSurface = new CachedDepthTextureSlot();
  private readonly labeledBarrelDistortion = new CachedDepthTextureSlot();
  readonly shadowCache = new KernelShadowCacheController();
  private shadowAtlasRenderedOnce = false;
  private lastClusterLodShadowKey = '';
  private lastCsmTileDim = 0;
  private planarReflectionTexId: TextureId | 0 = 0;
  private planarReflectionBufId: BufferId | 0 = 0;
  private readonly lastShadowCascadeSplits = new Float32Array(4);
  readonly cascadeLayerMasks = new Uint32Array(MAX_SHADOW_SLOTS).fill(0xffff_ffff);

  // Persistent zero-alloc UBO scratch views
  private readonly viewUniform = new KernelViewUniform(VIEW_UBO_BYTES);
  private readonly planarViewUniform = new KernelViewUniform(VIEW_UBO_BYTES);
  private readonly prevPlanarShadowVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  private readonly prevPlanarShadowSplits = new Float32Array(4);
  private readonly planarSkyboxUboF32 = new Float32Array(28);
  private readonly planarSkyboxUboBytes: Uint8Array;
  private readonly planarDepthPrefilterUboF32 = new Float32Array(28);
  private readonly planarDepthPrefilterUboBytes = new Uint8Array(
    this.planarDepthPrefilterUboF32.buffer,
  );
  private readonly planarBackgroundCubeUboF32 = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
  private readonly planarBackgroundCubeUboBytes: Uint8Array;
  readonly cascadeVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  readonly cascadeCullVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  readonly cascadeCamPositions: readonly [number, number, number][] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => [0, 10, 0] as [number, number, number],
  );
  private readonly cascadeViewUboF32: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
  );
  private readonly cascadeViewUboBytes: readonly Uint8Array[];
  private readonly csmVpsOut: Float32Array[] = [];
  private readonly spotVpsOut: Float32Array[] = [];
  private readonly pointVpsOut: Float32Array[] = [];
  private readonly csmUbosOut: Uint8Array[] = [];
  private readonly spotUbosOut: Uint8Array[] = [];
  private readonly pointUbosOut: Uint8Array[] = [];
  private readonly csmCullsOut: CullId[] = [];
  private readonly spotCullsOut: CullId[] = [];
  private readonly pointCullsOut: CullId[] = [];
  private readonly shadowViewScratch = new Float32Array(16);
  private readonly shadowOrthoScratch = new Float32Array(16);
  private readonly csmRetained = createCsmRetainedState();
  private readonly csmScratch = createTexelSnappedCsmScratch();
  private readonly invViewProjScratch = new Float32Array(16);
  private readonly skyboxUboF32 = new Float32Array(32);
  private readonly skyboxUboBytes: Uint8Array;
  private readonly backgroundUboF32 = new Float32Array(8);
  private readonly backgroundUboBytes: Uint8Array;
  private readonly backgroundCubeUboF32 = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
  private readonly backgroundCubeUboBytes: Uint8Array;
  private readonly aoUboF32 = new Float32Array(20);
  private readonly aoUboBytes: Uint8Array;
  private depthPyramidShaders: KernelDepthPyramidShaders | undefined;
  private deferredSsrShaders: KernelDeferredSsrShaders | undefined;
  private hdrpAoShaders: KernelHdrpAoShaders | undefined;
  private forwardRouteAShaders: ForwardDirectionalShadowRouteAShaders | undefined;
  private forwardRouteBShaders: ForwardScreenDataShaders | undefined;
  private opaqueFogShaders: OpaqueFogShaderCache | undefined;
  private lastGtaoHistoryFrames = 0;
  private readonly bloomUboF32 = new Float32Array(4);
  private readonly bloomUboBytes: Uint8Array;
  private readonly bloomPrefilterUboF32 = new Float32Array(8);
  private readonly bloomPrefilterUboBytes: Uint8Array;
  private readonly bloomBlurBank: BloomBlurUboBank = createBloomBlurUboBank();
  private readonly tonemapUboF32 = new Float32Array(TONEMAP_OUTPUT_UBO_FLOATS);
  private readonly tonemapUboBytes: Uint8Array;
  private readonly v2GradeScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly v2EncodeScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly v2FinalScratch: StandardOutputV2ParamsScratch =
    createStandardOutputV2ParamsBuffer();
  private readonly fxaaUboF32 = new Float32Array(4);
  private readonly fxaaUboBytes: Uint8Array;
  private readonly lensPost: LensPostResources;
  private activeLensPost: LensPostFrameHandles = EMPTY_LENS_POST_HANDLES;
  private localResources: LocalExposureResources | undefined;
  get localExposureStatus() {
    return this.localResources?.status ?? 'off';
  }
  private readonly motionBlur: MotionBlurResources;
  private activeMotionBlur: MotionBlurFrameHandles = EMPTY_MOTION_BLUR_HANDLES;
  private readonly fallbackSceneUboF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
  private readonly fallbackSceneUboBytes: Uint8Array;
  private readonly contactShadowUboF32 = new Float32Array(CONTACT_SHADOW_UBO_FLOATS);
  private readonly contactShadowUboBytes: Uint8Array;
  private readonly hwrtDirShadowUboF32 = new Float32Array(HWRT_DIR_SHADOW_UBO_FLOATS);
  private readonly hwrtDirShadowUboBytes: Uint8Array;
  private fallbackSkinTexId: DynamicTextureId | undefined;
  private readonly fallbackSkinOffsets: number[] = [];
  private readonly forwardSsrPrevViewProj = new Float32Array(16);
  private forwardSsrLastHistoryVersion = 0;
  private forwardSsrWasEnabled = false;
  private forwardSsrLastReadId: TextureId | 0 = 0;
  private forwardSsrLastWriteId: TextureId | 0 = 0;
  private forwardSsrActiveThisFrame = false;
  private forwardSsaoActiveThisFrame = false;
  private prevSubmittedElapsedSeconds = 0;
  private hasSubmittedElapsedSeconds = false;
  private lastSubmittedViewKey = '';
  private lastSubmittedHistoryVersion = -1;
  private lastSubmittedWidth = 0;
  private lastSubmittedHeight = 0;
  private pendingSubmittedElapsedSeconds = 0;
  private pendingSubmittedViewKey = '';
  private pendingSubmittedHistoryVersion = -1;
  private pendingSubmittedWidth = 0;
  private pendingSubmittedHeight = 0;
  private pendingSubmittedTimeReady = false;
  private readonly clusterController: StandardClusterLightingController;

  constructor(host: StandardRendererPassHost) {
    this.host = host;
    this.clusterController = new StandardClusterLightingController(host);
    this.lensPost = new LensPostResources(host.assets, host.hdrFormat);
    this.motionBlur = new MotionBlurResources(host.assets, host.hdrFormat, {
      supportsCompute: host.supportsCompute,
      supportsStorageTexture: host.supportsStorageTexture,
      rg16floatRenderable: host.rg16floatRenderable,
    });

    this.cascadeViewUboBytes = this.cascadeViewUboF32.map(
      (f) => new Uint8Array(f.buffer, f.byteOffset, f.byteLength),
    );
    this.skyboxUboBytes = new Uint8Array(
      this.skyboxUboF32.buffer,
      this.skyboxUboF32.byteOffset,
      this.skyboxUboF32.byteLength,
    );
    this.planarSkyboxUboBytes = new Uint8Array(
      this.planarSkyboxUboF32.buffer,
      this.planarSkyboxUboF32.byteOffset,
      this.planarSkyboxUboF32.byteLength,
    );
    this.planarBackgroundCubeUboBytes = new Uint8Array(
      this.planarBackgroundCubeUboF32.buffer,
      this.planarBackgroundCubeUboF32.byteOffset,
      this.planarBackgroundCubeUboF32.byteLength,
    );
    this.backgroundUboF32[0] = 1.0;
    this.backgroundUboBytes = new Uint8Array(
      this.backgroundUboF32.buffer,
      this.backgroundUboF32.byteOffset,
      this.backgroundUboF32.byteLength,
    );
    this.backgroundCubeUboBytes = new Uint8Array(
      this.backgroundCubeUboF32.buffer,
      this.backgroundCubeUboF32.byteOffset,
      this.backgroundCubeUboF32.byteLength,
    );
    this.aoUboBytes = new Uint8Array(
      this.aoUboF32.buffer,
      this.aoUboF32.byteOffset,
      this.aoUboF32.byteLength,
    );
    this.bloomUboBytes = new Uint8Array(
      this.bloomUboF32.buffer,
      this.bloomUboF32.byteOffset,
      this.bloomUboF32.byteLength,
    );
    this.bloomPrefilterUboBytes = new Uint8Array(
      this.bloomPrefilterUboF32.buffer,
      this.bloomPrefilterUboF32.byteOffset,
      this.bloomPrefilterUboF32.byteLength,
    );
    this.tonemapUboBytes = new Uint8Array(
      this.tonemapUboF32.buffer,
      this.tonemapUboF32.byteOffset,
      this.tonemapUboF32.byteLength,
    );
    this.fxaaUboBytes = new Uint8Array(
      this.fxaaUboF32.buffer,
      this.fxaaUboF32.byteOffset,
      this.fxaaUboF32.byteLength,
    );
    this.fallbackSceneUboBytes = new Uint8Array(
      this.fallbackSceneUboF32.buffer,
      this.fallbackSceneUboF32.byteOffset,
      this.fallbackSceneUboF32.byteLength,
    );
    this.contactShadowUboBytes = new Uint8Array(
      this.contactShadowUboF32.buffer,
      this.contactShadowUboF32.byteOffset,
      this.contactShadowUboF32.byteLength,
    );
    this.hwrtDirShadowUboBytes = new Uint8Array(
      this.hwrtDirShadowUboF32.buffer,
      this.hwrtDirShadowUboF32.byteOffset,
      this.hwrtDirShadowUboF32.byteLength,
    );
  }

  setMotionBlurVelocityViewProvider(provider: (() => Uint8Array | undefined) | undefined): void {
    this.motionBlur.setVelocityViewProvider(provider);
  }

  setPlanarReflectionBinding(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void {
    this.planarReflectionTexId = reflectionTexId;
    this.planarReflectionBufId = uniformBufId;
  }

  markShadowContentDirty(): void {
    this.shadowCache.invalidate();
    this.typedShadowCache.invalidateAll();
  }

  invalidateShadowCache(): void {
    this.markShadowContentDirty();
    this.shadowAtlasRenderedOnce = false;
    this.lastClusterLodShadowKey = '';
  }

  private syncClusterLodShadowInvalidation(opt: KernelStandardFrameInput['clusterLod']): void {
    const key = formatClusterLodShadowCacheKey(opt);
    if (this.lastClusterLodShadowKey !== '' && this.lastClusterLodShadowKey !== key) {
      this.shadowCache.invalidate();
    }
    this.lastClusterLodShadowKey = key;
  }

  inspectShadowCache(): ShadowCacheInspection {
    return this.shadowCache.inspect();
  }

  getLastGtaoHistoryFrames(): number {
    return this.lastGtaoHistoryFrames;
  }

  private computeCascadeShadowMatrices(
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput | undefined,
    tileDim: number,
  ): number {
    if (!light) return 0;
    const cascadeCount = Math.max(1, Math.min(4, light.cascadeCount ?? 1));
    const rawDir = light.direction ?? [-0.5, -1.0, -0.3];
    const len = Math.hypot(rawDir[0], rawDir[1], rawDir[2]);
    const dx = len > 1e-5 ? rawDir[0] / len : 0;
    const dy = len > 1e-5 ? rawDir[1] / len : -1;
    const dz = len > 1e-5 ? rawDir[2] / len : 0;
    const hasExplicitVp =
      light.shadowViewProj !== undefined ||
      (light.shadowCascadeVps !== undefined && light.shadowCascadeVps.length > 0);
    if (
      !hasExplicitVp &&
      computeTexelSnappedCascades(
        camera,
        light,
        dx,
        dy,
        dz,
        tileDim,
        cascadeCount,
        this.cascadeVps,
        this.cascadeCullVps,
        this.cascadeCamPositions,
        this.cascadeLayerMasks,
        this.cascadeViewUboF32,
        this.csmRetained,
        this.csmScratch,
      )
    ) {
      return cascadeCount;
    }
    const dir: readonly [number, number, number] = [dx, dy, dz];
    const target = light.shadowTarget ?? [0, 0, 0];
    const baseDist = Math.max(2, light.shadowDistance ?? 24);
    const up: readonly [number, number, number] = Math.abs(dir[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
    const frustumRays =
      light.shadowTarget === undefined || cascadeCount > 1
        ? extractCameraFrustumRays(camera.viewProj, this.invViewProjScratch, camera.position)
        : undefined;
    const splits = computeCascadeSplitBounds(cascadeCount, baseDist, light.splitLambda);

    for (let c = 0; c < cascadeCount; c++) {
      this.cascadeLayerMasks[c] =
        (light.shadowCascadeLayerMasks?.[c] ?? light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
      const vpOut = computeSingleCascadeMatrix(
        c,
        cascadeCount,
        light,
        dir,
        up,
        target,
        baseDist,
        this.host.shadowMapSize,
        frustumRays,
        splits,
        this.shadowViewScratch,
        this.shadowOrthoScratch,
        this.cascadeVps[c] as Float32Array,
        this.cascadeCamPositions[c] as [number, number, number],
      );
      const cUbo = this.cascadeViewUboF32[c] as Float32Array;
      cUbo.set(camera.viewProj, 0);
      cUbo.set(vpOut, 16);
      cUbo.fill(0, 32, 40);
      (this.cascadeCullVps[c] as Float32Array).set(vpOut, 0);
    }
    return cascadeCount;
  }

  private computeSpotOrPointShadowMatrix(
    slot: number,
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
  ): void {
    this.cascadeLayerMasks[slot] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const vpOut = this.cascadeVps[slot] as Float32Array;
    const pos = light.position ?? [0, 5, 0];
    const camPos = this.cascadeCamPositions[slot] as [number, number, number];
    camPos[0] = pos[0];
    camPos[1] = pos[1];
    camPos[2] = pos[2];
    if (light.shadowViewProj !== undefined) {
      vpOut.set(light.shadowViewProj.subarray(0, 16), 0);
    } else {
      const dir = light.direction ?? [0, -1, 0];
      const dLen = Math.hypot(dir[0], dir[1], dir[2]);
      const dx = dLen > 1e-5 ? dir[0] / dLen : 0;
      const dy = dLen > 1e-5 ? dir[1] / dLen : -1;
      const dz = dLen > 1e-5 ? dir[2] / dLen : 0;
      const target: readonly [number, number, number] = light.shadowTarget ?? [
        pos[0] + dx,
        pos[1] + dy,
        pos[2] + dz,
      ];
      const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
      if (light.kind === 'directional') {
        const baseDist = Math.max(2, light.shadowDistance ?? 24);
        const halfExtent = baseDist * 0.5;
        camPos[0] = target[0] - dx * baseDist;
        camPos[1] = target[1] - dy * baseDist;
        camPos[2] = target[2] - dz * baseDist;
        kernelMat4OrthoReverseZ(
          -halfExtent,
          halfExtent,
          -halfExtent,
          halfExtent,
          0.5,
          baseDist * 2.5,
          this.shadowOrthoScratch,
        );
        kernelMat4LookAt(camPos, target, up, this.shadowViewScratch);
        kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
      } else {
        const outerCos = Math.max(-0.99, Math.min(0.99, light.outerConeCos ?? 0.5));
        const far = Math.max(
          2,
          light.shadowDistance ?? (light.range && light.range < 1e7 ? light.range : 40),
        );
        const near = Math.max(0.05, Math.min(far * 0.9, light.shadowNear ?? 0.25));
        computeSpotShadowMatrixReverseZ(
          pos,
          [dx, dy, dz],
          outerCos,
          near,
          far,
          vpOut,
          this.shadowViewScratch,
          this.shadowOrthoScratch,
        );
      }
    }
    const cUbo = this.cascadeViewUboF32[slot] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
    cUbo.fill(0, 32, 40);
    (this.cascadeCullVps[slot] as Float32Array).set(vpOut, 0);
  }

  private computePointShadowFaces(
    baseSlot: number,
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
  ): {
    readonly near: number;
    readonly far: number;
    readonly pos: readonly [number, number, number];
  } {
    const pos = light.position ?? [0, 2, 0];
    const far = Math.max(
      1,
      light.shadowDistance ?? (light.range !== undefined && light.range < 1e7 ? light.range : 30),
    );
    const near = Math.max(0.05, Math.min(far * 0.5, light.shadowNear ?? 0.1));
    const faceVps: Float32Array[] = [];
    for (let f = 0; f < 6; f++) faceVps.push(this.cascadeVps[baseSlot + f] as Float32Array);
    computePointShadowFaceMatricesReverseZ(
      pos,
      near,
      far,
      faceVps,
      this.shadowViewScratch,
      this.shadowOrthoScratch,
    );
    for (let f = 0; f < 6; f++) {
      const slot = baseSlot + f;
      this.cascadeLayerMasks[slot] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
      const vpOut = this.cascadeVps[slot] as Float32Array;
      const camPos = this.cascadeCamPositions[slot] as [number, number, number];
      camPos[0] = pos[0];
      camPos[1] = pos[1];
      camPos[2] = pos[2];
      const cUbo = this.cascadeViewUboF32[slot] as Float32Array;
      cUbo.set(camera.viewProj, 0);
      cUbo.set(vpOut, 16);
      cUbo.fill(0, 32, 40);
      (this.cascadeCullVps[slot] as Float32Array).set(vpOut, 0);
    }
    return { near, far, pos };
  }

  private computeSpotShadowSlots(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    startSlot: number,
    dirIdx: number,
    virtual: boolean,
  ): {
    readonly dirSlotCount: number;
    readonly nextSlot: number;
    readonly spotShadows: readonly KernelStandardSpotShadowState[];
    readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
  } {
    let nonPointSlots = startSlot;
    const spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>[number][] =
      [];
    for (let i = 0; !virtual && i < lights.length && nonPointSlots < 4; i++) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.kind !== 'directional' || i === dirIdx || l.castShadow !== true || l.intensity <= 0) {
        continue;
      }
      const slot =
        l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
          ? l.cascadeCount - 1
          : nonPointSlots;
      if (slot >= startSlot && slot < 4) {
        this.computeSpotOrPointShadowMatrix(slot, camera, l);
        if (slot + 1 > nonPointSlots) nonPointSlots = slot + 1;
      }
    }
    const dirSlotCount = nonPointSlots;
    const spotShadows: KernelStandardSpotShadowState[] = [];
    for (
      let i = 0;
      i < lights.length &&
      spotShadows.length < MAX_SPOT_SHADOW_SLOTS &&
      nonPointSlots < MAX_SHADOW_SLOTS;
      i++
    ) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.kind !== 'spot' || l.castShadow !== true || l.intensity <= 0) {
        continue;
      }
      const localSlot = spotShadows.length;
      const atlasSlot = nonPointSlots;
      this.computeSpotOrPointShadowMatrix(atlasSlot, camera, l);
      spotShadows.push({ lightIndex: i, localSlot, atlasSlot });
      spotShadowSlots.push({
        lightIndex: i,
        slot: atlasSlot,
        volumetricShadowEntity: l.volumetricShadowEntity,
      });
      nonPointSlots += 1;
    }
    return { dirSlotCount, nextSlot: nonPointSlots, spotShadows, spotShadowSlots };
  }

  private computePointShadowSlots(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    startSlot: number,
  ): {
    readonly totalSlots: number;
    readonly pointShadows: readonly KernelStandardPointShadowState[];
  } {
    let totalSlots = startSlot;
    const pointShadows: KernelStandardPointShadowState[] = [];
    for (let i = 0; i < lights.length && totalSlots + 6 <= MAX_SHADOW_SLOTS; i++) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.castShadow !== true || l.kind !== 'point' || l.intensity <= 0) continue;
      const baseSlot = totalSlots;
      const { near, far, pos } = this.computePointShadowFaces(baseSlot, camera, l);
      pointShadows.push({ lightIndex: i, baseSlot, position: pos, near, far });
      totalSlots += 6;
    }
    return { totalSlots, pointShadows };
  }

  private computeShadowSlots(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    elapsedSeconds?: number | undefined,
    virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
  ): {
    readonly dirIdx: number;
    readonly dirCascadeCount: number;
    readonly csmSlotCount: number;
    readonly totalSlots: number;
    readonly atlas: ShadowAtlasLayout;
    readonly spotShadows: readonly KernelStandardSpotShadowState[];
    readonly pointShadows: readonly KernelStandardPointShadowState[];
    readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
  } {
    // VSM needs a directional light ID, but no cascade slots. Local lights keep their own arrays.
    const virtual = isVirtualShadowMapOptionEnabled(virtualShadowMap);
    const dirIdx = lights.findIndex(isDirectionalShadowCaster);
    const hasAnyPointShadow =
      this.host.supportsScene4Bgl &&
      lights.some((l) => l.kind === 'point' && l.castShadow === true && l.intensity > 0);
    const effectiveTileDim = resolveEffectiveShadowTileDim(
      lights,
      this.host.shadowMapSize,
      hasAnyPointShadow,
      this.host.supportsScene4Bgl,
    );
    const dirCascadeCount = this.computeCascadeShadowMatrices(
      camera,
      virtual ? undefined : lights[dirIdx],
      hasAnyPointShadow ? Math.min(effectiveTileDim, 512) : effectiveTileDim,
    );
    const spotRes = this.computeSpotShadowSlots(camera, lights, dirCascadeCount, dirIdx, virtual);
    if (!this.host.supportsScene4Bgl) {
      const totalSlots = Math.min(4, spotRes.nextSlot);
      const spotShadowSlots = spotRes.spotShadowSlots.filter((entry) => entry.slot < 4);
      const spotShadows = spotRes.spotShadows.filter((entry) => entry.atlasSlot < 4);
      return {
        dirIdx,
        dirCascadeCount,
        csmSlotCount: Math.min(4, spotRes.dirSlotCount),
        totalSlots,
        atlas: computeShadowAtlasLayout(Math.max(1, totalSlots), false, effectiveTileDim),
        spotShadows,
        pointShadows: [],
        spotShadowSlots,
      };
    }
    const { totalSlots, pointShadows } = this.computePointShadowSlots(
      camera,
      lights,
      spotRes.nextSlot,
    );
    const atlas = computeShadowAtlasLayout(
      Math.max(1, totalSlots),
      pointShadows.length > 0,
      effectiveTileDim,
    );
    const hasShadowClip =
      camera.clipShadows !== false &&
      (camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined);
    const cp0 = hasShadowClip ? camera.clippingPlane : undefined;
    const cp1 = hasShadowClip ? camera.clippingPlane1 : undefined;
    const clipSig = hasShadowClip
      ? `${cp0?.join(',') ?? ''}|${cp1?.join(',') ?? ''}|${camera.clipIntersection === true ? 1 : 0}`
      : '';
    if (clipSig !== this.lastShadowClippingSig) {
      this.lastShadowClippingSig = clipSig;
      this.shadowCache.invalidate();
    }
    const slotCount = Math.min(MAX_SHADOW_SLOTS, totalSlots);
    const shadowElapsed = Number.isFinite(elapsedSeconds) ? (elapsedSeconds as number) : 0;
    for (let s = 0; s < slotCount; s++) {
      const cUbo = this.cascadeViewUboF32[s];
      if (cUbo === undefined || cUbo.length < 52) continue;
      cUbo[39] = shadowElapsed;
      if (cp0 !== undefined) {
        cUbo[40] = cp0[0];
        cUbo[41] = cp0[1];
        cUbo[42] = cp0[2];
        cUbo[43] = cp0[3];
      } else {
        cUbo.fill(0, 40, 44);
      }
      if (cp1 !== undefined) {
        cUbo[44] = cp1[0];
        cUbo[45] = cp1[1];
        cUbo[46] = cp1[2];
        cUbo[47] = cp1[3];
      } else {
        cUbo.fill(0, 44, 48);
      }
      cUbo[48] = hasShadowClip ? 1.0 : 0.0;
      cUbo[49] = camera.clipIntersection === true ? 1.0 : 0.0;
      cUbo[50] = 0.0;
      cUbo[51] = 0.0;
    }
    return {
      dirIdx,
      dirCascadeCount,
      csmSlotCount: spotRes.dirSlotCount,
      totalSlots,
      atlas,
      spotShadows: spotRes.spotShadows,
      pointShadows,
      spotShadowSlots: spotRes.spotShadowSlots,
    };
  }

  private resolveDirectOutputEncoding(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    outputFormat: GPUTextureFormat,
  ): { readonly modePlusOne: number; readonly encodeSrgb: boolean; readonly exposure: number } {
    if (input.directOutput === true && input.deferredPath !== true) {
      const code = tonemapModeToCode(input.camera.tonemap);
      return {
        modePlusOne: code + 1,
        encodeSrgb: !outputFormat.endsWith('-srgb'),
        exposure: code === TONEMAP_SHADER_MODE.none ? 1.0 : (input.camera.exposure ?? 1.0),
      };
    }
    return { modePlusOne: 0, encodeSrgb: false, exposure: 1.0 };
  }

  private isExternalOpaqueFogActive(topology: KernelStandardGraphTopology): boolean {
    return (
      topology.hasOpaqueFog === true &&
      topology.directTargetOutput !== true &&
      topology.compositeOnly !== true &&
      this.opaqueFogShaders !== undefined
    );
  }

  private resolveLumenTranslucencyFlags(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    isMainView: boolean,
  ): number {
    if (
      !isMainView ||
      directTargetOutput ||
      input.compositeOnly === true ||
      !this.host.supportsScene4Bgl ||
      !this.host.supportsForwardExtras
    ) {
      return 0;
    }
    const hasGbuffer =
      input.deferredPath === true ||
      (input.mrtGBuffer === true && input.forwardInlineSsr?.enabled !== true);
    if (!hasGbuffer) return 0;
    const lumenEntry = this.host.features.find(
      (entry) => entry.enabled !== false && entry.name.includes('lumen'),
    );
    if (lumenEntry === undefined) return 0;
    let flags = KERNEL_VIEW_LUMEN_TRANSLUCENCY_GI_BIT | KERNEL_VIEW_LUMEN_TRANSLUCENCY_SSR_BIT;
    const ownership = lumenEntry.getOpaqueIndirectOwnership?.();
    if (ownership?.diffuse) flags |= KERNEL_VIEW_LUMEN_OPAQUE_GI_BIT;
    if (ownership?.specular) flags |= KERNEL_VIEW_LUMEN_OPAQUE_REFL_BIT;
    return flags;
  }

  private resolvePrevElapsedSeconds(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    isMainView: boolean,
  ): number {
    const rawElapsed = input.elapsedSeconds ?? 0;
    const currElapsed = Number.isFinite(rawElapsed) ? rawElapsed : 0;
    if (!isMainView) return currElapsed;
    const viewKey = input.camera.viewHistoryKey ?? 'default';
    const histVer = input.camera.historyVersion ?? 0;
    const w = Math.max(1, input.width | 0);
    const h = Math.max(1, input.height | 0);
    const reset =
      !this.hasSubmittedElapsedSeconds ||
      input.camera.skipTemporal === true ||
      input.compositeOnly === true ||
      viewKey !== this.lastSubmittedViewKey ||
      histVer !== this.lastSubmittedHistoryVersion ||
      w !== this.lastSubmittedWidth ||
      h !== this.lastSubmittedHeight;
    const prevElapsed = reset ? currElapsed : this.prevSubmittedElapsedSeconds;
    if (input.compositeOnly !== true && input.camera.skipTemporal !== true) {
      this.pendingSubmittedElapsedSeconds = currElapsed;
      this.pendingSubmittedViewKey = viewKey;
      this.pendingSubmittedHistoryVersion = histVer;
      this.pendingSubmittedWidth = w;
      this.pendingSubmittedHeight = h;
      this.pendingSubmittedTimeReady = true;
    } else {
      this.pendingSubmittedTimeReady = false;
    }
    return prevElapsed;
  }

  commitSubmittedElapsedTime(): void {
    this.preExposureController.commitSubmitted(this.host.assets);
    if (!this.pendingSubmittedTimeReady) return;
    this.pendingSubmittedTimeReady = false;
    this.prevSubmittedElapsedSeconds = this.pendingSubmittedElapsedSeconds;
    this.lastSubmittedViewKey = this.pendingSubmittedViewKey;
    this.lastSubmittedHistoryVersion = this.pendingSubmittedHistoryVersion;
    this.lastSubmittedWidth = this.pendingSubmittedWidth;
    this.lastSubmittedHeight = this.pendingSubmittedHeight;
    this.hasSubmittedElapsedSeconds = true;
  }

  discardSubmittedElapsedTime(): void {
    this.preExposureController.discardSubmitted();
    this.pendingSubmittedTimeReady = false;
  }

  resetSubmittedElapsedTime(): void {
    this.preExposureController.reset();
    this.hasSubmittedElapsedSeconds = false;
    this.pendingSubmittedTimeReady = false;
  }

  private supportsSceneAccel(): boolean {
    const flag = this.host.kernel.supportsSceneAccel;
    if (typeof flag === 'function') return flag.call(this.host.kernel);
    return flag === true;
  }

  private buildViewTailExtras(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    isMainView: boolean,
    externalOpaqueFog: boolean,
    hwrtDirectionalShadowActive = false,
  ) {
    return {
      externalOpaqueFog,
      solarTransmittance: input.atmosphereAerial !== undefined,
      surfaceMipBias: input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0,
      outputDither: input.outputDither ?? input.camera.outputDither,
      premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
      lumenTranslucencyFlags: this.resolveLumenTranslucencyFlags(
        input,
        directTargetOutput,
        isMainView,
      ),
      prevElapsedSeconds: this.resolvePrevElapsedSeconds(input, isMainView),
      hwrtDirectionalShadowActive: isMainView && hwrtDirectionalShadowActive,
    };
  }

  private packViewUniformsInto(
    view: KernelViewUniform,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    dirCascadeCount: number,
    atlas: ShadowAtlasLayout,
    spotShadows: readonly KernelStandardSpotShadowState[],
    pointShadows: readonly KernelStandardPointShadowState[],
    directTargetOutput: boolean,
    useCachedShadowVps = false,
    hasContactShadow = false,
    cachedVpsOverride?: readonly Float32Array[],
    cachedSplitsOverride?: Float32Array,
    isMsaa = false,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    externalOpaqueFog = false,
    hwrtDirectionalShadowActive?: boolean,
  ): void {
    const f = view.f32;
    view.begin(input.camera);
    f[103] = resolveViewUniformExposure(
      directTargetOutput,
      directModePlusOne,
      input.camera.exposure,
      this.preExposureController.getCurrent().preExposure,
    );
    const activeCascadeVps = useCachedShadowVps
      ? (cachedVpsOverride ?? this.shadowCache.lastShadowVps)
      : this.cascadeVps;
    for (let c = 0; c < 4; c++) view.cascade(c, activeCascadeVps[c]);
    const shadowLight = shadowLightIdx >= 0 ? input.lights?.[shadowLightIdx] : undefined;
    packStandardCascadeSplits(
      view,
      f,
      shadowLight,
      input.camera,
      view === this.viewUniform,
      useCachedShadowVps,
      this.lastShadowCascadeSplits,
      cachedSplitsOverride,
    );
    view.atlasGrid(
      atlas.cols,
      atlas.rows,
      1 / atlas.width,
      1 / atlas.height,
      this.host.supportsScene4Bgl && hasShadowLight ? dirCascadeCount : 0,
    );
    const sky = input.skylight;
    const ambient = input.ambientColor ?? this.host.defaultAmbientColor;
    const { shadowBias, shadowNormalBias } = resolveStandardShadowBiases(
      shadowLight,
      activeCascadeVps[0],
    );
    view.skylight(
      sky?.skyColor ?? ambient ?? DEFAULT_SKY,
      sky?.intensity ?? (ambient !== undefined ? 1.0 : 0.35),
      sky?.groundColor ?? sky?.skyColor ?? ambient ?? DEFAULT_GROUND,
      shadowBias,
      sky?.direction ?? [0, 1, 0],
    );
    view.lights(
      input.lights.length,
      hasShadowLight,
      shadowLightIdx >= 0 ? shadowLightIdx : 0xffff_ffff,
      shadowLightIdx >= 0 ? dirCascadeCount : 0,
    );
    view.fog(input.fog, input.camera.preViewTranslation, input.atmosphereAerial);
    packStandardViewTailUniforms(
      f,
      input,
      pointShadows,
      shadowNormalBias,
      shadowLight,
      hasContactShadow,
      isMsaa,
      spotShadows,
      activeCascadeVps,
      atlas.cols,
      atlas.rows,
      !directTargetOutput &&
        this.host.features.some(
          (entry) => entry.name.includes('taa') || entry.name.includes('tsr'),
        ),
      this.temporalFrameCounter,
      directModePlusOne,
      directEncodeSrgb,
      view === this.viewUniform ? this.buildViewSsrTail(input) : undefined,
      this.buildViewTailExtras(
        input,
        directTargetOutput,
        view === this.viewUniform,
        externalOpaqueFog,
        Boolean(hwrtDirectionalShadowActive),
      ),
    );
    this.packCloudShadow(f, input.camera.position);
  }

  private buildViewSsrTail(input: Omit<KernelStandardFrameInput, 'objects'>) {
    const cfg = input.forwardInlineSsr ?? input.deferredSsr;
    return {
      prevViewProj: this.forwardSsrPrevViewProj,
      active: this.forwardSsrActiveThisFrame || input.deferredSsr?.enabled === true,
      maxDistance: cfg?.maxDistance ?? 12.0,
      thickness: cfg?.thickness ?? 0.2,
      maxRoughness: cfg?.maxRoughness ?? 0.65,
      hasSsaoMask: this.forwardSsaoActiveThisFrame,
    };
  }

  /** Lanes 356 to 371 of the view uniform: the cloud shadow this view's surfaces read. */
  private packCloudShadow(
    f: Float32Array,
    cameraPosition: readonly [number, number, number],
  ): void {
    const shadow = this.host.cloudShadowSource?.(cameraPosition);
    if (shadow === undefined) {
      // A zero strength is what the shader tests; the bound map is then never read.
      f.fill(0, 356, 372);
      return;
    }
    this.host.assets.sceneLighting?.setCloudShadowMap(shadow.texture);
    f.set(shadow.origin, 356);
    f[359] = shadow.extentMeters;
    f.set(shadow.right, 360);
    f[363] = shadow.depthMeters;
    f.set(shadow.up, 364);
    f[367] = shadow.strength;
    f.set(shadow.directionToLight, 368);
    f[371] = 0;
  }

  private packActiveHwrtDirShadowUniform(
    topology: KernelStandardGraphTopology,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    shadowLightIdx: number,
    extent: { readonly width: number; readonly height: number },
    hasContactShadow: boolean,
  ): { readonly hwrtActive: boolean; readonly effectiveContact: boolean } {
    if (topology.hwrtDirectionalShadow !== true) {
      return { hwrtActive: false, effectiveContact: hasContactShadow };
    }
    const shLight = shadowLightIdx >= 0 ? input.lights?.[shadowLightIdx] : undefined;
    packHwrtDirShadowUniform(
      this.hwrtDirShadowUboF32,
      input.camera,
      shLight,
      extent.width,
      extent.height,
      this.temporalFrameCounter,
      true,
    );
    return { hwrtActive: true, effectiveContact: true };
  }

  private packViewUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    dirCascadeCount: number,
    atlas: ShadowAtlasLayout,
    spotShadows: readonly KernelStandardSpotShadowState[],
    pointShadows: readonly KernelStandardPointShadowState[],
    directTargetOutput: boolean,
    useCachedShadowVps = false,
    hasContactShadow = false,
    isMsaa = false,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    externalOpaqueFog = false,
    hwrtDirectionalShadowActive?: boolean,
  ): void {
    this.packViewUniformsInto(
      this.viewUniform,
      input,
      hasShadowLight,
      shadowLightIdx,
      dirCascadeCount,
      atlas,
      spotShadows,
      pointShadows,
      directTargetOutput,
      useCachedShadowVps,
      hasContactShadow,
      undefined,
      undefined,
      isMsaa,
      directModePlusOne,
      directEncodeSrgb,
      externalOpaqueFog,
      hwrtDirectionalShadowActive,
    );
  }

  private packPostUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    directExposure = 1.0,
    v2Route?: StandardOutputV2RoutePlan,
    preExposure = 1.0,
  ): void {
    const bgExposure = resolveBackgroundPassExposure(
      directModePlusOne,
      directExposure,
      preExposure,
    );
    this.backgroundUboF32[0] =
      input.backgroundIntensity !== undefined && Number.isFinite(input.backgroundIntensity)
        ? Math.max(0, input.backgroundIntensity)
        : 1.0;
    this.backgroundUboF32[4] = directModePlusOne;
    this.backgroundUboF32[5] = directEncodeSrgb ? 1.0 : 0.0;
    this.backgroundUboF32[6] = bgExposure;
    this.backgroundUboF32[7] = 0;
    if (input.backgroundCubeTextureId !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      packBackgroundCubeUniform(
        this.backgroundCubeUboF32,
        this.invViewProjScratch,
        input,
        directModePlusOne,
        directEncodeSrgb,
        bgExposure,
      );
    }
    if (input.skybox !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      this.skyboxUboF32.set(this.invViewProjScratch, 0);
      this.skyboxUboF32[16] = input.skybox.zenithColor[0];
      this.skyboxUboF32[17] = input.skybox.zenithColor[1];
      this.skyboxUboF32[18] = input.skybox.zenithColor[2];
      this.skyboxUboF32[19] = input.skybox.intensity ?? 1.0;
      this.skyboxUboF32[20] = input.skybox.horizonColor[0];
      this.skyboxUboF32[21] = input.skybox.horizonColor[1];
      this.skyboxUboF32[22] = input.skybox.horizonColor[2];
      this.skyboxUboF32[23] = 0;
      const g = input.skybox.groundColor ?? input.skybox.horizonColor;
      this.skyboxUboF32[24] = g[0];
      this.skyboxUboF32[25] = g[1];
      this.skyboxUboF32[26] = g[2];
      this.skyboxUboF32[27] = 0;
      this.skyboxUboF32[28] = directModePlusOne;
      this.skyboxUboF32[29] = directEncodeSrgb ? 1.0 : 0.0;
      this.skyboxUboF32[30] = bgExposure;
      this.skyboxUboF32[31] = 0;
    }
    if (input.camera.ao?.enabled === true || input.forwardFullDepthSsao?.enabled === true) {
      const fwdAo = input.forwardFullDepthSsao;
      packViewUnprojectParams(input.camera.proj, this.aoUboF32, 0);
      this.aoUboF32[8] = fwdAo?.enabled === true ? fwdAo.radius : (input.camera.ao?.radius ?? 0.5);
      this.aoUboF32[9] =
        fwdAo?.enabled === true ? fwdAo.intensity : (input.camera.ao?.intensity ?? 1.0);
      this.aoUboF32[10] = 1 / Math.max(1, width);
      this.aoUboF32[11] = 1 / Math.max(1, height);
      this.aoUboF32[12] = Math.max(4, Math.min(16, input.camera.ao?.samples ?? 8));
      this.aoUboF32[13] = fwdAo?.enabled === true ? Math.max(0.005, fwdAo.bias * 0.01) : 0.02;
      this.aoUboF32[14] = width;
      this.aoUboF32[15] = height;
      this.aoUboF32[16] = input.camera.ao?.thickness ?? 1.5;
      this.aoUboF32[17] = 0;
      this.aoUboF32[18] = 0;
      this.aoUboF32[19] = 0;
    }
    this.bloomUboF32[0] = input.camera.bloom?.threshold ?? 1.0;
    this.bloomUboF32[1] = input.camera.bloom?.intensity ?? 0.65;
    this.bloomUboF32[2] = input.camera.bloom?.radius ?? 0.4;
    this.bloomUboF32[3] = this.host.bloomFormat === 'rg11b10ufloat' ? 1 : 0;
    packStandardOutputV2FrameUniforms(
      input,
      width,
      height,
      this.host.bloomFormat,
      tonemapModeToCode(input.camera.tonemap),
      this.bloomPrefilterUboF32,
      this.bloomBlurBank,
      this.v2GradeScratch,
      this.v2EncodeScratch,
      this.v2FinalScratch,
      v2Route,
      preExposure,
    );

    packTonemapOutputUbo(
      this.tonemapUboF32,
      input.camera,
      tonemapModeToCode(input.camera.tonemap),
      input.camera.tonemap,
    );

    this.fxaaUboF32[0] = 1 / Math.max(1, width);
    this.fxaaUboF32[1] = 1 / Math.max(1, height);
    this.fxaaUboF32[2] = width;
    this.fxaaUboF32[3] = height;
  }

  /**
   * Returns the `DEPTH32_FLOAT` 2d-array texture for the primary directional CSM shadow array.
   */
  getPrimaryDirShadowTexture():
    | { readonly textureId: TextureId; readonly width: number; readonly height: number }
    | undefined {
    const csmTex = this.typedShadowPool.csmTextureId;
    if (csmTex !== undefined && this.lastCsmTileDim > 0) {
      return {
        textureId: csmTex,
        width: this.lastCsmTileDim,
        height: this.lastCsmTileDim,
      };
    }
    return undefined;
  }

  private getOrRegisterFormatShader(
    kind: StandardFormatShaderKind,
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId {
    const key = `${kind}:${colorFormats.join('+')}`;
    const existing = this.formatMatchedShaders.get(key);
    if (existing !== undefined) return existing;
    const code = resolveStandardFormatShaderSource(kind, this.host.uiOverlayStraight);
    if (kind === 'debugLines') {
      const targetFmt = colorFormats[0] ?? this.host.outputFormat;
      const res = this.host.assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        bindGroupLayouts: DEBUG_LINES_LAYOUT,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
        colorTargets: [{ format: targetFmt, blendMode: 'alpha' as const }],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
        primitiveTopology: 'line-list',
        label: `standard.fmt.${key}`,
      });
      if (!res.ok) return 0 as ShaderProgramId;
      this.formatMatchedShaders.set(key, res.value);
      return res.value;
    }
    const isScene4Bgl = kind === 'normal' || kind === 'depth';
    const isDepthBg = kind === 'envBgDepth' || kind === 'envBgCubeDepth' || kind === 'skyboxDepth';
    const isSkybox = kind === 'skybox' || kind === 'skyboxDepth';
    const res = this.host.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint:
        kind === 'presentBlit'
          ? 'fragment'
          : isSkybox
            ? 'skybox_fs'
            : kind === 'fxaa'
              ? 'fs_final_fxaa'
              : kind.startsWith('tonemap')
                ? 'fs_grade'
                : 'fs_main',
      layoutFamilyId: isScene4Bgl ? LAYOUT_FAMILY_SCENE_4BGL : 0,
      ...(isScene4Bgl
        ? { vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD, depthFormat: 'depth32float' }
        : isDepthBg
          ? {
              depthStencil: {
                format: 'depth32float' as const,
                depthWriteEnabled: false,
                depthCompare: 'always' as const,
              },
            }
          : {}),
      ...(kind === 'uiOverlay' ? { blendMode: 'alpha' as const } : {}),
      colorFormats: [...colorFormats],
      label: `standard.fmt.${key}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.formatMatchedShaders.set(key, res.value);
    return res.value;
  }

  private resolveOverrideShaderId(
    overrideMode: KernelStandardFrameInput['overrideMode'],
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId | 0 {
    if (!this.host.supportsScene4Bgl) return 0;
    const matchesHdr = colorFormats.length === 1 && colorFormats[0] === this.host.hdrFormat;
    if (overrideMode === 'normal') {
      return matchesHdr
        ? this.host.resources.shaders.normalOverride
        : this.getOrRegisterFormatShader('normal', colorFormats);
    }
    if (overrideMode === 'depth') {
      return matchesHdr
        ? this.host.resources.shaders.depthOverride
        : this.getOrRegisterFormatShader('depth', colorFormats);
    }
    // No override for plain colour output: every executor builds a pipeline variant for the
    // pass's formats from the material's own shader, so node and custom shaders keep drawing
    // into a target whose format differs from the HDR format.
    return 0;
  }

  private resolveOutputTextureIds(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): readonly TextureOrTempId[] {
    if (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0) {
      return input.outputTextureIds;
    }
    return input.outputTextureId !== undefined ? [input.outputTextureId] : [];
  }

  private hasPostProcessingEnabled(input: Omit<KernelStandardFrameInput, 'objects'>): boolean {
    return (
      input.camera.ao?.enabled === true ||
      input.camera.sampleCount === 4 ||
      input.camera.bloom?.enabled === true ||
      input.camera.localExposure !== undefined ||
      input.camera.fxaa === true ||
      input.camera.outputEffects !== undefined ||
      input.skybox !== undefined
    );
  }

  private resolveDirectOutputConfig(input: Omit<KernelStandardFrameInput, 'objects'>): {
    readonly outputTextureIds: readonly TextureOrTempId[];
    readonly hasExternalOutputTarget: boolean;
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
  } {
    const outputTextureIds = this.resolveOutputTextureIds(input);
    const hasExternalOutputTarget = outputTextureIds.length > 0;
    const isSwapchainPreserve =
      !hasExternalOutputTarget &&
      !this.host.headless &&
      !this.hasPostProcessingEnabled(input) &&
      input.camera.clearColorOp === 'load';
    const singleDeferredExternal =
      hasExternalOutputTarget &&
      input.deferredPath === true &&
      outputTextureIds.length === 1 &&
      input.outputDepthTextureId === undefined &&
      input.camera.clearColorOp !== 'load' &&
      input.camera.clearDepthOp !== 'load' &&
      (input.outputTextureFormats === undefined ||
        (input.outputTextureFormats.length === 1 &&
          (input.outputTextureFormats[0] === this.host.outputFormat ||
            input.outputTextureFormats[0] === 'rgba8unorm')));
    const isMultiOrDirectExternal =
      hasExternalOutputTarget &&
      !singleDeferredExternal &&
      (outputTextureIds.length > 1 ||
        input.outputDepthTextureId !== undefined ||
        input.outputTextureFormats !== undefined ||
        input.camera.clearColorOp === 'load' ||
        input.camera.clearDepthOp === 'load');
    const isExplicitDirectOutput = input.directOutput === true && input.deferredPath !== true;
    const directTargetOutput =
      isExplicitDirectOutput || isMultiOrDirectExternal || isSwapchainPreserve;
    const outputColorFormats: readonly GPUTextureFormat[] =
      input.outputTextureFormats !== undefined && input.outputTextureFormats.length > 0
        ? input.outputTextureFormats
        : directTargetOutput && !hasExternalOutputTarget
          ? [this.host.outputFormat]
          : outputTextureIds.map(() => this.host.outputFormat);
    return { outputTextureIds, hasExternalOutputTarget, directTargetOutput, outputColorFormats };
  }

  private readonly directOutputFeatureScratch: KernelRenderFeature<KernelStandardPipelineFrame>[] =
    [];

  private filterDirectOutputFeatures(
    features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): readonly KernelRenderFeature<KernelStandardPipelineFrame>[] {
    const out = this.directOutputFeatureScratch;
    out.length = 0;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (f !== undefined && (f.stage === 'after-post' || f.stage === 'before-present')) {
        out.push(f);
      }
    }
    return out;
  }

  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
  ): KernelStandardShadowAtlasState | undefined {
    if (!this.host.supportsScene4Bgl) return undefined;
    const plan = this.computeShadowSlots(camera, lights, undefined, virtualShadowMap);
    if (plan.csmSlotCount === 0) this.typedShadowPool.destroyStaticCsm(this.host.assets);
    if (plan.totalSlots === 0 && !this.typedShadowPool.csmTextureId) return undefined;
    const ensureRes = this.typedShadowPool.ensure(
      this.host.assets,
      this.typedShadowCache,
      {
        cascadeCount: plan.csmSlotCount,
        spotCount: plan.spotShadows.length,
        pointCount: plan.pointShadows.length,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
      },
      {
        csmTileDim: plan.atlas.tileDim,
        spotTileDim: plan.atlas.tileDim,
        pointTileDim: Math.min(plan.atlas.tileDim, 512),
      },
    );
    if (!ensureRes.ok) return undefined;
    if (
      ensureRes.value.reallocatedCsm ||
      ensureRes.value.reallocatedSpot ||
      ensureRes.value.reallocatedPoint
    ) {
      this.shadowCache.invalidate();
      this.shadowAtlasRenderedOnce = false;
    }
    const primaryTex =
      ensureRes.value.csmTextureId ??
      ensureRes.value.spotTextureId ??
      ensureRes.value.pointTextureId;
    if (primaryTex === undefined) return undefined;
    this.lastCsmTileDim = plan.atlas.tileDim;
    return {
      textureId: primaryTex,
      csmTextureId: ensureRes.value.csmTextureId,
      spotTextureId: ensureRes.value.spotTextureId,
      pointTextureId: ensureRes.value.pointTextureId,
      cascadeCount: plan.totalSlots,
      atlasDim: plan.atlas.width,
      atlasWidth: plan.atlas.width,
      atlasHeight: plan.atlas.height,
      atlasCols: plan.atlas.cols,
      atlasRows: plan.atlas.rows,
      vps: this.cascadeVps,
      spotShadows: plan.spotShadows,
      pointShadow: plan.pointShadows[0],
      pointShadows: plan.pointShadows,
    };
  }

  private resolveShadowFrameSetup(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasSkinned = false,
    internalShadowRevOverride?: number,
  ): Result<
    {
      readonly shadowLightIdx: number;
      readonly dirCascadeCount: number;
      readonly csmSlotCount: number;
      readonly hasShadowLight: boolean;
      readonly cascadeCount: number;
      readonly atlas: ShadowAtlasLayout;
      readonly spotShadows: readonly KernelStandardSpotShadowState[];
      readonly pointShadows: readonly KernelStandardPointShadowState[];
      readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
      readonly cachedShadowTextureId: TextureId | undefined;
      readonly csmShadowTextureId: TextureId | undefined;
      readonly spotShadowTextureId: TextureId | undefined;
      readonly pointShadowTextureId: TextureId | undefined;
      readonly csmArrayLayers: number;
      readonly spotArrayLayers: number;
      readonly pointCubeArrayLayers: number;
      readonly csmTileDim: number;
      readonly spotTileDim: number;
      readonly pointTileDim: number;
      readonly csmDirtyLayerMask: number;
      readonly spotDirtyLayerMask: number;
      readonly pointDirtyLayerMask: number;
      readonly cachedStaticShadowTextureId: TextureId | undefined;
      readonly cachedPrimaryShadowTextureId: TextureId | undefined;
      readonly cachedPrimaryShadowDummyTextureId: TextureId | undefined;
      readonly primaryShadowTileDim: number;
      readonly renderShadowPass: boolean;
      readonly shadowDirtySlotMask: number;
      readonly shadowStaticDirtySlotMask: number;
      readonly shadowUseStaticLayer: boolean;
      readonly shadowClearFullAtlas: boolean;
      readonly shadowClearFullStaticAtlas: boolean;
    },
    KernelError
  > {
    const defaultAtlas = computeShadowAtlasLayout(1, false, this.host.shadowMapSize);
    const hasExternalOutput =
      input.outputTextureId !== undefined ||
      (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0);
    const hasAnyShadowCastingLight =
      input.lights?.some((l) => l.castShadow === true && l.intensity > 0) === true;
    // Offscreen render-target passes with no shadow-casting lights (e.g. LUT/env/procedural bakes)
    // must not destroy the main scene's persistent shadow array pool or invalidate its shadow cache.
    if (
      (this.host.supportsScene4Bgl && input.skipScene4BglDraw === true) ||
      (hasExternalOutput && !hasAnyShadowCastingLight)
    ) {
      return ok({
        shadowLightIdx: -1,
        dirCascadeCount: 0,
        csmSlotCount: 0,
        hasShadowLight: false,
        cascadeCount: 1,
        atlas: defaultAtlas,
        spotShadows: [],
        pointShadows: [],
        spotShadowSlots: [],
        cachedShadowTextureId: undefined,
        csmShadowTextureId: undefined,
        spotShadowTextureId: undefined,
        pointShadowTextureId: undefined,
        csmArrayLayers: 0,
        spotArrayLayers: 0,
        pointCubeArrayLayers: 0,
        csmTileDim: 0,
        spotTileDim: 0,
        pointTileDim: 0,
        csmDirtyLayerMask: 0,
        spotDirtyLayerMask: 0,
        pointDirtyLayerMask: 0,
        cachedStaticShadowTextureId: undefined,
        cachedPrimaryShadowTextureId: undefined,
        cachedPrimaryShadowDummyTextureId: undefined,
        primaryShadowTileDim: 0,
        renderShadowPass: false,
        shadowDirtySlotMask: 0,
        shadowStaticDirtySlotMask: 0,
        shadowUseStaticLayer: false,
        shadowClearFullAtlas: false,
        shadowClearFullStaticAtlas: false,
      });
    }
    const plan = this.computeShadowSlots(
      input.camera,
      input.lights ?? [],
      input.elapsedSeconds,
      input.virtualShadowMap,
    );
    const hasShadowLight = plan.totalSlots > 0;
    const cascadeCount = Math.max(1, plan.totalSlots);
    const csmTileDim = plan.atlas.tileDim;
    const spotTileDim = plan.atlas.tileDim;
    const pointTileDim = Math.min(plan.atlas.tileDim, 512);
    const ensureRes = this.typedShadowPool.ensure(
      this.host.assets,
      this.typedShadowCache,
      {
        cascadeCount: plan.csmSlotCount,
        spotCount: plan.spotShadows.length,
        pointCount: plan.pointShadows.length,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
      },
      { csmTileDim, spotTileDim, pointTileDim },
    );
    if (!ensureRes.ok) return ensureRes;
    const ensured = ensureRes.value;
    this.lastCsmTileDim = csmTileDim;
    this.syncClusterLodShadowInvalidation(input.clusterLod);
    this.host.capturePendingVirtualShadowBounds(input.virtualShadowMap);
    const dirLight = plan.dirIdx >= 0 ? input.lights?.[plan.dirIdx] : undefined;
    const allowStaticCache =
      !hasSkinned || dirLight === undefined || dirLight.staticShadowCache !== false;
    const evalRes = evaluateTypedShadowFrameCache({
      assets: this.host.assets,
      pool: this.typedShadowPool,
      shadowCache: this.shadowCache,
      supportsScene4Bgl: this.host.supportsScene4Bgl,
      compositeOnly: input.compositeOnly === true,
      skipShadowRender: input.skipShadowRender === true,
      hasShadowLight,
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      totalSlots: plan.totalSlots,
      spotShadows: plan.spotShadows,
      pointShadows: plan.pointShadows,
      ensured,
      csmTileDim,
      spotTileDim,
      pointTileDim,
      cascadeVps: this.cascadeVps,
      cascadeLayerMasks: this.cascadeLayerMasks,
      externalRev: input.shadowCastersRevision,
      internalRev: internalShadowRevOverride ?? this.host.internalShadowCastersRevision,
      allowStaticCache,
      staggerCascades: dirLight?.staggerCascades === true,
      hasFeatureShadowDraws:
        input.customShadowDraws !== undefined && input.customShadowDraws.length > 0,
      staticCasterCount: this.host.objects.staticShadowCasters,
      dynamicCasterCount: this.host.objects.dynamicShadowCasters,
      staticChanges: this.host.objects.staticShadowChanges,
      dynamicChanges: this.host.objects.dynamicShadowChanges,
      staticBudgetBytes: this.host.staticShadowBudgetBytes,
      atlasRenderedOnce: this.shadowAtlasRenderedOnce,
    });
    if (!evalRes.ok) return evalRes;
    const shCache = evalRes.value;
    this.shadowAtlasRenderedOnce = shCache.renderedOnce;
    const cachedShadowTextureId =
      ensured.csmTextureId ?? ensured.spotTextureId ?? ensured.pointTextureId;
    return ok({
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      csmSlotCount: plan.csmSlotCount,
      hasShadowLight,
      cascadeCount,
      atlas: plan.atlas,
      spotShadows: plan.spotShadows,
      pointShadows: plan.pointShadows,
      spotShadowSlots: plan.spotShadowSlots,
      cachedShadowTextureId,
      csmShadowTextureId: ensured.csmTextureId,
      spotShadowTextureId: ensured.spotTextureId,
      pointShadowTextureId: ensured.pointTextureId,
      csmArrayLayers: plan.csmSlotCount > 0 ? ensured.shapes.csmArrayLayers : 0,
      spotArrayLayers: ensured.shapes.spotArrayLayers,
      pointCubeArrayLayers: ensured.shapes.pointCubeArrayLayers,
      csmTileDim,
      spotTileDim,
      pointTileDim,
      csmDirtyLayerMask: shCache.csmDirtyLayerMask,
      spotDirtyLayerMask: shCache.spotDirtyLayerMask,
      pointDirtyLayerMask: shCache.pointDirtyLayerMask,
      cachedStaticShadowTextureId: shCache.cachedStaticShadowTextureId,
      cachedPrimaryShadowTextureId: undefined,
      cachedPrimaryShadowDummyTextureId: undefined,
      primaryShadowTileDim: 0,
      renderShadowPass: shCache.renderShadowPass,
      shadowDirtySlotMask: shCache.shadowDirtySlotMask,
      shadowStaticDirtySlotMask: shCache.shadowStaticDirtySlotMask,
      shadowUseStaticLayer: shCache.shadowUseStaticLayer,
      shadowClearFullAtlas: shCache.shadowClearFullAtlas,
      shadowClearFullStaticAtlas: shCache.shadowClearFullStaticAtlas,
    });
  }

  private getOrRegisterFallbackBiasedShader(draw: KernelUniformFallbackDraw): ShaderProgramId {
    return getOrRegisterFallbackBiasedOrCustomShader(this.formatMatchedShaders, this.host, draw);
  }

  private hasAnyRectAreaLight(lights: readonly KernelStandardLightInput[]): boolean {
    for (let i = 0; i < lights.length; i++) {
      if (lights[i]?.kind === 'rect') return true;
    }
    return false;
  }

  selectFallbackDraws(
    draws: readonly KernelUniformFallbackDraw[],
    camera: KernelStandardCameraInput,
  ): void {
    selectStandardFallbackDraws(
      draws,
      camera,
      this.visibleFallbackDraws,
      this.transparentFallbackDraws,
      (draw) => this.getOrRegisterFallbackBiasedShader(draw),
    );
  }

  private resolveTonemapShaderOverrides(
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
  ): Partial<KernelStandardPipelineFrame['shaders']> {
    if (!hasColorLut) return {};
    const tonemapFormat: GPUTextureFormat = forceWitnessRgba8
      ? 'rgba8unorm'
      : this.host.outputFormat;
    const tonemapLdr = this.getOrRegisterFormatShader('tonemapLut', ['rgba8unorm']);
    return {
      tonemapLdr,
      tonemapLinearLdr: this.getOrRegisterFormatShader('tonemapLinearLut', [this.host.hdrFormat]),
      tonemapOutput:
        tonemapFormat === 'rgba8unorm'
          ? tonemapLdr
          : this.getOrRegisterFormatShader('tonemapLut', [tonemapFormat]),
    };
  }

  resolveFrameShaders(
    directTargetOutput: boolean,
    directMergedPass: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
    _useAeTex: boolean,
  ): KernelStandardPipelineFrame['shaders'] {
    const baseShaders: KernelStandardPipelineFrame['shaders'] = this.host.resources.shaders;
    const sceneFmt =
      activeSceneFormats[0] ?? (directTargetOutput ? this.host.outputFormat : this.host.hdrFormat);
    const flags =
      (directTargetOutput ? 1 : 0) |
      (directMergedPass ? 2 : 0) |
      (forceWitnessRgba8 ? 4 : 0) |
      (hasColorLut ? 8 : 0);
    if (
      this.cachedFrameShadersBase === baseShaders &&
      this.cachedFrameShadersFlags === flags &&
      this.cachedFrameShadersSceneFmt === sceneFmt &&
      this.cachedFrameShadersResult !== undefined
    ) {
      return this.cachedFrameShadersResult;
    }
    let shaders: KernelStandardPipelineFrame['shaders'] = baseShaders;
    if (directTargetOutput || sceneFmt !== this.host.hdrFormat) {
      const sceneOverrides = resolveSceneFormatShaderOverrides(
        directTargetOutput,
        directMergedPass,
        sceneFmt,
        this.host.hdrFormat,
        this.host.outputFormat,
        (kind) => this.getOrRegisterFormatShader(kind, [sceneFmt]),
      );
      if (Object.keys(sceneOverrides).length > 0) {
        shaders = overlayFrameShaders(shaders, sceneOverrides);
      }
    }
    if (forceWitnessRgba8 && this.host.outputFormat !== 'rgba8unorm') {
      shaders = overlayFrameShaders(shaders, {
        tonemapOutput: shaders.tonemapLdr,
        fxaaOutput: this.getOrRegisterFormatShader('fxaa', ['rgba8unorm']),
        presentBlitOutput: this.getOrRegisterFormatShader('presentBlit', ['rgba8unorm']),
        uiOverlayOutput: this.getOrRegisterFormatShader('uiOverlay', ['rgba8unorm']),
      });
    }
    if (hasColorLut) {
      shaders = overlayFrameShaders(
        shaders,
        this.resolveTonemapShaderOverrides(forceWitnessRgba8, hasColorLut),
      );
    }
    this.cachedFrameShadersBase = baseShaders;
    this.cachedFrameShadersFlags = flags;
    this.cachedFrameShadersSceneFmt = sceneFmt;
    this.cachedFrameShadersResult = shaders;
    return shaders;
  }

  getLastForwardScreenShadowState(): {
    readonly config: ForwardScreenShadowConfig | undefined;
    readonly fallbackReason:
      | 'channel-overflow'
      | 'coverage'
      | 'shadow-family'
      | 'no-shadow-lights'
      | undefined;
  } {
    return {
      config: this.lastForwardScreenShadowConfig,
      fallbackReason: this.lastForwardScreenShadowFallbackReason,
    };
  }

  private ensureDeferredVisibleSurfaceShaders(withSubsurface = false): {
    readonly rigid: ShaderProgramId;
    readonly rigidUntextured: ShaderProgramId;
    readonly skinned: ShaderProgramId;
    readonly skinnedUntextured: ShaderProgramId;
  } {
    const cached = withSubsurface
      ? this.deferredVisibleSurfaceSssShaders
      : this.deferredVisibleSurfaceShaders;
    if (cached !== undefined) {
      return cached;
    }
    const targets = [
      { format: this.host.hdrFormat, blendMode: 'none' as const },
      { format: 'rg32uint' as const, blendMode: 'none' as const },
      { format: 'r32uint' as const, blendMode: 'none' as const },
      { format: 'r32uint' as const, blendMode: 'none' as const },
      {
        format: withSubsurface ? ('rg32uint' as const) : ('r32uint' as const),
        blendMode: 'none' as const,
      },
      { format: 'rg32uint' as const, blendMode: 'none' as const },
      { format: 'rgba32uint' as const, blendMode: 'none' as const },
      { format: this.host.hdrFormat, blendMode: 'none' as const },
    ];
    const labelSuffix = withSubsurface ? '-sss' : '';
    const make = (
      code: string,
      skinned: boolean,
      untextured: boolean,
      label: string,
    ): ShaderProgramId => {
      if (!this.host.supportsScene4Bgl) return 0 as ShaderProgramId;
      const res = this.host.assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer',
        layoutFamilyId: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
        ...(untextured ? { customMaterialLayout: [] } : {}),
        vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
        colorTargets: targets,
        depthFormat: 'depth32float',
        sampleCount: 1,
        label,
      });
      return res.ok ? res.value : (0 as ShaderProgramId);
    };
    const nativeDevice = this.host.assets.nativeGpuDevice?.();
    const usePrimitiveIndex =
      nativeDevice === undefined ? true : nativeDevice.features?.has('primitive-index') === true;
    const bundle = {
      rigid: make(
        usePrimitiveIndex
          ? WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE
          : WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
        false,
        false,
        `standard.deferred-gbuffer-visible-surface${labelSuffix}`,
      ),
      rigidUntextured: make(
        usePrimitiveIndex
          ? WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED
          : WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
        false,
        true,
        `standard.deferred-gbuffer-visible-surface-untextured${labelSuffix}`,
      ),
      skinned: make(
        WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
        true,
        false,
        `standard.deferred-gbuffer-visible-surface-skinned${labelSuffix}`,
      ),
      skinnedUntextured: make(
        WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
        true,
        true,
        `standard.deferred-gbuffer-visible-surface-untextured-skinned${labelSuffix}`,
      ),
    };
    if (withSubsurface) {
      this.deferredVisibleSurfaceSssShaders = bundle;
    } else {
      this.deferredVisibleSurfaceShaders = bundle;
    }
    return bundle;
  }

  private getOrRegisterForwardShadowPunctualShader = (
    vertexEntry: 'vs_punctual' | 'vs_point_volume' | 'vs_spot_volume',
    fragmentEntry: 'fs_point' | 'fs_point_basic' | 'fs_spot' | 'fs_spot_compact' | 'fs_spot_gather',
    writeMask: number,
    cullMode: 'front' | 'back' | 'none',
    depthCompare: 'always' | 'greater-equal',
    depthFormat: GPUTextureFormat = 'depth32float',
  ): ShaderProgramId => {
    const key = `${vertexEntry}:${fragmentEntry}:${writeMask}:${cullMode}:${depthCompare}:${depthFormat}`;
    const existing = this.forwardShadowPunctualShaders.get(key);
    if (existing !== undefined) return existing;
    const res = this.host.assets.registerShaderProgram({
      code: WGSL_FORWARD_SHADOW_PROJECTION,
      vertexEntryPoint: vertexEntry,
      fragmentEntryPoint: fragmentEntry,
      layoutFamilyId: LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
      vertexBufferLayouts: [],
      colorTargets: [{ format: 'rgba8unorm', writeMask }],
      cullMode,
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare,
      },
      label: `forward-shadow-${fragmentEntry}-${writeMask}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.forwardShadowPunctualShaders.set(key, res.value);
    return res.value;
  };

  private isForwardScreenShadowEligible(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sampleCount: 1 | 4,
    directTargetOutput: boolean,
  ): boolean {
    return (
      input.forwardScreenShadow?.enabled === true &&
      input.compositeOnly !== true &&
      input.outputDepthTextureId === undefined &&
      input.forwardPrepass !== false &&
      this.host.supportsScene4Bgl &&
      !directTargetOutput &&
      input.deferredPath !== true &&
      sampleCount <= 1
    );
  }

  private resolveForwardScreenShadowTargetFormat(
    directional: boolean,
    lightCount: number,
    hadShadowedLocal: boolean,
    viewFade: boolean,
    ambientOcclusion: boolean,
  ): { readonly format: 'r8unorm' | 'rgba8unorm'; readonly neutral: boolean } | undefined {
    if (!directional && lightCount === 0) {
      if (viewFade && hadShadowedLocal) {
        return { format: 'rgba8unorm', neutral: true };
      }
      return undefined;
    }
    return {
      format: lightCount > 0 || ambientOcclusion ? 'rgba8unorm' : 'r8unorm',
      neutral: false,
    };
  }

  private resolveForwardScreenShadowConfig(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: {
      readonly dirCascadeCount: number;
      readonly shadowLightIdx: number;
      readonly pointShadows: readonly { readonly lightIndex: number; readonly baseSlot: number }[];
      readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
    },
    width: number,
    height: number,
    hasContactShadow: boolean,
    contactLight: KernelStandardLightInput | undefined,
    sampleCount: 1 | 4,
    directTargetOutput: boolean,
  ): ForwardScreenShadowConfig | undefined {
    this.lastForwardScreenShadowConfig = undefined;
    this.lastForwardScreenShadowFallbackReason = undefined;
    const req = input.forwardScreenShadow;
    if (
      req === undefined ||
      !this.isForwardScreenShadowEligible(input, sampleCount, directTargetOutput)
    ) {
      return undefined;
    }
    const directional = sh.dirCascadeCount > 0 || hasContactShadow;
    const ambientOcclusion = req.ambientOcclusion === true;
    const viewFade = req.viewFade === true;
    const pointShadowsPublished = req.pointShadowsPublished !== false;
    const plan = planForwardPunctualShadows({
      lights: input.lights,
      camera: input.camera,
      width,
      height,
      directional,
      ambientOcclusion,
      viewFade,
      spotShadowSlots: sh.spotShadowSlots,
      spotVps: this.cascadeVps,
      pointShadows: sh.pointShadows,
      lightEntities: req.lightEntities,
    });
    if (plan.kind === 'raw') {
      this.lastForwardScreenShadowFallbackReason = plan.reason;
      return undefined;
    }
    if (plan.point && !pointShadowsPublished) {
      this.lastForwardScreenShadowFallbackReason = 'shadow-family';
      return undefined;
    }
    const hasEnabledForwardGbufferFeature = this.host.features.some(
      (f) =>
        f.enabled !== false &&
        (f as { readonly isZeroPassBridge?: boolean }).isZeroPassBridge !== true &&
        (f.name.includes('gtao') || f.name.includes('ssr')),
    );
    const targetFormat = this.resolveForwardScreenShadowTargetFormat(
      directional,
      plan.lights.length,
      plan.hadShadowedLocal,
      viewFade,
      ambientOcclusion,
    );
    if (targetFormat === undefined) {
      this.lastForwardScreenShadowFallbackReason = 'no-shadow-lights';
      return undefined;
    }
    this.ensureMaterialFlagCache();
    // The dedicated receiver owns the explicit 2D PMREM and packed punctual/AO channels.
    // Never replace either contract with a single red-channel sample, and never feed a
    // 6-layer cubemap (such as physical-atmosphere sky IBL) into the dedicated receiver's
    // 2D PMREM `samplePmrem` binding.
    const sceneReceiver =
      targetFormat.format === 'r8unorm' &&
      !input.envPrefilter2dTextureId &&
      this.cachedSupportsSceneSunReceiver;
    if (
      hasEnabledForwardGbufferFeature ||
      (!sceneReceiver &&
        (this.cachedHasUncoveredForwardScreenShadowMat || hasCubemapOnlyForwardIbl(input)))
    ) {
      this.lastForwardScreenShadowFallbackReason = 'coverage';
      return undefined;
    }
    const spotMode: false | 'uniform' | 'compact' = !plan.spot
      ? false
      : pointShadowsPublished
        ? 'uniform'
        : 'compact';
    const cfg: ForwardScreenShadowConfig = {
      enabled: true,
      format: targetFormat.format,
      sceneReceiver,
      directional,
      contact: hasContactShadow,
      ambientOcclusion,
      aoRadius: req.aoRadius ?? 0.5,
      aoBias: req.aoBias !== undefined ? Math.max(0.005, req.aoBias * 0.01) : 0.02,
      aoIntensity: req.aoIntensity ?? 1.0,
      aoStrength: req.aoStrength ?? 0.0,
      gatherSpot: req.gatherSpot === true,
      viewFade,
      pointShadowsPublished,
      neutral: targetFormat.neutral,
      spotMode,
      plan,
    };
    this.packForwardScreenShadowUniforms(input, sh, cfg, width, height, contactLight);
    this.lastForwardScreenShadowConfig = cfg;
    return cfg;
  }

  private packForwardScreenShadowUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: {
      readonly shadowLightIdx: number;
      readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
    },
    cfg: ForwardScreenShadowConfig,
    width: number,
    height: number,
    contactLight: KernelStandardLightInput | undefined,
  ): void {
    packForwardScreenShadowUniformBuffer(
      {
        out: this.forwardShadowProjUboF32,
        invViewProjScratch: this.invViewProjScratch,
        invProjScratch: this.forwardShadowInvProjScratch,
        spotVols: this.forwardShadowSpotVols,
        tmpMat: this.forwardShadowTmpMat,
        cascadeVps: this.cascadeVps,
      },
      input,
      sh,
      cfg,
      width,
      height,
      contactLight,
    );
    packForwardScreenSkylightUbo(this.forwardScreenSkylightF32, this.forwardScreenSkylightU32, cfg);
    this.host.assets.setForwardScreenSkylight?.(this.forwardScreenSkylightBytes);
    this.host.assets.setForwardScreenPrefilter?.(input.envPrefilter2dTextureId);
  }

  private resolveEffectiveSceneHdrFormat(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): GPUTextureFormat {
    // Features that render directly into `targets.sceneColor` compile pipelines against
    // `this.host.hdrFormat` (`rgba16float`) and pin the scene HDR format. Features that only
    // sample `sceneColor` and write their own attachment (`samplesSceneColorOnly`) must not
    // change `sceneColor`'s format between frames with and without them.
    const hasFeatureColorFormatPin = activeFeatures.some(
      (f) =>
        f.enabled !== false &&
        f.samplesSceneColorOnly !== true &&
        (f.stage === 'after-depth' ||
          f.stage === 'after-opaque' ||
          f.stage === 'before-medium' ||
          f.stage === 'before-transparent' ||
          f.stage === 'after-transparent' ||
          f.stage === 'scene'),
    );
    // Packed `rg11b10ufloat` carries no alpha channel (reads as 1.0 in WGSL) and cannot store
    // negative Display P3 components or serve WebGPU `alphaToCoverageEnabled` pipelines, so
    // preserve `this.host.hdrFormat` (`rgba16float`) whenever tonemap propagates scene alpha,
    // targets wide-gamut Display P3 output, or any `alphaToCoverage` material is registered.
    const packedHdrIncompatible =
      input.sceneHdrFormat === 'rg11b10ufloat' &&
      (!resolveSupportsRg11b10ufloatRenderable(this.host.kernel) ||
        !supportsPackedSceneHdrFormat(input.camera) ||
        this.host.alphaToCoverageMaterials.size > 0 ||
        input.oitEnabled === true);
    return !directTargetOutput &&
      input.sceneHdrFormat !== undefined &&
      !packedHdrIncompatible &&
      !hasFeatureColorFormatPin &&
      input.needOpaqueColorSnapshot !== true
      ? input.sceneHdrFormat
      : this.host.hdrFormat;
  }

  private ensureOptionalForwardScreenShaders(
    topology: KernelStandardGraphTopology,
  ): Result<void, KernelError> {
    if (topology.forwardScreenRoute === 'route-a' && this.forwardRouteAShaders === undefined) {
      const rARes = createForwardDirectionalShadowRouteAShaders(this.host.assets, {
        point: this.host.supportsCubeArrayDepth,
        spot: true,
        punctual: true,
      });
      if (!rARes.ok) return rARes;
      this.forwardRouteAShaders = rARes.value;
    }
    if (topology.forwardScreenRoute === 'route-b' && this.forwardRouteBShaders === undefined) {
      const rBRes = createForwardScreenDataShaders(this.host.assets);
      if (!rBRes.ok) return rBRes;
      this.forwardRouteBShaders = rBRes.value;
    }
    if (topology.hasOpaqueFog === true && this.opaqueFogShaders === undefined) {
      this.opaqueFogShaders = createOpaqueFogShaderCache(this.host.assets);
    }
    return ok(undefined);
  }

  private ensureOptionalDeferredShaders(
    topology: KernelStandardGraphTopology,
  ): Result<void, KernelError> {
    const needHzb =
      topology.deferredAo === true ||
      topology.deferredSsr === true ||
      topology.forwardInlineSsr === true ||
      topology.forwardFullDepthSsao === true ||
      topology.forwardScreenRoute === 'route-a' ||
      (topology.forwardScreenRoute === 'route-b' && topology.aoEnabled === true);
    const needAo =
      topology.deferredAo === true ||
      topology.forwardSsaoScale !== undefined ||
      topology.aoEnabled === true ||
      topology.forwardFullDepthSsao === true;
    const needSsr = topology.deferredSsr === true;
    if (needHzb && this.depthPyramidShaders === undefined) {
      const hzbRes = createKernelDepthPyramidShaders(this.host.assets, this.host.supportsCompute);
      if (!hzbRes.ok) return hzbRes;
      this.depthPyramidShaders = hzbRes.value;
    }
    if (needAo && this.hdrpAoShaders === undefined) {
      const aoRes = createKernelHdrpAoShaders(
        this.host.assets,
        this.host.hdrFormat,
        this.host.supportsCompute,
      );
      if (!aoRes.ok) return aoRes;
      this.hdrpAoShaders = aoRes.value;
    }
    if (needSsr && this.deferredSsrShaders === undefined) {
      const ssrRes = createKernelDeferredSsrShaders(
        this.host.assets,
        this.host.hdrFormat,
        this.host.supportsCompute,
      );
      if (!ssrRes.ok) return ssrRes;
      this.deferredSsrShaders = ssrRes.value;
    }
    return this.ensureOptionalForwardScreenShaders(topology);
  }

  private prepareFrameLensAndMotionBlur(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    effectiveOutputFormat: GPUTextureFormat,
    topology: KernelStandardGraphTopology,
    useAeTex: boolean,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  ): void {
    if (input.directOutput === true && input.deferredPath !== true) {
      this.activeLensPost = EMPTY_LENS_POST_HANDLES;
      this.activeMotionBlur = EMPTY_MOTION_BLUR_HANDLES;
      return;
    }
    const hasAutoExposure = activeFeatures.some(
      (f) => f.enabled !== false && f.name.includes('auto-exposure'),
    );
    const needsPostSceneColorHalf =
      topology.bloomEnabled ||
      topology.hasLensFlare === true ||
      topology.localExposure !== undefined ||
      hasAutoExposure;
    this.activeLensPost = this.lensPost.prepareFrame(
      input.camera,
      effectiveOutputFormat,
      topology.lensFlareConsumerKind ?? 'grade',
      topology.lensFlarePortable === true,
      topology.hasLdrReadback === true,
      useAeTex,
      needsPostSceneColorHalf,
    );
    const motionBlurUsesMsaaDepth =
      topology.sampleCount === 4 &&
      topology.needsMsaaDepthResolve !== true &&
      topology.prepassMode !== 'msaa-center-only' &&
      this.host.supportsScene4Bgl;
    this.activeMotionBlur =
      topology.hasMotionBlur === true
        ? this.motionBlur.prepareFrame(input.camera, width, height, motionBlurUsesMsaaDepth, {
            supportsCompute: this.host.supportsCompute,
            supportsStorageTexture: this.host.supportsStorageTexture,
            rg16floatRenderable: this.host.rg16floatRenderable,
          })
        : EMPTY_MOTION_BLUR_HANDLES;
  }

  private isContactShadowDisallowed(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
  ): boolean {
    return (
      directTargetOutput ||
      input.compositeOnly === true ||
      input.outputDepthTextureId !== undefined ||
      (input.deferredPath !== true && input.forwardPrepass === false)
    );
  }

  private resolveTopologyForwardRouteInput(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): 'none' | 'route-a' | 'route-b' | undefined {
    if (input.compositeOnly === true || input.outputDepthTextureId !== undefined) return 'none';
    return input.forwardScreenRoute === 'auto' ? undefined : input.forwardScreenRoute;
  }

  private resolveVisibilityTopologyOverlay(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
    clusterLodMainPlan?: import('@forgeax/engine-shader/kernel-srp').ClusterLodPreparedViewPlan,
  ) {
    const visibilityPlan = this.host.prepareVisibilityBufferForTopology(
      input,
      baseBuilt.topology,
      activeFeatures,
      width,
      height,
      clusterLodMainPlan,
    );
    if (visibilityPlan?.active !== true) {
      return { topology: baseBuilt.topology, topoKey: baseBuilt.topoKey, visibilityPlan };
    }
    const hasVbDebugRb =
      input.visibilityHitReadbackTicketId !== undefined ||
      input.visibilityMaskReadbackTicketId !== undefined ||
      input.visibilityGbufferReadbackTickets !== undefined;
    return {
      topology: {
        ...baseBuilt.topology,
        visibilityBuffer: true,
        ...(hasVbDebugRb ? { visibilityDebugReadbacks: true } : {}),
      },
      topoKey: `${baseBuilt.topoKey}:vb1${hasVbDebugRb ? ':vbrb' : ''}`,
      visibilityPlan,
    };
  }

  private prepareOverlays(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
    sh: Parameters<StandardRendererPassHost['prepareClusterLodForTopology']>[1] & {
      readonly shadowLightIdx: number;
    },
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
  ) {
    if (input.camera.localExposure)
      this.localResources ??= new LocalExposureResources(this.host.assets);
    const postBuilt =
      this.localResources?.prepareGraph(
        baseBuilt,
        this.host,
        input,
        activeFeatures,
        baseBuilt.topology.hdrFormat,
      ) ?? baseBuilt;
    // Triangle visualization needs emission metadata, but must not schedule the
    // depth-biased cluster debug raster. The VB hit already names the winning primitive.
    const clusterLodBundle = this.host.prepareClusterLodForTopology(
      clusterTriangleIds in input && input[clusterTriangleIds] === true
        ? { ...input, clusterLodDebug: true }
        : input,
      sh,
      this.cascadeVps,
      this.cascadeCullVps,
      this.cascadeCamPositions,
      this.cascadeLayerMasks,
      width,
      height,
    );
    const clusterBuilt = resolveClusterLodTopologyOverlay(
      input.clusterLodDebug,
      postBuilt,
      clusterLodBundle,
    );
    const visBuilt = this.resolveVisibilityTopologyOverlay(
      input,
      clusterBuilt,
      activeFeatures,
      width,
      height,
      clusterLodBundle.mainPlan,
    );
    const preparedVsm = this.host.prepareVirtualShadowMapForTopology(
      input,
      visBuilt.topology,
      width,
      height,
      sh.shadowLightIdx,
      visBuilt.topology.hasContactShadow === true,
    );
    if (preparedVsm && !preparedVsm.ok) return preparedVsm;
    const virtualShadowMapPlan = preparedVsm?.value;
    const vsmBuilt = resolveVirtualShadowMapTopologyOverlay(visBuilt, virtualShadowMapPlan);
    const lighting = this.ensureOptionalDeferredShaders(vsmBuilt.topology);
    if (!lighting.ok) return lighting;
    const geometryRoutingPlan = this.host.prepareGeometryRoutingForTopology(
      input,
      vsmBuilt.topology.sampleCount ?? 1,
      visBuilt.visibilityPlan?.active === true,
      clusterLodBundle.mainPlan,
    );
    const wantRouting = geometryRoutingPlan?.active === true;
    return {
      topology: wantRouting
        ? { ...vsmBuilt.topology, geometryRoutingDebug: true }
        : vsmBuilt.topology,
      topoKey: wantRouting ? `${vsmBuilt.topoKey}:grdbg` : vsmBuilt.topoKey,
      clusterLodBundle,
      visibilityPlan: visBuilt.visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
    };
  }

  private canUseGeneralOcclusion(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    sampleCount: number,
    hasScreenShadow: boolean,
  ): boolean {
    return (
      input.visibleSurface === undefined &&
      input.occlusionCulling === true &&
      input.geometryLane !== 'direct' &&
      !directTargetOutput &&
      input.outputDepthTextureId === undefined &&
      sampleCount === 1 &&
      !hasScreenShadow &&
      this.host.supportsHzbOcclusion()
    );
  }

  prepareFrameGraph(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    hasTransparent: boolean,
    shadowRevOverride: number | undefined,
    forceWitnessRgba8: boolean,
    hasSkinned = false,
  ) {
    const shadowSetupRes = this.resolveShadowFrameSetup(input, hasSkinned, shadowRevOverride);
    if (!shadowSetupRes.ok) return shadowSetupRes;
    const sh = shadowSetupRes.value;

    const directCfg = this.resolveDirectOutputConfig(input);
    const activeFeatures =
      input.directOutput === true && input.deferredPath !== true
        ? this.filterDirectOutputFeatures(this.host.features)
        : this.host.features;
    const effectiveHdrFormat = this.resolveEffectiveSceneHdrFormat(
      input,
      directCfg.directTargetOutput,
      activeFeatures,
    );
    this.prepareForwardInlineSsrState(
      input,
      width,
      height,
      effectiveHdrFormat,
      directCfg.directTargetOutput,
    );
    const customOpaqueDraws = input.customOpaqueDraws ?? [];
    const customTransparentDraws = input.customTransparentDraws ?? [];
    const effectiveHasTransparent = hasTransparent || customTransparentDraws.length > 0;
    const activeSceneFormats = directCfg.directTargetOutput
      ? directCfg.outputColorFormats
      : [effectiveHdrFormat];
    const overrideShaderId = this.resolveOverrideShaderId(input.overrideMode, activeSceneFormats);
    const directEnc = this.resolveDirectOutputEncoding(
      input,
      activeSceneFormats[0] ?? this.host.outputFormat,
    );
    const willDirectMerge = canMergeDirectForwardOutput(input, directCfg, this.host);
    const useAeTex =
      !this.host.supportsScene4Bgl &&
      this.host.features.some((f) => f.enabled !== false && f.name === 'kernel.auto-exposure');
    const shaders = this.host.resolveFrameShaders(
      directCfg.directTargetOutput,
      willDirectMerge,
      activeSceneFormats,
      forceWitnessRgba8,
      input.camera.colorLutTextureId !== undefined,
      useAeTex,
    );

    this.temporalFrameCounter = (this.temporalFrameCounter + 1) >>> 0;
    const temporalActive = !directCfg.directTargetOutput && this.hasTemporalFeature();
    const contactLight = this.isContactShadowDisallowed(input, directCfg.directTargetOutput)
      ? undefined
      : resolveContactShadowLight(input);
    const hasContactShadow = contactLight !== undefined;
    if (hasContactShadow) {
      packContactShadowUniform(
        this.contactShadowUboF32,
        this.invViewProjScratch,
        input,
        contactLight,
        temporalActive,
        this.temporalFrameCounter,
      );
    }

    const deferredActive =
      !directCfg.directTargetOutput && this.host.supportsScene4Bgl && input.deferredPath === true;
    const sampleCount: 1 | 4 = deferredActive
      ? 1
      : resolveStandardSampleCount(
          input,
          directCfg.directTargetOutput,
          directCfg.outputColorFormats,
        );

    const forwardShadowScale =
      !directCfg.directTargetOutput && input.renderScale !== undefined && input.renderScale < 0.999
        ? normalizeSceneScale(input.renderScale, input.fixedSceneScale)
        : undefined;
    const forwardShadowExtent = resolveRenderScaledExtent(
      width,
      height,
      forwardShadowScale,
      input.fixedSceneScale,
    );
    const forwardScreenShadow = this.resolveForwardScreenShadowConfig(
      input,
      sh,
      forwardShadowExtent.width,
      forwardShadowExtent.height,
      hasContactShadow,
      contactLight,
      sampleCount,
      directCfg.directTargetOutput,
    );
    const effectiveOutputFormat: GPUTextureFormat = forceWitnessRgba8
      ? 'rgba8unorm'
      : this.host.outputFormat;
    const effectiveHeadless = forceWitnessRgba8 || this.host.headless;
    const deferredVsShaders =
      input.deferredPath === true && input.visibleSurface !== undefined
        ? this.ensureDeferredVisibleSurfaceShaders(
            activeFeatures.some((f) => f.name === 'kernel.subsurface-scatter'),
          )
        : undefined;

    const generalOcclusionActive = this.canUseGeneralOcclusion(
      input,
      directCfg.directTargetOutput,
      sampleCount,
      forwardScreenShadow !== undefined,
    );
    this.host.syncOcclusionCullingFrame(input, generalOcclusionActive, width, height);
    const effectiveShaders =
      deferredVsShaders === undefined
        ? shaders
        : overlayFrameShaders(shaders, {
            deferredGbufferVisibleSurface: deferredVsShaders.rigid,
            deferredGbufferVisibleSurfaceUntextured: deferredVsShaders.rigidUntextured,
            deferredGbufferVisibleSurfaceSkinned: deferredVsShaders.skinned,
            deferredGbufferVisibleSurfaceUntexturedSkinned: deferredVsShaders.skinnedUntextured,
          });
    const baseBuilt = this.buildFrameTopologyKey(
      input,
      sh,
      directCfg,
      width,
      height,
      effectiveHasTransparent,
      hasContactShadow && forwardScreenShadow === undefined,
      effectiveOutputFormat,
      effectiveHeadless,
      forwardScreenShadow === undefined
        ? undefined
        : {
            format: forwardScreenShadow.format,
            neutral: forwardScreenShadow.neutral,
            sceneReceiver: forwardScreenShadow.sceneReceiver === true,
          },
      activeFeatures,
      effectiveHdrFormat,
    );
    const overlays = this.prepareOverlays(input, baseBuilt, sh, activeFeatures, width, height);
    if ('ok' in overlays) return overlays;
    const {
      topology,
      topoKey,
      clusterLodBundle,
      visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
    } = overlays;
    const debugLinesTargetFormat: GPUTextureFormat | undefined = !topology.hasDebugLines
      ? undefined
      : topology.directTargetOutput === true
        ? (topology.outputColorFormats?.[0] ?? topology.outputFormat)
        : topology.hasBarrelDistortion === true
          ? topology.hdrFormat
          : topology.outputFormat;
    const finalShaders =
      debugLinesTargetFormat !== undefined && debugLinesTargetFormat !== this.host.outputFormat
        ? overlayFrameShaders(effectiveShaders, {
            debugLines: this.getOrRegisterFormatShader('debugLines', [debugLinesTargetFormat]),
          })
        : effectiveShaders;

    if (width > 0 && height > 0) {
      syncHostVisibleAndTemporalFrame(
        this.host,
        input,
        directCfg.directTargetOutput,
        topology,
        width,
        height,
        clusterLodBundle.cutChangedObjectIds,
      );
    }
    const framePreExp = this.preExposureController.prepareFrame(
      this.host.assets,
      input,
      directCfg.directTargetOutput,
      activeFeatures,
      width,
      height,
    );
    const hwrtShadowState = this.packActiveHwrtDirShadowUniform(
      topology,
      input,
      sh.shadowLightIdx,
      forwardShadowExtent,
      hasContactShadow,
    );
    this.packViewUniforms(
      input,
      sh.hasShadowLight,
      sh.shadowLightIdx,
      sh.dirCascadeCount,
      sh.atlas,
      sh.spotShadows,
      sh.pointShadows,
      directCfg.directTargetOutput,
      !sh.renderShadowPass && this.shadowAtlasRenderedOnce,
      hwrtShadowState.effectiveContact,
      sampleCount > 1,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      this.isExternalOpaqueFogActive(topology),
      hwrtShadowState.hwrtActive || topology.forwardScreenShadow?.sceneReceiver === true,
    );
    const v2Route =
      input.directOutput === true && input.deferredPath !== true
        ? undefined
        : resolveStandardOutputV2Route(topology, activeFeatures);
    this.packPostUniforms(
      input,
      width,
      height,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      directEnc.exposure,
      v2Route,
      framePreExp.preExposure,
    );
    const graphRes = compileOrReuseSrpKernelGraph(
      this.host.graphCache,
      topology,
      topoKey,
      activeFeatures,
      width,
      height,
      {
        historyPool: this.host.historyPool,
        depthPyramidShaders: this.depthPyramidShaders,
        deferredSsrShaders: this.deferredSsrShaders,
        hdrpAoShaders: this.hdrpAoShaders,
        forwardRouteAShaders: this.forwardRouteAShaders,
        forwardRouteBShaders: this.forwardRouteBShaders,
        projectedDecalHandle: activeForwardDecals(activeFeatures, topology),
        opaqueFogShaders: this.opaqueFogShaders,
        defaultShadowSampler: this.host.resources.defaultShadowSampler,
        onGtaoHistoryAdvance: (frames) => {
          this.lastGtaoHistoryFrames = frames;
        },
      },
    );
    if (!graphRes.ok) return graphRes;

    this.prepareFrameLensAndMotionBlur(
      input,
      width,
      height,
      effectiveOutputFormat,
      topology,
      useAeTex,
      activeFeatures,
    );

    return ok({
      sh,
      directCfg,
      customOpaqueDraws,
      customTransparentDraws,
      effectiveHasTransparent,
      hasContactShadow,
      forwardScreenShadow,
      overrideShaderId,
      shaders: finalShaders,
      topology,
      clusterLodBundle,
      visibilityBufferPlan: visibilityPlan,
      virtualShadowMapPlan,
      geometryRoutingPlan,
      graph: graphRes.value,
    });
  }

  private prepareForwardInlineSsrState(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    effectiveHdrFormat: GPUTextureFormat,
    directTargetOutput: boolean,
  ): void {
    const ssrEnabled =
      !directTargetOutput &&
      input.deferredPath !== true &&
      input.forwardPrepass !== false &&
      input.forwardInlineSsr?.enabled === true;
    this.forwardSsaoActiveThisFrame =
      !directTargetOutput &&
      input.deferredPath !== true &&
      input.forwardPrepass !== false &&
      input.forwardFullDepthSsao?.enabled === true;
    if (!ssrEnabled) {
      if (this.forwardSsrWasEnabled) {
        this.host.historyPool.invalidate('forward.ssr.history');
        this.forwardSsrWasEnabled = false;
      }
      this.forwardSsrLastReadId = 0;
      this.forwardSsrLastWriteId = 0;
      this.forwardSsrActiveThisFrame = false;
      return;
    }
    const scale =
      input.renderScale !== undefined && input.renderScale < 0.999
        ? normalizeSceneScale(input.renderScale, input.fixedSceneScale)
        : 1;
    const histW = Math.max(1, Math.round(width * scale));
    const histH = Math.max(1, Math.round(height * scale));
    const historyVersion = input.forwardInlineSsr?.historyVersion ?? 0;
    if (this.forwardSsrWasEnabled && historyVersion !== this.forwardSsrLastHistoryVersion) {
      this.host.historyPool.invalidate('forward.ssr.history');
    }
    this.forwardSsrLastHistoryVersion = historyVersion;
    const slotRes = this.host.historyPool.acquire('forward.ssr.history', {
      width: histW,
      height: histH,
      format: gpuTextureFormatToCode(effectiveHdrFormat),
      exactLabel: 'ssr-scene-color-history',
    });
    if (slotRes.ok) {
      this.forwardSsrLastReadId = slotRes.value.read;
      this.forwardSsrLastWriteId = slotRes.value.write;
      this.forwardSsrActiveThisFrame = slotRes.value.historyValid;
      this.forwardSsrWasEnabled = true;
    } else {
      this.forwardSsrLastReadId = 0;
      this.forwardSsrLastWriteId = 0;
      this.forwardSsrActiveThisFrame = false;
    }
  }

  private supportsSceneDepth32Stencil8(): boolean {
    return this.host.supportsScene4Bgl && resolveSupportsDepth32FloatStencil8(this.host.kernel);
  }

  getTopologyMemoStats(): { readonly hits: number; readonly misses: number } {
    return this.topologyMemo.stats();
  }

  private buildFrameTopologyKey(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: {
      readonly hasShadowLight: boolean;
      readonly shadowUseStaticLayer: boolean;
      readonly atlas: { readonly width: number; readonly height: number };
      readonly primaryShadowTileDim: number;
      readonly csmArrayLayers: number;
      readonly spotArrayLayers: number;
      readonly pointCubeArrayLayers: number;
      readonly shadowLightIdx?: number | undefined;
    },
    directCfg: {
      readonly directTargetOutput: boolean;
      readonly outputColorFormats: readonly GPUTextureFormat[];
      readonly hasExternalOutputTarget: boolean;
    },
    width: number,
    height: number,
    effectiveHasTransparent: boolean,
    hasContactShadow: boolean,
    effectiveOutputFormat: GPUTextureFormat,
    effectiveHeadless: boolean,
    forwardScreenShadow?: KernelStandardGraphTopology['forwardScreenShadow'],
    featuresOverride?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    hdrFormatOverride?: GPUTextureFormat,
  ) {
    this.ensureMaterialFlagCache();
    const effectiveHdrFormat = hdrFormatOverride ?? this.host.hdrFormat;
    const features = featuresOverride ?? this.host.features;
    const hasDebugLines = hasRenderableDebugLines(this.host);
    const hasUiOverlay =
      !(directCfg.directTargetOutput && directCfg.hasExternalOutputTarget) &&
      this.host.uiOverlayActive &&
      this.host.uiDynamicTexId !== undefined;
    const hasOpaqueDepthSnapshot =
      input.needOpaqueDepthSnapshot === true &&
      this.host.opaqueDepthSnapshot.textureId !== undefined &&
      this.host.opaqueDepthSnapshot.width === width &&
      this.host.opaqueDepthSnapshot.height === height;
    const hasOpaqueColorSnapshot =
      input.needOpaqueColorSnapshot === true &&
      this.host.opaqueColorSnapshot.textureId !== undefined &&
      this.host.opaqueColorSnapshot.width === width &&
      this.host.opaqueColorSnapshot.height === height;
    const supportsHzbOcclusion = this.host.supportsHzbOcclusion();
    const supportsDepth32FloatStencil8 = this.supportsSceneDepth32Stencil8();
    const forwardScreenRouteInput = this.resolveTopologyForwardRouteInput(input);
    const csmArrayLayers = resolveTopologyCsmArrayLayers(sh.csmArrayLayers, MAX_CSM_ARRAY_LAYERS);
    const hasPlanarReflectionInline = this.planarReflectionTexId !== 0;

    const memoInput = buildStandardTopologyMemoInput(
      this.host,
      this.cachedMatFlagsRev,
      {
        hasForwardOnlyDeferredMat: this.cachedHasForwardOnlyDeferredMat,
        hasFullDeferredContextYMat: this.cachedHasFullDeferredContextYMat,
        hasDeferredGbufferMat: this.cachedHasDeferredGbufferMat,
      },
      input,
      sh,
      csmArrayLayers,
      directCfg,
      width,
      height,
      effectiveHasTransparent,
      hasContactShadow,
      effectiveOutputFormat,
      effectiveHeadless,
      effectiveHdrFormat,
      forwardScreenShadow,
      forwardScreenRouteInput,
      {
        hasDebugLines,
        hasUiOverlay,
        nativeUi: hasUiOverlay ? this.host.nativeUi : undefined,
        hasOpaqueDepthSnapshot,
        hasOpaqueColorSnapshot,
        hasPlanarReflectionInline,
        supportsHzbOcclusion,
        supportsDepth32FloatStencil8,
      },
      features,
    );
    return this.topologyMemo.resolve(memoInput, () => {
      const effectiveTopologyInput =
        input.unfoggedOpaque === undefined && this.host.unfoggedOpaqueMaterials.size > 0
          ? { ...input, unfoggedOpaque: true }
          : input;
      const built = buildStandardTopologyKey(
        effectiveTopologyInput,
        {
          hdrFormat: effectiveHdrFormat,
          outputFormat: effectiveOutputFormat,
          headless: effectiveHeadless,
          supportsScene4Bgl: this.host.supportsScene4Bgl,
          supportsCompute: this.host.supportsCompute,
          compositeOnly: input.compositeOnly === true,
          supportsHzbOcclusion,
          hasShadowLight: sh.hasShadowLight,
          hasStaticShadowLayer: sh.shadowUseStaticLayer,
          shadowAtlasDim: sh.atlas.width,
          shadowAtlasHeight: sh.atlas.height,
          primaryShadowTileDim: sh.primaryShadowTileDim,
          bloomFormat: this.host.bloomFormat,
          hasTransparent: effectiveHasTransparent,
          hasDebugLines,
          hasUiOverlay,
          nativeUi: hasUiOverlay ? this.host.nativeUi : undefined,
          directTargetOutput: directCfg.directTargetOutput,
          ...(input.directNeedsPresentBlit === true ? { directNeedsPresentBlit: true } : {}),
          outputColorFormats: directCfg.outputColorFormats,
          hasExternalOutputTarget: directCfg.hasExternalOutputTarget,
          hasExternalDepthTarget: input.outputDepthTextureId !== undefined,
          hasBackgroundTexture:
            input.backgroundTextureId !== undefined || input.backgroundCubeTextureId !== undefined,
          hasStencil: input.stencilRef !== undefined,
          supportsDepth32FloatStencil8,
          hasTransmission: input.camera.hasTransmission === true,
          hasContactShadow,
          ...(input.hwrtDirectionalShadow === true &&
          sh.shadowLightIdx !== undefined &&
          sh.shadowLightIdx >= 0 &&
          input.lights[sh.shadowLightIdx]?.kind === 'directional' &&
          this.supportsSceneAccel()
            ? { hwrtDirectionalShadow: true }
            : {}),
          hasForwardOnlyDeferred: this.cachedHasForwardOnlyDeferredMat,
          hasFullDeferredContextY: this.cachedHasFullDeferredContextYMat,
          hasOpaqueDepthSnapshot,
          hasOpaqueColorSnapshot,
          hasSingleLayerMedium: input.hasSingleLayerMedium === true,
          waterUnderwater: input.waterUnderwater === true,
          ...(forwardScreenShadow === undefined ? {} : { forwardScreenShadow }),
          forwardPositionOnlyDepth: this.host.forwardPositionOnlyDepth,
          forwardScreenRoute: resolveDecalRoute(
            this.host,
            input,
            features,
            forwardScreenRouteInput,
            directCfg.directTargetOutput,
            forwardScreenShadow !== undefined,
          ),
          hasTypedShadowArrays: sh.hasShadowLight,
          csmArrayLayers,
          spotArrayLayers: sh.spotArrayLayers,
          pointCubeArrayLayers: sh.pointCubeArrayLayers,
          supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
          float16Filterable: this.host.float16Filterable,
          r16floatRenderable: this.host.r16floatRenderable,
          rg16floatRenderable: this.host.rg16floatRenderable,
          rgba16floatRenderable: this.host.rgba16floatRenderable,
          supportsStorageTexture: this.host.supportsStorageTexture,
          hasPlanarReflectionInline,
        },
        features,
      );
      if (
        built.topology.deferredPath === true &&
        built.topology.hasForwardOnlyDeferred === true &&
        !this.cachedHasDeferredGbufferMat
      ) {
        return {
          topology: { ...built.topology, deferredForwardOnlyOcclusion: true },
          topoKey: `${built.topoKey}|dfo:1`,
        };
      }
      return built;
    });
  }

  private uploadFallbackSkinPalette(draws: readonly KernelUniformFallbackDraw[]): void {
    // All WebGL2 skinned passes (Uniform PBR, WBOIT, Fallback Depth/Shadow) consume
    // 255-bone `SkinUniformTask` 16 KiB UBO slices directly (0 vertex textures).
    const offsets = this.fallbackSkinOffsets;
    offsets.length = draws.length;
    offsets.fill(0);
  }

  private prepareFallbackSceneUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    directEnc: { readonly modePlusOne: number; readonly encodeSrgb: boolean },
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): void {
    const shLight =
      prepared.sh.shadowLightIdx >= 0 ? input.lights?.[prepared.sh.shadowLightIdx] : undefined;
    const clusterMeta = this.uploadFallbackClusterTexture(
      input.lights,
      prepared.sh.spotShadowSlots,
    );
    packFallbackSceneUniform(this.fallbackSceneUboF32, input, this.host.defaultAmbientColor, {
      hasShadow: prepared.sh.hasShadowLight,
      shadowVp: this.cascadeVps[0],
      shadowVps: this.cascadeVps,
      cascadeCount: prepared.sh.dirCascadeCount,
      totalShadowSlots: prepared.sh.cascadeCount,
      spotShadowSlots: prepared.sh.spotShadowSlots,
      atlasCols: prepared.sh.atlas.cols,
      atlasRows: prepared.sh.atlas.rows,
      cascadeSplits: this.viewUniform.f32.subarray(80, 84),
      shadowMapSize: prepared.sh.atlas.width,
      shadowMapHeight: prepared.sh.atlas.height,
      shadowLight: shLight,
      hasContactMask: prepared.hasContactShadow,
      directTargetOutput: prepared.directCfg.directTargetOutput,
      preExposure: this.preExposureController.getCurrent().preExposure,
      clusterMeta,
      directOutputModePlusOne: directEnc.modePlusOne,
      directOutputEncodeSrgb: directEnc.encodeSrgb,
      ssrPrevViewProj: this.forwardSsrPrevViewProj,
      ssrActive: this.forwardSsrActiveThisFrame,
      ssrMaxDistance: input.forwardInlineSsr?.maxDistance ?? 12.0,
      ssrThickness: input.forwardInlineSsr?.thickness ?? 0.2,
      ssrMaxRoughness: input.forwardInlineSsr?.maxRoughness ?? 0.65,
      hasForwardSsaoMask: this.forwardSsaoActiveThisFrame,
      externalOpaqueFog: this.isExternalOpaqueFogActive(prepared.topology),
      surfaceMipBias: input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0,
      outputDither: input.outputDither ?? input.camera.outputDither,
      premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
    });
    this.uploadFallbackSkinPalette(fallbackDraws);
  }

  private ensureFrameLabeledTargetsInto(
    topology: KernelStandardGraphTopology,
    width: number,
    height: number,
    out: {
      deferredSceneDataTextureId?: TextureId | undefined;
      cachedSceneDepthTextureId?: TextureId | undefined;
      deferredVisibleSurfaceTextureId?: TextureId | undefined;
      barrelDistortionTextureId?: TextureId | undefined;
    },
  ): void {
    const needsSceneData =
      topology.hasDeferredSceneData === true ||
      topology.deferredSsr === true ||
      topology.deferredVisibleSurface === true;
    const extent =
      needsSceneData || topology.hasLabeledSceneDepth
        ? resolveRenderScaledExtent(width, height, topology.renderScale, topology.fixedSceneScale)
        : undefined;
    out.deferredSceneDataTextureId = undefined;
    if (extent && needsSceneData) {
      const sdSlot = this.host.historyPool.acquire('deferred.scene-data.temporal', {
        width: extent.width,
        height: extent.height,
        format: gpuTextureFormatToCode(
          topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
        ),
        exactLabel: 'standard-scene-temporal',
      });
      if (sdSlot.ok) out.deferredSceneDataTextureId = sdSlot.value.write;
    }
    out.cachedSceneDepthTextureId = undefined;
    if (extent && topology.hasLabeledSceneDepth === true) {
      const sd = this.labeledSceneDepth.ensure(
        this.host.assets,
        extent.width,
        extent.height,
        'standard-scene-depth',
        gpuTextureFormatToCode(resolveStandardDepthFormat(topology)),
        0x01 | 0x04 | 0x10,
      );
      if (sd.ok) out.cachedSceneDepthTextureId = sd.value;
    }
    out.deferredVisibleSurfaceTextureId = undefined;
    if (extent && topology.deferredVisibleSurface === true) {
      const vs = this.labeledVisibleSurface.ensure(
        this.host.assets,
        extent.width,
        extent.height,
        'visible-surface',
        TEXTURE_FORMAT_RGBA32_UINT,
        0x01 | 0x04 | 0x10,
      );
      if (vs.ok) out.deferredVisibleSurfaceTextureId = vs.value;
    } else {
      this.labeledVisibleSurface.destroy(this.host.assets);
    }
    out.barrelDistortionTextureId = undefined;
    if (topology.hasBarrelDistortion === true) {
      const bd = this.labeledBarrelDistortion.ensure(
        this.host.assets,
        width,
        height,
        'standard-barrel-distortion',
        gpuTextureFormatToCode(topology.hdrFormat),
        0x01 | 0x04 | 0x10,
      );
      if (bd.ok) out.barrelDistortionTextureId = bd.value;
    } else {
      this.labeledBarrelDistortion.destroy(this.host.assets);
    }
  }

  private resolveSeededDepthState(prepared: PreparedStandardFrameGraph): {
    readonly seededDepth: boolean;
    readonly seededMaskedPrepass: boolean;
  } {
    const prepassMode = prepared.topology.prepassMode ?? 'none';
    const { hasOcclusionRetest, forwardTwoPhaseHzb } = resolveForwardVisibility(
      prepared.topology,
      this.host.features,
      prepassMode,
    );
    const velocityPrimesMainDepth =
      prepared.topology.hasVelocityFeature === true &&
      (prepassMode === 'single-sample' || prepared.topology.msaaTemporal === true);
    const seededDepth =
      prepared.topology.deferredPath !== true &&
      prepared.topology.directOutputMergedPass !== true &&
      prepared.topology.compositeOnly !== true &&
      !velocityPrimesMainDepth &&
      (prepassMode === 'msaa-native' ||
        (prepassMode === 'single-sample' && !hasOcclusionRetest && !forwardTwoPhaseHzb));
    return {
      seededDepth,
      seededMaskedPrepass: seededDepth && !this.hasAnyCustomMaskedMaterial(),
    };
  }

  private gatherTypedShadowFrameSlices(
    sh: PreparedStandardFrameGraph['sh'],
    shadowCullIds: readonly CullId[],
  ): void {
    const csmCount = sh.csmSlotCount;
    const hasCulls = shadowCullIds.length > 0;
    this.csmVpsOut.length = csmCount;
    this.csmUbosOut.length = csmCount;
    this.csmCullsOut.length = hasCulls ? Math.min(csmCount, shadowCullIds.length) : 0;
    for (let i = 0; i < csmCount; i++) {
      this.csmVpsOut[i] = this.cascadeVps[i] as Float32Array;
      this.csmUbosOut[i] = this.cascadeViewUboBytes[i] as Uint8Array;
      if (hasCulls && i < shadowCullIds.length) {
        this.csmCullsOut[i] = shadowCullIds[i] as CullId;
      }
    }
    const spotCount = sh.spotShadows.length;
    this.spotVpsOut.length = spotCount;
    this.spotUbosOut.length = spotCount;
    this.spotCullsOut.length = 0;
    for (let i = 0; i < spotCount; i++) {
      const slot = (sh.spotShadows[i] as KernelStandardSpotShadowState).atlasSlot;
      this.spotVpsOut[i] = this.cascadeVps[slot] as Float32Array;
      this.spotUbosOut[i] = this.cascadeViewUboBytes[slot] as Uint8Array;
      if (hasCulls && slot < shadowCullIds.length) {
        this.spotCullsOut.push(shadowCullIds[slot] as CullId);
      }
    }
    const pointCount = sh.pointShadows.length;
    const pointFaces = pointCount * 6;
    this.pointVpsOut.length = pointFaces;
    this.pointUbosOut.length = pointFaces;
    this.pointCullsOut.length = 0;
    for (let p = 0; p < pointCount; p++) {
      const baseSlot = (sh.pointShadows[p] as KernelStandardPointShadowState).baseSlot;
      for (let f = 0; f < 6; f++) {
        const dst = p * 6 + f;
        const slot = baseSlot + f;
        this.pointVpsOut[dst] = this.cascadeVps[slot] as Float32Array;
        this.pointUbosOut[dst] = this.cascadeViewUboBytes[slot] as Uint8Array;
        if (hasCulls && slot < shadowCullIds.length) {
          this.pointCullsOut.push(shadowCullIds[slot] as CullId);
        }
      }
    }
  }

  private populateWaveBcdFrameFieldsInto(
    out: { -readonly [K in keyof KernelStandardPipelineFrame]: KernelStandardPipelineFrame[K] },
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    shadowCullIds: readonly CullId[],
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): void {
    const sh = prepared.sh;
    this.gatherTypedShadowFrameSlices(sh, shadowCullIds);
    const oitEnabled = prepared.topology.oitEnabled === true;
    const oitPartition =
      oitEnabled && !this.host.supportsScene4Bgl
        ? partitionFallbackTransparentOitDraws(fallbackDraws)
        : undefined;
    out.csmShadowTextureId = sh.csmShadowTextureId;
    out.spotShadowTextureId = sh.spotShadowTextureId;
    out.pointShadowTextureId = sh.pointShadowTextureId;
    out.csmArrayLayers = sh.csmArrayLayers;
    out.spotArrayLayers = sh.spotArrayLayers;
    out.pointCubeArrayLayers = sh.pointCubeArrayLayers;
    out.csmShadowTileDim = sh.csmTileDim;
    out.spotShadowTileDim = sh.spotTileDim;
    out.pointShadowTileDim = sh.pointTileDim;
    out.csmDirtyLayerMask = sh.csmDirtyLayerMask;
    out.spotDirtyLayerMask = sh.spotDirtyLayerMask;
    out.pointDirtyLayerMask = sh.pointDirtyLayerMask;
    out.csmShadowVps = this.csmVpsOut;
    out.spotShadowVps = this.spotVpsOut;
    out.pointShadowVps = this.pointVpsOut;
    out.csmShadowViewUboBytes = this.csmUbosOut;
    out.spotShadowViewUboBytes = this.spotUbosOut;
    out.pointShadowViewUboBytes = this.pointUbosOut;
    out.csmShadowCullIds = this.csmCullsOut;
    out.spotShadowCullIds = this.spotCullsOut;
    out.pointShadowCullIds = this.pointCullsOut;
    out.cascadeSplits = this.lastShadowCascadeSplits;
    out.defaultSpotShadowTextureId = this.host.resources.defaultSpotShadowTexture;
    out.ltcLambertTextureId = this.host.resources.ltcLambertTexture;
    out.ltcGgxTextureId = this.host.resources.ltcGgxTexture;
    out.hasSceneReflectionBindings = this.host.kernel.hasSceneReflectionBindings;
    out.planarReflectionTextureId = this.planarReflectionTexId;
    out.planarReflectionUniformBufferId = this.planarReflectionBufId;
    out.defaultPlanarReflectionTextureId = this.host.resources.defaultPlanarReflectionTexture;
    out.defaultPlanarReflectionUniformBufferId =
      this.host.resources.defaultPlanarReflectionUniformBuffer;
    const planarPre = input.camera.planarPrefilter;
    if (prepared.topology.planarDepthPrefilter === true && planarPre !== undefined) {
      const outFmt = prepared.topology.outputColorFormats?.[0] ?? prepared.topology.outputFormat;
      out.planarDepthPrefilterShader = this.getOrRegisterFormatShader('planarDepthPrefilter', [
        outFmt,
      ]);
      packPlanarDepthPrefilterUbo(
        this.planarDepthPrefilterUboF32,
        input.camera.viewProj,
        input.camera.position,
        input.width,
        input.height,
        planarPre,
      );
      out.planarDepthPrefilterUboBytes = this.planarDepthPrefilterUboBytes;
    } else {
      out.planarDepthPrefilterShader = 0;
      out.planarDepthPrefilterUboBytes = undefined;
    }
    out.neutralAutoExposureCandidateBuf = this.host.resources.neutralAutoExposureCandidateBuf;
    out.r16floatRenderable = this.host.r16floatRenderable;
    out.rg16floatRenderable = this.host.rg16floatRenderable;
    out.rgba16floatRenderable = this.host.rgba16floatRenderable;
    out.float16Filterable = this.host.float16Filterable;
    out.supportsCubeArrayDepth = this.host.supportsCubeArrayDepth;
    out.supportsStorageTexture = this.host.supportsStorageTexture;
    // The graph still projects Route A. Only the dedicated receiver overrides
    // material PSOs. A scene receiver uses its existing shadow-mask binding.
    out.forwardScreenRoute = prepared.topology.forwardScreenShadow?.sceneReceiver
      ? 'none'
      : (prepared.topology.forwardScreenRoute ?? 'none');
    out.externalOpaqueFog = this.isExternalOpaqueFogActive(prepared.topology);
    out.unfoggedOpaque =
      prepared.topology.unfoggedOpaque === true || this.host.unfoggedOpaqueMaterials.size > 0;
    out.surfaceMipBias = input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0;
    out.bloomPrefilterUboBytes = this.bloomPrefilterUboBytes;
    out.bloomQuality = resolveBloomQualityLevel(
      input.camera.bloomQuality ?? input.camera.bloom?.quality,
    );
    out.standardOutputV2GradeUboBytes = this.v2GradeScratch.bytes;
    out.standardOutputV2EncodeUboBytes = this.v2EncodeScratch.bytes;
    out.standardOutputV2FinalUboBytes = this.v2FinalScratch.bytes;
    out.hasRectAreaLights = this.hasAnyRectAreaLight(input.lights);
    out.forwardLightCounts = this.clusterController.getStats();
    // Only the scene lighting owner can publish light functions, IES and
    // cookies. Unknown or extensible bindings keep the full shader.
    out.simpleMobileView =
      this.host.kernel.prefersSpecializedOpaquePbr === true &&
      this.host.assets.sceneLighting === undefined &&
      isSimpleMobileView(this.viewUniform.f32, this.viewUniform.u32);
    out.forwardShadowFilter = forwardShadowFilter(
      sh.shadowLightIdx >= 0 ? input.lights?.[sh.shadowLightIdx] : undefined,
      this.host.supportsScene4Bgl,
    );
    out.getStandardOutputV2Shader = this.host.resources.getStandardOutputV2Shader;
    out.getBloomDownsampleComputeShader = this.host.resources.getBloomDownsampleComputeShader;
    out.getUniformPbrShader = this.host.resources.getUniformPbrShader;
    out.getUniformPbrOitShader = this.host.resources.getUniformPbrOitShader;
    out.getFallbackBiasedShader = this.boundGetFallbackBiasedShader;
    out.oitEnabled = oitEnabled;
    out.oitFallbackDraws = oitPartition?.oitDraws;
    out.sortedTransparentFallbackDraws = oitPartition?.sortedTransparentDraws;
  }

  private prepareDirectEncodingAndClearColor(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): readonly [number, number, number, number] {
    const directEnc = this.resolveDirectOutputEncoding(
      input,
      prepared.topology.outputColorFormats?.[0] ?? prepared.topology.outputFormat,
    );
    if (!this.host.supportsScene4Bgl) {
      this.prepareFallbackSceneUniforms(input, prepared, directEnc, fallbackDraws);
    }
    if (
      input.camera.viewProj.length >= 16 &&
      input.camera.fogStartsAtMirror !== true &&
      input.camera.skipTemporal !== true &&
      (this.forwardSsrActiveThisFrame ||
        input.deferredSsr?.enabled === true ||
        !this.forwardSsrWasEnabled)
    ) {
      recordPreviousUnjitteredViewProj(this.forwardSsrPrevViewProj, input.camera);
    }
    const baseClearColor = input.camera.clearColor ?? this.host.defaultClearColor;
    if (directEnc.modePlusOne > 0) {
      return encodeDirectOutputClearColor(
        baseClearColor,
        directEnc.exposure,
        directEnc.modePlusOne - 1,
        directEnc.encodeSrgb,
      );
    }
    const preExp = this.preExposureController.getCurrent().preExposure;
    if (preExp !== 1.0 && !prepared.directCfg.directTargetOutput) {
      return [
        baseClearColor[0] * preExp,
        baseClearColor[1] * preExp,
        baseClearColor[2] * preExp,
        baseClearColor[3],
      ] as const;
    }
    return baseClearColor;
  }

  private hasShadowClippingActive(camera: KernelStandardCameraInput): boolean {
    return (
      (camera.clipShadows !== false &&
        (camera.clippingPlane !== undefined ||
          camera.clippingPlane1 !== undefined ||
          (camera.clippingPlanes?.length ?? 0) > 0)) ||
      this.host.clipShadowMaterials.size > 0
    );
  }

  private hasTemporalFeature(): boolean {
    for (const entry of this.host.features) {
      if (entry.name.includes('taa') || entry.name.includes('tsr')) return true;
    }
    return false;
  }

  private prepareForwardAoConfig(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): KernelStandardPipelineFrame['forwardAoConfig'] {
    const config = input.forwardFullDepthSsao;
    if (config?.enabled !== true) return input.camera.ao;
    this.forwardAoConfigScratch.radius = config.radius;
    this.forwardAoConfigScratch.bias = config.bias;
    this.forwardAoConfigScratch.intensity = config.intensity;
    return this.forwardAoConfigScratch;
  }

  private configureFrameOcclusion(
    out: PipelineFrameScratch,
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): void {
    out.encodeDirectRowIndirectDraws =
      this.host.supportsScene4Bgl && typeof this.host.assets.getSceneRowToObjectId === 'function'
        ? this.host.encodeDirectRowIndirectDraws
        : undefined;
    out.occlusionCandidates = input.occlusionCandidates === true;
    out.occlusionIndirect =
      input.occlusionCandidates === true ? input.occlusionIndirect : undefined;
  }

  buildPipelineFramePayload(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    rec: FrameRecorder,
    width: number,
    height: number,
    prepared: PreparedStandardFrameGraph,
    mainCullId: CullId,
    shadowCullIds: readonly CullId[],
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): KernelStandardPipelineFrame {
    const vSlice = rec.writeUniform(this.viewUniform.bytes);
    populateFallbackLightingInto(
      input,
      this.fallbackLightDirScratch,
      this.fallbackLightColorIntensityScratch,
      this.fallbackAmbientScratch,
      this.fallbackFog0Scratch,
      this.fallbackFog1Scratch,
    );
    const clearColor = this.prepareDirectEncodingAndClearColor(input, prepared, fallbackDraws);
    const temporalActive = !prepared.directCfg.directTargetOutput && this.hasTemporalFeature();
    const { seededDepth, seededMaskedPrepass } = this.resolveSeededDepthState(prepared);
    this.host.directRowIndirect.beginView();
    const forwardAoConfig = this.prepareForwardAoConfig(input);
    const sh = prepared.sh;
    // Some graph features use the frame identity to prepare their history once per recording.
    const out: PipelineFrameScratch = {
      width,
      height,
      camera: input.camera,
      skybox: input.skybox,
      fog: input.fog,
      clearColor,
      clearColorOp: input.camera.clearColorOp ?? 'clear',
      clearDepthOp: input.camera.clearDepthOp ?? 'clear',
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      unjitteredViewUniformOffset: undefined,
      unjitteredViewUniformLength: undefined,
      mainCullId,
      shadowCullIds,
      cascadeCount: sh.cascadeCount,
      shadowMapSize: this.host.shadowMapSize,
      shadowAtlasCols: sh.atlas.cols,
      shadowAtlasRows: sh.atlas.rows,
      shadowTileDim: sh.atlas.tileDim,
      dirCascadeCount: sh.csmSlotCount,
      pointShadows: sh.pointShadows,
      spotShadowSlots: sh.spotShadowSlots,
      hasShadowLight: sh.hasShadowLight,
      renderShadowPass: sh.renderShadowPass,
      shadowDirtySlotMask: sh.shadowDirtySlotMask,
      shadowStaticDirtySlotMask: sh.shadowStaticDirtySlotMask,
      shadowUseStaticLayer: sh.shadowUseStaticLayer,
      shadowClearFullAtlas: sh.shadowClearFullAtlas,
      shadowClearFullStaticAtlas: sh.shadowClearFullStaticAtlas,
      cachedShadowTextureId: sh.cachedShadowTextureId,
      cachedStaticShadowTextureId: sh.cachedStaticShadowTextureId,
      cachedPrimaryShadowTextureId: sh.cachedPrimaryShadowTextureId,
      cachedPrimaryShadowDummyTextureId: sh.cachedPrimaryShadowDummyTextureId,
      cachedOpaqueDepthTextureId: undefined,
      cachedOpaqueColorTextureId: undefined,
      deferredSceneDataTextureId: undefined,
      cachedSceneDepthTextureId: undefined,
      deferredVisibleSurfaceTextureId: undefined,
      barrelDistortionTextureId: undefined,
      temporalActive,
      temporalFrameIndex: this.temporalFrameCounter,
      backgroundTextureId: input.backgroundTextureId,
      backgroundUboBytes: this.backgroundUboBytes,
      backgroundCubeTextureId: input.backgroundCubeTextureId,
      backgroundCubeUboBytes: this.backgroundCubeUboBytes,
      envCubeTextureId: input.envCubeTextureId,
      envCubeSource: input.envCubeSource,
      envCubeTint: input.envCubeTint,
      envCubeGroundColor: input.envCubeGroundColor,
      envCubeIntensity: input.envCubeIntensity,
      envCubeMipCount: input.envCubeMipCount,
      envCubePrefiltered: input.envCubePrefiltered,
      envCubeYInverted: input.envCubeYInverted,
      envCubeRotation: input.envCubeRotation,
      envPrefilter2dTextureId: input.envPrefilter2dTextureId,
      envSkySh: input.envSkySh,
      atmosphereAerial: input.atmosphereAerial,
      skipScene4BglDraw: input.skipScene4BglDraw === true,
      hasTexturedMaterial: false,
      deferredAoConfig: input.deferredAo,
      forwardAoConfig,
      deferredSsrConfig: input.deferredSsr,
      compositeOnly: input.compositeOnly === true,
      geometryLane: input.geometryLane,
      encodeDirectRowIndirectDraws: undefined,
      occlusionCandidates: input.occlusionCandidates === true,
      occlusionIndirect: undefined,
      stencilRef: input.stencilRef,
      sampleCount: prepared.topology.sampleCount ?? 1,
      hasTransparent: prepared.effectiveHasTransparent,
      skinnedObjectCount,
      supportsScene4Bgl: this.host.supportsScene4Bgl,
      postSampler: this.host.resources.postSampler,
      defaultMaterialSampler: this.host.resources.defaultMaterialSampler,
      defaultShadowSampler: this.host.resources.defaultShadowSampler,
      overrideShaderId: prepared.overrideShaderId,
      customOpaqueDraws: prepared.customOpaqueDraws,
      customTransparentDraws: prepared.customTransparentDraws,
      customShadowDraws: this.emptyCustomShadowDraws,
      customShadowQueues: this.host.customShadowQueueList,
      forwardScreenShadow: prepared.forwardScreenShadow,
      forwardShadowProjUboBytes: this.forwardShadowProjUboBytes,
      forwardShadowSpotVps: this.forwardShadowSpotVols,
      forwardShadowCameraReflected: false,
      getForwardShadowPunctualShader: this.getOrRegisterForwardShadowPunctualShader,
      customDeferredGbufferQueues: this.host.customDeferredGbufferQueueList,
      customScreenShadowQueues: this.host.customScreenShadowQueueList,
      customGBufferQueues: this.host.customGBufferQueueList,
      customCardCaptureQueues: this.host.customCardCaptureQueueList,
      shaders: prepared.shaders,
      defaultWhiteTexture: this.host.resources.defaultWhiteTexture,
      defaultFlatNormalTexture: this.host.resources.defaultFlatNormalTexture,
      defaultShadowTexture: this.host.resources.defaultShadowTexture,
      defaultEnvCubeTexture: this.host.resources.defaultEnvCubeTexture,
      hasContactShadow: prepared.hasContactShadow,
      hasShadowClipping: false,
      hasMaterialClipping: false,
      hasAlphaHash: false,
      hasAlphaToCoverage: false,
      seededDepth,
      seededMaskedPrepass,
      contactShadowUboBytes: this.contactShadowUboBytes,
      hwrtDirShadowUboBytes: this.hwrtDirShadowUboBytes,
      colorLutTextureId: 0 as TextureId,
      fallbackSceneUboBytes: this.fallbackSceneUboBytes,
      fallbackSkinTexId: this.fallbackSkinTexId,
      fallbackSkinOffsets: this.fallbackSkinOffsets,
      fallbackClusterTexId: this.clusterController.fallbackTextureId,
      ssrHistoryReadId: this.forwardSsrLastReadId,
      ssrHistoryWriteId: this.forwardSsrLastWriteId,
      uiOverlayTexId: this.host.uiDynamicTexId,
      uiOverlayActive: false,
      debugLineBuffer: this.host.debugLineBuffer,
      debugLineVertexCount: this.host.debugLineVertexCount,
      readbackTicketId: input.readbackTicketId,
      hdrReadbackTicketId: input.hdrReadbackTicketId,
      ldrReadbackTicketId: input.ldrReadbackTicketId,
      visibleSurfaceReadbackTicketId: input.visibleSurfaceReadbackTicketId,
      clusterLodPlans: prepared.clusterLodBundle.allPlans,
      clusterLodMainPlan: prepared.clusterLodBundle.mainPlan,
      clusterLodShadowPlans: prepared.clusterLodBundle.shadowPlans,
      clusterLodDebugActive: Boolean(
        prepared.topology.clusterLodDebug && prepared.clusterLodBundle.mainPlan?.active,
      ),
      geometryRoutingPlan: prepared.geometryRoutingPlan,
      geometryRoutingReadbackTicketId: input.geometryRoutingReadbackTicketId,
      visibilityBufferPlan: prepared.visibilityBufferPlan,
      virtualShadowMapPlan: prepared.virtualShadowMapPlan,
      visibilityHitReadbackTicketId: input.visibilityHitReadbackTicketId,
      visibilityMaskReadbackTicketId: input.visibilityMaskReadbackTicketId,
      visibilityGbufferReadbackTickets: input.visibilityGbufferReadbackTickets,
      snapshotCopies: input.snapshotCopies,
      extraReadbacks: input.extraReadbacks,
      outputTextureId: prepared.directCfg.outputTextureIds[0],
      outputTextureIds: prepared.directCfg.outputTextureIds,
      outputColorLayer: input.outputColorLayer ?? 0,
      outputColorMipLevel: input.outputColorMipLevel ?? 0,
      outputDepthTextureId: input.outputDepthTextureId,
      fallbackDraws,
      fallbackLightDir: this.fallbackLightDirScratch,
      fallbackLightColorIntensity: this.fallbackLightColorIntensityScratch,
      fallbackAmbient: this.fallbackAmbientScratch,
      fallbackFog0: this.fallbackFog0Scratch,
      fallbackFog1: this.fallbackFog1Scratch,
      cascadeVps: this.cascadeVps,
      cascadeViewUboBytes: this.cascadeViewUboBytes,
      skyboxUboBytes: this.skyboxUboBytes,
      aoUboBytes: this.aoUboBytes,
      bloomUboBytes: this.bloomUboBytes,
      bloomBlurUboBytes: this.bloomBlurBank.bytes,
      bloomBlurHorizUboBytes: this.bloomBlurBank.horizBytes,
      bloomBlurVertUboBytes: this.bloomBlurBank.vertBytes,
      bloomFormat: this.host.bloomFormat,
      tonemapUboBytes: this.tonemapUboBytes,
      fxaaUboBytes: this.fxaaUboBytes,
      lensPost: this.activeLensPost,
      localExposure: this.localResources?.active,
      motionBlur: this.activeMotionBlur,
      shadowBindSet: 0,
      lights: input.lights,
      skylight: input.skylight,
      gbufferNormalMode: input.gbufferNormalMode,
      renderScale: prepared.topology.renderScale,
      fixedSceneScale: prepared.topology.fixedSceneScale,
      deltaSeconds: input.deltaSeconds,
      elapsedSeconds: input.elapsedSeconds,
      userData: input.userData,
      recorder: rec,
      csmShadowTextureId: sh.csmShadowTextureId,
      spotShadowTextureId: sh.spotShadowTextureId,
      pointShadowTextureId: sh.pointShadowTextureId,
      csmArrayLayers: sh.csmArrayLayers,
      spotArrayLayers: sh.spotArrayLayers,
      pointCubeArrayLayers: sh.pointCubeArrayLayers,
      csmShadowTileDim: sh.csmTileDim,
      spotShadowTileDim: sh.spotTileDim,
      pointShadowTileDim: sh.pointTileDim,
      csmDirtyLayerMask: sh.csmDirtyLayerMask,
      spotDirtyLayerMask: sh.spotDirtyLayerMask,
      pointDirtyLayerMask: sh.pointDirtyLayerMask,
      csmShadowVps: this.csmVpsOut,
      spotShadowVps: this.spotVpsOut,
      pointShadowVps: this.pointVpsOut,
      csmShadowViewUboBytes: this.csmUbosOut,
      spotShadowViewUboBytes: this.spotUbosOut,
      pointShadowViewUboBytes: this.pointUbosOut,
      csmShadowCullIds: this.csmCullsOut,
      spotShadowCullIds: this.spotCullsOut,
      pointShadowCullIds: this.pointCullsOut,
      cascadeSplits: this.lastShadowCascadeSplits,
      defaultSpotShadowTextureId: this.host.resources.defaultSpotShadowTexture,
      ltcLambertTextureId: this.host.resources.ltcLambertTexture,
      ltcGgxTextureId: this.host.resources.ltcGgxTexture,
      planarReflectionTextureId: this.planarReflectionTexId,
      planarReflectionUniformBufferId: this.planarReflectionBufId,
      defaultPlanarReflectionTextureId: this.host.resources.defaultPlanarReflectionTexture,
      defaultPlanarReflectionUniformBufferId:
        this.host.resources.defaultPlanarReflectionUniformBuffer,
      neutralAutoExposureCandidateBuf: this.host.resources.neutralAutoExposureCandidateBuf,
      r16floatRenderable: this.host.r16floatRenderable,
      rg16floatRenderable: this.host.rg16floatRenderable,
      rgba16floatRenderable: this.host.rgba16floatRenderable,
      float16Filterable: this.host.float16Filterable,
      supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
      supportsStorageTexture: this.host.supportsStorageTexture,
      forwardScreenRoute: 'none',
      externalOpaqueFog: false,
      unfoggedOpaque: false,
      surfaceMipBias: 0,
      bloomPrefilterUboBytes: this.bloomPrefilterUboBytes,
      bloomQuality: undefined,
      standardOutputV2GradeUboBytes: this.v2GradeScratch.bytes,
      standardOutputV2EncodeUboBytes: this.v2EncodeScratch.bytes,
      standardOutputV2FinalUboBytes: this.v2FinalScratch.bytes,
      hasRectAreaLights: false,
      getStandardOutputV2Shader: this.host.resources.getStandardOutputV2Shader,
      getBloomDownsampleComputeShader: this.host.resources.getBloomDownsampleComputeShader,
      getUniformPbrShader: this.host.resources.getUniformPbrShader,
      getUniformPbrOitShader: this.host.resources.getUniformPbrOitShader,
      getFallbackBiasedShader: this.boundGetFallbackBiasedShader,
      oitEnabled: false,
      oitFallbackDraws: undefined,
      sortedTransparentFallbackDraws: undefined,
    };
    out.width = width;
    out.height = height;
    out.camera = input.camera;
    out.skybox = input.skybox;
    out.fog = input.fog;
    out.clearColor = clearColor;
    out.clearColorOp = input.camera.clearColorOp ?? 'clear';
    out.clearDepthOp = input.camera.clearDepthOp ?? 'clear';
    out.viewUniformOffset = vSlice.offset;
    out.viewUniformLength = vSlice.length;
    writeUnjitteredViewUniformSlice(
      input.camera.unjitteredViewProj,
      this.host.features,
      this.viewUniform.f32,
      this.viewUniform.bytes,
      this.savedViewProjScratch,
      (bytes) => rec.writeUniform(bytes),
      out,
    );
    out.mainCullId = mainCullId;
    out.shadowCullIds = shadowCullIds;
    out.cascadeCount = sh.cascadeCount;
    out.shadowMapSize = this.host.shadowMapSize;
    out.shadowAtlasCols = sh.atlas.cols;
    out.shadowAtlasRows = sh.atlas.rows;
    out.shadowTileDim = sh.atlas.tileDim;
    out.dirCascadeCount = sh.csmSlotCount;
    out.pointShadows = sh.pointShadows;
    out.spotShadowSlots = sh.spotShadowSlots;
    out.hasShadowLight = sh.hasShadowLight;
    out.renderShadowPass = sh.renderShadowPass;
    out.shadowDirtySlotMask = sh.shadowDirtySlotMask;
    out.shadowStaticDirtySlotMask = sh.shadowStaticDirtySlotMask;
    out.shadowUseStaticLayer = sh.shadowUseStaticLayer;
    out.shadowClearFullAtlas = sh.shadowClearFullAtlas;
    out.shadowClearFullStaticAtlas = sh.shadowClearFullStaticAtlas;
    out.cachedShadowTextureId = sh.cachedShadowTextureId;
    out.cachedStaticShadowTextureId = sh.cachedStaticShadowTextureId;
    out.cachedPrimaryShadowTextureId = sh.cachedPrimaryShadowTextureId;
    out.cachedPrimaryShadowDummyTextureId = sh.cachedPrimaryShadowDummyTextureId;
    out.cachedOpaqueDepthTextureId = prepared.topology.hasOpaqueDepthSnapshot
      ? this.host.opaqueDepthSnapshot.textureId
      : undefined;
    out.cachedOpaqueColorTextureId = prepared.topology.hasOpaqueColorSnapshot
      ? this.host.opaqueColorSnapshot.textureId
      : undefined;
    this.ensureFrameLabeledTargetsInto(prepared.topology, width, height, out);
    out.temporalActive = temporalActive;
    out.temporalFrameIndex = this.temporalFrameCounter;
    out.backgroundTextureId = input.backgroundTextureId;
    out.backgroundCubeTextureId = input.backgroundCubeTextureId;
    out.envCubeTextureId = input.envCubeTextureId;
    out.envCubeSource = input.envCubeSource;
    out.envCubeTint = input.envCubeTint;
    out.envCubeGroundColor = input.envCubeGroundColor;
    out.envCubeIntensity = input.envCubeIntensity;
    out.envCubeMipCount = input.envCubeMipCount;
    out.envCubePrefiltered = input.envCubePrefiltered;
    out.envCubeYInverted = input.envCubeYInverted;
    out.envCubeRotation = input.envCubeRotation;
    out.envPrefilter2dTextureId = input.envPrefilter2dTextureId;
    out.envSkySh = input.envSkySh;
    out.atmosphereAerial = input.atmosphereAerial;
    out.skipScene4BglDraw = input.skipScene4BglDraw === true;
    out.hasTexturedMaterial = this.hasAnyTexturedMaterial();
    out.deferredAoConfig = input.deferredAo;
    out.forwardAoConfig = forwardAoConfig;
    out.deferredSsrConfig = input.deferredSsr;
    out.compositeOnly = input.compositeOnly === true;
    out.geometryLane = input.geometryLane;
    this.configureFrameOcclusion(out, input);
    out.stencilRef = input.stencilRef;
    out.sampleCount = prepared.topology.sampleCount ?? 1;
    out.hasTransparent = prepared.effectiveHasTransparent;
    out.skinnedObjectCount = skinnedObjectCount;
    out.supportsScene4Bgl = this.host.supportsScene4Bgl;
    out.overrideShaderId = prepared.overrideShaderId;
    out.customOpaqueDraws = prepared.customOpaqueDraws;
    out.customTransparentDraws = prepared.customTransparentDraws;
    out.customShadowDraws = input.customShadowDraws ?? this.emptyCustomShadowDraws;
    out.customShadowQueues = this.host.customShadowQueueList;
    out.forwardScreenShadow = prepared.forwardScreenShadow;
    out.forwardShadowCameraReflected = isCameraReflected(input.camera);
    out.customDeferredGbufferQueues = this.host.customDeferredGbufferQueueList;
    out.customScreenShadowQueues = this.host.customScreenShadowQueueList;
    out.customGBufferQueues = this.host.customGBufferQueueList;
    out.customCardCaptureQueues = this.host.customCardCaptureQueueList;
    out.shaders = prepared.shaders;
    out.hasContactShadow = prepared.hasContactShadow;
    out.hasShadowClipping = this.hasShadowClippingActive(input.camera);
    out.hasMaterialClipping = this.host.clipMaterials.size > 0;
    out.hasAlphaHash = this.host.alphaHashMaterials.size > 0;
    out.hasAlphaToCoverage = this.host.alphaToCoverageMaterials.size > 0;
    out.seededDepth = seededDepth;
    out.seededMaskedPrepass = seededMaskedPrepass;
    out.colorLutTextureId = input.camera.colorLutTextureId ?? (0 as TextureId);
    out.fallbackSkinTexId = this.fallbackSkinTexId;
    out.fallbackSkinOffsets = this.fallbackSkinOffsets;
    out.fallbackClusterTexId = this.clusterController.fallbackTextureId;
    out.ssrHistoryReadId = this.forwardSsrLastReadId;
    out.ssrHistoryWriteId = this.forwardSsrLastWriteId;
    out.uiOverlayTexId = this.host.uiDynamicTexId;
    out.uiOverlayActive =
      !(prepared.directCfg.directTargetOutput && prepared.directCfg.hasExternalOutputTarget) &&
      this.host.uiOverlayActive;
    out.debugLineBuffer = this.host.debugLineBuffer;
    out.debugLineVertexCount = this.host.debugLineVertexCount;
    out.readbackTicketId = input.readbackTicketId;
    out.hdrReadbackTicketId = input.hdrReadbackTicketId;
    out.ldrReadbackTicketId = input.ldrReadbackTicketId;
    out.visibleSurfaceReadbackTicketId = input.visibleSurfaceReadbackTicketId;
    out.geometryRoutingPlan = prepared.geometryRoutingPlan;
    out.geometryRoutingReadbackTicketId = input.geometryRoutingReadbackTicketId;
    out.snapshotCopies = input.snapshotCopies;
    out.extraReadbacks = input.extraReadbacks;
    out.outputTextureId = prepared.directCfg.outputTextureIds[0];
    out.outputTextureIds = prepared.directCfg.outputTextureIds;
    out.outputColorLayer = input.outputColorLayer ?? 0;
    out.outputColorMipLevel = input.outputColorMipLevel ?? 0;
    out.outputDepthTextureId = input.outputDepthTextureId;
    out.fallbackDraws = fallbackDraws;
    out.bloomFormat = this.host.bloomFormat;
    out.lensPost = this.activeLensPost;
    out.localExposure = this.localResources?.active;
    out.motionBlur = this.activeMotionBlur;
    out.lights = input.lights;
    out.skylight = input.skylight;
    out.gbufferNormalMode = input.gbufferNormalMode;
    out.renderScale = prepared.topology.renderScale;
    out.fixedSceneScale = prepared.topology.fixedSceneScale;
    const preExpState = this.preExposureController.getCurrent();
    out.deltaSeconds = input.deltaSeconds;
    out.elapsedSeconds = input.elapsedSeconds;
    out.preExposure = preExpState.preExposure;
    out.oneOverPreExposure = preExpState.oneOverPreExposure;
    out.prevPreExposure = preExpState.prevPreExposure;
    out.prevSceneColorPreExposureCorrection = preExpState.prevSceneColorPreExposureCorrection;
    out.userData = input.userData;
    out.recorder = rec;
    this.populateWaveBcdFrameFieldsInto(out, input, prepared, shadowCullIds, fallbackDraws);
    return out;
  }

  private ensureMaterialFlagCache(): void {
    const rev = this.host.materialsRevision;
    if (this.cachedMatFlagsRev === rev) return;
    this.cachedMatFlagsRev = rev;
    const flags = scanStandardMaterialFlags(this.host.materials);
    this.cachedHasTexturedMat = flags.hasTextured;
    this.cachedHasCustomMaskedMat = flags.hasCustomMasked;
    this.cachedHasForwardOnlyDeferredMat = flags.hasForwardOnlyDeferred;
    this.cachedHasDeferredGbufferMat = flags.hasDeferredGbuffer;
    this.cachedHasUncoveredForwardScreenShadowMat = flags.hasUncoveredForwardScreenShadow;
    this.cachedSupportsSceneSunReceiver = flags.supportsSceneSunReceiver;
    this.cachedHasFullDeferredContextYMat = flags.hasFullDeferredContextY;
  }

  private hasAnyCustomMaskedMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasCustomMaskedMat;
  }

  private hasAnyTexturedMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasTexturedMat;
  }

  getLastClusterLightingStats(): KernelClusterLightingStats {
    return this.clusterController.getStats();
  }

  getLastClusterFallbackUpload(): {
    readonly writeBytes: number;
    readonly rows: number;
    readonly rowBytes: number;
    readonly generation: number;
  } {
    return this.clusterController.getLastFallbackUpload();
  }

  private uploadFallbackClusterTexture(
    lights: readonly KernelStandardLightInput[],
    spotShadowSlots?: readonly { readonly lightIndex: number; readonly slot: number }[],
  ): KernelClusterFallbackTextureMeta {
    return this.clusterController.uploadFallbackTexture(lights, spotShadowSlots);
  }

  updateClusterLightingForFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
  ): Uint32Array | undefined {
    return this.clusterController.updateForFrame(input, width, height);
  }

  snapshotPrevShadowStateForPlanar(
    planarCaptures: readonly KernelStandardPlanarCaptureInput[] | undefined,
  ): boolean {
    const hadShadow = this.shadowAtlasRenderedOnce;
    if (hadShadow && planarCaptures !== undefined && planarCaptures.length > 0) {
      copyPrevShadowStateForPlanar(
        this.prevPlanarShadowVps,
        this.prevPlanarShadowSplits,
        this.shadowCache.lastShadowVps,
        this.lastShadowCascadeSplits,
        MAX_SHADOW_SLOTS,
      );
    }
    return hadShadow;
  }

  private recordSinglePlanarCapture(
    rec: FrameRecorder,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    cap: KernelStandardPlanarCaptureInput,
    cullId: CullId,
    hadShadowAtlasBeforeFrame: boolean,
    customBuckets: number,
  ): void {
    const capW = Math.max(1, cap.width | 0);
    const capH = Math.max(1, cap.height | 0);
    const capHasShadow =
      prepared.sh.hasShadowLight &&
      hadShadowAtlasBeforeFrame &&
      prepared.sh.cachedShadowTextureId !== undefined;
    const capFrameInput: Omit<KernelStandardFrameInput, 'objects'> = {
      ...input,
      width: capW,
      height: capH,
      camera: cap.camera,
    };
    this.packViewUniformsInto(
      this.planarViewUniform,
      capFrameInput,
      capHasShadow,
      prepared.sh.shadowLightIdx,
      prepared.sh.dirCascadeCount,
      prepared.sh.atlas,
      prepared.sh.spotShadows,
      prepared.sh.pointShadows,
      true,
      true,
      false,
      this.prevPlanarShadowVps,
      this.prevPlanarShadowSplits,
    );
    const vSlice = rec.writeUniform(this.planarViewUniform.bytes);
    const extraBindings = buildPlanarExtraBindings(
      rec,
      capHasShadow,
      prepared.sh.cachedShadowTextureId,
      input.envCubeTextureId,
    );
    const colorLoadOp = recordPlanarCaptureBackground(
      rec,
      {
        hdrFormat: this.host.hdrFormat,
        postSampler: this.host.resources.postSampler,
        skyboxShader: this.host.resources.shaders.skybox,
        envBgShader: this.host.resources.shaders.envBackground,
        envBgCubeShader: this.host.resources.shaders.envBackgroundCube,
        invViewProjScratch: this.invViewProjScratch,
        planarSkyboxUboF32: this.planarSkyboxUboF32,
        planarSkyboxUboBytes: this.planarSkyboxUboBytes,
        planarBackgroundCubeUboF32: this.planarBackgroundCubeUboF32,
        planarBackgroundCubeUboBytes: this.planarBackgroundCubeUboBytes,
        backgroundUboBytes: this.backgroundUboBytes,
        getFormatShader: (kind, formats) => this.getOrRegisterFormatShader(kind, formats),
      },
      input,
      cap,
      capW,
      capH,
    );
    encodePlanarCaptureGeometryPass({
      rec,
      cap,
      capW,
      capH,
      colorLoadOp,
      clearColor: cap.clearColor ?? cap.camera.clearColor ?? this.host.defaultClearColor,
      overrideShaderId: this.resolveOverrideShaderId(input.overrideMode, [cap.outputFormat]),
      cullId,
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      extraBindings,
      drawTransparent: cap.hasTransparent !== false && prepared.effectiveHasTransparent,
      customBuckets,
    });
  }

  recordPlanarCapturePasses(
    rec: FrameRecorder,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    planarCullIds: readonly CullId[],
    hadShadowAtlasBeforeFrame: boolean,
  ): void {
    const captures = input.planarCaptures;
    if (
      !this.host.supportsScene4Bgl ||
      input.skipScene4BglDraw === true ||
      captures === undefined ||
      captures.length === 0 ||
      planarCullIds.length === 0
    ) {
      return;
    }
    const customBuckets =
      input.camera.transparentQueueCount !== undefined && input.camera.transparentQueueCount > 1
        ? input.camera.transparentQueueCount
        : 0;
    for (let i = 0; i < captures.length; i++) {
      const cullId = planarCullIds[i];
      if (cullId === undefined) continue;
      this.recordSinglePlanarCapture(
        rec,
        input,
        prepared,
        captures[i] as KernelStandardPlanarCaptureInput,
        cullId,
        hadShadowAtlasBeforeFrame,
        customBuckets,
      );
    }
  }

  private clearTransientHandles(): void {
    this.hdrpAoShaders = undefined;
    this.depthPyramidShaders = undefined;
    this.deferredSsrShaders = undefined;
    this.forwardRouteAShaders = undefined;
    this.forwardRouteBShaders = undefined;
    this.opaqueFogShaders = undefined;
    this.planarReflectionTexId = 0;
    this.planarReflectionBufId = 0;
    this.typedShadowCache.invalidateAll();
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
  }

  resetForRecovery(): void {
    this.preExposureController.reset();
    this.formatMatchedShaders.clear();
    this.lensPost.resetForRecovery();
    this.localResources = undefined;
    this.motionBlur.resetForRecovery();
    this.typedShadowPool.reset();
    this.clearTransientHandles();
    this.labeledSceneDepth.reset();
    this.labeledVisibleSurface.reset();
    this.labeledBarrelDistortion.reset();
  }

  private destroyLabeledDepthSlots(): void {
    this.labeledSceneDepth.destroy(this.host.assets);
    this.labeledVisibleSurface.destroy(this.host.assets);
    this.labeledBarrelDistortion.destroy(this.host.assets);
  }

  releaseTransientResources(): void {
    this.localResources?.dispose();
    this.motionBlur.trim();
    this.typedShadowPool.destroy(this.host.assets);
    this.typedShadowCache.invalidateAll();
    this.shadowCache.invalidate();
    this.shadowAtlasRenderedOnce = false;
    this.destroyLabeledDepthSlots();
  }

  dispose(): void {
    this.preExposureController.reset();
    const assets = this.host.assets;
    disposeStandardPassShaderCaches({
      assets,
      formatMatchedShaders: this.formatMatchedShaders,
      forwardShadowPunctualShaders: this.forwardShadowPunctualShaders,
      deferredVisibleSurfaceShaders: this.deferredVisibleSurfaceShaders,
      deferredVisibleSurfaceSssShaders: this.deferredVisibleSurfaceSssShaders,
      hdrpAoShaders: this.hdrpAoShaders,
      depthPyramidShaders: this.depthPyramidShaders,
      deferredSsrShaders: this.deferredSsrShaders,
      forwardRouteAShaders: this.forwardRouteAShaders,
      forwardRouteBShaders: this.forwardRouteBShaders,
      opaqueFogShaders: this.opaqueFogShaders,
    });
    this.deferredVisibleSurfaceShaders = undefined;
    this.deferredVisibleSurfaceSssShaders = undefined;
    this.lensPost.dispose();
    this.localResources?.dispose();
    this.motionBlur.dispose();
    this.lastGtaoHistoryFrames = 0;
    this.typedShadowPool.destroy(assets);
    this.clearTransientHandles();
    this.destroyLabeledDepthSlots();
    if (this.fallbackSkinTexId !== undefined) {
      assets.destroyDynamicTexture(this.fallbackSkinTexId);
      this.fallbackSkinTexId = undefined;
    }
    this.clusterController.dispose();
    this.visibleFallbackDraws.length = 0;
    this.transparentFallbackDraws.length = 0;
  }
}

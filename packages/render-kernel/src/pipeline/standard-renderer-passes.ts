import { getOrRegisterFallbackBiasedOrCustomShader } from './standard-fallback-custom-surface.js';
import type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
// Internal pass preparation, shadow planning, uniform packing, format-shader cache,
// and planar capture helpers for KernelStandardSceneRenderer.

import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type { FrameRecorder } from '../command-stream.js';
import { CULL_FLAG_INCLUDE_SHADOW_ONLY, type KernelCullParams } from '../contract.js';
import {
  gpuTextureFormatToCode,
  TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8,
  TEXTURE_FORMAT_RGBA32_UINT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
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
import { quantizeDistSqU16 } from '../scene-objects.js';
import { createOpaqueFogShaderCache, type OpaqueFogShaderCache } from './analytic-fog-pass.js';
import {
  type BloomBlurUboBank,
  createBloomBlurUboBank,
  resolveBloomQualityLevel,
} from './bloom-kernels.js';
import {
  KERNEL_CLUSTER_TEXTURE_WIDTH,
  type KernelClusterFallbackTextureMeta,
  KernelClusterLightingBuilder,
  type KernelClusterLightingStats,
} from './cluster-lighting.js';
import {
  computePointShadowFaceMatricesReverseZ,
  computeSpotShadowMatrixReverseZ,
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
} from './csm-math.js';
import {
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
} from './deferred-visible-surface.js';
import {
  createKernelDepthPyramidShaders,
  destroyKernelDepthPyramidShaders,
  type KernelDepthPyramidShaders,
} from './depth-pyramid.js';
import type {} from './direct-row-indirect.js';
import { invertProjectionMat4 } from './features/gtao-feature.js';
import {
  createForwardScreenDataShaders,
  type ForwardScreenDataShaders,
} from './forward-screen-data.js';
import {
  createForwardDirectionalShadowRouteAShaders,
  FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS,
  FORWARD_SHADOW_PROJ_UBO_FLOATS,
  type ForwardDirectionalShadowRouteAShaders,
  type ForwardScreenShadowConfig,
  isCameraReflected,
  packForwardScreenSkylightUbo,
  planForwardPunctualShadows,
  WGSL_FORWARD_SHADOW_PROJECTION,
} from './forward-screen-shadow.js';
import { createKernelHdrpAoShaders, type KernelHdrpAoShaders } from './hdrp-ao.js';
import { createKernelDeferredSsrShaders, type KernelDeferredSsrShaders } from './hzb-ssr.js';
import {
  EMPTY_LENS_POST_HANDLES,
  type LensPostFrameHandles,
  LensPostResources,
} from './lens-post.js';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  packViewUnprojectParams,
  resolveRenderScaledExtent,
} from './math.js';
import {
  EMPTY_MOTION_BLUR_HANDLES,
  type MotionBlurFrameHandles,
  MotionBlurResources,
} from './motion-blur.js';
import {
  createStandardOutputV2ParamsBuffer,
  packTonemapOutputUbo,
  type StandardOutputV2ParamsScratch,
  type StandardOutputV2RoutePlan,
  supportsPackedSceneHdrFormat,
  TONEMAP_OUTPUT_UBO_FLOATS,
} from './output-effects.js';
import {
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_PRESENT_BLIT,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT,
  WGSL_KERNEL_TONEMAP_OUTPUT_LUT,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
} from './shaders.js';
import {
  KernelShadowCacheController,
  KernelTypedShadowArrayCache,
  MAX_CSM_ARRAY_LAYERS,
  type ShadowCacheInspection,
} from './shadow-cache.js';
import { KernelViewUniform } from './shared-shaders.js';
import {
  CONTACT_SHADOW_UBO_FLOATS,
  FALLBACK_SCENE_UBO_FLOATS,
  packContactShadowUniform,
  packFallbackSceneUniform,
  populateFallbackLightingInto,
  resolveContactShadowLight,
} from './standard-fallback-uniforms.js';
import {
  createKernelStandardPipeline,
  type KernelStandardGraphTopology,
} from './standard-graph.js';
import { partitionFallbackTransparentOitDraws } from './standard-oit-passes.js';
import {
  packStandardOutputV2FrameUniforms,
  resolveStandardOutputV2Route,
} from './standard-output-v2-passes.js';
import {
  buildPlanarExtraBindings,
  encodePlanarCaptureGeometryPass,
  recordPlanarCaptureBackground,
} from './standard-planar-capture.js';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  buildStandardTopologyKey,
  canMergeDirectForwardOutput,
  computeCascadeSplitBounds,
  computeSingleCascadeMatrix,
  destroyShaderIdRecord,
  encodeDirectOutputClearColor,
  extractCameraFrustumRays,
  hasAnyFullDeferredContextYMaterial,
  hasBoundStandardTexture,
  hasRenderableDebugLines,
  isMaskedCustomMaterial,
  lacksForwardScreenShadow,
  needsForwardInDeferred,
  overlayFrameShaders,
  packBackgroundCubeUniform,
  packStandardCascadeSplits,
  packStandardViewTailUniforms,
  recordPreviousUnjitteredViewProj,
  resolveSceneFormatShaderOverrides,
  resolveStandardSampleCount,
  resolveStandardShadowBiases,
  syncHostVisibleAndTemporalFrame,
} from './standard-renderer-helpers.js';
import {
  CachedDepthTextureSlot,
  computeShadowAtlasLayout,
  DEBUG_LINES_LAYOUT,
  DEFAULT_GROUND,
  DEFAULT_SKY,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
  resolveEffectiveShadowTileDim,
  resolveSupportsDepth32FloatStencil8,
  resolveSupportsRg11b10ufloatRenderable,
  type ShadowAtlasLayout,
  tonemapModeToCode,
} from './standard-renderer-resources.js';
import {
  evaluateTypedShadowFrameCache,
  KernelTypedShadowArrayPool,
} from './standard-shadow-array-passes.js';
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
} from './types.js';

const VIEW_UBO_BYTES = VIEW_UNIFORM_SLOT_STRIDE;
const SHADOW_VIEW_UBO_BYTES = 208;

export type { StandardRendererPassHost } from './standard-renderer-pass-host.js';
export { needsForwardInDeferred };

export type PreparedStandardFrameGraph = Extract<
  ReturnType<StandardRendererPasses['prepareFrameGraph']>,
  { ok: true }
>['value'];

function resolveTopologyCsmArrayLayers(csmArrayLayers: number): number {
  return csmArrayLayers > 0 ? MAX_CSM_ARRAY_LAYERS : 0;
}

type PipelineFrameScratch = {
  -readonly [Key in keyof KernelStandardPipelineFrame]: KernelStandardPipelineFrame[Key];
};

export class StandardRendererPasses {
  private readonly host: StandardRendererPassHost;
  private temporalFrameCounter = 0;
  private lastShadowClippingSig = '';
  private cachedMatFlagsRev = -1;
  private cachedHasTexturedMat = false;
  private cachedHasCustomMaskedMat = false;
  private cachedHasCustomOpaqueMat = false;
  private cachedHasForwardOnlyDeferredMat = false;
  private cachedHasDeferredGbufferMat = false;
  private cachedHasUncoveredForwardScreenShadowMat = false;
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
  ): ShaderProgramId =>
    getOrRegisterFallbackBiasedOrCustomShader(
      this.formatMatchedShaders,
      this.host,
      draw,
      flags,
      routeB,
    );
  private readonly forwardShadowPunctualShaders = new Map<string, ShaderProgramId>();
  private deferredVisibleSurfaceShaders:
    | {
        readonly rigid: ShaderProgramId;
        readonly rigidUntextured: ShaderProgramId;
        readonly skinned: ShaderProgramId;
        readonly skinnedUntextured: ShaderProgramId;
      }
    | undefined;
  private deferredVisibleSurfaceSssShaders:
    | {
        readonly rigid: ShaderProgramId;
        readonly rigidUntextured: ShaderProgramId;
        readonly skinned: ShaderProgramId;
        readonly skinnedUntextured: ShaderProgramId;
      }
    | undefined;
  private readonly forwardShadowProjUboF32 = new Float32Array(FORWARD_SHADOW_PROJ_UBO_FLOATS);
  private readonly forwardShadowProjUboBytes = new Uint8Array(this.forwardShadowProjUboF32.buffer);
  private readonly forwardScreenSkylightF32 = new Float32Array(FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS);
  private readonly forwardScreenSkylightU32 = new Uint32Array(this.forwardScreenSkylightF32.buffer);
  private readonly forwardScreenSkylightBytes = new Uint8Array(
    this.forwardScreenSkylightF32.buffer,
  );
  private readonly forwardShadowSpotVols: Float32Array[] = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
  ];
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
  private readonly motionBlur: MotionBlurResources;
  private activeMotionBlur: MotionBlurFrameHandles = EMPTY_MOTION_BLUR_HANDLES;
  private readonly fallbackSceneUboF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
  private readonly fallbackSceneUboBytes: Uint8Array;
  private readonly contactShadowUboF32 = new Float32Array(CONTACT_SHADOW_UBO_FLOATS);
  private readonly contactShadowUboBytes: Uint8Array;
  private fallbackSkinTexId: DynamicTextureId | undefined;
  private readonly fallbackSkinOffsets: number[] = [];
  private readonly forwardSsrPrevViewProj = new Float32Array(16);
  private forwardSsrLastHistoryVersion = 0;
  private forwardSsrWasEnabled = false;
  private forwardSsrLastReadId: TextureId | 0 = 0;
  private forwardSsrLastWriteId: TextureId | 0 = 0;
  private forwardSsrActiveThisFrame = false;
  private forwardSsaoActiveThisFrame = false;
  private readonly clusterLighting = new KernelClusterLightingBuilder();
  private lastClusterStorageWords = new Uint32Array(0);
  private lastClusterStorageLen = -1;
  private readonly zeroClusterStorageWords = new Uint32Array(16);
  private fallbackClusterTexId: DynamicTextureId | undefined;
  private fallbackClusterRevision = 0;
  private fallbackClusterAllocGen = 0;
  private fallbackClusterAllocatedRows = 0;
  private lastFallbackClusterBytes = new Uint8Array(0);
  private lastFallbackClusterLen = -1;
  private lastFallbackClusterWriteBytes = 0;
  private lastFallbackClusterRows = 0;
  private lastFallbackClusterRowBytes = KERNEL_CLUSTER_TEXTURE_WIDTH * 16;

  constructor(host: StandardRendererPassHost) {
    this.host = host;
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
  }

  inspectShadowCache(): ShadowCacheInspection {
    return this.shadowCache.inspect();
  }

  getLastGtaoHistoryFrames(): number {
    return this.lastGtaoHistoryFrames;
  }

  private computeCascadeShadowMatrices(
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
    tileDim: number,
  ): number {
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
  ): {
    readonly dirSlotCount: number;
    readonly nextSlot: number;
    readonly spotShadows: readonly KernelStandardSpotShadowState[];
    readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
  } {
    let nonPointSlots = startSlot;
    const spotShadowSlots: { readonly lightIndex: number; readonly slot: number }[] = [];
    for (let i = 0; i < lights.length && nonPointSlots < 4; i++) {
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
      spotShadowSlots.push({ lightIndex: i, slot: atlasSlot });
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
  ): {
    readonly dirIdx: number;
    readonly dirCascadeCount: number;
    readonly csmSlotCount: number;
    readonly totalSlots: number;
    readonly atlas: ShadowAtlasLayout;
    readonly spotShadows: readonly KernelStandardSpotShadowState[];
    readonly pointShadows: readonly KernelStandardPointShadowState[];
    readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
  } {
    const dirIdx = lights.findIndex(
      (l) => l.kind === 'directional' && l.castShadow === true && l.intensity > 0,
    );
    if (!this.host.supportsScene4Bgl) {
      const effectiveTileDim = resolveEffectiveShadowTileDim(
        lights,
        this.host.shadowMapSize,
        false,
      );
      let dirCascadeCount = 0;
      if (dirIdx >= 0) {
        const dirLight = lights[dirIdx] as KernelStandardLightInput;
        dirCascadeCount = this.computeCascadeShadowMatrices(camera, dirLight, effectiveTileDim);
      }
      const spotRes = this.computeSpotShadowSlots(camera, lights, dirCascadeCount, dirIdx);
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
    const hasAnyPointShadow = lights.some(
      (l) => l.kind === 'point' && l.castShadow === true && l.intensity > 0,
    );
    const effectiveTileDim = resolveEffectiveShadowTileDim(
      lights,
      this.host.shadowMapSize,
      hasAnyPointShadow,
    );
    let dirCascadeCount = 0;
    let nonPointSlots = 0;
    if (dirIdx >= 0) {
      const dirLight = lights[dirIdx] as KernelStandardLightInput;
      const dirTileDim = hasAnyPointShadow ? Math.min(effectiveTileDim, 512) : effectiveTileDim;
      nonPointSlots = this.computeCascadeShadowMatrices(camera, dirLight, dirTileDim);
      dirCascadeCount = nonPointSlots;
    }
    const spotRes = this.computeSpotShadowSlots(camera, lights, nonPointSlots, dirIdx);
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
    const slotCount = Math.max(1, Math.min(MAX_SHADOW_SLOTS, totalSlots));
    for (let s = 0; s < slotCount; s++) {
      const cUbo = this.cascadeViewUboF32[s];
      if (cUbo === undefined || cUbo.length < 52) continue;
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

  private buildViewTailExtras(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    externalOpaqueFog: boolean,
  ): {
    readonly externalOpaqueFog: boolean;
    readonly surfaceMipBias: number;
    readonly outputDither: boolean | undefined;
    readonly premultipliedAlpha: boolean | undefined;
  } {
    return {
      externalOpaqueFog,
      surfaceMipBias: input.surfaceMipBias ?? input.camera.surfaceMipBias ?? 0,
      outputDither: input.outputDither ?? input.camera.outputDither,
      premultipliedAlpha: input.premultipliedAlpha ?? input.camera.premultipliedAlpha,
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
  ): void {
    const f = view.f32;
    view.begin(input.camera);
    const directUsesExposure =
      directTargetOutput && directModePlusOne !== TONEMAP_SHADER_MODE.none + 1;
    f[103] = directUsesExposure ? (input.camera.exposure ?? 1.0) : 1.0;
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
    view.atlasGrid(atlas.cols, atlas.rows, 1 / atlas.width, 1 / atlas.height);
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
    view.fog(input.fog);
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
      view === this.viewUniform
        ? {
            prevViewProj: this.forwardSsrPrevViewProj,
            active: this.forwardSsrActiveThisFrame,
            maxDistance: input.forwardInlineSsr?.maxDistance ?? 12.0,
            thickness: input.forwardInlineSsr?.thickness ?? 0.2,
            maxRoughness: input.forwardInlineSsr?.maxRoughness ?? 0.65,
            hasSsaoMask: this.forwardSsaoActiveThisFrame,
          }
        : undefined,
      this.buildViewTailExtras(input, externalOpaqueFog),
    );
    this.packCloudShadow(f, input.camera.position);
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
  ): void {
    this.backgroundUboF32[0] =
      input.backgroundIntensity !== undefined && Number.isFinite(input.backgroundIntensity)
        ? Math.max(0, input.backgroundIntensity)
        : 1.0;
    this.backgroundUboF32[4] = directModePlusOne;
    this.backgroundUboF32[5] = directEncodeSrgb ? 1.0 : 0.0;
    this.backgroundUboF32[6] = directExposure;
    this.backgroundUboF32[7] = 0;
    if (input.backgroundCubeTextureId !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      packBackgroundCubeUniform(
        this.backgroundCubeUboF32,
        this.invViewProjScratch,
        input,
        directModePlusOne,
        directEncodeSrgb,
        directExposure,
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
      this.skyboxUboF32[30] = directExposure;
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

  private resolveFormatShaderSource(
    kind:
      | 'normal'
      | 'depth'
      | 'envBg'
      | 'envBgDepth'
      | 'envBgCube'
      | 'envBgCubeDepth'
      | 'skybox'
      | 'skyboxDepth'
      | 'fxaa'
      | 'presentBlit'
      | 'uiOverlay'
      | 'debugLines'
      | 'tonemapLut'
      | 'tonemapLinearLut',
  ): string {
    switch (kind) {
      case 'normal':
        return WGSL_KERNEL_4BGL_NORMAL;
      case 'depth':
        return WGSL_KERNEL_4BGL_DEPTH;
      case 'envBg':
      case 'envBgDepth':
        return WGSL_KERNEL_ENV_BACKGROUND;
      case 'envBgCube':
      case 'envBgCubeDepth':
        return WGSL_KERNEL_ENV_BACKGROUND_CUBE;
      case 'skybox':
      case 'skyboxDepth':
        return WGSL_KERNEL_SKYBOX;
      case 'fxaa':
        return WGSL_KERNEL_FXAA;
      case 'presentBlit':
        return WGSL_KERNEL_PRESENT_BLIT;
      case 'tonemapLut':
        return WGSL_KERNEL_TONEMAP_OUTPUT_LUT;
      case 'tonemapLinearLut':
        return WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT;
      case 'uiOverlay':
        return this.host.uiOverlayStraight
          ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT
          : WGSL_KERNEL_UI_OVERLAY;
      case 'debugLines':
        return WGSL_KERNEL_DEBUG_LINES;
    }
  }

  private getOrRegisterFormatShader(
    kind:
      | 'normal'
      | 'depth'
      | 'envBg'
      | 'envBgDepth'
      | 'envBgCube'
      | 'envBgCubeDepth'
      | 'skybox'
      | 'skyboxDepth'
      | 'fxaa'
      | 'presentBlit'
      | 'uiOverlay'
      | 'debugLines'
      | 'tonemapLut'
      | 'tonemapLinearLut',
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId {
    const key = `${kind}:${colorFormats.join('+')}`;
    const existing = this.formatMatchedShaders.get(key);
    if (existing !== undefined) return existing;
    const code = this.resolveFormatShaderSource(kind);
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
  ): KernelStandardShadowAtlasState | undefined {
    if (!this.host.supportsScene4Bgl) return undefined;
    const plan = this.computeShadowSlots(camera, lights);
    if (plan.totalSlots === 0) return undefined;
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
      readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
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
    const plan = this.computeShadowSlots(input.camera, input.lights ?? []);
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
      csmArrayLayers: ensured.shapes.csmArrayLayers,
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
    const visible = this.visibleFallbackDraws;
    const transparent = this.transparentFallbackDraws;
    visible.length = 0;
    transparent.length = 0;
    const mask = camera.cullMask ?? 0xffff_ffff;
    for (const rawDraw of draws) {
      if (((rawDraw.layerMask ?? 0xffff_ffff) & mask) === 0) continue;
      const hasBias =
        (rawDraw.depthBias !== undefined && rawDraw.depthBias !== 0) ||
        (rawDraw.depthBiasSlopeScale !== undefined && rawDraw.depthBiasSlopeScale !== 0) ||
        (rawDraw.depthBiasClamp !== undefined && rawDraw.depthBiasClamp !== 0);
      const draw =
        hasBias && rawDraw.depthBiasShaderId === undefined
          ? { ...rawDraw, depthBiasShaderId: this.getOrRegisterFallbackBiasedShader(rawDraw) }
          : rawDraw;
      (draw.transparent ? transparent : visible).push(draw);
    }
    const [x, y, z] = camera.position;
    const isOrtho =
      camera.projection === 'orthographic' ||
      (camera.proj !== undefined &&
        Math.abs((camera.proj[15] ?? 0) - 1) < 1e-4 &&
        Math.abs(camera.proj[11] ?? -1) < 1e-4);
    const vp = camera.viewProj;
    const depth = isOrtho
      ? (draw: KernelUniformFallbackDraw) =>
          1 -
          ((vp[2] ?? 0) * (draw.worldMatrix[12] as number) +
            (vp[6] ?? 0) * (draw.worldMatrix[13] as number) +
            (vp[10] ?? 0) * (draw.worldMatrix[14] as number) +
            (vp[14] ?? 0))
      : (draw: KernelUniformFallbackDraw) =>
          quantizeDistSqU16(
            (draw.worldMatrix[12] as number) - x,
            (draw.worldMatrix[13] as number) - y,
            (draw.worldMatrix[14] as number) - z,
          );
    transparent.sort((a, b) => depth(b) - depth(a) || (a.entityOrder ?? 0) - (b.entityOrder ?? 0));
    for (const draw of transparent) visible.push(draw);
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
      readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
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
    if (hasEnabledForwardGbufferFeature || this.hasUncoveredForwardScreenShadowMaterial()) {
      this.lastForwardScreenShadowFallbackReason = 'coverage';
      return undefined;
    }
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
    const spotMode: false | 'uniform' | 'compact' = !plan.spot
      ? false
      : pointShadowsPublished
        ? 'uniform'
        : 'compact';
    const cfg: ForwardScreenShadowConfig = {
      enabled: true,
      format: targetFormat.format,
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
      readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
    },
    cfg: ForwardScreenShadowConfig,
    width: number,
    height: number,
    contactLight: KernelStandardLightInput | undefined,
  ): void {
    const out = this.forwardShadowProjUboF32;
    out.fill(0);
    // 0..15: inv_view_proj
    if (!kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch)) {
      this.invViewProjScratch.fill(0);
      this.invViewProjScratch[0] = 1;
      this.invViewProjScratch[5] = 1;
      this.invViewProjScratch[10] = 1;
      this.invViewProjScratch[15] = 1;
    }
    out.set(this.invViewProjScratch, 0);
    // 16..31: view_mat
    if (input.camera.view !== undefined && input.camera.view.length >= 16) {
      out.set(input.camera.view.subarray(0, 16), 16);
    } else {
      out[16] = 1;
      out[21] = 1;
      out[26] = 1;
      out[31] = 1;
    }
    // 32..47: inv_proj
    invertProjectionMat4(input.camera.proj, this.forwardShadowInvProjScratch);
    out.set(this.forwardShadowInvProjScratch, 32);
    // 48..111: spot_volume[4]
    for (let s = 0; s < 4; s++) {
      const vol = this.forwardShadowSpotVols[s];
      if (vol === undefined) continue;
      vol.fill(0);
      vol[0] = 1;
      vol[5] = 1;
      vol[10] = 1;
      vol[15] = 1;
    }
    for (const entry of sh.spotShadowSlots) {
      if (entry.slot < 0 || entry.slot >= 4) continue;
      const svp = this.cascadeVps[entry.slot];
      const vol = this.forwardShadowSpotVols[entry.slot];
      if (svp === undefined || vol === undefined) continue;
      if (kernelMat4Invert(svp, this.forwardShadowTmpMat)) {
        kernelMat4Multiply(input.camera.viewProj, this.forwardShadowTmpMat, vol);
      }
      out.set(vol, 48 + entry.slot * 16);
    }
    // 112..115: effects (dirMapped, contact, aoSamples, aoEnabled)
    out[112] = cfg.directional ? 1 : 0;
    out[113] = cfg.contact ? 1 : 0;
    out[114] = Math.max(4, Math.min(16, input.camera.ao?.samples ?? 8));
    out[115] = cfg.ambientOcclusion ? 1 : 0;
    // 116..119: ao_params (radius, thickness, intensity, bias)
    out[116] = cfg.aoRadius;
    out[117] = input.camera.ao?.thickness ?? 1.5;
    out[118] = cfg.aoIntensity;
    out[119] = cfg.aoBias;
    // 120..123: cs_light_dir_len (toward-light xyz, contactShadowLength)
    const dirLight =
      contactLight ?? (sh.shadowLightIdx >= 0 ? input.lights[sh.shadowLightIdx] : undefined);
    if (dirLight?.direction !== undefined) {
      const dx = -dirLight.direction[0];
      const dy = -dirLight.direction[1];
      const dz = -dirLight.direction[2];
      const len = Math.max(Math.hypot(dx, dy, dz), 1e-6);
      out[120] = dx / len;
      out[121] = dy / len;
      out[122] = dz / len;
    } else {
      out[121] = 1;
    }
    out[123] = contactLight?.contactShadowLength ?? 0;
    // 124..127: cs_proj_meta (near, far, isOrtho, dirShadowIntensity)
    const proj = input.camera.proj;
    const isOrtho =
      proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
    out[124] = input.camera.near ?? 0.1;
    out[125] = input.camera.far ?? 100;
    out[126] = isOrtho ? 1 : 0;
    out[127] = dirLight?.shadowIntensity ?? 1;
    // 128..131: spot_fade[4]
    out[128] = 1;
    out[129] = 1;
    out[130] = 1;
    out[131] = 1;
    // 132..135: point_fade[4]
    out[132] = 1;
    out[133] = 1;
    out[134] = 1;
    out[135] = 1;
    for (const item of cfg.plan.lights) {
      if (item.kind === 'spot' && item.spotSlot >= 0 && item.spotSlot < 4) {
        out[128 + item.spotSlot] = item.fade;
      }
    }
    // 136..139: viewport
    out[136] = width;
    out[137] = height;
    out[138] = 1 / Math.max(width, 1);
    out[139] = 1 / Math.max(height, 1);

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
      topology.forwardScreenRoute === 'route-b';
    const needAo =
      topology.deferredAo === true ||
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
      topology.bloomEnabled || topology.hasLensFlare === true || hasAutoExposure;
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
        ? Math.max(0.5, Math.min(1, Math.round(input.renderScale * 100) / 100))
        : undefined;
    const forwardShadowExtent = resolveRenderScaledExtent(width, height, forwardShadowScale);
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

    const generalOcclusionActive =
      input.visibleSurface === undefined &&
      input.occlusionCulling === true &&
      input.geometryLane !== 'direct' &&
      !directCfg.directTargetOutput &&
      input.outputDepthTextureId === undefined &&
      sampleCount === 1 &&
      forwardScreenShadow === undefined &&
      this.host.supportsHzbOcclusion();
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
    const { topology, topoKey } = this.buildFrameTopologyKey(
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
        : { format: forwardScreenShadow.format, neutral: forwardScreenShadow.neutral },
      activeFeatures,
      effectiveHdrFormat,
    );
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

    const optionalShadersRes = this.ensureOptionalDeferredShaders(topology);
    if (!optionalShadersRes.ok) return optionalShadersRes;
    if (width > 0 && height > 0) {
      syncHostVisibleAndTemporalFrame(
        this.host,
        input,
        directCfg.directTargetOutput,
        topology,
        width,
        height,
      );
    }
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
      hasContactShadow,
      sampleCount > 1,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      this.isExternalOpaqueFogActive(topology),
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
    );
    const graphRes = this.host.graphCache.getOrCompileLazy(
      'forgeax::kernel-standard',
      () =>
        createKernelStandardPipeline(topology, {
          historyPool: this.host.historyPool,
          depthPyramidShaders: this.depthPyramidShaders,
          deferredSsrShaders: this.deferredSsrShaders,
          hdrpAoShaders: this.hdrpAoShaders,
          forwardRouteAShaders: this.forwardRouteAShaders,
          forwardRouteBShaders: this.forwardRouteBShaders,
          opaqueFogShaders: this.opaqueFogShaders,
          defaultShadowSampler: this.host.resources.defaultShadowSampler,
          onGtaoHistoryAdvance: (frames) => {
            this.lastGtaoHistoryFrames = frames;
          },
        }),
      activeFeatures,
      width,
      height,
      topoKey,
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
        ? Math.max(0.5, Math.min(1, Math.round(input.renderScale * 100) / 100))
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
    forwardScreenShadow?:
      | { readonly format: 'r8unorm' | 'rgba8unorm'; readonly neutral: boolean }
      | undefined,
    featuresOverride?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    hdrFormatOverride?: GPUTextureFormat,
  ) {
    const effectiveTopologyInput =
      input.unfoggedOpaque === undefined && this.host.unfoggedOpaqueMaterials.size > 0
        ? { ...input, unfoggedOpaque: true }
        : input;
    const built = buildStandardTopologyKey(
      effectiveTopologyInput,
      {
        hdrFormat: hdrFormatOverride ?? this.host.hdrFormat,
        outputFormat: effectiveOutputFormat,
        headless: effectiveHeadless,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsCompute: this.host.supportsCompute,
        compositeOnly: input.compositeOnly === true,
        supportsHzbOcclusion: this.host.supportsHzbOcclusion(),
        hasShadowLight: sh.hasShadowLight,
        hasStaticShadowLayer: sh.shadowUseStaticLayer,
        shadowAtlasDim: sh.atlas.width,
        shadowAtlasHeight: sh.atlas.height,
        primaryShadowTileDim: sh.primaryShadowTileDim,
        bloomFormat: this.host.bloomFormat,
        hasTransparent: effectiveHasTransparent,
        hasDebugLines: hasRenderableDebugLines(this.host),
        hasUiOverlay:
          !(directCfg.directTargetOutput && directCfg.hasExternalOutputTarget) &&
          this.host.uiOverlayActive &&
          this.host.uiDynamicTexId !== undefined,
        directTargetOutput: directCfg.directTargetOutput,
        ...(input.directNeedsPresentBlit === true ? { directNeedsPresentBlit: true } : {}),
        outputColorFormats: directCfg.outputColorFormats,
        hasExternalOutputTarget: directCfg.hasExternalOutputTarget,
        hasExternalDepthTarget: input.outputDepthTextureId !== undefined,
        hasBackgroundTexture:
          input.backgroundTextureId !== undefined || input.backgroundCubeTextureId !== undefined,
        hasStencil: input.stencilRef !== undefined,
        supportsDepth32FloatStencil8: this.supportsSceneDepth32Stencil8(),
        hasTransmission: input.camera.hasTransmission === true,
        hasContactShadow,
        hasForwardOnlyDeferred: this.hasAnyForwardOnlyDeferredMaterial(),
        hasFullDeferredContextY: hasAnyFullDeferredContextYMaterial(this.host.materials),
        hasOpaqueDepthSnapshot:
          input.needOpaqueDepthSnapshot === true &&
          this.host.opaqueDepthSnapshot.textureId !== undefined &&
          this.host.opaqueDepthSnapshot.width === width &&
          this.host.opaqueDepthSnapshot.height === height,
        hasOpaqueColorSnapshot:
          input.needOpaqueColorSnapshot === true &&
          this.host.opaqueColorSnapshot.textureId !== undefined &&
          this.host.opaqueColorSnapshot.width === width &&
          this.host.opaqueColorSnapshot.height === height,
        hasSingleLayerMedium: input.hasSingleLayerMedium === true,
        waterUnderwater: input.waterUnderwater === true,
        ...(forwardScreenShadow === undefined ? {} : { forwardScreenShadow }),
        forwardPositionOnlyDepth: this.host.forwardPositionOnlyDepth,
        forwardScreenRoute: this.resolveTopologyForwardRouteInput(input),
        hasTypedShadowArrays: sh.hasShadowLight,
        csmArrayLayers: resolveTopologyCsmArrayLayers(sh.csmArrayLayers),
        spotArrayLayers: sh.spotArrayLayers,
        pointCubeArrayLayers: sh.pointCubeArrayLayers,
        supportsCubeArrayDepth: this.host.supportsCubeArrayDepth,
        float16Filterable: this.host.float16Filterable,
        r16floatRenderable: this.host.r16floatRenderable,
        rg16floatRenderable: this.host.rg16floatRenderable,
        rgba16floatRenderable: this.host.rgba16floatRenderable,
        supportsStorageTexture: this.host.supportsStorageTexture,
        hasPlanarReflectionInline: this.planarReflectionTexId !== 0,
      },
      featuresOverride ?? this.host.features,
    );
    if (
      built.topology.deferredPath === true &&
      built.topology.hasForwardOnlyDeferred === true &&
      !this.hasAnyDeferredGbufferMaterial()
    ) {
      return {
        topology: { ...built.topology, deferredForwardOnlyOcclusion: true },
        topoKey: `${built.topoKey}|dfo:1`,
      };
    }
    return built;
  }

  private uploadFallbackSkinPalette(draws: readonly KernelUniformFallbackDraw[]): void {
    // All WebGL2 skinned passes (Uniform PBR, WBOIT, Fallback Depth/Shadow) consume
    // 255-bone `SkinUniformTask` 16 KiB UBO slices directly (0 vertex textures).
    const offsets = this.fallbackSkinOffsets;
    offsets.length = draws.length;
    offsets.fill(0);
  }

  private writeUnjitteredViewUniformInto(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    rec: FrameRecorder,
    out: {
      unjitteredViewUniformOffset?: number | undefined;
      unjitteredViewUniformLength?: number | undefined;
    },
  ): void {
    const uvp = input.camera.unjitteredViewProj;
    if (uvp === undefined) {
      out.unjitteredViewUniformOffset = undefined;
      out.unjitteredViewUniformLength = undefined;
      return;
    }
    let needsDepth = false;
    const features = this.host.features;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (f !== undefined && f.enabled !== false && f.needsOutputDepth === true) {
        needsDepth = true;
        break;
      }
    }
    if (!needsDepth) {
      out.unjitteredViewUniformOffset = undefined;
      out.unjitteredViewUniformLength = undefined;
      return;
    }
    const f32 = this.viewUniform.f32;
    const saved = this.savedViewProjScratch;
    for (let i = 0; i < 16; i++) saved[i] = f32[i] as number;
    for (let i = 0; i < 16; i++) f32[i] = uvp[i] as number;
    const uSlice = rec.writeUniform(this.viewUniform.bytes);
    for (let i = 0; i < 16; i++) f32[i] = saved[i] as number;
    out.unjitteredViewUniformOffset = uSlice.offset;
    out.unjitteredViewUniformLength = uSlice.length;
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
    let deferredSceneDataTextureId: TextureId | undefined;
    if (
      topology.hasDeferredSceneData === true ||
      topology.deferredSsr === true ||
      topology.deferredVisibleSurface === true
    ) {
      const sdExt = resolveRenderScaledExtent(width, height, topology.renderScale);
      const sdSlot = this.host.historyPool.acquire('deferred.scene-data.temporal', {
        width: sdExt.width,
        height: sdExt.height,
        format: gpuTextureFormatToCode(
          topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
        ),
        exactLabel: 'standard-scene-temporal',
      });
      if (sdSlot.ok) deferredSceneDataTextureId = sdSlot.value.write;
    }
    out.deferredSceneDataTextureId = deferredSceneDataTextureId;
    let cachedSceneDepthTextureId: TextureId | undefined;
    if (topology.hasLabeledSceneDepth === true) {
      const depthExt = resolveRenderScaledExtent(width, height, topology.renderScale);
      const depthFormatCode: TextureFormatCode =
        topology.supportsScene4Bgl && topology.supportsDepth32FloatStencil8 === true
          ? TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8
          : topology.hasStencil === true
            ? TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8
            : TEXTURE_FORMAT_DEPTH32_FLOAT;
      const sd = this.labeledSceneDepth.ensure(
        this.host.assets,
        depthExt.width,
        depthExt.height,
        'standard-scene-depth',
        depthFormatCode,
        0x01 | 0x04 | 0x10,
      );
      if (sd.ok) cachedSceneDepthTextureId = sd.value;
    }
    out.cachedSceneDepthTextureId = cachedSceneDepthTextureId;
    let deferredVisibleSurfaceTextureId: TextureId | undefined;
    if (topology.deferredVisibleSurface === true) {
      const vsExt = resolveRenderScaledExtent(width, height, topology.renderScale);
      const vs = this.labeledVisibleSurface.ensure(
        this.host.assets,
        vsExt.width,
        vsExt.height,
        'visible-surface',
        TEXTURE_FORMAT_RGBA32_UINT,
        0x01 | 0x04 | 0x10,
      );
      if (vs.ok) deferredVisibleSurfaceTextureId = vs.value;
    } else {
      this.labeledVisibleSurface.destroy(this.host.assets);
    }
    out.deferredVisibleSurfaceTextureId = deferredVisibleSurfaceTextureId;
    let barrelDistortionTextureId: TextureId | undefined;
    if (topology.hasBarrelDistortion === true) {
      const bd = this.labeledBarrelDistortion.ensure(
        this.host.assets,
        width,
        height,
        'standard-barrel-distortion',
        gpuTextureFormatToCode(topology.hdrFormat),
        0x01 | 0x04 | 0x10,
      );
      if (bd.ok) barrelDistortionTextureId = bd.value;
    } else {
      this.labeledBarrelDistortion.destroy(this.host.assets);
    }
    out.barrelDistortionTextureId = barrelDistortionTextureId;
  }

  private isForwardTwoPhaseHzbActive(
    prepared: PreparedStandardFrameGraph,
    isSingleSample: boolean,
    hasOcclusionRetest: boolean,
    hasPreOpaqueDepthConsumer: boolean,
  ): boolean {
    return (
      !hasOcclusionRetest &&
      !hasPreOpaqueDepthConsumer &&
      prepared.topology.opaqueHzbTwoPhase === true &&
      isSingleSample &&
      this.host.supportsScene4Bgl &&
      prepared.topology.directTargetOutput !== true &&
      prepared.topology.hasExternalDepthTarget !== true
    );
  }

  private resolveSeededDepthState(prepared: PreparedStandardFrameGraph): {
    readonly seededDepth: boolean;
    readonly seededMaskedPrepass: boolean;
  } {
    const prepassMode = prepared.topology.prepassMode ?? 'none';
    const isSingleSample = (prepared.topology.sampleCount ?? 1) === 1;
    const hasPreOpaqueDepthConsumer =
      prepared.forwardScreenShadow !== undefined ||
      prepared.topology.hasContactShadow === true ||
      prepared.topology.forwardInlineSsr === true ||
      prepared.topology.forwardFullDepthSsao === true;
    const hasOcclusionRetest =
      isSingleSample &&
      !hasPreOpaqueDepthConsumer &&
      this.host.features.some((f) => f.enabled !== false && f.stage === 'after-opaque-visible');
    const forwardTwoPhaseHzb = this.isForwardTwoPhaseHzbActive(
      prepared,
      isSingleSample,
      hasOcclusionRetest,
      hasPreOpaqueDepthConsumer,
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

  private isForwardSunShadowActive(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    prepared: PreparedStandardFrameGraph,
    skinnedObjectCount: number,
  ): boolean {
    return (
      this.host.supportsScene4Bgl &&
      prepared.topology.forwardScreenRoute === 'route-a' &&
      !prepared.directCfg.directTargetOutput &&
      input.deferredPath !== true &&
      prepared.overrideShaderId === 0 &&
      (prepared.topology.sampleCount ?? 1) === 1 &&
      skinnedObjectCount === 0 &&
      input.camera.clippingPlane === undefined &&
      input.camera.clippingPlane1 === undefined &&
      (input.camera.clippingPlanes?.length ?? 0) === 0 &&
      (input.lights ?? []).some(
        (light) => light.kind === 'directional' && light.castShadow === true,
      ) &&
      !this.hasAnyCustomOpaqueMaterial()
    );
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
    out.planarReflectionTextureId = this.planarReflectionTexId;
    out.planarReflectionUniformBufferId = this.planarReflectionBufId;
    out.defaultPlanarReflectionTextureId = this.host.resources.defaultPlanarReflectionTexture;
    out.defaultPlanarReflectionUniformBufferId =
      this.host.resources.defaultPlanarReflectionUniformBuffer;
    out.neutralAutoExposureCandidateBuf = this.host.resources.neutralAutoExposureCandidateBuf;
    out.r16floatRenderable = this.host.r16floatRenderable;
    out.rg16floatRenderable = this.host.rg16floatRenderable;
    out.rgba16floatRenderable = this.host.rgba16floatRenderable;
    out.float16Filterable = this.host.float16Filterable;
    out.supportsCubeArrayDepth = this.host.supportsCubeArrayDepth;
    out.supportsStorageTexture = this.host.supportsStorageTexture;
    out.forwardScreenRoute = prepared.topology.forwardScreenRoute ?? 'none';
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
    if (input.camera.viewProj.length >= 16) {
      recordPreviousUnjitteredViewProj(this.forwardSsrPrevViewProj, input.camera);
    }
    const baseClearColor = input.camera.clearColor ?? this.host.defaultClearColor;
    return directEnc.modePlusOne > 0
      ? encodeDirectOutputClearColor(
          baseClearColor,
          directEnc.exposure,
          directEnc.modePlusOne - 1,
          directEnc.encodeSrgb,
        )
      : baseClearColor;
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
      envCubeRotation: input.envCubeRotation,
      envPrefilter2dTextureId: input.envPrefilter2dTextureId,
      envSkySh: input.envSkySh,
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
      forwardSunShadowActive: false,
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
      colorLutTextureId: 0 as TextureId,
      fallbackSceneUboBytes: this.fallbackSceneUboBytes,
      fallbackSkinTexId: this.fallbackSkinTexId,
      fallbackSkinOffsets: this.fallbackSkinOffsets,
      fallbackClusterTexId: this.fallbackClusterTexId,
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
      motionBlur: this.activeMotionBlur,
      shadowBindSet: 0,
      lights: input.lights,
      skylight: input.skylight,
      gbufferNormalMode: input.gbufferNormalMode,
      renderScale: prepared.topology.renderScale,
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
    this.writeUnjitteredViewUniformInto(input, rec, out);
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
    out.envCubeRotation = input.envCubeRotation;
    out.envPrefilter2dTextureId = input.envPrefilter2dTextureId;
    out.envSkySh = input.envSkySh;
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
    out.forwardSunShadowActive = this.isForwardSunShadowActive(input, prepared, skinnedObjectCount);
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
    out.fallbackClusterTexId = this.fallbackClusterTexId;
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
    out.motionBlur = this.activeMotionBlur;
    out.lights = input.lights;
    out.skylight = input.skylight;
    out.gbufferNormalMode = input.gbufferNormalMode;
    out.renderScale = prepared.topology.renderScale;
    out.deltaSeconds = input.deltaSeconds;
    out.elapsedSeconds = input.elapsedSeconds;
    out.userData = input.userData;
    out.recorder = rec;
    this.populateWaveBcdFrameFieldsInto(out, input, prepared, shadowCullIds, fallbackDraws);
    return out;
  }

  private ensureMaterialFlagCache(): void {
    const rev = this.host.materialsRevision;
    if (this.cachedMatFlagsRev === rev) return;
    this.cachedMatFlagsRev = rev;
    let hasTextured = false;
    let hasCustomMasked = false;
    let hasCustomOpaque = false;
    let hasForwardOnlyDeferred = false;
    let hasDeferredGbuffer = false;
    let hasUncoveredForwardScreenShadow = false;
    for (const mat of this.host.materials.values()) {
      const inp = mat.input;
      if (!hasTextured && hasBoundStandardTexture(mat)) hasTextured = true;
      if (!mat.transparent) {
        if (inp.customShaderKey !== undefined) {
          hasCustomOpaque = true;
          if (!hasCustomMasked && isMaskedCustomMaterial(mat)) hasCustomMasked = true;
        }
        if (!hasUncoveredForwardScreenShadow && lacksForwardScreenShadow(inp)) {
          hasUncoveredForwardScreenShadow = true;
        }
        if (!hasForwardOnlyDeferred || !hasDeferredGbuffer) {
          if (needsForwardInDeferred(inp)) hasForwardOnlyDeferred = true;
          else hasDeferredGbuffer = true;
        }
      }
    }
    this.cachedHasTexturedMat = hasTextured;
    this.cachedHasCustomMaskedMat = hasCustomMasked;
    this.cachedHasCustomOpaqueMat = hasCustomOpaque;
    this.cachedHasForwardOnlyDeferredMat = hasForwardOnlyDeferred;
    this.cachedHasDeferredGbufferMat = hasDeferredGbuffer;
    this.cachedHasUncoveredForwardScreenShadowMat = hasUncoveredForwardScreenShadow;
  }

  private hasAnyForwardOnlyDeferredMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasForwardOnlyDeferredMat;
  }

  private hasAnyDeferredGbufferMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasDeferredGbufferMat;
  }

  private hasUncoveredForwardScreenShadowMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasUncoveredForwardScreenShadowMat;
  }

  private hasAnyCustomOpaqueMaterial(): boolean {
    this.ensureMaterialFlagCache();
    return this.cachedHasCustomOpaqueMat;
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
    return this.clusterLighting.getStats();
  }

  getLastClusterFallbackUpload(): {
    readonly writeBytes: number;
    readonly rows: number;
    readonly rowBytes: number;
    readonly generation: number;
  } {
    return {
      writeBytes: this.lastFallbackClusterWriteBytes,
      rows: this.lastFallbackClusterRows,
      rowBytes: this.lastFallbackClusterRowBytes,
      generation: this.fallbackClusterAllocGen,
    };
  }

  private uploadFallbackClusterTexture(
    lights: readonly KernelStandardLightInput[],
    spotShadowSlots?: readonly { readonly lightIndex: number; readonly slot: number }[],
  ): KernelClusterFallbackTextureMeta {
    const meta = this.clusterLighting.packFallbackTexture(lights, spotShadowSlots);
    const usedRows = Math.max(1, meta.height);
    const allocRows = Math.max(this.fallbackClusterAllocatedRows, usedRows);
    const rowBytes = KERNEL_CLUSTER_TEXTURE_WIDTH * 16;
    const bytes = this.clusterLighting.getFallbackTextureBytes(allocRows);
    let createdNow = false;
    if (this.fallbackClusterTexId === undefined) {
      const created = this.host.assets.createDynamicTexture({
        width: KERNEL_CLUSTER_TEXTURE_WIDTH,
        height: allocRows,
        format: TEXTURE_FORMAT_RGBA32_UINT as TextureFormatCode,
        label: 'standard-cluster-tables',
      });
      if (!created.ok) {
        this.lastFallbackClusterWriteBytes = 0;
        return { ...meta, active: false };
      }
      this.fallbackClusterTexId = created.value;
      this.fallbackClusterAllocatedRows = allocRows;
      this.fallbackClusterAllocGen += 1;
      createdNow = true;
    } else if (allocRows > this.fallbackClusterAllocatedRows) {
      this.fallbackClusterAllocatedRows = allocRows;
      this.fallbackClusterAllocGen += 1;
    }
    let changed = createdNow || this.lastFallbackClusterLen !== bytes.byteLength;
    if (!changed) {
      for (let i = 0; i < bytes.byteLength; i++) {
        if (this.lastFallbackClusterBytes[i] !== bytes[i]) {
          changed = true;
          break;
        }
      }
    }
    this.lastFallbackClusterRows = allocRows;
    this.lastFallbackClusterRowBytes = rowBytes;
    if (!changed) {
      this.lastFallbackClusterWriteBytes = 0;
      return meta;
    }
    const rev = ++this.fallbackClusterRevision;
    this.host.assets.uploadDynamicTexture(
      this.fallbackClusterTexId,
      rev,
      KERNEL_CLUSTER_TEXTURE_WIDTH,
      allocRows,
      bytes,
    );
    if (this.lastFallbackClusterBytes.byteLength < bytes.byteLength) {
      this.lastFallbackClusterBytes = new Uint8Array(bytes.byteLength);
    }
    this.lastFallbackClusterBytes.set(bytes, 0);
    this.lastFallbackClusterLen = bytes.byteLength;
    this.lastFallbackClusterWriteBytes = bytes.byteLength;
    return meta;
  }

  updateClusterLightingForFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
  ): void {
    const hasPlanar = input.planarCaptures !== undefined && input.planarCaptures.length > 0;
    const stats = this.clusterLighting.build(
      input.lights,
      input.camera,
      width,
      height,
      input.maxLocalLights,
      input.clusterGrid,
    );
    if (!this.host.supportsScene4Bgl) return;
    // Planar reflection cameras share the main pass's single mesh-scene bind group;
    // disable main-view froxel culling when a small-light planar capture is active
    // so reflected surfaces evaluate the exact same lights.
    const words =
      hasPlanar && stats.admittedLocalLights <= 32
        ? this.zeroClusterStorageWords
        : this.clusterLighting.getStorageWords();
    let changed = this.lastClusterStorageLen !== words.length;
    if (!changed) {
      for (let i = 0; i < words.length; i++) {
        if (this.lastClusterStorageWords[i] !== words[i]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    if (!this.host.kernel.beginSceneDelta || !this.host.kernel.commitSceneDelta) return;
    const retry = this.host.publication.retry(this.host.kernel);
    if (retry && !retry.ok) return;
    const writer = this.host.kernel.beginSceneDelta();
    this.host.publication.begin(writer, input.elapsedSeconds, input.deltaSeconds);
    writer.setClusterData(words);
    const res = this.host.kernel.commitSceneDelta(writer);
    if (!res.ok) {
      this.host.publication.reject(writer);
      return;
    }
    this.host.publication.accept(writer);
    if (this.lastClusterStorageWords.length < words.length) {
      this.lastClusterStorageWords = new Uint32Array(words.length);
    }
    this.lastClusterStorageWords.set(words, 0);
    this.lastClusterStorageLen = words.length;
  }

  snapshotPrevShadowStateForPlanar(
    planarCaptures: readonly KernelStandardPlanarCaptureInput[] | undefined,
  ): boolean {
    const hadShadow = this.shadowAtlasRenderedOnce;
    if (hadShadow && planarCaptures !== undefined && planarCaptures.length > 0) {
      const slotCount = Math.min(MAX_SHADOW_SLOTS, this.shadowCache.lastShadowVps.length);
      for (let c = 0; c < slotCount; c++) {
        (this.prevPlanarShadowVps[c] as Float32Array).set(
          this.shadowCache.lastShadowVps[c] as Float32Array,
          0,
        );
      }
      for (let c = 0; c < 4; c++) {
        this.prevPlanarShadowSplits[c] = this.lastShadowCascadeSplits[c] ?? 0;
      }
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

  buildPipelinedCulls(
    renderShadowPass: boolean,
    cascadeCount: number,
    camera: KernelStandardCameraInput,
    skip4Bgl: boolean,
    planarCaptures?: readonly KernelStandardPlanarCaptureInput[],
  ): {
    readonly culls: readonly KernelCullParams[];
    readonly mainCullId: CullId;
    readonly shadowCullIds: readonly CullId[];
    readonly planarCullIds: readonly CullId[];
  } {
    if (!this.host.supportsScene4Bgl || skip4Bgl) {
      return { culls: [], mainCullId: 1 as CullId, shadowCullIds: [], planarCullIds: [] };
    }
    const culls: KernelCullParams[] = [];
    const shadowCullIds: CullId[] = [];
    if (renderShadowPass) {
      for (let c = 0; c < cascadeCount; c++) {
        culls.push({
          viewProj: this.cascadeCullVps[c] as Float32Array,
          cameraPos: this.cascadeCamPositions[c] as readonly [number, number, number],
          layerMask: this.cascadeLayerMasks[c] ?? 0xffff_ffff,
          flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
        });
        shadowCullIds.push((c + 1) as CullId);
      }
    }
    const planarCullIds: CullId[] = [];
    if (planarCaptures !== undefined && planarCaptures.length > 0) {
      for (let i = 0; i < planarCaptures.length; i++) {
        const cap = planarCaptures[i] as KernelStandardPlanarCaptureInput;
        culls.push({
          viewProj: cap.camera.viewProj,
          cameraPos: cap.camera.position,
          layerMask: cap.camera.cullMask ?? 0xffff_ffff,
          flags: 0,
        });
        planarCullIds.push(culls.length as CullId);
      }
    }
    const mainCullId = (culls.length + 1) as CullId;
    culls.push({
      viewProj: camera.viewProj,
      cameraPos: camera.position,
      layerMask: camera.cullMask ?? 0xffff_ffff,
      flags: 0,
    });
    return { culls, mainCullId, shadowCullIds, planarCullIds };
  }

  resetForRecovery(): void {
    this.formatMatchedShaders.clear();
    this.lensPost.resetForRecovery();
    this.motionBlur.resetForRecovery();
    this.typedShadowPool.reset();
    this.typedShadowCache.invalidateAll();
    this.depthPyramidShaders = undefined;
    this.deferredSsrShaders = undefined;
    this.hdrpAoShaders = undefined;
    this.forwardRouteAShaders = undefined;
    this.forwardRouteBShaders = undefined;
    this.opaqueFogShaders = undefined;
    this.planarReflectionTexId = 0;
    this.planarReflectionBufId = 0;
    this.labeledSceneDepth.reset();
    this.labeledVisibleSurface.reset();
    this.labeledBarrelDistortion.reset();
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
  }

  releaseTransientResources(): void {
    this.motionBlur.trim();
    this.typedShadowPool.destroy(this.host.assets);
    this.typedShadowCache.invalidateAll();
    this.shadowCache.invalidate();
    this.shadowAtlasRenderedOnce = false;
    this.labeledSceneDepth.destroy(this.host.assets);
    this.labeledVisibleSurface.destroy(this.host.assets);
    this.labeledBarrelDistortion.destroy(this.host.assets);
  }

  dispose(): void {
    const assets = this.host.assets;
    for (const fs of this.formatMatchedShaders.values()) assets.destroyShaderProgram(fs);
    this.formatMatchedShaders.clear();
    for (const ps of this.forwardShadowPunctualShaders.values()) {
      assets.destroyShaderProgram(ps);
    }
    this.forwardShadowPunctualShaders.clear();
    if (this.deferredVisibleSurfaceShaders !== undefined) {
      for (const id of Object.values(this.deferredVisibleSurfaceShaders)) {
        if (id !== 0) assets.destroyShaderProgram(id);
      }
      this.deferredVisibleSurfaceShaders = undefined;
    }
    if (this.deferredVisibleSurfaceSssShaders !== undefined) {
      for (const id of Object.values(this.deferredVisibleSurfaceSssShaders)) {
        if (id !== 0) assets.destroyShaderProgram(id);
      }
      this.deferredVisibleSurfaceSssShaders = undefined;
    }
    this.lensPost.dispose();
    this.motionBlur.dispose();
    if (this.hdrpAoShaders !== undefined) {
      this.hdrpAoShaders.dispose();
      this.hdrpAoShaders = undefined;
    }
    if (this.depthPyramidShaders !== undefined) {
      if (this.depthPyramidShaders.dispose !== undefined) {
        this.depthPyramidShaders.dispose();
      } else {
        destroyKernelDepthPyramidShaders(assets, this.depthPyramidShaders);
      }
      this.depthPyramidShaders = undefined;
    }
    if (this.deferredSsrShaders !== undefined) {
      destroyShaderIdRecord((id) => assets.destroyShaderProgram(id), this.deferredSsrShaders);
      this.deferredSsrShaders = undefined;
    }
    if (this.forwardRouteAShaders !== undefined) {
      this.forwardRouteAShaders.dispose();
      this.forwardRouteAShaders = undefined;
    }
    if (this.forwardRouteBShaders !== undefined) {
      this.forwardRouteBShaders.dispose();
      this.forwardRouteBShaders = undefined;
    }
    if (this.opaqueFogShaders !== undefined) {
      this.opaqueFogShaders.dispose();
      this.opaqueFogShaders = undefined;
    }
    this.lastGtaoHistoryFrames = 0;
    this.typedShadowPool.destroy(assets);
    this.typedShadowCache.invalidateAll();
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
    this.planarReflectionTexId = 0;
    this.planarReflectionBufId = 0;
    this.labeledSceneDepth.destroy(assets);
    this.labeledVisibleSurface.destroy(assets);
    this.labeledBarrelDistortion.destroy(assets);
    if (this.fallbackSkinTexId !== undefined) {
      assets.destroyDynamicTexture(this.fallbackSkinTexId);
      this.fallbackSkinTexId = undefined;
    }
    if (this.fallbackClusterTexId !== undefined) {
      assets.destroyDynamicTexture(this.fallbackClusterTexId);
      this.fallbackClusterTexId = undefined;
    }
    this.lastClusterStorageWords = new Uint32Array(0);
    this.lastClusterStorageLen = -1;
    this.visibleFallbackDraws.length = 0;
    this.transparentFallbackDraws.length = 0;
  }
}

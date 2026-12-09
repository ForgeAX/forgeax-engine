// Internal pass preparation, shadow planning, uniform packing, format-shader cache,
// and planar capture helpers for KernelStandardSceneRenderer.

import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import {
  DRAW_FLAG_INSTANCING,
  type FrameRecorder,
  SORT_BACK_TO_FRONT,
  SORT_FRONT_TO_BACK,
} from '../command-stream.js';
import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type KernelAssetApi,
  type KernelCullParams,
  type RenderKernelExecutionTarget,
} from '../contract.js';
import {
  gpuTextureFormatToCode,
  TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  TEXTURE_FORMAT_RGBA32_UINT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { KernelGraphCache } from '../graph/cache.js';
import type { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelGraphRasterEncoder, KernelRenderFeature } from '../graph/types.js';
import type {
  BindingSetId,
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
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  VIEW_UNIFORM_SLOT_STRIDE,
} from '../pso-key.js';
import type { KernelScenePublication } from '../scene-delta.js';
import { type KernelSceneObjects, quantizeDistSqU16 } from '../scene-objects.js';
import {
  type BloomBlurUboBank,
  createBloomBlurUboBank,
  updateBloomBlurParams,
} from './bloom-kernels.js';
import {
  KERNEL_CLUSTER_TEXTURE_WIDTH,
  type KernelClusterFallbackTextureMeta,
  KernelClusterLightingBuilder,
  type KernelClusterLightingStats,
} from './cluster-lighting.js';
import {
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
} from './csm-math.js';
import {
  type KernelVisibleSurfaceData,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
} from './deferred-visible-surface.js';
import {
  createKernelDepthPyramidShaders,
  type KernelDepthPyramidShaders,
} from './depth-pyramid.js';
import type {
  DirectRowIndirectDrawOptions,
  DirectRowIndirectDrawPool,
} from './direct-row-indirect.js';
import { invertProjectionMat4 } from './features/gtao-feature.js';
import {
  FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS,
  FORWARD_SHADOW_PROJ_UBO_FLOATS,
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
  kernelMat4Ortho,
  kernelMat4PerspectiveStandard,
  packViewUnprojectParams,
  resolveRenderScaledExtent,
} from './math.js';
import {
  EMPTY_MOTION_BLUR_HANDLES,
  type MotionBlurFrameHandles,
  MotionBlurResources,
} from './motion-blur.js';
import {
  packTonemapOutputUbo,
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
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_AE_TEX,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT_AE_TEX,
  WGSL_KERNEL_TONEMAP_OUTPUT_AE_TEX,
  WGSL_KERNEL_TONEMAP_OUTPUT_LUT,
  WGSL_KERNEL_TONEMAP_OUTPUT_LUT_AE_TEX,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
  WGSL_KERNEL_UNIFORM_PBR,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED,
} from './shaders.js';
import { KernelShadowCacheController, type ShadowCacheInspection } from './shadow-cache.js';
import { KernelViewUniform } from './shared-shaders.js';
import {
  buildFallbackLightingPayload,
  CONTACT_SHADOW_UBO_FLOATS,
  FALLBACK_SCENE_UBO_FLOATS,
  packContactShadowUniform,
  packFallbackSceneUniform,
  resolveContactShadowLight,
} from './standard-fallback-uniforms.js';
import { createKernelStandardPipeline } from './standard-graph.js';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  buildStandardTopologyKey,
  computeCascadeSplitBounds,
  computeSingleCascadeMatrix,
  encodeDirectOutputClearColor,
  extractCameraFrustumRays,
  packBackgroundCubeUniform,
  packStandardCascadeSplits,
  packStandardViewTailUniforms,
  resolveStandardSampleCount,
  resolveStandardShadowBiases,
} from './standard-renderer-helpers.js';
import {
  buildUniformPbrBindGroupLayouts,
  CachedDepthTextureSlot,
  type CachedMaterialRecord,
  computeShadowAtlasLayout,
  DEBUG_LINES_LAYOUT,
  DEFAULT_GROUND,
  DEFAULT_SKY,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
  POINT_CUBE_FACES,
  resolveEffectiveShadowTileDim,
  resolveSupportsDepth32FloatStencil8,
  type ShadowAtlasLayout,
  type StandardResources,
  tonemapModeToCode,
} from './standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCloudShadowSource,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardPipelineFrame,
  KernelStandardPlanarCaptureInput,
  KernelStandardPointShadowState,
  KernelStandardShadowAtlasState,
  KernelStandardSpotShadowState,
  KernelUniformFallbackDraw,
} from './types.js';

const VIEW_UBO_BYTES = VIEW_UNIFORM_SLOT_STRIDE;
const SHADOW_VIEW_UBO_BYTES = 208;

export function needsForwardInDeferred(input: KernelStandardMaterialInput): boolean {
  if (input.forwardOnlyInDeferred === true) return true;
  if (input.customDeferredGbufferShaderKey !== undefined) return false;
  if (input.customShaderKey !== undefined) return true;
  if (input.unlit === true) return true;
  if ((input.clearcoat ?? 0) > 0) return true;
  if ((input.sheen ?? 0) > 0) return true;
  if (
    input.sheenColor !== undefined &&
    (input.sheenColor[0] > 0 || input.sheenColor[1] > 0 || input.sheenColor[2] > 0)
  ) {
    return true;
  }
  if ((input.anisotropy ?? 0) > 0) return true;
  if ((input.transmission ?? 0) > 0) return true;
  return false;
}

function overlayFrameShaders(
  base: KernelStandardPipelineFrame['shaders'],
  overrides: Partial<KernelStandardPipelineFrame['shaders']>,
): KernelStandardPipelineFrame['shaders'] {
  return Object.defineProperties(
    Object.create(base),
    Object.getOwnPropertyDescriptors(overrides),
  ) as KernelStandardPipelineFrame['shaders'];
}

export interface StandardRendererPassHost {
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly headless: boolean;
  readonly shadowMapSize: number;
  readonly staticShadowBudgetBytes: number;
  readonly hdrFormat: GPUTextureFormat;
  readonly bloomFormat: GPUTextureFormat;
  readonly outputFormat: GPUTextureFormat;
  readonly uiOverlayStraight: boolean;
  readonly forwardPositionOnlyDepth: boolean;
  readonly defaultClearColor: readonly [number, number, number, number];
  readonly defaultAmbientColor: readonly [number, number, number] | undefined;
  readonly historyPool: TemporalHistoryPool;
  readonly directRowIndirect: DirectRowIndirectDrawPool;
  readonly graphCache: KernelGraphCache<KernelStandardPipelineFrame>;
  readonly objects: KernelSceneObjects;
  readonly publication: KernelScenePublication;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly alphaHashMaterials: ReadonlySet<KernelResourceKey>;
  readonly clipMaterials: ReadonlySet<KernelResourceKey>;
  readonly clipShadowMaterials: ReadonlySet<KernelResourceKey>;
  readonly opaqueDepthSnapshot: CachedDepthTextureSlot;
  readonly opaqueColorSnapshot: CachedDepthTextureSlot;
  readonly resources: StandardResources;
  readonly cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  readonly internalShadowCastersRevision: number;
  readonly customShadowQueueList: readonly {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
    readonly depthPrepassShaderId?: ShaderProgramId | undefined;
    readonly screenShadowShaderId?: ShaderProgramId | undefined;
  }[];
  readonly customDeferredGbufferQueueList: readonly {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
  }[];
  readonly customGBufferQueueList: readonly {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
    readonly skinned?: boolean | undefined;
  }[];
  readonly uiDynamicTexId: DynamicTextureId | undefined;
  readonly uiOverlayActive: boolean;
  readonly debugLineBuffer: BufferId | undefined;
  readonly debugLineVertexCount: number;
  syncVisibleSurfaceFrame(
    vs: KernelVisibleSurfaceData | undefined,
    deferredPath: boolean,
    geometryLane: 'automatic' | 'direct' | undefined,
    width: number,
    height: number,
  ): void;
  supportsHzbOcclusion(): boolean;
  syncOcclusionCullingFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    active: boolean,
    width: number,
    height: number,
  ): void;
  readonly encodeDirectRowIndirectDraws: (
    pass: KernelGraphRasterEncoder,
    opts: DirectRowIndirectDrawOptions,
  ) => boolean;
  resolveFrameShaders(
    directTargetOutput: boolean,
    directMergedPass: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
    useAeTex: boolean,
  ): KernelStandardPipelineFrame['shaders'];
}

export type PreparedStandardFrameGraph = Extract<
  ReturnType<StandardRendererPasses['prepareFrameGraph']>,
  { ok: true }
>['value'];

export class StandardRendererPasses {
  private readonly host: StandardRendererPassHost;
  private temporalFrameCounter = 0;
  private lastShadowClippingSig = '';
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
  private readonly shadowAtlasDepth = new CachedDepthTextureSlot();
  private readonly staticShadowAtlasDepth = new CachedDepthTextureSlot();
  private readonly primaryShadowDepth = new CachedDepthTextureSlot();
  private readonly primaryShadowDummy = new CachedDepthTextureSlot();
  private readonly labeledSceneDepth = new CachedDepthTextureSlot();
  private readonly labeledVisibleSurface = new CachedDepthTextureSlot();
  private readonly labeledBarrelDistortion = new CachedDepthTextureSlot();
  readonly shadowCache = new KernelShadowCacheController();
  private shadowAtlasRenderedOnce = false;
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
  private lastGtaoHistoryFrames = 0;
  private readonly bloomUboF32 = new Float32Array(4);
  private readonly bloomUboBytes: Uint8Array;
  private readonly bloomBlurBank: BloomBlurUboBank = createBloomBlurUboBank();
  private readonly tonemapUboF32 = new Float32Array(TONEMAP_OUTPUT_UBO_FLOATS);
  private readonly tonemapUboBytes: Uint8Array;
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
  private fallbackSkinTexRows = 0;
  private fallbackSkinRevision = 0;
  private fallbackSkinF32 = new Float32Array(64 * 16 * 16);
  private readonly fallbackSkinOffsets: number[] = [];
  private readonly forwardSsrPrevViewProj = new Float32Array(16);
  private forwardSsrLastHistoryVersion = 0;
  private forwardSsrWasEnabled = false;
  private forwardSsrLastReadId: TextureId | 0 = 0;
  private forwardSsrLastWriteId: TextureId | 0 = 0;
  private forwardSsrActiveThisFrame = false;
  private forwardSsaoActiveThisFrame = false;
  private readonly fallbackSkinDedup = new Map<Float32Array, number>();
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
    this.motionBlur = new MotionBlurResources(host.assets, host.hdrFormat);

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

  invalidateShadowCache(): void {
    this.shadowCache.invalidate();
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
        kernelMat4Ortho(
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
        const fov =
          light.kind === 'spot'
            ? Math.max(0.15, Math.min(Math.PI * 0.92, Math.acos(outerCos) * 2))
            : Math.PI * 0.65;
        const far = Math.max(
          2,
          light.shadowDistance ?? (light.range && light.range < 1e7 ? light.range : 40),
        );
        const near = Math.max(0.05, Math.min(far * 0.9, light.shadowNear ?? 0.25));
        kernelMat4PerspectiveStandard(fov, 1.0, near, far, this.shadowOrthoScratch);
        kernelMat4LookAt(pos, target, up, this.shadowViewScratch);
        kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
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
    kernelMat4PerspectiveStandard(Math.PI * 0.5, 1.0, near, far, this.shadowOrthoScratch);
    for (let f = 0; f < 6; f++) {
      const slot = baseSlot + f;
      this.cascadeLayerMasks[slot] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
      const face = POINT_CUBE_FACES[f] as (typeof POINT_CUBE_FACES)[number];
      const vpOut = this.cascadeVps[slot] as Float32Array;
      const camPos = this.cascadeCamPositions[slot] as [number, number, number];
      camPos[0] = pos[0];
      camPos[1] = pos[1];
      camPos[2] = pos[2];
      const target: readonly [number, number, number] = [
        pos[0] + face.dir[0],
        pos[1] + face.dir[1],
        pos[2] + face.dir[2],
      ];
      kernelMat4LookAt(pos, target, face.up, this.shadowViewScratch);
      kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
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
    return { nextSlot: nonPointSlots, spotShadows, spotShadowSlots };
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
    );
  }

  private packPostUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    directModePlusOne = 0,
    directEncodeSrgb = false,
    directExposure = 1.0,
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
    if (input.camera.bloom?.enabled === true) {
      updateBloomBlurParams(
        this.bloomBlurBank,
        input.camera.bloom.radius ?? 0.4,
        this.host.bloomFormat === 'rg11b10ufloat',
      );
    }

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

  private ensurePersistentShadowTexture(
    atlasWidth: number,
    atlasHeight: number,
  ): Result<TextureId, KernelError> {
    const prevId = this.shadowAtlasDepth.textureId;
    const res = this.shadowAtlasDepth.ensure(
      this.host.assets,
      atlasWidth,
      atlasHeight,
      'standard.persistent-shadow-atlas',
      TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
      0x01 | 0x02 | 0x04 | 0x10, // COPY_SRC | COPY_DST | TEXTURE_BINDING | RENDER_ATTACHMENT
    );
    if (!res.ok || res.value !== prevId) {
      this.shadowCache.invalidate();
      this.shadowAtlasRenderedOnce = false;
    }
    return res;
  }

  private ensurePersistentStaticShadowTexture(
    atlasWidth: number,
    atlasHeight: number,
  ): Result<TextureId, KernelError> {
    return this.staticShadowAtlasDepth.ensure(
      this.host.assets,
      atlasWidth,
      atlasHeight,
      'standard.persistent-static-shadow-atlas',
      TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
      0x01 | 0x04 | 0x10, // COPY_SRC | TEXTURE_BINDING | RENDER_ATTACHMENT
    );
  }

  /**
   * Returns the single-tile `[0..1]x[0..1]` `DEPTH32_FLOAT` texture for the primary directional
   * shadow caster (aliasing `cachedShadowTextureId` directly on 1x1 layouts or returning the
   * extracted tile-0 texture on tiled atlases).
   */
  getPrimaryDirShadowTexture():
    | { readonly textureId: TextureId; readonly width: number; readonly height: number }
    | undefined {
    if (this.primaryShadowDepth.textureId !== undefined && this.primaryShadowDepth.width > 0) {
      return {
        textureId: this.primaryShadowDepth.textureId,
        width: this.primaryShadowDepth.width,
        height: this.primaryShadowDepth.height,
      };
    }
    if (
      this.shadowAtlasDepth.textureId !== undefined &&
      this.shadowAtlasDepth.width > 0 &&
      this.shadowAtlasDepth.width === this.shadowAtlasDepth.height
    ) {
      return {
        textureId: this.shadowAtlasDepth.textureId,
        width: this.shadowAtlasDepth.width,
        height: this.shadowAtlasDepth.height,
      };
    }
    return undefined;
  }

  private hasValidShadowAtlasCache(shadowAtlasWidth: number, shadowAtlasHeight: number): boolean {
    return (
      this.shadowAtlasDepth.textureId !== undefined &&
      this.shadowAtlasDepth.width === shadowAtlasWidth &&
      this.shadowAtlasDepth.height === shadowAtlasHeight
    );
  }

  private hasValidStaticShadowAtlas(shadowAtlasWidth: number, shadowAtlasHeight: number): boolean {
    return (
      this.staticShadowAtlasDepth.textureId !== undefined &&
      this.staticShadowAtlasDepth.width === shadowAtlasWidth &&
      this.staticShadowAtlasDepth.height === shadowAtlasHeight
    );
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
      | 'tonemapLinearLut'
      | 'tonemapAeTex'
      | 'tonemapLinearAeTex'
      | 'tonemapLutAeTex'
      | 'tonemapLinearLutAeTex',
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
      case 'tonemapAeTex':
        return WGSL_KERNEL_TONEMAP_OUTPUT_AE_TEX;
      case 'tonemapLinearAeTex':
        return WGSL_KERNEL_TONEMAP_LINEAR_LDR_AE_TEX;
      case 'tonemapLutAeTex':
        return WGSL_KERNEL_TONEMAP_OUTPUT_LUT_AE_TEX;
      case 'tonemapLinearLutAeTex':
        return WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT_AE_TEX;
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
      | 'tonemapLinearLut'
      | 'tonemapAeTex'
      | 'tonemapLinearAeTex'
      | 'tonemapLutAeTex'
      | 'tonemapLinearLutAeTex',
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

  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
  ): KernelStandardShadowAtlasState | undefined {
    if (!this.host.supportsScene4Bgl) return undefined;
    const plan = this.computeShadowSlots(camera, lights);
    if (plan.totalSlots === 0) return undefined;
    const shTex = this.ensurePersistentShadowTexture(plan.atlas.width, plan.atlas.height);
    if (!shTex.ok) return undefined;
    return {
      textureId: shTex.value,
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
      readonly hasShadowLight: boolean;
      readonly cascadeCount: number;
      readonly atlas: ShadowAtlasLayout;
      readonly spotShadows: readonly KernelStandardSpotShadowState[];
      readonly pointShadows: readonly KernelStandardPointShadowState[];
      readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
      readonly cachedShadowTextureId: TextureId | undefined;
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
    if (this.host.supportsScene4Bgl && input.skipScene4BglDraw === true) {
      return ok({
        shadowLightIdx: -1,
        dirCascadeCount: 0,
        hasShadowLight: false,
        cascadeCount: 1,
        atlas: defaultAtlas,
        spotShadows: [],
        pointShadows: [],
        spotShadowSlots: [],
        cachedShadowTextureId: undefined,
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
    let cachedShadowTextureId: TextureId | undefined;
    let cachedStaticShadowTextureId: TextureId | undefined;
    let cachedPrimaryShadowTextureId: TextureId | undefined;
    let cachedPrimaryShadowDummyTextureId: TextureId | undefined;
    let primaryShadowTileDim = 0;
    if (hasShadowLight) {
      const shTex = this.ensurePersistentShadowTexture(plan.atlas.width, plan.atlas.height);
      if (!shTex.ok) return shTex;
      cachedShadowTextureId = shTex.value;
      const isTiledPrimaryDir = plan.dirIdx >= 0 && (plan.atlas.cols > 1 || plan.atlas.rows > 1);
      if (isTiledPrimaryDir) {
        const pshTex = this.primaryShadowDepth.ensure(
          this.host.assets,
          plan.atlas.tileDim,
          plan.atlas.tileDim,
          'standard.primary-dir-shadow',
        );
        if (!pshTex.ok) return pshTex;
        const pdummyTex = this.primaryShadowDummy.ensure(
          this.host.assets,
          plan.atlas.tileDim,
          plan.atlas.tileDim,
          'standard.primary-dir-shadow-dummy',
          TEXTURE_FORMAT_R8_UNORM,
        );
        if (!pdummyTex.ok) return pdummyTex;
        cachedPrimaryShadowTextureId = pshTex.value;
        cachedPrimaryShadowDummyTextureId = pdummyTex.value;
        primaryShadowTileDim = plan.atlas.tileDim;
      } else {
        this.primaryShadowDepth.destroy(this.host.assets);
        this.primaryShadowDummy.destroy(this.host.assets);
      }
    }
    const dirLight = plan.dirIdx >= 0 ? input.lights?.[plan.dirIdx] : undefined;
    const allowStaticCache =
      !hasSkinned || dirLight === undefined || dirLight.staticShadowCache !== false;
    const staggerCascades = dirLight?.staggerCascades === true;
    // Only ad-hoc feature shadow draws bypass scene-object revision/bounds tracking;
    // `customShadowQueueList` entries are ordinary scene objects with custom shadow shaders
    // that respect DRAW_FLAG_STATIC_ONLY / DRAW_FLAG_DYNAMIC_ONLY and shadow caster revisions.
    const hasFeatureShadowDraws =
      input.customShadowDraws !== undefined && input.customShadowDraws.length > 0;

    let renderShadowPass = false;
    let shadowDirtySlotMask = 0;
    let shadowStaticDirtySlotMask = 0;
    let shadowUseStaticLayer = false;
    let shadowClearFullAtlas = true;
    let shadowClearFullStaticAtlas = false;

    if (input.compositeOnly !== true) {
      if (this.host.supportsScene4Bgl) {
        const evalRes = this.shadowCache.evaluate({
          hasShadowLight,
          shadowLightIdx: plan.dirIdx,
          dirCascadeCount: plan.dirCascadeCount,
          slotCount: hasShadowLight ? cascadeCount : 0,
          atlasWidth: plan.atlas.width,
          atlasHeight: plan.atlas.height,
          atlasValid: this.hasValidShadowAtlasCache(plan.atlas.width, plan.atlas.height),
          atlasRenderedOnce: this.shadowAtlasRenderedOnce,
          staticAtlasValid: this.hasValidStaticShadowAtlas(plan.atlas.width, plan.atlas.height),
          cascadeVps: this.cascadeVps,
          cascadeLayerMasks: this.cascadeLayerMasks,
          externalRev: input.shadowCastersRevision,
          internalRev: internalShadowRevOverride ?? this.host.internalShadowCastersRevision,
          skipShadowRender: input.skipShadowRender === true,
          allowStaticCache,
          staggerCascades,
          hasFeatureShadowDraws,
          staticCasterCount: this.host.objects.staticShadowCasters,
          dynamicCasterCount: this.host.objects.dynamicShadowCasters,
          staticChanges: this.host.objects.staticShadowChanges,
          dynamicChanges: this.host.objects.dynamicShadowChanges,
          staticBudgetBytes: this.host.staticShadowBudgetBytes,
        });
        this.host.objects.staticShadowChanges.reset();
        this.host.objects.dynamicShadowChanges.reset();
        renderShadowPass = evalRes.renderShadowPass;
        shadowDirtySlotMask = evalRes.dirtySlotMask;
        shadowStaticDirtySlotMask = evalRes.staticDirtySlotMask;
        shadowUseStaticLayer = evalRes.useStaticLayer;
        shadowClearFullAtlas = evalRes.clearFullAtlas;
        shadowClearFullStaticAtlas = evalRes.clearFullStaticAtlas;
        if (renderShadowPass) this.shadowAtlasRenderedOnce = true;
        if (shadowUseStaticLayer) {
          const staticTex = this.ensurePersistentStaticShadowTexture(
            plan.atlas.width,
            plan.atlas.height,
          );
          if (!staticTex.ok) return staticTex;
          cachedStaticShadowTextureId = staticTex.value;
        } else if (this.staticShadowAtlasDepth.textureId !== undefined) {
          this.staticShadowAtlasDepth.destroy(this.host.assets);
        }
      } else {
        renderShadowPass = hasShadowLight && input.skipShadowRender !== true;
        shadowDirtySlotMask = renderShadowPass ? ((1 << cascadeCount) - 1) >>> 0 : 0;
        shadowClearFullAtlas = true;
      }
    }
    return ok({
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      hasShadowLight,
      cascadeCount,
      atlas: plan.atlas,
      spotShadows: plan.spotShadows,
      pointShadows: plan.pointShadows,
      spotShadowSlots: plan.spotShadowSlots,
      cachedShadowTextureId,
      cachedStaticShadowTextureId,
      cachedPrimaryShadowTextureId,
      cachedPrimaryShadowDummyTextureId,
      primaryShadowTileDim,
      renderShadowPass,
      shadowDirtySlotMask,
      shadowStaticDirtySlotMask,
      shadowUseStaticLayer,
      shadowClearFullAtlas,
      shadowClearFullStaticAtlas,
    });
  }

  private getOrRegisterFallbackBiasedShader(draw: KernelUniformFallbackDraw): ShaderProgramId {
    const skinned = draw.skinned === true;
    const depthWrite = draw.depthWrite ?? !draw.transparent;
    const depthCompare =
      draw.depthTest === false ? 'always' : (draw.depthCompare ?? 'greater-equal');
    const depthBias = draw.depthBias ?? 0;
    const depthBiasSlopeScale = draw.depthBiasSlopeScale ?? 0;
    const depthBiasClamp = draw.depthBiasClamp ?? 0;
    const key = `fallback-bias:${skinned ? 1 : 0}:${this.host.hdrFormat}:${depthWrite ? 1 : 0}:${depthCompare}:${depthBias}:${depthBiasSlopeScale}:${depthBiasClamp}`;
    const existing = this.formatMatchedShaders.get(key);
    if (existing !== undefined) return existing;
    const res = this.host.assets.registerShaderProgram({
      code: skinned ? WGSL_KERNEL_UNIFORM_PBR_SKINNED : WGSL_KERNEL_UNIFORM_PBR,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_opaque',
      layoutFamilyId: 0,
      bindGroupLayouts: buildUniformPbrBindGroupLayouts(skinned ? 'skinned' : 'standard'),
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorFormats: [this.host.hdrFormat],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: depthWrite,
        depthCompare,
        depthBias,
        depthBiasSlopeScale,
        depthBiasClamp,
      },
      label: `standard.${key}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.formatMatchedShaders.set(key, res.value);
    return res.value;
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

  resolveFrameShaders(
    directTargetOutput: boolean,
    directMergedPass: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
    useAeTex: boolean,
  ): KernelStandardPipelineFrame['shaders'] {
    let shaders: KernelStandardPipelineFrame['shaders'] = this.host.resources.shaders;
    if (directTargetOutput) {
      const fmt = activeSceneFormats[0] ?? this.host.outputFormat;
      const directOverrides: Partial<KernelStandardPipelineFrame['shaders']> = {
        ...(directMergedPass
          ? {
              envBackground: this.getOrRegisterFormatShader('envBgDepth', [fmt]),
              envBackgroundCube: this.getOrRegisterFormatShader('envBgCubeDepth', [fmt]),
              skybox: this.getOrRegisterFormatShader('skyboxDepth', [fmt]),
            }
          : fmt !== this.host.hdrFormat
            ? {
                envBackground: this.getOrRegisterFormatShader('envBg', [fmt]),
                envBackgroundCube: this.getOrRegisterFormatShader('envBgCube', [fmt]),
                skybox: this.getOrRegisterFormatShader('skybox', [fmt]),
              }
            : {}),
        ...(fmt !== this.host.outputFormat
          ? {
              presentBlitOutput: this.getOrRegisterFormatShader('presentBlit', [fmt]),
            }
          : {}),
      };
      if (Object.keys(directOverrides).length > 0) {
        shaders = overlayFrameShaders(shaders, directOverrides);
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
    if (hasColorLut || useAeTex) {
      const tonemapFormat: GPUTextureFormat = forceWitnessRgba8
        ? 'rgba8unorm'
        : this.host.outputFormat;
      const outKind = useAeTex ? (hasColorLut ? 'tonemapLutAeTex' : 'tonemapAeTex') : 'tonemapLut';
      const linKind = useAeTex
        ? hasColorLut
          ? 'tonemapLinearLutAeTex'
          : 'tonemapLinearAeTex'
        : 'tonemapLinearLut';
      const tonemapLdr = this.getOrRegisterFormatShader(outKind, ['rgba8unorm']);
      shaders = overlayFrameShaders(shaders, {
        tonemapLdr,
        tonemapLinearLdr: this.getOrRegisterFormatShader(linKind, [this.host.hdrFormat]),
        tonemapOutput:
          tonemapFormat === 'rgba8unorm'
            ? tonemapLdr
            : this.getOrRegisterFormatShader(outKind, [tonemapFormat]),
      });
    }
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
      req?.enabled !== true ||
      !this.host.supportsScene4Bgl ||
      directTargetOutput ||
      input.deferredPath === true ||
      sampleCount > 1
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
      (f) => f.enabled !== false && (f.name.includes('gtao') || f.name.includes('ssr')),
    );
    if (hasEnabledForwardGbufferFeature || this.hasUncoveredForwardScreenShadowMaterial()) {
      this.lastForwardScreenShadowFallbackReason = 'coverage';
      return undefined;
    }
    let neutral = false;
    let format: 'r8unorm' | 'rgba8unorm' = 'r8unorm';
    if (!directional && plan.lights.length === 0) {
      if (viewFade && plan.hadShadowedLocal) {
        neutral = true;
        format = 'rgba8unorm';
      } else {
        this.lastForwardScreenShadowFallbackReason = 'no-shadow-lights';
        return undefined;
      }
    } else {
      format = plan.lights.length > 0 || ambientOcclusion ? 'rgba8unorm' : 'r8unorm';
    }
    const spotMode: false | 'uniform' | 'compact' = !plan.spot
      ? false
      : pointShadowsPublished
        ? 'uniform'
        : 'compact';
    const cfg: ForwardScreenShadowConfig = {
      enabled: true,
      format,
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
      neutral,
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
      input.directOutput === true && input.deferredPath !== true ? [] : this.host.features;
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
    // negative Display P3 components, so preserve `this.host.hdrFormat` (`rgba16float`) whenever
    // tonemap propagates scene alpha or targets wide-gamut Display P3 output.
    const packedHdrIncompatible =
      input.sceneHdrFormat === 'rg11b10ufloat' && !supportsPackedSceneHdrFormat(input.camera);
    const effectiveHdrFormat: GPUTextureFormat =
      !directCfg.directTargetOutput &&
      input.sceneHdrFormat !== undefined &&
      !packedHdrIncompatible &&
      !hasFeatureColorFormatPin &&
      input.needOpaqueColorSnapshot !== true
        ? input.sceneHdrFormat
        : this.host.hdrFormat;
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
    const willDirectMerge =
      directCfg.directTargetOutput &&
      input.directOutput === true &&
      directCfg.outputColorFormats.length <= 1 &&
      input.outputDepthTextureId === undefined &&
      input.camera.hasTransmission !== true &&
      !(this.host.debugLineVertexCount > 0 && this.host.debugLineBuffer !== undefined);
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
    const temporalActive =
      !directCfg.directTargetOutput &&
      this.host.features.some((entry) => entry.name.includes('taa') || entry.name.includes('tsr'));
    const contactLight = directCfg.directTargetOutput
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
    );
    this.packPostUniforms(
      input,
      width,
      height,
      directEnc.modePlusOne,
      directEnc.encodeSrgb,
      directEnc.exposure,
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
    this.host.syncVisibleSurfaceFrame(
      input.visibleSurface,
      input.deferredPath === true && !directCfg.directTargetOutput && this.host.supportsScene4Bgl,
      input.geometryLane,
      width,
      height,
    );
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

    const needHzb = topology.deferredAo === true || topology.deferredSsr === true;
    const needAo = topology.deferredAo === true || topology.aoEnabled === true;
    const needSsr = topology.deferredSsr === true;
    if (needHzb && this.depthPyramidShaders === undefined) {
      const hzbRes = createKernelDepthPyramidShaders(this.host.assets, this.host.supportsScene4Bgl);
      if (!hzbRes.ok) return hzbRes;
      this.depthPyramidShaders = hzbRes.value;
    }
    if (needAo && this.hdrpAoShaders === undefined) {
      const aoRes = createKernelHdrpAoShaders(
        this.host.assets,
        this.host.hdrFormat,
        this.host.supportsScene4Bgl,
      );
      if (!aoRes.ok) return aoRes;
      this.hdrpAoShaders = aoRes.value;
    }
    if (needSsr && this.deferredSsrShaders === undefined) {
      const ssrRes = createKernelDeferredSsrShaders(
        this.host.assets,
        this.host.hdrFormat,
        this.host.supportsScene4Bgl,
      );
      if (!ssrRes.ok) return ssrRes;
      this.deferredSsrShaders = ssrRes.value;
    }
    const graphRes = this.host.graphCache.getOrCompileLazy(
      'forgeax::kernel-standard',
      () =>
        createKernelStandardPipeline(topology, {
          historyPool: this.host.historyPool,
          depthPyramidShaders: this.depthPyramidShaders,
          deferredSsrShaders: this.deferredSsrShaders,
          hdrpAoShaders: this.hdrpAoShaders,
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

    if (input.directOutput === true && input.deferredPath !== true) {
      this.activeLensPost = EMPTY_LENS_POST_HANDLES;
      this.activeMotionBlur = EMPTY_MOTION_BLUR_HANDLES;
    } else {
      this.activeLensPost = this.lensPost.prepareFrame(
        input.camera,
        effectiveOutputFormat,
        topology.lensFlareConsumerKind ?? 'grade',
        topology.lensFlarePortable === true,
        topology.hasLdrReadback === true,
        useAeTex,
      );
      this.activeMotionBlur = this.motionBlur.prepareFrame(
        input.camera,
        width,
        height,
        topology.sampleCount === 4 && this.host.supportsScene4Bgl,
      );
    }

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
      input.forwardInlineSsr?.enabled === true;
    this.forwardSsaoActiveThisFrame =
      !directTargetOutput &&
      input.deferredPath !== true &&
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

  private buildFrameTopologyKey(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: {
      readonly hasShadowLight: boolean;
      readonly shadowUseStaticLayer: boolean;
      readonly atlas: { readonly width: number; readonly height: number };
      readonly primaryShadowTileDim: number;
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
    const built = buildStandardTopologyKey(
      input,
      {
        hdrFormat: hdrFormatOverride ?? this.host.hdrFormat,
        outputFormat: effectiveOutputFormat,
        headless: effectiveHeadless,
        supportsScene4Bgl: this.host.supportsScene4Bgl,
        supportsHzbOcclusion: this.host.supportsHzbOcclusion(),
        hasShadowLight: sh.hasShadowLight,
        hasStaticShadowLayer: sh.shadowUseStaticLayer,
        shadowAtlasDim: sh.atlas.width,
        shadowAtlasHeight: sh.atlas.height,
        primaryShadowTileDim: sh.primaryShadowTileDim,
        bloomFormat: this.host.bloomFormat,
        hasTransparent: effectiveHasTransparent,
        hasDebugLines:
          this.host.debugLineVertexCount > 0 && this.host.debugLineBuffer !== undefined,
        hasUiOverlay:
          !(directCfg.directTargetOutput && directCfg.hasExternalOutputTarget) &&
          this.host.uiOverlayActive &&
          this.host.uiDynamicTexId !== undefined,
        directTargetOutput: directCfg.directTargetOutput,
        outputColorFormats: directCfg.outputColorFormats,
        hasExternalOutputTarget: directCfg.hasExternalOutputTarget,
        hasExternalDepthTarget: input.outputDepthTextureId !== undefined,
        hasBackgroundTexture:
          input.backgroundTextureId !== undefined || input.backgroundCubeTextureId !== undefined,
        hasStencil: input.stencilRef !== undefined,
        supportsDepth32FloatStencil8: resolveSupportsDepth32FloatStencil8(this.host.kernel),
        hasTransmission: input.camera.hasTransmission === true,
        hasContactShadow,
        hasForwardOnlyDeferred: this.hasAnyForwardOnlyDeferredMaterial(),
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
    const offsets = this.fallbackSkinOffsets;
    offsets.length = draws.length;
    const dedup = this.fallbackSkinDedup;
    dedup.clear();
    let totalBones = 0;
    let hasSkinned = false;
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i] as KernelUniformFallbackDraw;
      if (draw.skinned !== true) {
        offsets[i] = 0;
        continue;
      }
      hasSkinned = true;
      const joints = draw.skinJoints;
      if (joints === undefined || joints.length < 16) {
        offsets[i] = 0;
        continue;
      }
      const existing = dedup.get(joints);
      if (existing !== undefined) {
        offsets[i] = existing;
        continue;
      }
      const boneCount = (joints.length / 16) | 0;
      const slot = totalBones + 1;
      dedup.set(joints, slot);
      offsets[i] = slot;
      const neededFloats = (totalBones + boneCount) * 16;
      if (this.fallbackSkinF32.length < neededFloats) {
        let nextBones = Math.max(1024, (this.fallbackSkinF32.length / 16) | 0);
        while (nextBones < totalBones + boneCount) nextBones *= 2;
        const nextBuf = new Float32Array(nextBones * 16);
        nextBuf.set(this.fallbackSkinF32.subarray(0, totalBones * 16), 0);
        this.fallbackSkinF32 = nextBuf;
      }
      this.fallbackSkinF32.set(joints.subarray(0, boneCount * 16), totalBones * 16);
      totalBones += boneCount;
    }
    if (!hasSkinned) return;
    // 256 texels wide = 64 mat4x4 bones per row (4 RGBA32F texels per bone).
    const rows = Math.max(16, Math.ceil(Math.max(1, totalBones) / 64 / 16) * 16);
    const totalTexFloats = rows * 64 * 16;
    if (this.fallbackSkinF32.length < totalTexFloats) {
      const nextBuf = new Float32Array(totalTexFloats);
      nextBuf.set(this.fallbackSkinF32.subarray(0, totalBones * 16), 0);
      this.fallbackSkinF32 = nextBuf;
    }
    if (this.fallbackSkinTexId === undefined) {
      const created = this.host.assets.createDynamicTexture({
        width: 256,
        height: rows,
        format: TEXTURE_FORMAT_RGBA32_FLOAT as TextureFormatCode,
        label: 'standard.fallback-skin-palette',
      });
      if (!created.ok) return;
      this.fallbackSkinTexId = created.value;
      this.fallbackSkinTexRows = rows;
    }
    if (totalBones > 0 || rows !== this.fallbackSkinTexRows) {
      this.fallbackSkinTexRows = rows;
      const rev = ++this.fallbackSkinRevision;
      const bytes = new Uint8Array(
        this.fallbackSkinF32.buffer,
        this.fallbackSkinF32.byteOffset,
        totalTexFloats * 4,
      );
      this.host.assets.uploadDynamicTexture(this.fallbackSkinTexId, rev, 256, rows, bytes);
    }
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
    let unjitteredViewUniformOffset: number | undefined;
    let unjitteredViewUniformLength: number | undefined;
    if (
      input.camera.unjitteredViewProj !== undefined &&
      this.host.features.some((f) => f.enabled !== false && f.needsOutputDepth === true)
    ) {
      const savedVp = this.viewUniform.f32.slice(0, 16);
      this.viewUniform.f32.set(input.camera.unjitteredViewProj.subarray(0, 16), 0);
      const uSlice = rec.writeUniform(this.viewUniform.bytes);
      this.viewUniform.f32.set(savedVp, 0);
      unjitteredViewUniformOffset = uSlice.offset;
      unjitteredViewUniformLength = uSlice.length;
    }
    const directEnc = this.resolveDirectOutputEncoding(
      input,
      prepared.topology.outputColorFormats?.[0] ?? prepared.topology.outputFormat,
    );
    const fallbackLighting = buildFallbackLightingPayload(input);
    if (!this.host.supportsScene4Bgl) {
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
      });
      this.uploadFallbackSkinPalette(fallbackDraws);
    }
    if (this.forwardSsrWasEnabled && input.camera.viewProj.length >= 16) {
      this.forwardSsrPrevViewProj.set(input.camera.viewProj.subarray(0, 16));
    }
    let deferredSceneDataTextureId: TextureId | undefined;
    if (
      prepared.topology.hasDeferredSceneData === true ||
      prepared.topology.deferredSsr === true ||
      prepared.topology.deferredVisibleSurface === true
    ) {
      const sdExt = resolveRenderScaledExtent(width, height, prepared.topology.renderScale);
      const sdSlot = this.host.historyPool.acquire('deferred.scene-data.temporal', {
        width: sdExt.width,
        height: sdExt.height,
        format: gpuTextureFormatToCode(prepared.topology.hdrFormat),
        exactLabel: 'standard-scene-temporal',
      });
      if (sdSlot.ok) deferredSceneDataTextureId = sdSlot.value.write;
    }
    let cachedSceneDepthTextureId: TextureId | undefined;
    if (prepared.topology.hasLabeledSceneDepth === true) {
      const depthExt = resolveRenderScaledExtent(width, height, prepared.topology.renderScale);
      const depthFormatCode: TextureFormatCode =
        prepared.topology.supportsDepth32FloatStencil8 === true
          ? TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8
          : prepared.topology.hasStencil === true ||
              prepared.topology.directOutputMergedPass === true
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
    let deferredVisibleSurfaceTextureId: TextureId | undefined;
    if (prepared.topology.deferredVisibleSurface === true) {
      const vsExt = resolveRenderScaledExtent(width, height, prepared.topology.renderScale);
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
    let barrelDistortionTextureId: TextureId | undefined;
    if (prepared.topology.hasBarrelDistortion === true) {
      const bd = this.labeledBarrelDistortion.ensure(
        this.host.assets,
        width,
        height,
        'standard-barrel-distortion',
        gpuTextureFormatToCode(prepared.topology.hdrFormat),
        0x01 | 0x04 | 0x10,
      );
      if (bd.ok) barrelDistortionTextureId = bd.value;
    } else {
      this.labeledBarrelDistortion.destroy(this.host.assets);
    }
    const temporalActive =
      !prepared.directCfg.directTargetOutput &&
      this.host.features.some((entry) => entry.name.includes('taa') || entry.name.includes('tsr'));
    this.host.directRowIndirect.beginView();
    return {
      width,
      height,
      camera: input.camera,
      skybox: input.skybox,
      fog: input.fog,
      clearColor:
        directEnc.modePlusOne > 0
          ? encodeDirectOutputClearColor(
              input.camera.clearColor ?? this.host.defaultClearColor,
              directEnc.exposure,
              directEnc.modePlusOne - 1,
              directEnc.encodeSrgb,
            )
          : (input.camera.clearColor ?? this.host.defaultClearColor),
      clearColorOp: input.camera.clearColorOp ?? 'clear',
      clearDepthOp: input.camera.clearDepthOp ?? 'clear',
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      ...(unjitteredViewUniformOffset === undefined
        ? {}
        : {
            unjitteredViewUniformOffset,
            unjitteredViewUniformLength,
          }),
      mainCullId,
      shadowCullIds,
      cascadeCount: prepared.sh.cascadeCount,
      shadowMapSize: this.host.shadowMapSize,
      shadowAtlasCols: prepared.sh.atlas.cols,
      shadowAtlasRows: prepared.sh.atlas.rows,
      shadowTileDim: prepared.sh.atlas.tileDim,
      dirCascadeCount: prepared.sh.dirCascadeCount,
      pointShadows: prepared.sh.pointShadows,
      spotShadowSlots: prepared.sh.spotShadowSlots,
      hasShadowLight: prepared.sh.hasShadowLight,
      renderShadowPass: prepared.sh.renderShadowPass,
      shadowDirtySlotMask: prepared.sh.shadowDirtySlotMask,
      shadowStaticDirtySlotMask: prepared.sh.shadowStaticDirtySlotMask,
      shadowUseStaticLayer: prepared.sh.shadowUseStaticLayer,
      shadowClearFullAtlas: prepared.sh.shadowClearFullAtlas,
      shadowClearFullStaticAtlas: prepared.sh.shadowClearFullStaticAtlas,
      cachedShadowTextureId: prepared.sh.cachedShadowTextureId,
      cachedStaticShadowTextureId: prepared.sh.cachedStaticShadowTextureId,
      cachedPrimaryShadowTextureId: prepared.sh.cachedPrimaryShadowTextureId,
      cachedPrimaryShadowDummyTextureId: prepared.sh.cachedPrimaryShadowDummyTextureId,
      cachedOpaqueDepthTextureId: prepared.topology.hasOpaqueDepthSnapshot
        ? this.host.opaqueDepthSnapshot.textureId
        : undefined,
      cachedOpaqueColorTextureId: prepared.topology.hasOpaqueColorSnapshot
        ? this.host.opaqueColorSnapshot.textureId
        : undefined,
      ...(cachedSceneDepthTextureId === undefined ? {} : { cachedSceneDepthTextureId }),
      ...(deferredSceneDataTextureId === undefined ? {} : { deferredSceneDataTextureId }),
      ...(deferredVisibleSurfaceTextureId === undefined ? {} : { deferredVisibleSurfaceTextureId }),
      ...(barrelDistortionTextureId === undefined ? {} : { barrelDistortionTextureId }),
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
      hasTexturedMaterial: this.hasAnyTexturedMaterial(),
      deferredAoConfig: input.deferredAo,
      forwardAoConfig: input.camera.ao,
      deferredSsrConfig: input.deferredSsr,
      compositeOnly: input.compositeOnly === true,
      geometryLane: input.geometryLane,
      encodeDirectRowIndirectDraws:
        this.host.supportsScene4Bgl && typeof this.host.assets.getSceneRowToObjectId === 'function'
          ? this.host.encodeDirectRowIndirectDraws
          : undefined,
      occlusionCandidates: input.occlusionCandidates === true,
      occlusionIndirect: input.occlusionCandidates === true ? input.occlusionIndirect : undefined,
      stencilRef: input.stencilRef,
      sampleCount: prepared.topology.sampleCount ?? 1,
      hasTransparent: prepared.effectiveHasTransparent,
      skinnedObjectCount,
      supportsScene4Bgl: this.host.supportsScene4Bgl,
      forwardSunShadowActive:
        this.host.supportsScene4Bgl &&
        !prepared.directCfg.directTargetOutput &&
        input.deferredPath !== true &&
        prepared.overrideShaderId === 0 &&
        (prepared.topology.sampleCount ?? 1) === 1 &&
        skinnedObjectCount === 0 &&
        input.camera.clippingPlane === undefined &&
        input.camera.clippingPlane1 === undefined &&
        (input.lights ?? []).some(
          (light) => light.kind === 'directional' && light.castShadow === true,
        ) &&
        !this.hasAnyCustomOpaqueMaterial(),
      postSampler: this.host.resources.postSampler,
      defaultMaterialSampler: this.host.resources.defaultMaterialSampler,
      defaultShadowSampler: this.host.resources.defaultShadowSampler,
      overrideShaderId: prepared.overrideShaderId,
      customOpaqueDraws: prepared.customOpaqueDraws,
      customTransparentDraws: prepared.customTransparentDraws,
      customShadowDraws: input.customShadowDraws ?? [],
      customShadowQueues: this.host.customShadowQueueList,
      forwardScreenShadow: prepared.forwardScreenShadow,
      forwardShadowProjUboBytes: this.forwardShadowProjUboBytes,
      forwardShadowSpotVps: this.forwardShadowSpotVols,
      forwardShadowCameraReflected: isCameraReflected(input.camera),
      getForwardShadowPunctualShader: this.getOrRegisterForwardShadowPunctualShader,
      customDeferredGbufferQueues: this.host.customDeferredGbufferQueueList,
      customGBufferQueues: this.host.customGBufferQueueList,
      shaders: prepared.shaders,
      defaultWhiteTexture: this.host.resources.defaultWhiteTexture,
      defaultFlatNormalTexture: this.host.resources.defaultFlatNormalTexture,
      defaultShadowTexture: this.host.resources.defaultShadowTexture,
      defaultEnvCubeTexture: this.host.resources.defaultEnvCubeTexture,
      hasContactShadow: prepared.hasContactShadow,
      hasShadowClipping:
        (input.camera.clipShadows !== false &&
          (input.camera.clippingPlane !== undefined ||
            input.camera.clippingPlane1 !== undefined)) ||
        this.host.clipShadowMaterials.size > 0,
      hasMaterialClipping: this.host.clipMaterials.size > 0,
      hasAlphaHash: this.host.alphaHashMaterials.size > 0,
      contactShadowUboBytes: this.contactShadowUboBytes,
      colorLutTextureId: input.camera.colorLutTextureId ?? (0 as TextureId),
      fallbackSceneUboBytes: this.fallbackSceneUboBytes,
      fallbackSkinTexId: this.fallbackSkinTexId,
      fallbackSkinOffsets: this.fallbackSkinOffsets,
      fallbackClusterTexId: this.fallbackClusterTexId,
      ssrHistoryReadId: this.forwardSsrLastReadId,
      ssrHistoryWriteId: this.forwardSsrLastWriteId,
      uiOverlayTexId: this.host.uiDynamicTexId,
      uiOverlayActive:
        !(prepared.directCfg.directTargetOutput && prepared.directCfg.hasExternalOutputTarget) &&
        this.host.uiOverlayActive,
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
      ...fallbackLighting,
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
    };
  }

  private hasAnyForwardOnlyDeferredMaterial(): boolean {
    for (const mat of this.host.materials.values()) {
      if (!mat.transparent && needsForwardInDeferred(mat.input)) {
        return true;
      }
    }
    return false;
  }

  private hasAnyDeferredGbufferMaterial(): boolean {
    for (const mat of this.host.materials.values()) {
      if (!mat.transparent && !needsForwardInDeferred(mat.input)) {
        return true;
      }
    }
    return false;
  }

  private hasUncoveredForwardScreenShadowMaterial(): boolean {
    for (const mat of this.host.materials.values()) {
      if (mat.transparent) continue;
      const inp = mat.input;
      if (inp.customShaderKey !== undefined && inp.customScreenShadowShaderKey === undefined) {
        return true;
      }
      if (
        (inp.clearcoat ?? 0) > 0 ||
        (inp.sheen ?? 0) > 0 ||
        (inp.anisotropy ?? 0) > 0 ||
        (inp.transmission ?? 0) > 0
      ) {
        return true;
      }
    }
    return false;
  }

  private hasAnyCustomOpaqueMaterial(): boolean {
    for (const mat of this.host.materials.values()) {
      if (!mat.transparent && mat.input.customShaderKey !== undefined) {
        return true;
      }
    }
    return false;
  }

  private hasAnyTexturedMaterial(): boolean {
    for (const mat of this.host.materials.values()) {
      if (
        mat.baseColorTexId !== undefined ||
        mat.normalTexId !== undefined ||
        mat.metallicRoughnessTexId !== undefined ||
        mat.emissiveTexId !== undefined ||
        mat.occlusionTexId !== undefined
      ) {
        return true;
      }
    }
    return false;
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

  private recordPlanarCaptureBackground(
    rec: FrameRecorder,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    cap: KernelStandardPlanarCaptureInput,
    capW: number,
    capH: number,
  ): 'clear' | 'load' {
    if (input.backgroundCubeTextureId !== undefined) {
      kernelMat4Invert(cap.camera.viewProj, this.invViewProjScratch);
      packBackgroundCubeUniform(this.planarBackgroundCubeUboF32, this.invViewProjScratch, input);
      const bgShader =
        cap.outputFormat === this.host.hdrFormat
          ? this.host.resources.shaders.envBackgroundCube
          : this.getOrRegisterFormatShader('envBgCube', [cap.outputFormat]);
      const bgU = rec.writeUniform(this.planarBackgroundCubeUboBytes);
      const bgSet = rec
        .beginBindingSet()
        .bindTextureView(0, input.backgroundCubeTextureId, { dimension: 'cube' })
        .bindSampler(1, this.host.resources.postSampler)
        .bindUniformSlice(2, bgU.offset, bgU.length)
        .finish();
      rec.beginRenderPass({
        colorAttachments: [
          {
            texture: cap.outputTextureId,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
      });
      rec.setViewport(0, 0, capW, capH, 0, 1);
      rec.setScissor(0, 0, capW, capH);
      rec.drawFullscreen(bgShader, bgSet);
      rec.endRenderPass();
      return 'load';
    }
    if (input.backgroundTextureId !== undefined) {
      const bgShader =
        cap.outputFormat === this.host.hdrFormat
          ? this.host.resources.shaders.envBackground
          : this.getOrRegisterFormatShader('envBg', [cap.outputFormat]);
      const bgU = rec.writeUniform(this.backgroundUboBytes);
      const bgSet = rec
        .beginBindingSet()
        .bindTexture(0, input.backgroundTextureId)
        .bindSampler(1, this.host.resources.postSampler)
        .bindUniformSlice(2, bgU.offset, bgU.length)
        .finish();
      rec.beginRenderPass({
        colorAttachments: [
          {
            texture: cap.outputTextureId,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
      });
      rec.setViewport(0, 0, capW, capH, 0, 1);
      rec.setScissor(0, 0, capW, capH);
      rec.drawFullscreen(bgShader, bgSet);
      rec.endRenderPass();
      return 'load';
    }
    if (input.skybox !== undefined) {
      kernelMat4Invert(cap.camera.viewProj, this.invViewProjScratch);
      this.planarSkyboxUboF32.set(this.invViewProjScratch, 0);
      this.planarSkyboxUboF32[16] = input.skybox.zenithColor[0];
      this.planarSkyboxUboF32[17] = input.skybox.zenithColor[1];
      this.planarSkyboxUboF32[18] = input.skybox.zenithColor[2];
      this.planarSkyboxUboF32[19] = input.skybox.intensity ?? 1.0;
      this.planarSkyboxUboF32[20] = input.skybox.horizonColor[0];
      this.planarSkyboxUboF32[21] = input.skybox.horizonColor[1];
      this.planarSkyboxUboF32[22] = input.skybox.horizonColor[2];
      this.planarSkyboxUboF32[23] = 0;
      const g = input.skybox.groundColor ?? input.skybox.horizonColor;
      this.planarSkyboxUboF32[24] = g[0];
      this.planarSkyboxUboF32[25] = g[1];
      this.planarSkyboxUboF32[26] = g[2];
      this.planarSkyboxUboF32[27] = 0;
      const skyShader =
        cap.outputFormat === this.host.hdrFormat
          ? this.host.resources.shaders.skybox
          : this.getOrRegisterFormatShader('skybox', [cap.outputFormat]);
      const skySlice = rec.writeUniform(this.planarSkyboxUboBytes);
      const skySet = rec
        .beginBindingSet()
        .bindUniformSlice(0, skySlice.offset, skySlice.length)
        .finish();
      rec.beginRenderPass({
        colorAttachments: [
          {
            texture: cap.outputTextureId,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
      });
      rec.setViewport(0, 0, capW, capH, 0, 1);
      rec.setScissor(0, 0, capW, capH);
      rec.drawFullscreen(skyShader, skySet);
      rec.endRenderPass();
      return 'load';
    }
    return cap.clearColorOp ?? cap.camera.clearColorOp ?? 'clear';
  }

  private buildPlanarExtraBindings(
    rec: FrameRecorder,
    capHasShadow: boolean,
    cachedShadowTextureId: TextureOrTempId | undefined,
    envCubeTextureId: TextureOrTempId | undefined,
  ): BindingSetId | 0 {
    if (!capHasShadow && envCubeTextureId === undefined) return 0;
    const b = rec.beginBindingSet();
    if (capHasShadow && cachedShadowTextureId !== undefined) {
      b.bindTexture(0, cachedShadowTextureId);
    }
    if (envCubeTextureId !== undefined) {
      b.bindTexture(1, envCubeTextureId);
    }
    return b.finish();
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
    const DRAW_FLAG_SORT_BY_QUEUE = 1 << 3;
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
    const extraBindings = this.buildPlanarExtraBindings(
      rec,
      capHasShadow,
      prepared.sh.cachedShadowTextureId,
      input.envCubeTextureId,
    );
    const capDepth = rec.acquireTempTexture(
      TEXTURE_FORMAT_DEPTH32_FLOAT,
      capW,
      capH,
      1,
      1,
      1,
      0x10,
    );
    const colorLoadOp = this.recordPlanarCaptureBackground(rec, input, cap, capW, capH);
    const clearColor = cap.clearColor ?? cap.camera.clearColor ?? this.host.defaultClearColor;
    const depthLoadOp = cap.clearDepthOp ?? cap.camera.clearDepthOp ?? 'clear';
    const overrideShaderId = this.resolveOverrideShaderId(input.overrideMode, [cap.outputFormat]);
    const overrideField = overrideShaderId !== 0 ? { overrideShader: overrideShaderId } : {};
    const layerMask = cap.camera.cullMask ?? 0xffff_ffff;
    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: cap.outputTextureId,
          loadOp: colorLoadOp,
          storeOp: 'store',
          clearColor,
        },
      ],
      depthAttachment: {
        texture: capDepth,
        loadOp: depthLoadOp,
        storeOp: 'discard',
        clearDepth: 0.0,
      },
    });
    rec.setViewport(0, 0, capW, capH, 0, 1);
    rec.setScissor(0, 0, capW, capH);
    rec.drawRenderers({
      cullId,
      passTag: PASS_TAG_FORWARD_OPAQUE,
      sortMode: SORT_FRONT_TO_BACK,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin: 0,
      queueMax: 2500,
      layerMask,
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      extraBindings,
      ...overrideField,
      passAttachmentId: 2,
    });
    if (cap.hasTransparent !== false && prepared.effectiveHasTransparent) {
      rec.drawRenderers({
        cullId,
        passTag: PASS_TAG_FORWARD_TRANSPARENT,
        sortMode: SORT_BACK_TO_FRONT,
        drawFlags:
          customBuckets > 0 ? DRAW_FLAG_SORT_BY_QUEUE | DRAW_FLAG_INSTANCING : DRAW_FLAG_INSTANCING,
        queueMin: customBuckets > 0 ? 3000 : 2501,
        queueMax: customBuckets > 0 ? 3000 + customBuckets - 1 : 5000,
        layerMask,
        viewUniformOffset: vSlice.offset,
        viewUniformLength: vSlice.length,
        extraBindings,
        ...overrideField,
        passAttachmentId: 2,
      });
    }
    rec.endRenderPass();
    if (cap.generateMipmaps === true) {
      rec.generateMips(cap.outputTextureId);
    }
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
    this.shadowAtlasDepth.reset();
    this.staticShadowAtlasDepth.reset();
    this.primaryShadowDepth.reset();
    this.primaryShadowDummy.reset();
    this.labeledSceneDepth.reset();
    this.labeledVisibleSurface.reset();
    this.labeledBarrelDistortion.reset();
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
  }

  releaseTransientResources(): void {
    this.motionBlur.trim();
    this.shadowAtlasDepth.destroy(this.host.assets);
    this.staticShadowAtlasDepth.destroy(this.host.assets);
    this.shadowCache.invalidate();
    this.shadowAtlasRenderedOnce = false;
    this.primaryShadowDepth.destroy(this.host.assets);
    this.primaryShadowDummy.destroy(this.host.assets);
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
    this.depthPyramidShaders = undefined;
    this.deferredSsrShaders = undefined;
    this.lastGtaoHistoryFrames = 0;
    this.shadowAtlasDepth.destroy(assets);
    this.staticShadowAtlasDepth.destroy(assets);
    this.shadowCache.reset();
    this.shadowAtlasRenderedOnce = false;
    this.primaryShadowDepth.destroy(assets);
    this.primaryShadowDummy.destroy(assets);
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

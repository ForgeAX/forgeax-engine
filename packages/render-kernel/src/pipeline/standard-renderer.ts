// Device-agnostic Standard 3D PBR Scene Renderer built directly on RenderKernel + KernelRenderGraph.
// Runs identically on Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn,
// and Browser WebGL2 WASM closure (WasmWgpuRenderKernel) with hot-pluggable KernelRenderFeatures.

import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelHzbController,
  KernelReadbackResult,
  KernelSamplerDesc,
  RenderKernelExecutionTarget,
} from '../contract.js';
import {
  gpuTextureFormatToCode,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import { type OcclusionBoundsRowSource, PersistentObjectBoundsTable } from '../gpu-driven-batch.js';
import { KernelGraphCache } from '../graph/cache.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphRasterEncoder,
  KernelRenderFeature,
} from '../graph/types.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import { LAYOUT_FAMILY_SCENE_4BGL } from '../pso-key.js';
import {
  KernelScenePublication,
  SCENE_DELTA_HEADER_BYTES,
  type SceneDeltaWriter,
} from '../scene-delta.js';
import { KernelSceneObjects, sceneObjectFlags } from '../scene-objects.js';
import type { KernelClusterLightingStats } from './cluster-lighting.js';
import type { KernelVisibleSurfaceData } from './deferred-visible-surface.js';
import {
  type DirectRowIndirectDrawOptions,
  DirectRowIndirectDrawPool,
  type DirectRowIndirectMaterialMeta,
  type DirectRowIndirectObjectInfo,
} from './direct-row-indirect.js';
import type { ForwardScreenShadowConfig } from './forward-screen-shadow.js';
import { computeInterleavedBounds } from './math.js';
import { KernelSceneSource, type KernelSceneSourceHost } from './scene-source.js';
import {
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  KERNEL_WGSL_IBL_MULTISCATTER,
  KERNEL_WGSL_SPECULAR_AA,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_4BGL_PBR_SKINNED_NO_EXTRAS,
} from './shaders.js';
import { DEFAULT_STATIC_SHADOW_BUDGET_BYTES, type ShadowCacheInspection } from './shadow-cache.js';
import {
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  kernelWgslInlineSsrHelper,
} from './shared-shaders.js';
import {
  buildAsyncExternalReceipt,
  collectUniformFallbackDraws,
} from './standard-fallback-uniforms.js';
import {
  OIT_SKINNED_PREMUL_QUEUE,
  OIT_SKINNED_STRAIGHT_QUEUE,
  UNFOGGED_RIGID_CUSTOM_QUEUE,
  UNFOGGED_RIGID_MASKED_QUEUE,
  UNFOGGED_RIGID_OPAQUE_QUEUE,
  UNFOGGED_SKINNED_CUSTOM_QUEUE,
  UNFOGGED_SKINNED_MASKED_QUEUE,
  UNFOGGED_SKINNED_OPAQUE_QUEUE,
} from './standard-graph-passes.js';
import { KernelStandardRecoveryStore } from './standard-recovery.js';
import {
  buildKernelTextureDesc,
  floatArraysEqual,
  MATERIAL_UBO_FLOATS,
  PendingMaterialParamQueue,
  packMaterialParams,
  resolveTextureUploadConfig,
  runStandardFrameCulls,
} from './standard-renderer-helpers.js';
import {
  needsForwardInDeferred,
  StandardRendererPasses,
  type StandardRendererPassHost,
} from './standard-renderer-passes.js';
import {
  type CachedCustomShaderRecord,
  CachedDepthTextureSlot,
  type CachedMaterialRecord,
  type CachedMeshRecord,
  createStandardResources,
  customBindingsEqual,
  encodeInvertedChannelMask,
  isCameraClipCapsActive,
  isClipCapCandidate,
  lookupOptionalTexture,
  resolveFloat16Filterable,
  resolveNewMaterialSetup,
  resolveR16FloatRenderable,
  resolveRg16FloatRenderable,
  resolveRgba16FloatRenderable,
  resolveSupportsCompute,
  resolveSupportsCubeArrayDepth,
  resolveSupportsExtendedLighting,
  resolveSupportsForwardExtras,
  resolveSupportsRg11b10ufloatRenderable,
  resolveSupportsScene4Bgl,
  resolveSupportsStorageTexture,
  type StandardResourceCapabilities,
  type StandardResources,
  topologyToMeshCode,
  updateCachedMaterialRecord,
} from './standard-renderer-resources.js';
import { KernelTemporalObjectTracker } from './temporal-object-tracker.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCloudShadowSource,
  KernelStandardCompositeFrameInput,
  KernelStandardCustomShaderOptions,
  KernelStandardExternalSceneFrameInput,
  KernelStandardFrameInput,
  KernelStandardIncrementalFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardPipelineFrame,
  KernelStandardRendererOptions,
  KernelStandardRenderObjectInput,
  KernelStandardSceneStats,
  KernelStandardShadowAtlasState,
  KernelStandardSubmeshInput,
  KernelStandardTextureInput,
  KernelStandardWitnessFrameResult,
  KernelUniformFallbackDraw,
} from './types.js';

export const MAX_KERNEL_LIGHTS = 1024;
const GPU_USAGE_VERTEX = 0x20;
const GPU_USAGE_COPY_DST = 0x08;

const POINT_SHADOW_STUB_WGSL = `fn sample_point_shadow_pcf(
  _cube_layer: u32,
  _light_pos: vec3<f32>,
  _near_z: f32,
  _far_z: f32,
  _world_pos: vec3<f32>,
  _n: vec3<f32>,
  _depth_bias: f32,
  _normal_bias: f32,
  _pixel_xy: vec2<f32>,
) -> f32 {
  return 1.0;
}`;

function stripUnsupportedPointShadowCubeArrayWgsl(code: string): string {
  if (!code.includes('texture_depth_cube_array')) return code;
  return code
    .replace(
      /@group\(2\)\s*@binding\(23\)\s*var\s+t_shadow_point\s*:\s*texture_depth_cube_array\s*;/g,
      '',
    )
    .replace(
      /fn\s+sample_shadow_cube_vogel[\s\S]*?fn\s+sample_point_shadow_pcf[\s\S]*?\n\}/,
      POINT_SHADOW_STUB_WGSL,
    );
}

const INLINE_SSR_FULL_WGSL = kernelWgslInlineSsrHelper('s_env_cube');
const SSR_LINEAR_DEPTH_ONLY_WGSL = `fn kernel_ssr_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}`;

function stripUnsupportedForwardExtrasWgsl(code: string): string {
  if (
    !code.includes('t_ssr_history') &&
    !code.includes('u_reflection_probes') &&
    !code.includes('t_reflection_probes') &&
    !code.includes('t_hzb') &&
    !code.includes('t_ssao_mask')
  ) {
    return code;
  }
  let next = code;
  if (next.includes(KERNEL_REFLECTION_PROBE_ARRAY_WGSL)) {
    next = next.replace(
      KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
      KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
    );
  }
  if (next.includes(INLINE_SSR_FULL_WGSL)) {
    next = next.replace(INLINE_SSR_FULL_WGSL, SSR_LINEAR_DEPTH_ONLY_WGSL);
  }
  next = next
    .replace(/@group\(2\)\s*@binding\(17\)\s*var\s+t_hzb\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(18\)\s*var\s+t_ssr_history\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(19\)\s*var\s+t_ssao_mask\s*:[^;]+;\n?/g, '')
    .replace(
      /if\s*\(u_view\.ssr_proj_meta\.w\s*>\s*0\.5\s*&&\s*!is_transparent\)\s*\{[\s\S]*?ao\s*=\s*ao\s*\*\s*textureLoad\(t_ssao_mask,[^;]+;\s*\}/g,
      '',
    )
    .replace(
      /var\s+ssr_hit\s*=\s*vec4<f32>\(0\.0\);\s*if\s*\(u_view\.ssr_params\.x\s*>\s*0\.5[\s\S]*?ssr_hit\s*=\s*vec4<f32>\(raw_ssr\.rgb,\s*clamp\(raw_ssr\.a,\s*0\.0,\s*1\.0\)\s*\*\s*u_view\.ssr_params\.x\);\s*\}/g,
      'let ssr_hit = vec4<f32>(0.0);',
    );
  return next;
}

function supportsSplitUpload(supportsScene4Bgl: boolean, supportsSplitStreams?: boolean): boolean {
  return supportsScene4Bgl && supportsSplitStreams === true;
}

export class KernelStandardSceneRenderer {
  readonly kernel: RenderKernelExecutionTarget;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCompute: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  readonly supportsCubeArrayDepth: boolean;
  readonly float16Filterable: boolean;
  readonly r16floatRenderable: boolean;
  readonly rg16floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
  readonly supportsStorageTexture: boolean;
  readonly headless: boolean;
  /** Shared double-buffered temporal history pool for SRP features (GTAO, TAA, Volumetric Fog, SSR). */
  readonly historyPool: TemporalHistoryPool;
  private readonly assets: KernelAssetApi;
  private readonly shadowMapSize: number;
  private readonly staticShadowBudgetBytes: number;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly bloomFormat: GPUTextureFormat;
  private readonly outputFormat: GPUTextureFormat;
  private readonly uiOverlayStraight: boolean;
  private readonly specularAaWgsl: string | undefined;
  private readonly environmentMultiScatteringWgsl: string | undefined;
  private readonly forwardPositionOnlyDepth: boolean;
  private readonly defaultClearColor: readonly [number, number, number, number];
  private readonly defaultAmbientColor: readonly [number, number, number] | undefined;

  private resources: StandardResources;

  private readonly meshes = new Map<KernelResourceKey, CachedMeshRecord>();
  private readonly meshesById = new Map<MeshId, CachedMeshRecord>();
  private readonly materialMetaById = new Map<MaterialId, DirectRowIndirectMaterialMeta>();
  private readonly directRowIndirect: DirectRowIndirectDrawPool;
  private readonly textures = new Map<KernelResourceKey, TextureId>();
  private readonly externalImageTexMeta = new Map<
    KernelResourceKey,
    {
      readonly width: number;
      readonly height: number;
      readonly format: GPUTextureFormat;
      readonly mipLevelCount: number;
    }
  >();
  private readonly externalTextureKeys = new Set<KernelResourceKey>();
  private readonly samplers = new Map<KernelResourceKey, SamplerId>();
  private readonly materials = new Map<KernelResourceKey, CachedMaterialRecord>();
  private readonly alphaHashMaterials = new Set<KernelResourceKey>();
  private readonly alphaToCoverageMaterials = new Set<KernelResourceKey>();
  private readonly unfoggedOpaqueMaterials = new Set<KernelResourceKey>();
  private readonly clipMaterials = new Set<KernelResourceKey>();
  private readonly clipShadowMaterials = new Set<KernelResourceKey>();
  private readonly biasedPbrShaders = new Map<string, ShaderProgramId>();
  private readonly customShaders = new Map<KernelResourceKey, CachedCustomShaderRecord>();
  private readonly customShadowQueueByShader = new Map<number, number>();
  private customShadowQueueList: {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
    readonly depthPrepassShaderId?: ShaderProgramId | undefined;
    readonly screenShadowShaderId?: ShaderProgramId | undefined;
  }[] = [];
  private customDeferredGbufferQueueList: {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
  }[] = [];
  private readonly customGBufferQueueByKey = new Map<string, number>();
  private customGBufferQueueList: {
    readonly queue: number;
    readonly shaderId: ShaderProgramId;
    readonly skinned?: boolean | undefined;
  }[] = [];
  private readonly occlusionBoundsTable = new PersistentObjectBoundsTable();
  private occlusionFramePrepared = false;
  private occlusionLastWidth = 0;
  private occlusionLastHeight = 0;
  private readonly occlusionRowScratch: {
    world: Float32Array;
    worldOffset: number;
    boundsMin: readonly [number, number, number];
    boundsMax: readonly [number, number, number];
    frustumCulled: boolean;
    bypassOcclusion: boolean;
  } = {
    world: new Float32Array(16),
    worldOffset: 0,
    boundsMin: [0, 0, 0],
    boundsMax: [0, 0, 0],
    frustumCulled: true,
    bypassOcclusion: false,
  };
  private readonly pendingMaterialRebinds = new Set<KernelResourceKey>();
  private readonly pendingMaterialParamUpdates =
    new PendingMaterialParamQueue<CachedMaterialRecord>();
  private activeClipCaps = false;
  private discardFeaturesActive = false;
  private readonly skinPalettes = new Map<
    KernelResourceKey,
    { offset: number; jointCount: number; matrices: Float32Array }
  >();
  private nextSkinJointOffset = 0;
  private readonly freeSkinRanges: { offset: number; jointCount: number }[] = [];
  private readonly recovery: KernelStandardRecoveryStore;
  readonly retainsForRecovery: boolean;
  private readonly pendingMipGenTextures: TextureId[] = [];
  private nextRenderObjectId = 1;
  private readonly sceneSources = new Map<string, KernelSceneSource>();
  private readonly objects = new KernelSceneObjects(
    () => this.allocateRenderObjectId(),
    (id) => this.occlusionBoundsTable.removeObject(id),
  );
  private readonly features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];
  private readonly graphCache = new KernelGraphCache<KernelStandardPipelineFrame>();
  private trimHook: (() => void) | undefined;
  private unregisterKernelTrimListener: (() => void) | undefined;
  private releasingTransientResources = false;

  private readonly opaqueDepthSnapshot = new CachedDepthTextureSlot();
  private readonly opaqueColorSnapshot = new CachedDepthTextureSlot();
  private materialParamScratch = new Float32Array(MATERIAL_UBO_FLOATS + 64);
  private stagedPartitionDelta: SceneDeltaWriter | undefined;
  private stagedPartitionShadowChanged = false;
  private internalShadowCastersRevision = 0;
  private lastDirtyTransformCount = 0;
  private lastUpsertCount = 0;
  private lastRemoveCount = 0;
  private nextWitnessTicketId = 0x7fff_0001;

  private uiDynamicTexId: DynamicTextureId | undefined;
  private uiRevision = 0;
  private uiOverlayActive = false;
  private debugLineBuffer: BufferId | undefined;
  private debugLineCapacityBytes = 0;
  private debugLineVertexCount = 0;

  private framesSubmitted = 0;
  private readonly publication = new KernelScenePublication();
  private readonly temporalObjectTracker = new KernelTemporalObjectTracker();
  private disposed = false;

  private cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  /** The graph whose pass names the kernel currently labels GPU passes with. */
  private labelledGraph: unknown;
  private readonly passes: StandardRendererPasses;

  private constructor(
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    options: KernelStandardRendererOptions,
    resources: StandardResources,
    directRowIndirect: DirectRowIndirectDrawPool,
    hdrFormat: GPUTextureFormat,
    bloomFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
  ) {
    this.kernel = kernel;
    this.assets = assets;
    this.directRowIndirect = directRowIndirect;
    this.supportsScene4Bgl = resolveSupportsScene4Bgl(kernel);
    this.supportsCompute = resolveSupportsCompute(kernel);
    this.supportsForwardExtras = resolveSupportsForwardExtras(kernel);
    this.supportsExtendedLighting = resolveSupportsExtendedLighting(kernel);
    this.supportsCubeArrayDepth = resolveSupportsCubeArrayDepth(kernel);
    this.float16Filterable = resolveFloat16Filterable(kernel);
    this.r16floatRenderable = resolveR16FloatRenderable(kernel);
    this.rg16floatRenderable = resolveRg16FloatRenderable(kernel);
    this.rgba16floatRenderable = resolveRgba16FloatRenderable(kernel);
    this.supportsStorageTexture = resolveSupportsStorageTexture(kernel);
    this.shadowMapSize = Math.max(256, options.shadowMapSize ?? 1024);
    this.staticShadowBudgetBytes = Math.max(
      0,
      options.staticShadowBudgetBytes ?? DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
    );
    this.hdrFormat = hdrFormat;
    this.bloomFormat = bloomFormat;
    this.outputFormat = outputFormat;
    this.historyPool = new TemporalHistoryPool(assets);
    this.headless = options.headless === true;
    this.uiOverlayStraight = options.uiOverlayAlphaMode === 'straight';
    this.specularAaWgsl = options.specularAaWgsl;
    this.environmentMultiScatteringWgsl = options.environmentMultiScatteringWgsl;
    this.forwardPositionOnlyDepth = options.forwardPositionOnlyDepth !== false;
    this.defaultClearColor = options.defaultClearColor ?? [0.05, 0.06, 0.08, 1];
    this.defaultAmbientColor = options.defaultAmbientColor;
    this.recovery = new KernelStandardRecoveryStore(options.retainForRecovery === true);
    this.retainsForRecovery = this.recovery.enabled;

    this.resources = resources;
    const owner = this;
    const passHost: StandardRendererPassHost = {
      kernel: this.kernel,
      assets: this.assets,
      supportsScene4Bgl: this.supportsScene4Bgl,
      supportsCompute: this.supportsCompute,
      supportsForwardExtras: this.supportsForwardExtras,
      supportsExtendedLighting: this.supportsExtendedLighting,
      supportsCubeArrayDepth: this.supportsCubeArrayDepth,
      float16Filterable: this.float16Filterable,
      r16floatRenderable: this.r16floatRenderable,
      rg16floatRenderable: this.rg16floatRenderable,
      rgba16floatRenderable: this.rgba16floatRenderable,
      supportsStorageTexture: this.supportsStorageTexture,
      headless: this.headless,
      shadowMapSize: this.shadowMapSize,
      staticShadowBudgetBytes: this.staticShadowBudgetBytes,
      hdrFormat: this.hdrFormat,
      bloomFormat: this.bloomFormat,
      outputFormat: this.outputFormat,
      uiOverlayStraight: this.uiOverlayStraight,
      forwardPositionOnlyDepth: this.forwardPositionOnlyDepth,
      defaultClearColor: this.defaultClearColor,
      defaultAmbientColor: this.defaultAmbientColor,
      historyPool: this.historyPool,
      directRowIndirect: this.directRowIndirect,
      graphCache: this.graphCache,
      objects: this.objects,
      publication: this.publication,
      features: this.features,
      materials: this.materials,
      alphaHashMaterials: this.alphaHashMaterials,
      alphaToCoverageMaterials: this.alphaToCoverageMaterials,
      unfoggedOpaqueMaterials: this.unfoggedOpaqueMaterials,
      clipMaterials: this.clipMaterials,
      clipShadowMaterials: this.clipShadowMaterials,
      opaqueDepthSnapshot: this.opaqueDepthSnapshot,
      opaqueColorSnapshot: this.opaqueColorSnapshot,
      get resources() {
        return owner.resources;
      },
      get cloudShadowSource() {
        return owner.cloudShadowSource;
      },
      get internalShadowCastersRevision() {
        return owner.internalShadowCastersRevision;
      },
      get customShadowQueueList() {
        return owner.customShadowQueueList;
      },
      get customDeferredGbufferQueueList() {
        return owner.customDeferredGbufferQueueList;
      },
      get customGBufferQueueList() {
        return owner.customGBufferQueueList;
      },
      get uiDynamicTexId() {
        return owner.uiDynamicTexId;
      },
      get uiOverlayActive() {
        return owner.uiOverlayActive;
      },
      get debugLineBuffer() {
        return owner.debugLineBuffer;
      },
      get debugLineVertexCount() {
        return owner.debugLineVertexCount;
      },
      syncVisibleSurfaceFrame: (
        vs,
        deferredPath,
        geometryLane,
        width,
        height,
        camera,
        needsTemporalUpload,
      ) =>
        this.syncVisibleSurfaceFrame(
          vs,
          deferredPath,
          geometryLane,
          width,
          height,
          camera,
          needsTemporalUpload,
        ),
      supportsHzbOcclusion: () => this.supportsHzbOcclusion(),
      syncOcclusionCullingFrame: (input, active, width, height) =>
        this.syncOcclusionCullingFrame(input, active, width, height),
      encodeDirectRowIndirectDraws: this.encodeDirectRowIndirectDraws,
      resolveFrameShaders: (
        directTargetOutput,
        directMergedPass,
        activeSceneFormats,
        forceWitnessRgba8,
        hasColorLut,
        useAeTex,
      ) =>
        this.resolveFrameShaders(
          directTargetOutput,
          directMergedPass,
          activeSceneFormats,
          forceWitnessRgba8,
          hasColorLut,
          useAeTex,
        ),
    };
    this.passes = new StandardRendererPasses(passHost);
    this.unregisterKernelTrimListener = kernel.registerTrimListener?.(() => {
      this.releaseTransientResources();
    });
  }

  static create(
    kernel: RenderKernelExecutionTarget,
    options: KernelStandardRendererOptions = {},
  ): Result<KernelStandardSceneRenderer, KernelError> {
    const assets = kernel.assets as KernelAssetApi | undefined;
    if (assets === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.create',
        'RenderKernelExecutionTarget with assets API',
        'pass a NativeRenderKernel or WasmWgpuRenderKernel',
      );
    }
    const supports4Bgl = resolveSupportsScene4Bgl(kernel);
    const supportsForwardExtras = resolveSupportsForwardExtras(kernel);
    const supportsCompute = resolveSupportsCompute(kernel);
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (supports4Bgl ? 'rgba16float' : 'rgba8unorm');
    const bloomFormat: GPUTextureFormat =
      hdrFormat === 'rgba16float' && resolveSupportsRg11b10ufloatRenderable(kernel)
        ? 'rg11b10ufloat'
        : hdrFormat;
    const outputFormat: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';
    const uiStraight = options.uiOverlayAlphaMode === 'straight';
    const directRowIndirect = new DirectRowIndirectDrawPool(assets);
    const capabilities: StandardResourceCapabilities = {
      supportsCubeArrayDepth: resolveSupportsCubeArrayDepth(kernel),
      float16Filterable: resolveFloat16Filterable(kernel),
      r16floatRenderable: resolveR16FloatRenderable(kernel),
      rg16floatRenderable: resolveRg16FloatRenderable(kernel),
      rgba16floatRenderable: resolveRgba16FloatRenderable(kernel),
      supportsStorageTexture: resolveSupportsStorageTexture(kernel),
    };
    const res = createStandardResources(
      directRowIndirect.wrapAssets(assets),
      supports4Bgl,
      hdrFormat,
      outputFormat,
      uiStraight,
      options.specularAaWgsl,
      options.environmentMultiScatteringWgsl,
      bloomFormat,
      supportsForwardExtras,
      supportsCompute,
      capabilities,
    );
    if (!res.ok) return res;
    return ok(
      new KernelStandardSceneRenderer(
        kernel,
        assets,
        options,
        res.value,
        directRowIndirect,
        hdrFormat,
        bloomFormat,
        outputFormat,
      ),
    );
  }

  /** Binds the active inline planar reflection texture + 112-byte uniform buffer onto scene lighting. */
  setPlanarReflectionBinding(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void {
    this.passes.setPlanarReflectionBinding(reflectionTexId, uniformBufId);
    this.assets.setScenePlanarReflection?.(reflectionTexId, uniformBufId);
  }

  allocateRenderObjectId(): RenderObjectId {
    return this.nextRenderObjectId++ as RenderObjectId;
  }

  /** True when the backing kernel can execute SceneDelta + culls + frame encoding asynchronously. */
  get supportsPipelinedAsync(): boolean {
    return (
      this.supportsScene4Bgl &&
      typeof this.kernel.preparePipelinedRecorder === 'function' &&
      typeof this.kernel.submitPipelinedFrameAsync === 'function'
    );
  }

  /**
   * Commits any deferred partition `SceneDelta` synchronously to preserve strict FIFO ordering
   * before synchronous rendering, readback, clear, or a subsequent partitioned delta.
   */
  flushStagedSceneDelta(): Result<void, KernelError> {
    const staged = this.stagedPartitionDelta;
    if (staged === undefined) return ok(undefined);
    const shadowChanged = this.stagedPartitionShadowChanged;
    this.stagedPartitionDelta = undefined;
    this.stagedPartitionShadowChanged = false;
    if (!this.kernel.commitSceneDelta) return ok(undefined);
    this.pendingMaterialParamUpdates.flushToWriter(staged);
    const committed = this.kernel.commitSceneDelta(staged);
    if (!committed.ok) {
      this.publication.reject(staged);
      return committed;
    }
    this.publication.accept(staged);
    if (shadowChanged) {
      this.internalShadowCastersRevision++;
    }
    return ok(undefined);
  }

  /**
   * Creates an isolated `KernelSceneSource` partition sharing this renderer's Rust 4-BGL scene
   * store, `RenderObjectId` allocator, and monotonic `ScenePublication` revision sequence.
   */
  createSceneSource(namespace: string): Result<KernelSceneSource, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.createSceneSource',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const clean = namespace.trim();
    if (clean.length === 0) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelStandardSceneRenderer.createSceneSource',
        'non-empty scene source namespace',
        'namespace must not be empty',
      );
    }
    if (this.sceneSources.has(clean)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelStandardSceneRenderer.createSceneSource',
        'unique scene source namespace',
        `scene source '${clean}' already exists`,
      );
    }
    const source = new KernelSceneSource(clean, this.createSceneSourceHost());
    this.sceneSources.set(clean, source);
    return ok(source);
  }

  getSceneSource(namespace: string): KernelSceneSource | undefined {
    return this.sceneSources.get(namespace);
  }

  listSceneSources(): readonly string[] {
    return Array.from(this.sceneSources.keys());
  }

  allocateSkinRange(jointCount: number): number {
    const count = Math.max(1, jointCount | 0);
    for (let i = 0; i < this.freeSkinRanges.length; i++) {
      const range = this.freeSkinRanges[i];
      if (range !== undefined && range.jointCount >= count) {
        const offset = range.offset;
        if (range.jointCount === count) {
          this.freeSkinRanges.splice(i, 1);
        } else {
          range.offset += count;
          range.jointCount -= count;
        }
        return offset;
      }
    }
    const offset = this.nextSkinJointOffset;
    this.nextSkinJointOffset += count;
    return offset;
  }

  releaseSkinRange(offset: number, jointCount: number): void {
    const count = Math.max(1, jointCount | 0);
    if (offset < 0) return;
    if (offset + count === this.nextSkinJointOffset) {
      this.nextSkinJointOffset = offset;
      return;
    }
    this.freeSkinRanges.push({ offset, jointCount: count });
  }

  private createSceneSourceHost(): KernelSceneSourceHost {
    return {
      supportsScene4Bgl: this.supportsScene4Bgl,
      supportsForwardExtras: this.supportsForwardExtras,
      allocateRenderObjectId: () => this.allocateRenderObjectId(),
      allocateSkinRange: (jointCount) => this.allocateSkinRange(jointCount),
      releaseSkinRange: (offset, jointCount) => this.releaseSkinRange(offset, jointCount),
      getSceneRevision: () => this.publication.revision,
      bumpShadowCastersRevision: () => {
        this.internalShadowCastersRevision++;
      },
      commitPartitionedDelta: (write, opts) => this.commitPartitionedDelta(write, opts),
      resolveObjectBinding: (meshKey, materialKey, skinKey) => {
        const mesh = this.meshes.get(meshKey);
        const mat = this.materials.get(materialKey);
        if (mesh === undefined || mat === undefined) return undefined;
        const namedSkin = skinKey !== undefined ? this.skinPalettes.get(skinKey) : undefined;
        return {
          meshId: mesh.meshId,
          materialId: this.resolveMaterialIdForMesh(mat, mesh.skinned),
          skinned: mesh.skinned,
          transparent: mat.transparent,
          masked: mat.masked,
          queue:
            mesh.skinned && mat.input.customShadowShaderKey === undefined
              ? this.resolveSkinnedQueueForBase(mat.queue, mat.transparent)
              : mat.queue,
          hasCustomShadow: mat.input.customShadowShaderKey !== undefined,
          nonSurfaceTopology:
            mat.input.primitiveTopology !== undefined &&
            mat.input.primitiveTopology !== 'triangle-list',
          boundsMin: mesh.boundsMin,
          boundsMax: mesh.boundsMax,
          skinSlotFromKey: namedSkin === undefined ? 0 : namedSkin.offset + 1,
        };
      },
      collectFallbackDrawForObject: (obj, meshKey, materialKey, skinKey) =>
        collectUniformFallbackDraws(
          [{ ...obj, meshKey, materialKey, ...(skinKey === undefined ? {} : { skinKey }) }],
          this.meshes,
          this.materials,
          this.activeClipCaps,
          this.skinPalettes,
        ).fallbackDraws[0],
      ensureMesh: (input) => this.ensureMesh(input),
      setMeshExternalVertexBuffer: (key, bufferId) =>
        this.setMeshExternalVertexBuffer(key, bufferId),
      setMeshBounds: (key, boundsMin, boundsMax) => {
        this.setMeshBounds(key, boundsMin, boundsMax);
      },
      ensureTexture: (input) => this.ensureTexture(input),
      ensureExternalImageTexture: (input) => this.ensureExternalImageTexture(input),
      ensureSampler: (key, desc) => this.ensureSampler(key, desc),
      ensureMaterial: (input) => this.ensureMaterial(input),
      ensureMaterialWithParams: (input, params) => this.ensureMaterialWithParams(input, params),
      registerCustomShader: (key, code, opts) => this.registerCustomShader(key, code, opts),
      getCustomShaderCode: (key) => this.getCustomShaderCode(key),
      setSkinPalette: (skinKey, matrices, jointCount) =>
        this.setSkinPalette(skinKey, matrices, jointCount),
      removeMesh: (key) => this.removeMesh(key),
      updateMeshVertices: (key, vertices, bounds) => this.updateMeshVertices(key, vertices, bounds),
      removeMaterial: (key) => this.removeMaterial(key),
      removeTexture: (key) => this.removeTexture(key),
      removeSampler: (key) => {
        this.removeSampler(key);
      },
      unregisterSceneSource: (ns) => {
        this.sceneSources.delete(ns);
      },
    };
  }

  private commitPartitionedDelta(
    write: (writer: SceneDeltaWriter) => void,
    options?: {
      readonly elapsedSeconds?: number | undefined;
      readonly deltaSeconds?: number | undefined;
      readonly sortConfigBits?: number | undefined;
      readonly lights?: readonly KernelStandardLightInput[] | undefined;
      readonly shadowCastersChanged?: boolean | undefined;
      readonly deferCommit?: boolean | undefined;
    },
  ): Result<boolean, KernelError> {
    if (!this.supportsScene4Bgl) return ok(false);
    const kernel = this.kernel;
    if (!kernel.beginSceneDelta || !kernel.commitSceneDelta) return ok(false);
    const flushed = this.flushStagedSceneDelta();
    if (!flushed.ok) return flushed;
    const retry = this.publication.retry(kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.internalShadowCastersRevision++;
    }
    const sortConfigChanged = this.publication.hasSortConfigChange(options?.sortConfigBits);
    const writer = kernel.beginSceneDelta();
    this.publication.begin(
      writer,
      options?.elapsedSeconds,
      options?.deltaSeconds,
      options?.sortConfigBits,
    );
    write(writer);
    this.pendingMaterialParamUpdates.flushToWriter(writer);
    if (options?.lights !== undefined) {
      this.publication.lights(writer, options.lights);
    }
    if (writer.byteLength <= SCENE_DELTA_HEADER_BYTES && !sortConfigChanged) {
      return ok(false);
    }
    if (options?.deferCommit === true && this.supportsPipelinedAsync) {
      this.stagedPartitionDelta = writer;
      this.stagedPartitionShadowChanged = options.shadowCastersChanged === true;
      return ok(true);
    }
    const committed = kernel.commitSceneDelta(writer);
    if (!committed.ok) {
      this.publication.reject(writer);
      return committed;
    }
    this.publication.accept(writer);
    if (options?.shadowCastersChanged === true) {
      this.internalShadowCastersRevision++;
    }
    return ok(true);
  }

  setMotionBlurVelocityViewProvider(provider: (() => Uint8Array | undefined) | undefined): void {
    this.passes.setMotionBlurVelocityViewProvider(provider);
  }

  /**
   * Sets who gives each view its cloud shadow. Surfaces of a view read the map the source
   * returns for that view's camera, in the frame the map is rendered.
   */
  setCloudShadowSource(source: KernelStandardCloudShadowSource | undefined): void {
    this.cloudShadowSource = source;
    if (source === undefined) this.assets.sceneLighting?.setCloudShadowMap(undefined);
  }

  registerFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError> {
    if (this.features.some((f) => f.name === feature.name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelStandardSceneRenderer.registerFeature',
        'unique feature name',
        `feature '${feature.name}' is already registered`,
      );
    }
    this.features.push(feature);
    this.graphCache.invalidate();
    return ok(undefined);
  }

  unregisterFeature(name: string): boolean {
    const idx = this.features.findIndex((f) => f.name === name);
    if (idx < 0) return false;
    this.features.splice(idx, 1);
    this.graphCache.invalidate();
    return true;
  }

  setFeatureEnabled(name: string, enabled: boolean): boolean {
    const idx = this.features.findIndex((f) => f.name === name);
    if (idx < 0) return false;
    const prev = this.features[idx];
    if (prev === undefined) return false;
    if ((prev.enabled !== false) === enabled) return true;
    const desc = Object.getOwnPropertyDescriptors(prev) as Record<string, PropertyDescriptor>;
    desc.enabled = { value: enabled, writable: true, enumerable: true, configurable: true };
    this.features[idx] = Object.defineProperties(
      {},
      desc,
    ) as KernelRenderFeature<KernelStandardPipelineFrame>;
    // Enabled feature sets are encoded in `topoKey`, so `KernelGraphCache`'s LRU
    // retains distinct compiled graphs across multi-view and observation switches.
    return true;
  }

  invalidateFeatureGraph(): void {
    this.graphCache.invalidate();
  }

  listFeatures(): readonly {
    readonly name: string;
    readonly stage: string;
    readonly enabled: boolean;
  }[] {
    return this.features.map((f) => ({
      name: f.name,
      stage: f.stage,
      enabled: f.enabled !== false,
    }));
  }

  private resolveSplitMeshVertexData(
    input: KernelStandardMeshInput,
    skinned: boolean,
  ): Float32Array | undefined {
    if (
      !supportsSplitUpload(this.supportsScene4Bgl, this.assets.supportsSplitVertexStreams) ||
      skinned ||
      input.splitVertexData === undefined ||
      input.vertexStreams === undefined ||
      input.vertexStreams.length === 0
    ) {
      return undefined;
    }
    return input.splitVertexData;
  }

  ensureMesh(input: KernelStandardMeshInput): Result<MeshId, KernelError> {
    const existing = this.meshes.get(input.key);
    if (existing !== undefined) return ok(existing.meshId);
    const skinned = input.skinned === true;
    const stride = input.vertexStrideFloats ?? (skinned ? 20 : 12);
    const vertexCount = Math.floor(input.vertices.length / stride);
    const indexCount = input.indices?.length ?? 0;
    const isUint32Index = input.indices instanceof Uint32Array;
    const submeshes = (
      input.submeshes && input.submeshes.length > 0
        ? input.submeshes
        : [{ firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount }]
    ).map((s) => ({
      firstIndex: s.firstIndex ?? 0,
      indexCount: s.indexCount ?? indexCount,
      baseVertex: s.baseVertex ?? 0,
      firstVertex: s.firstVertex ?? 0,
      vertexCount: s.vertexCount ?? vertexCount,
    }));
    const splitVerts = this.resolveSplitMeshVertexData(input, skinned);
    const uploadVerts = splitVerts ?? input.vertices;
    const vBytes = new Uint8Array(
      uploadVerts.buffer,
      uploadVerts.byteOffset,
      uploadVerts.byteLength,
    );
    const iBytes =
      input.indices !== undefined
        ? new Uint8Array(input.indices.buffer, input.indices.byteOffset, input.indices.byteLength)
        : undefined;
    const res = this.assets.createMesh(
      {
        vertexLayoutId: skinned ? 2 : 1,
        vertexCount,
        indexCount,
        isUint32Index,
        topology: topologyToMeshCode(input.topology),
        submeshes,
        ...(splitVerts !== undefined && input.vertexStreams !== undefined
          ? { vertexStreams: input.vertexStreams }
          : {}),
        ...(input.label === undefined ? {} : { label: input.label }),
      },
      vBytes,
      iBytes,
    );
    if (!res.ok) return res;
    const bounds =
      input.boundsMin !== undefined && input.boundsMax !== undefined
        ? { min: input.boundsMin, max: input.boundsMax }
        : computeInterleavedBounds(input.vertices, stride);
    const meshRec: CachedMeshRecord = {
      meshId: res.value,
      skinned,
      indexCount,
      vertexCount,
      isUint32Index,
      ...(splitVerts !== undefined ? { hasSplitStreams: true } : {}),
      submeshes,
      boundsMin: bounds.min,
      boundsMax: bounds.max,
    };
    this.meshes.set(input.key, meshRec);
    this.meshesById.set(res.value, meshRec);
    this.recovery.saveMesh(input);
    return res;
  }

  setMeshExternalVertexBuffer(
    key: KernelResourceKey,
    bufferId: BufferId | undefined,
  ): Result<void, KernelError> {
    const existing = this.meshes.get(key);
    if (existing === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelStandardSceneRenderer.setMeshExternalVertexBuffer',
        'registered mesh key',
        `mesh '${String(key)}' not found`,
      );
    }
    const setRes =
      this.assets.setMeshExternalVertexBuffer?.(existing.meshId, bufferId) ?? ok(undefined);
    if (setRes.ok) existing.hasExternalVb = bufferId !== undefined;
    return setRes;
  }

  setMeshBounds(
    key: KernelResourceKey,
    boundsMin: readonly [number, number, number],
    boundsMax: readonly [number, number, number],
    invalidateShadow = true,
  ): void {
    const existing = this.meshes.get(key);
    if (existing === undefined) return;
    existing.boundsMin = [boundsMin[0], boundsMin[1], boundsMin[2]];
    existing.boundsMax = [boundsMax[0], boundsMax[1], boundsMax[2]];
    if (invalidateShadow) {
      this.internalShadowCastersRevision += 1;
      this.passes.invalidateShadowCache();
    }
  }

  ensureTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError> {
    const existing = this.textures.get(input.key);
    if (existing !== undefined) return ok(existing);
    return this.uploadRegisteredTexture(input, undefined);
  }

  updateTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError> {
    return this.uploadRegisteredTexture(input, this.textures.get(input.key));
  }

  private uploadRegisteredTexture(
    input: KernelStandardTextureInput,
    updateTextureId: TextureId | undefined,
  ): Result<TextureId, KernelError> {
    const cfg = resolveTextureUploadConfig(input);
    const res = this.assets.createTexture(
      buildKernelTextureDesc(input, cfg, updateTextureId),
      cfg.payload,
    );
    if (!res.ok) return res;
    if (updateTextureId !== undefined && res.value !== updateTextureId) {
      this.assets.destroyTexture(updateTextureId);
    }
    this.textures.set(input.key, res.value);
    this.recovery.saveTexture(input);
    if (cfg.shouldGenerateMips) this.pendingMipGenTextures.push(res.value);
    return res;
  }

  ensureExternalImageTexture(input: {
    readonly key: KernelResourceKey;
    readonly source: unknown;
    readonly width: number;
    readonly height: number;
    readonly format?: GPUTextureFormat | undefined;
    readonly mipLevels?: number | undefined;
    readonly flipY?: boolean | undefined;
    readonly premultipliedAlpha?: boolean | undefined;
    readonly label?: string | undefined;
  }): Result<{ readonly textureId: TextureId; readonly recreated: boolean }, KernelError> {
    if (this.assets.uploadTextureExternalImage === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.ensureExternalImageTexture',
        'external image texture upload support',
        'backend does not implement uploadTextureExternalImage',
      );
    }
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const format: GPUTextureFormat = input.format ?? 'rgba8unorm-srgb';
    const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const mipLevelCount =
      input.mipLevels !== undefined ? Math.max(1, Math.min(maxMips, input.mipLevels | 0)) : maxMips;
    const existing = this.textures.get(input.key);
    const prevMeta = this.externalImageTexMeta.get(input.key);
    if (
      existing !== undefined &&
      prevMeta !== undefined &&
      prevMeta.width === width &&
      prevMeta.height === height &&
      prevMeta.format === format &&
      prevMeta.mipLevelCount === mipLevelCount
    ) {
      const up = this.assets.uploadTextureExternalImage(existing, input.source, {
        width,
        height,
        flipY: input.flipY,
        premultipliedAlpha: input.premultipliedAlpha,
      });
      if (!up.ok) return up;
      if (mipLevelCount > 1) this.pendingMipGenTextures.push(existing);
      return ok({ textureId: existing, recreated: false });
    }
    if (existing !== undefined) {
      this.removeTexture(input.key);
    }
    const formatCode = format === 'rgba8unorm' ? 1 : format === 'rgba16float' ? 3 : 2;
    const created = this.assets.createTexture({
      width,
      height,
      format: formatCode,
      mipLevelCount,
      arrayLayerCount: 1,
      usage: 0x04 | 0x02 | 0x01 | 0x10,
      label: input.label ?? 'dynamic-texture',
    });
    if (!created.ok) return created;
    const up = this.assets.uploadTextureExternalImage(created.value, input.source, {
      width,
      height,
      flipY: input.flipY,
      premultipliedAlpha: input.premultipliedAlpha,
    });
    if (!up.ok) {
      this.assets.destroyTexture(created.value);
      return up;
    }
    this.textures.set(input.key, created.value);
    this.externalImageTexMeta.set(input.key, { width, height, format, mipLevelCount });
    if (mipLevelCount > 1) this.pendingMipGenTextures.push(created.value);
    return ok({ textureId: created.value, recreated: true });
  }

  getSamplerId(key: KernelResourceKey): SamplerId | undefined {
    return this.samplers.get(key);
  }

  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError> {
    const existing = this.samplers.get(key);
    if (existing !== undefined) return ok(existing);
    const res = this.assets.createSampler(desc);
    if (!res.ok) return res;
    this.samplers.set(key, res.value);
    this.recovery.saveSampler(key, desc);
    return res;
  }

  removeSampler(key: KernelResourceKey): boolean {
    const id = this.samplers.get(key);
    if (id === undefined) return false;
    this.assets.destroySampler(id);
    this.samplers.delete(key);
    this.recovery.deleteSampler(key);
    return true;
  }

  invalidateShadowCache(): void {
    this.passes.invalidateShadowCache();
  }

  /** Returns per-slot CSM cadence, static-layer budget, and invalidation reason telemetry. */
  inspectShadowCache(): ShadowCacheInspection {
    return this.passes.inspectShadowCache();
  }

  private buildCustomShaderPipelineOptions(
    options: KernelStandardCustomShaderOptions,
  ): Partial<Parameters<KernelAssetApi['registerShaderProgram']>[0]> {
    return {
      ...(options.depthStencil === undefined ? {} : { depthStencil: options.depthStencil }),
      ...(options.primitiveTopology === undefined
        ? {}
        : { primitiveTopology: options.primitiveTopology }),
      ...(options.blendMode === undefined ? {} : { blendMode: options.blendMode }),
      ...(options.blendState === undefined ? {} : { blendState: options.blendState }),
      ...(options.alphaToCoverage === undefined
        ? {}
        : { alphaToCoverage: options.alphaToCoverage }),
      ...(options.cullMode === undefined ? {} : { cullMode: options.cullMode }),
      ...(options.sampleCount === undefined ? {} : { sampleCount: options.sampleCount }),
      ...(options.customMaterialLayout === undefined
        ? {}
        : { customMaterialLayout: options.customMaterialLayout }),
    };
  }

  private buildCustomShaderAttachments(
    options: KernelStandardCustomShaderOptions,
    isDepthOnly: boolean,
  ): Partial<Parameters<KernelAssetApi['registerShaderProgram']>[0]> {
    const rawFormats = options.colorFormats ?? [this.hdrFormat];
    const colorFormats =
      options.fragmentEntryPoint === 'fs_gbuffer' &&
      rawFormats.length >= 6 &&
      rawFormats[0] === 'rgba16float' &&
      this.hdrFormat !== 'rgba16float'
        ? [this.hdrFormat, ...rawFormats.slice(1)]
        : rawFormats;
    const colorTargets =
      options.colorWrite === false && !isDepthOnly
        ? colorFormats.map((format) => ({ format, writeMask: 0 }))
        : options.colorFormats !== undefined && options.colorFormats.length > 1
          ? colorFormats.map((format) => ({ format }))
          : undefined;
    const defaultDepthStencil =
      isDepthOnly && options.depthStencil === undefined
        ? {
            format: 'depth32float' as const,
            depthWriteEnabled: true,
            depthCompare: 'greater-equal' as const,
            depthBias: 0,
            depthBiasSlopeScale: 0,
            depthBiasClamp: 0,
          }
        : undefined;
    return {
      ...(colorTargets !== undefined ? { colorTargets } : { colorFormats }),
      depthFormat: options.depthStencil?.format ?? 'depth32float',
      ...(defaultDepthStencil === undefined ? {} : { depthStencil: defaultDepthStencil }),
    };
  }

  private compileCustomShader(
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const layoutFamilyId = options.layoutFamilyId ?? LAYOUT_FAMILY_SCENE_4BGL;
    if (!this.supportsScene4Bgl && layoutFamilyId !== 0) {
      return ok(0 as ShaderProgramId);
    }
    const isDepthOnly = options.colorFormats !== undefined && options.colorFormats.length === 0;
    const fragEntry = options.fragmentEntryPoint ?? (isDepthOnly ? undefined : 'fs_main');
    const shaderDesc = {
      code: (() => {
        const c0 = this.supportsCubeArrayDepth
          ? code
          : stripUnsupportedPointShadowCubeArrayWgsl(code);
        return !this.supportsForwardExtras ? stripUnsupportedForwardExtrasWgsl(c0) : c0;
      })(),
      vertexEntryPoint: options.vertexEntryPoint ?? (isDepthOnly ? 'vs_shadow' : 'vs_main'),
      ...(fragEntry === undefined ? {} : { fragmentEntryPoint: fragEntry }),
      layoutFamilyId,
      vertexBufferLayouts:
        options.vertexBufferLayouts ??
        (options.skinned === true ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD),
      ...(options.prewarmDepthOnly === true ? { prewarmDepthOnly: true } : {}),
      ...this.buildCustomShaderAttachments(options, isDepthOnly),
      ...this.buildCustomShaderPipelineOptions(options),
      label: options.label ?? `standard.custom.${String(key)}`,
    };
    const reg = this.assets.registerShaderProgram(shaderDesc);
    if (reg.ok) this.directRowIndirect.recordShaderDesc(reg.value, shaderDesc);
    return reg;
  }

  private assignCustomShadowQueue(
    customShadowShaderKey: KernelResourceKey | undefined,
    transparent = false,
    customDepthPrepassShaderKey?: KernelResourceKey | undefined,
    customScreenShadowShaderKey?: KernelResourceKey | undefined,
    skinned = false,
  ): number | undefined {
    if (customShadowShaderKey === undefined) return undefined;
    const rec = this.customShaders.get(customShadowShaderKey);
    if (rec === undefined || rec.shaderId === 0) return undefined;
    const depthPrepassShaderId =
      customDepthPrepassShaderKey === undefined
        ? undefined
        : this.customShaders.get(customDepthPrepassShaderKey)?.shaderId;
    const screenShadowShaderId =
      customScreenShadowShaderKey === undefined
        ? undefined
        : this.customShaders.get(customScreenShadowShaderKey)?.shaderId;
    const isSkinned = skinned || rec.skinned;
    const mapKey = transparent ? -(rec.shaderId + 1) : rec.shaderId;
    const existing = this.customShadowQueueByShader.get(mapKey);
    if (existing !== undefined) {
      if (depthPrepassShaderId !== undefined || screenShadowShaderId !== undefined) {
        this.customShadowQueueList = this.customShadowQueueList.map((e) =>
          e.queue === existing
            ? {
                ...e,
                ...(depthPrepassShaderId === undefined ? {} : { depthPrepassShaderId }),
                ...(screenShadowShaderId === undefined ? {} : { screenShadowShaderId }),
              }
            : e,
        );
      }
      return existing;
    }
    const used = this.collectUsedCustomQueues();
    // Skinned opaque custom shadows occupy 2471..2490 (inside the 2451..2490 skinned depth-prepass band).
    // Non-skinned opaque slots use 2491..2500 with overflow 2350..2449; transparent slots use 3990..3999 / 3900..3989.
    const nextQueue = this.findFreeCustomShadowQueue(used, transparent, isSkinned);
    if (nextQueue === undefined) return undefined;
    this.customShadowQueueByShader.set(mapKey, nextQueue);
    this.customShadowQueueList = [
      ...this.customShadowQueueList,
      {
        queue: nextQueue,
        shaderId: rec.shaderId,
        ...(depthPrepassShaderId === undefined ? {} : { depthPrepassShaderId }),
        ...(screenShadowShaderId === undefined ? {} : { screenShadowShaderId }),
      },
    ];
    return nextQueue;
  }

  private registerCustomDeferredGbufferQueue(queue: number, shaderKey: KernelResourceKey): void {
    const rec = this.customShaders.get(shaderKey);
    if (rec === undefined || rec.shaderId === 0) return;
    if (
      this.customDeferredGbufferQueueList.some(
        (e) => e.queue === queue && e.shaderId === rec.shaderId,
      )
    ) {
      return;
    }
    this.customDeferredGbufferQueueList = [
      ...this.customDeferredGbufferQueueList.filter((e) => e.queue !== queue),
      { queue, shaderId: rec.shaderId },
    ];
  }

  private collectUsedCustomQueues(): Set<number> {
    const used = new Set<number>();
    for (let i = 0; i < this.customShadowQueueList.length; i++) {
      const entry = this.customShadowQueueList[i];
      if (entry !== undefined) used.add(entry.queue);
    }
    for (let i = 0; i < this.customGBufferQueueList.length; i++) {
      const entry = this.customGBufferQueueList[i];
      if (entry !== undefined) used.add(entry.queue);
    }
    return used;
  }

  private registerCustomGBufferQueue(
    queue: number,
    shaderId: ShaderProgramId,
    skinned: boolean,
  ): void {
    if (this.customGBufferQueueList.some((e) => e.queue === queue && e.shaderId === shaderId)) {
      return;
    }
    this.customGBufferQueueList = [
      ...this.customGBufferQueueList.filter((e) => e.queue !== queue),
      { queue, shaderId, ...(skinned ? { skinned: true } : {}) },
    ];
  }

  private assignCustomGBufferQueue(
    customGBufferShaderKey: KernelResourceKey | undefined,
    existingShadowQueue: number | undefined,
    transparent: boolean,
    skinned: boolean,
    isMasked: boolean,
  ): number | undefined {
    if (transparent || customGBufferShaderKey === undefined) return existingShadowQueue;
    const gbufRec = this.customShaders.get(customGBufferShaderKey);
    if (gbufRec === undefined || gbufRec.shaderId === 0) return existingShadowQueue;
    const isSkinned = skinned || gbufRec.skinned;
    if (existingShadowQueue !== undefined) {
      this.registerCustomGBufferQueue(existingShadowQueue, gbufRec.shaderId, isSkinned);
      return existingShadowQueue;
    }
    const mapKey = `${isSkinned ? 'S' : 'R'}:${isMasked ? 'M' : 'O'}:${gbufRec.shaderId}`;
    const existing = this.customGBufferQueueByKey.get(mapKey);
    if (existing !== undefined) return existing;
    const used = this.collectUsedCustomQueues();
    const needsCustomShadowBand = isMasked || isSkinned;
    const nextQueue = needsCustomShadowBand
      ? this.findFreeCustomShadowQueue(used, false, isSkinned)
      : this.findFreeCustomGBufferQueue(used);
    if (nextQueue === undefined) return undefined;
    this.customGBufferQueueByKey.set(mapKey, nextQueue);
    if (needsCustomShadowBand) {
      const fallbackShadowId = isSkinned
        ? this.resources.shaders.skinnedShadow
        : this.resources.shaders.shadowMasked;
      if (fallbackShadowId !== 0) {
        this.customShadowQueueList = [
          ...this.customShadowQueueList,
          { queue: nextQueue, shaderId: fallbackShadowId },
        ];
      }
    }
    this.registerCustomGBufferQueue(nextQueue, gbufRec.shaderId, isSkinned);
    return nextQueue;
  }

  private findFreeCustomGBufferQueue(used: Set<number>): number | undefined {
    // Non-skinned opaque G-Buffer-only custom shaders occupy 1000..1899 (inside the 0..2349
    // standard shadow & opaque bands, below stencil-mask 1900 and standard opaque 2000).
    for (let q = 1000; q <= 1899; q++) {
      if (!used.has(q)) return q;
    }
    return undefined;
  }

  private findFreeCustomShadowQueue(
    used: Set<number>,
    transparent: boolean,
    skinned = false,
  ): number | undefined {
    if (skinned && !transparent) {
      // Reserve 2488..2489 for skinned forward-in-deferred and 2490 for skinned alpha-masked.
      for (let q = 2471; q <= 2487; q++) {
        if (!used.has(q)) return q;
      }
      return undefined;
    }
    const firstStart = transparent ? 3990 : 2491;
    for (let i = 0; i < 10; i++) {
      if (!used.has(firstStart + i)) return firstStart + i;
    }
    const overflowStart = transparent ? 3900 : 2350;
    const overflowCount = transparent ? 90 : 100;
    for (let i = 0; i < overflowCount; i++) {
      if (!used.has(overflowStart + i)) return overflowStart + i;
    }
    return undefined;
  }

  removeCustomShader(key: KernelResourceKey): boolean {
    if (this.disposed) return false;
    const existing = this.customShaders.get(key);
    if (existing === undefined) return false;
    this.customShaders.delete(key);
    this.customShadowQueueByShader.delete(existing.shaderId);
    this.customShadowQueueByShader.delete(-(existing.shaderId + 1));
    if (this.customShadowQueueList.some((e) => e.shaderId === existing.shaderId)) {
      this.customShadowQueueList = this.customShadowQueueList.filter(
        (e) => e.shaderId !== existing.shaderId,
      );
    }
    if (this.customDeferredGbufferQueueList.some((e) => e.shaderId === existing.shaderId)) {
      this.customDeferredGbufferQueueList = this.customDeferredGbufferQueueList.filter(
        (e) => e.shaderId !== existing.shaderId,
      );
    }
    if (existing.shaderId !== 0) {
      this.purgeCustomGBufferShader(existing.shaderId);
      this.directRowIndirect.deleteShaderDesc(existing.shaderId);
      this.assets.destroyShaderProgram(existing.shaderId);
    }
    return true;
  }

  private purgeCustomGBufferShader(shaderId: ShaderProgramId): void {
    const removedQueues = new Set<number>();
    for (const e of this.customGBufferQueueList) {
      if (e.shaderId === shaderId) removedQueues.add(e.queue);
    }
    if (removedQueues.size === 0) return;
    this.customGBufferQueueList = this.customGBufferQueueList.filter(
      (e) => !removedQueues.has(e.queue),
    );
    for (const [k, q] of this.customGBufferQueueByKey) {
      if (removedQueues.has(q)) {
        this.customGBufferQueueByKey.delete(k);
        this.customShadowQueueList = this.customShadowQueueList.filter((e) => e.queue !== q);
      }
    }
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions = {},
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    if (existing !== undefined) {
      if (existing.code === code) return ok(existing.shaderId);
      return this.reloadCustomShader(key, code, options);
    }
    const res = this.compileCustomShader(key, code, options);
    if (!res.ok) return res;
    this.customShaders.set(key, {
      shaderId: res.value,
      skinned: options.skinned === true,
      code,
      options,
    });
    return res;
  }

  getCustomShaderCode(key: KernelResourceKey): string | undefined {
    const rec = this.customShaders.get(key);
    if (rec === undefined) return undefined;
    return this.assets.getShaderProgramCode?.(rec.shaderId) ?? rec.code;
  }

  reloadCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    const mergedOpts = options ?? existing?.options ?? {};
    const res = this.compileCustomShader(key, code, mergedOpts);
    if (!res.ok) return res;
    const oldShaderId = existing?.shaderId;
    this.customShaders.set(key, {
      shaderId: res.value,
      skinned: mergedOpts.skinned === true,
      code,
      options: mergedOpts,
    });
    for (const [matKey, matRec] of this.materials) {
      if (matRec.input.customShaderKey !== key) continue;
      this.rebuildMaterialRecord(matKey, matRec, matRec.input, matRec.params);
    }
    if (oldShaderId !== undefined && oldShaderId !== 0) {
      this.assets.destroyShaderProgram(oldShaderId);
    }
    return res;
  }

  private uploadExistingMaterialParams(materialId: MaterialId, mat: CachedMaterialRecord): void {
    const p = mat.params;
    if (
      p.byteLength <= 0xffff &&
      this.supportsPipelinedAsync &&
      this.kernel.beginSceneDelta !== undefined &&
      this.kernel.commitSceneDelta !== undefined
    ) {
      this.pendingMaterialParamUpdates.set(materialId, mat);
      return;
    }
    const paramBytes = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
    if (this.assets.updateMaterialParams !== undefined) {
      this.assets.updateMaterialParams(materialId, paramBytes);
      return;
    }
    if (
      this.supportsScene4Bgl &&
      this.kernel.beginSceneDelta !== undefined &&
      this.kernel.commitSceneDelta !== undefined
    ) {
      const writer = this.kernel.beginSceneDelta();
      writer.updateMaterialParams(materialId, 0, paramBytes);
      this.kernel.commitSceneDelta(writer);
    }
  }

  private select4BglPbrWgslSource(skinned: boolean, noDiscardOpaque: boolean): string {
    if (skinned) {
      if (noDiscardOpaque) {
        return this.supportsForwardExtras
          ? WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED
          : WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS;
      }
      return this.supportsForwardExtras
        ? WGSL_KERNEL_4BGL_PBR_SKINNED
        : WGSL_KERNEL_4BGL_PBR_SKINNED_NO_EXTRAS;
    }
    if (noDiscardOpaque) {
      return this.supportsForwardExtras
        ? WGSL_KERNEL_4BGL_PBR_OPAQUE
        : WGSL_KERNEL_4BGL_PBR_OPAQUE_NO_EXTRAS;
    }
    return this.supportsForwardExtras ? WGSL_KERNEL_4BGL_PBR : WGSL_KERNEL_4BGL_PBR_NO_EXTRAS;
  }

  private patchStandardPbrWgsl(rawCode: string): string {
    let code =
      this.specularAaWgsl === undefined
        ? rawCode
        : rawCode.replace(
            KERNEL_WGSL_SPECULAR_AA,
            this.specularAaWgsl.replace(/^\s*#define_import_path\s+[^\n]*\n?/, ''),
          );
    if (this.environmentMultiScatteringWgsl !== undefined) {
      code = code.replace(KERNEL_WGSL_IBL_MULTISCATTER, this.environmentMultiScatteringWgsl);
    }
    return code;
  }

  private getOrRegister4BglBiasedShader(
    input: KernelStandardMaterialInput,
    skinned: boolean,
    noDiscardOpaque: boolean,
  ): ShaderProgramId | undefined {
    const depthBias = input.depthBias ?? 0;
    const depthBiasSlopeScale = input.depthBiasSlopeScale ?? 0;
    const depthBiasClamp = input.depthBiasClamp ?? 0;
    if (depthBias === 0 && depthBiasSlopeScale === 0 && depthBiasClamp === 0) return undefined;
    if (
      !this.supportsScene4Bgl ||
      input.customShaderKey !== undefined ||
      (input.primitiveTopology !== undefined && input.primitiveTopology !== 'triangle-list')
    ) {
      return undefined;
    }
    const key = `4bgl-bias:${skinned ? 1 : 0}:${noDiscardOpaque ? 1 : 0}:${this.hdrFormat}:${depthBias}:${depthBiasSlopeScale}:${depthBiasClamp}`;
    const cached = this.biasedPbrShaders.get(key);
    if (cached !== undefined) return cached;
    const code = this.patchStandardPbrWgsl(this.select4BglPbrWgslSource(skinned, noDiscardOpaque));
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: skinned ? 'vs_main' : 'vs_scene_index',
      fragmentEntryPoint: 'fs_opaque',
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorFormats: [this.hdrFormat],
      depthStencil: {
        format: 'depth32float',
        depthBias,
        depthBiasSlopeScale,
        depthBiasClamp,
      },
      label: `standard.${key}`,
    });
    if (!res.ok) return undefined;
    this.biasedPbrShaders.set(key, res.value);
    return res.value;
  }

  private apply4BglDepthBias<
    T extends {
      readonly desc: import('../contract.js').KernelMaterialDesc;
      readonly skinned: boolean;
    },
  >(input: KernelStandardMaterialInput, resolved: T): T {
    const noDiscardOpaque =
      !this.discardFeaturesActive &&
      (resolved.desc.shaderProgramId === this.resources.materialPrograms.pbrOpaque ||
        resolved.desc.shaderProgramId === this.resources.materialPrograms.skinnedPbrOpaque);
    const biasedShader = this.getOrRegister4BglBiasedShader(
      input,
      resolved.skinned,
      noDiscardOpaque,
    );
    if (biasedShader === undefined) return resolved;
    return {
      ...resolved,
      desc: {
        ...resolved.desc,
        shaderProgramId: biasedShader,
      },
    };
  }

  private resolveForwardOnlyDeferredQueue(input: KernelStandardMaterialInput): number {
    if (input.customShaderKey !== undefined) return 2347;
    if (input.alphaMode === 'mask' || input.alphaHash === true) return 2346;
    return 2348;
  }

  private resolveUnfoggedOpaqueQueue(input: KernelStandardMaterialInput): number {
    const isSkinned =
      input.skinned === true ||
      (input.customShaderKey !== undefined &&
        this.customShaders.get(input.customShaderKey)?.skinned === true);
    if (input.customShaderKey !== undefined) {
      return isSkinned ? UNFOGGED_SKINNED_CUSTOM_QUEUE : UNFOGGED_RIGID_CUSTOM_QUEUE;
    }
    if (input.alphaMode === 'mask' || input.alphaHash === true) {
      return isSkinned ? UNFOGGED_SKINNED_MASKED_QUEUE : UNFOGGED_RIGID_MASKED_QUEUE;
    }
    if (needsForwardInDeferred(input)) {
      return isSkinned ? UNFOGGED_SKINNED_CUSTOM_QUEUE : UNFOGGED_RIGID_CUSTOM_QUEUE;
    }
    return isSkinned ? UNFOGGED_SKINNED_OPAQUE_QUEUE : UNFOGGED_RIGID_OPAQUE_QUEUE;
  }

  private resolveSkinnedQueueForBase(baseQueue: number, transparent: boolean): number {
    if (transparent) {
      if (baseQueue === 2550 || baseQueue >= 3900) return baseQueue;
      if (baseQueue >= 3500 && baseQueue <= 3899) return baseQueue;
      if (baseQueue >= 3200 && baseQueue <= 3499) return OIT_SKINNED_PREMUL_QUEUE;
      if (baseQueue >= 2501 && baseQueue <= 3199) return OIT_SKINNED_STRAIGHT_QUEUE;
      return baseQueue;
    }
    if (baseQueue >= 2451 && baseQueue <= 2490) return baseQueue;
    if (baseQueue === UNFOGGED_RIGID_OPAQUE_QUEUE) return UNFOGGED_SKINNED_OPAQUE_QUEUE;
    if (baseQueue === UNFOGGED_RIGID_CUSTOM_QUEUE) return UNFOGGED_SKINNED_CUSTOM_QUEUE;
    if (baseQueue === UNFOGGED_RIGID_MASKED_QUEUE) return UNFOGGED_SKINNED_MASKED_QUEUE;
    if (baseQueue === 2450) return 2490;
    if (baseQueue === 2346 || baseQueue === 2347) return 2489;
    if (baseQueue === 2348) return 2488;
    return Math.max(2451, Math.min(2487, baseQueue));
  }

  private resolveEffectiveMaterialInput(
    input: KernelStandardMaterialInput,
  ): KernelStandardMaterialInput {
    const isTrans =
      input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
    const customShadowQueue = this.assignCustomShadowQueue(
      input.customShadowShaderKey,
      isTrans,
      input.customDepthPrepassShaderKey,
      input.customScreenShadowShaderKey,
      input.skinned === true,
    );
    const customPassQueue = this.assignCustomGBufferQueue(
      input.customGBufferShaderKey,
      customShadowQueue,
      isTrans,
      input.skinned === true,
      input.alphaMode === 'mask',
    );
    if (
      customPassQueue !== undefined &&
      !isTrans &&
      input.customDeferredGbufferShaderKey !== undefined
    ) {
      this.registerCustomDeferredGbufferQueue(
        customPassQueue,
        input.customDeferredGbufferShaderKey,
      );
    }
    const unfoggedQueue =
      customPassQueue === undefined && !isTrans && input.fog === false
        ? this.resolveUnfoggedOpaqueQueue(input)
        : undefined;
    const forwardOnlyQueue =
      customPassQueue === undefined &&
      unfoggedQueue === undefined &&
      !isTrans &&
      needsForwardInDeferred(input)
        ? this.resolveForwardOnlyDeferredQueue(input)
        : undefined;
    const assignedQueue = customPassQueue ?? unfoggedQueue ?? forwardOnlyQueue;
    if (
      assignedQueue !== undefined &&
      (input.queue === undefined ||
        input.queue === 2000 ||
        input.queue === 2450 ||
        input.queue === 3000)
    ) {
      return { ...input, queue: assignedQueue };
    }
    return input;
  }

  private rebuildMaterialRecord(
    key: KernelResourceKey,
    existing: CachedMaterialRecord,
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    const effectiveInput = this.resolveEffectiveMaterialInput(input);
    const resolved = this.apply4BglDepthBias(
      effectiveInput,
      resolveNewMaterialSetup(
        effectiveInput,
        this.customShaders,
        this.textures,
        this.samplers,
        this.resources.materialPrograms,
        !this.discardFeaturesActive,
      ),
    );
    const paramBytes = new Uint8Array(params.buffer, params.byteOffset, params.byteLength);
    const rebuilt = this.supportsScene4Bgl
      ? this.assets.createMaterial(resolved.desc, paramBytes)
      : ok(existing.materialId);
    if (!rebuilt.ok) return rebuilt;
    const prevId = existing.materialId;
    const prevSkinnedId = existing.skinnedMaterialId;
    const prevClipCapId = existing.clipCapMaterialId;
    const prevClipCapSkinnedId = existing.clipCapSkinnedMaterialId;
    existing.materialId = rebuilt.value;
    this.materialMetaById.set(rebuilt.value, {
      shaderProgramId: resolved.desc.shaderProgramId,
      renderStateBits: resolved.desc.renderStateBits,
    });
    if (prevId !== rebuilt.value) this.materialMetaById.delete(prevId);
    if (prevSkinnedId !== undefined) this.materialMetaById.delete(prevSkinnedId);
    if (prevClipCapId !== undefined) this.materialMetaById.delete(prevClipCapId);
    if (prevClipCapSkinnedId !== undefined) this.materialMetaById.delete(prevClipCapSkinnedId);
    existing.skinnedMaterialId = undefined;
    existing.clipCapMaterialId = undefined;
    existing.clipCapSkinnedMaterialId = undefined;
    existing.input = input;
    existing.queue = resolved.queue;
    if (existing.params.length === params.length) {
      existing.params.set(params);
    } else {
      existing.params = new Float32Array(params);
    }
    existing.baseColorTexId = resolved.baseColorTexId;
    existing.normalTexId = resolved.normalTexId;
    existing.metallicRoughnessTexId = resolved.metallicRoughnessTexId;
    existing.emissiveTexId = resolved.emissiveTexId;
    existing.occlusionTexId = resolved.occlusionTexId;
    existing.samplerId = resolved.samplerId;
    existing.customBindingTexIds = this.resolveCustomBindingTexIds(input.customBindings);
    updateCachedMaterialRecord(existing, input);
    this.recovery.updateMaterial(input, existing.params);
    if (this.supportsScene4Bgl) {
      this.pendingMaterialParamUpdates.destroyMaterialIds(this.assets, [
        prevId !== rebuilt.value ? prevId : undefined,
        prevSkinnedId,
        prevClipCapId,
        prevClipCapSkinnedId,
      ]);
    }
    this.pendingMaterialRebinds.add(key);
    return rebuilt;
  }

  private createMaterialVariant(
    mat: CachedMaterialRecord,
    variantInput: KernelStandardMaterialInput,
  ): MaterialId | undefined {
    const resolved = this.apply4BglDepthBias(
      variantInput,
      resolveNewMaterialSetup(
        variantInput,
        this.customShaders,
        this.textures,
        this.samplers,
        this.resources.materialPrograms,
        !this.discardFeaturesActive,
      ),
    );
    const bytes = new Uint8Array(mat.params.buffer, mat.params.byteOffset, mat.params.byteLength);
    const created = this.assets.createMaterial(resolved.desc, bytes);
    if (created.ok) {
      this.materialMetaById.set(created.value, {
        shaderProgramId: resolved.desc.shaderProgramId,
        renderStateBits: resolved.desc.renderStateBits,
      });
      return created.value;
    }
    return undefined;
  }

  private resolveSkinnedVariantQueue(mat: CachedMaterialRecord): number {
    if (mat.transparent) return this.resolveSkinnedQueueForBase(mat.queue, true);
    if (mat.input.fog === false) {
      return this.resolveSkinnedQueueForBase(mat.queue, false);
    }
    return mat.masked || mat.input.alphaHash === true ? 2490 : 2460;
  }

  private ensureClipCapVariant(mat: CachedMaterialRecord): MaterialId {
    if (mat.clipCapMaterialId !== undefined) return mat.clipCapMaterialId;
    const created = this.createMaterialVariant(mat, { ...mat.input, cullMode: 'none' });
    if (created !== undefined) mat.clipCapMaterialId = created;
    return created ?? mat.materialId;
  }

  private ensureSkinnedVariant(mat: CachedMaterialRecord, clipCap: boolean): MaterialId {
    const cached = clipCap ? mat.clipCapSkinnedMaterialId : mat.skinnedMaterialId;
    if (cached !== undefined) return cached;
    const created = this.createMaterialVariant(mat, {
      ...mat.input,
      skinned: true,
      customShaderKey: undefined,
      ...(clipCap ? { cullMode: 'none' as const } : {}),
      queue: this.resolveSkinnedVariantQueue(mat),
    });
    if (created !== undefined) {
      if (clipCap) mat.clipCapSkinnedMaterialId = created;
      else mat.skinnedMaterialId = created;
    }
    return created ?? mat.materialId;
  }

  private resolveMaterialIdForMesh(mat: CachedMaterialRecord, meshSkinned: boolean): MaterialId {
    if (!this.supportsScene4Bgl) return mat.materialId;
    const needSkinned = meshSkinned && !mat.skinned;
    const needClipCap = this.activeClipCaps && isClipCapCandidate(mat);
    if (!needSkinned && !needClipCap) return mat.materialId;
    if (needSkinned) return this.ensureSkinnedVariant(mat, needClipCap);
    return this.ensureClipCapVariant(mat);
  }

  private ensureDiscardFeaturesActive(): void {
    if (this.discardFeaturesActive) return;
    this.discardFeaturesActive = true;
    for (const [key, mat] of this.materials) {
      if (
        mat.input.customShaderKey !== undefined ||
        mat.input.preserveFragmentDiscard === true ||
        mat.transparent ||
        mat.masked ||
        mat.input.alphaHash === true ||
        mat.input.alphaToCoverage === true ||
        (mat.input.clippingPlanes?.length ?? 0) > 0
      ) {
        continue;
      }
      this.rebuildMaterialRecord(key, mat, mat.input, mat.params);
    }
  }

  private syncClipCapsState(camera: KernelStandardCameraInput): void {
    if (camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined) {
      this.ensureDiscardFeaturesActive();
    }
    if (!this.discardFeaturesActive) {
      for (const source of this.sceneSources.values()) {
        if (source.hasLodFade) {
          this.ensureDiscardFeaturesActive();
          break;
        }
      }
    }
    const nextClipCaps = isCameraClipCapsActive(camera);
    if (nextClipCaps === this.activeClipCaps) return;
    this.activeClipCaps = nextClipCaps;
    for (const [key, mat] of this.materials) {
      if (isClipCapCandidate(mat)) this.pendingMaterialRebinds.add(key);
    }
  }

  private uploadAllMaterialVariantParams(mat: CachedMaterialRecord): void {
    this.uploadExistingMaterialParams(mat.materialId, mat);
    if (mat.skinnedMaterialId !== undefined) {
      this.uploadExistingMaterialParams(mat.skinnedMaterialId, mat);
    }
    if (mat.clipCapMaterialId !== undefined) {
      this.uploadExistingMaterialParams(mat.clipCapMaterialId, mat);
    }
    if (mat.clipCapSkinnedMaterialId !== undefined) {
      this.uploadExistingMaterialParams(mat.clipCapSkinnedMaterialId, mat);
    }
  }

  ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
    if (input.alphaHash === true) this.alphaHashMaterials.add(input.key);
    else this.alphaHashMaterials.delete(input.key);
    if (input.alphaToCoverage === true) this.alphaToCoverageMaterials.add(input.key);
    else this.alphaToCoverageMaterials.delete(input.key);
    if (input.clippingPlanes !== undefined && input.clippingPlanes.length > 0) {
      this.clipMaterials.add(input.key);
    } else {
      this.clipMaterials.delete(input.key);
    }
    if (
      input.clipShadows === true &&
      input.clippingPlanes !== undefined &&
      input.clippingPlanes.length > 0
    ) {
      this.clipShadowMaterials.add(input.key);
    } else {
      this.clipShadowMaterials.delete(input.key);
    }
    const extraLen =
      input.extraParams !== undefined ? Math.ceil(input.extraParams.length / 4) * 4 : 0;
    const totalFloats = MATERIAL_UBO_FLOATS + extraLen;
    if (this.materialParamScratch.length < totalFloats) {
      this.materialParamScratch = new Float32Array(totalFloats);
    }
    const params = this.materialParamScratch.subarray(0, totalFloats);
    params.fill(0);
    packMaterialParams(input, params);
    return this.ensureMaterialWithParams(input, params);
  }

  /**
   * Fast path for per-frame TSL extra-parameter updates when standard PBR scalars and bindings
   * are unchanged, avoiding full material input construction and binding comparison.
   */
  updateMaterialExtraParams(key: KernelResourceKey, extraParams: Float32Array): boolean {
    const existing = this.materials.get(key);
    if (existing === undefined) return false;
    const dst = existing.params;
    const len = extraParams.length;
    if (MATERIAL_UBO_FLOATS + len > dst.length) return false;
    let changed = false;
    for (let i = 0; i < len; i++) {
      const next = extraParams[i] as number;
      const cur = dst[MATERIAL_UBO_FLOATS + i] as number;
      if (cur !== next && (!Number.isNaN(cur) || !Number.isNaN(next))) {
        dst[MATERIAL_UBO_FLOATS + i] = next;
        changed = true;
      }
    }
    if (!changed) return true;
    this.recovery.updateMaterial(existing.input, dst);
    this.uploadAllMaterialVariantParams(existing);
    return true;
  }

  private resolveCustomBindingTexIds(
    bindings: KernelStandardMaterialInput['customBindings'],
  ): readonly (TextureId | undefined)[] | undefined {
    if (bindings === undefined || bindings.length === 0) return undefined;
    return bindings.map((b) =>
      b.kind === 'texture' && b.textureKey !== undefined
        ? this.textures.get(b.textureKey)
        : undefined,
    );
  }

  private materialBindingsChanged(
    existing: CachedMaterialRecord,
    input: KernelStandardMaterialInput,
  ): boolean {
    if (
      lookupOptionalTexture(this.textures, input.baseColorTextureKey) !== existing.baseColorTexId ||
      lookupOptionalTexture(this.textures, input.normalTextureKey) !== existing.normalTexId ||
      lookupOptionalTexture(this.textures, input.metallicRoughnessTextureKey) !==
        existing.metallicRoughnessTexId ||
      lookupOptionalTexture(this.textures, input.emissiveTextureKey) !== existing.emissiveTexId ||
      lookupOptionalTexture(this.textures, input.occlusionTextureKey) !== existing.occlusionTexId
    ) {
      return true;
    }
    const nextSampler =
      input.samplerKey === undefined ? undefined : this.samplers.get(input.samplerKey);
    if (nextSampler !== existing.samplerId) return true;
    const prevCustom = existing.customBindingTexIds;
    const bindings = input.customBindings;
    if ((bindings?.length ?? 0) !== (prevCustom?.length ?? 0)) return true;
    if (bindings !== undefined && prevCustom !== undefined) {
      for (let i = 0; i < bindings.length; i++) {
        const b = bindings[i];
        if (b === undefined) continue;
        const nextId =
          b.kind === 'texture' && b.textureKey !== undefined
            ? this.textures.get(b.textureKey)
            : undefined;
        if (nextId !== prevCustom[i]) return true;
      }
    }
    return false;
  }

  private materialShaderOrAlphaChanged(
    prev: KernelStandardMaterialInput,
    next: KernelStandardMaterialInput,
  ): boolean {
    return (
      prev.customShaderKey !== next.customShaderKey ||
      prev.preserveFragmentDiscard !== next.preserveFragmentDiscard ||
      prev.customShadowShaderKey !== next.customShadowShaderKey ||
      prev.customGBufferShaderKey !== next.customGBufferShaderKey ||
      prev.customDeferredGbufferShaderKey !== next.customDeferredGbufferShaderKey ||
      prev.alphaMode !== next.alphaMode ||
      prev.alphaHash !== next.alphaHash ||
      prev.alphaToCoverage !== next.alphaToCoverage ||
      prev.transparent !== next.transparent ||
      prev.additive !== next.additive ||
      prev.blendMode !== next.blendMode ||
      prev.premultipliedAlpha !== next.premultipliedAlpha ||
      prev.noBlending !== next.noBlending ||
      (prev.clippingPlanes?.length ?? 0) > 0 !== (next.clippingPlanes?.length ?? 0) > 0 ||
      needsForwardInDeferred(prev) !== needsForwardInDeferred(next)
    );
  }

  private materialQueueOrFogChanged(
    prev: KernelStandardMaterialInput,
    next: KernelStandardMaterialInput,
  ): boolean {
    return (
      (prev.fog === false) !== (next.fog === false) ||
      prev.queue !== next.queue ||
      (prev.primitiveTopology ?? 'triangle-list') !== (next.primitiveTopology ?? 'triangle-list')
    );
  }

  private materialDepthOrRasterChanged(
    prev: KernelStandardMaterialInput,
    next: KernelStandardMaterialInput,
  ): boolean {
    return (
      prev.depthWrite !== next.depthWrite ||
      prev.depthTest !== next.depthTest ||
      prev.depthCompare !== next.depthCompare ||
      prev.depthBias !== next.depthBias ||
      prev.depthBiasSlopeScale !== next.depthBiasSlopeScale ||
      prev.depthBiasClamp !== next.depthBiasClamp ||
      prev.cullMode !== next.cullMode ||
      prev.doubleSided !== next.doubleSided
    );
  }

  private materialRequiresRebuild(
    existing: CachedMaterialRecord,
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): boolean {
    return (
      this.materialShaderOrAlphaChanged(existing.input, input) ||
      this.materialQueueOrFogChanged(existing.input, input) ||
      this.materialDepthOrRasterChanged(existing.input, input) ||
      existing.params.length !== params.length ||
      !customBindingsEqual(existing.input.customBindings, input.customBindings) ||
      this.materialBindingsChanged(existing, input)
    );
  }

  ensureMaterialWithParams(
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    const isTransForFog =
      input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
    if (!isTransForFog && input.fog === false) this.unfoggedOpaqueMaterials.add(input.key);
    else this.unfoggedOpaqueMaterials.delete(input.key);
    const existing = this.materials.get(input.key);
    if (existing !== undefined) {
      if (this.materialRequiresRebuild(existing, input, params)) {
        return this.rebuildMaterialRecord(input.key, existing, input, params);
      }
      if (!floatArraysEqual(existing.params, params)) {
        existing.params.set(params);
        existing.input = input;
        updateCachedMaterialRecord(existing, input);
        this.recovery.updateMaterial(input, existing.params);
        this.uploadAllMaterialVariantParams(existing);
      }
      return ok(existing.materialId);
    }

    const effectiveInput = this.resolveEffectiveMaterialInput(input);
    const resolved = this.apply4BglDepthBias(
      effectiveInput,
      resolveNewMaterialSetup(
        effectiveInput,
        this.customShaders,
        this.textures,
        this.samplers,
        this.resources.materialPrograms,
        !this.discardFeaturesActive,
      ),
    );
    const paramCopy = new Float32Array(params.length);
    paramCopy.set(params);
    const paramBytes = new Uint8Array(paramCopy.buffer, paramCopy.byteOffset, paramCopy.byteLength);
    const matIdRes = this.supportsScene4Bgl
      ? this.assets.createMaterial(resolved.desc, paramBytes)
      : ok((this.materials.size + 1) as MaterialId);
    if (!matIdRes.ok) return matIdRes;

    this.materialMetaById.set(matIdRes.value, {
      shaderProgramId: resolved.desc.shaderProgramId,
      renderStateBits: resolved.desc.renderStateBits,
    });
    this.materials.set(input.key, {
      materialId: matIdRes.value,
      input,
      params: paramCopy,
      transparent: resolved.transparent,
      masked: resolved.masked,
      canDiscard: resolved.canDiscard,
      unlit: resolved.unlit,
      skinned: resolved.skinned,
      queue: resolved.queue,
      baseColor: [input.baseColor[0], input.baseColor[1], input.baseColor[2], input.baseColor[3]],
      emissive: [input.emissive?.[0] ?? 0, input.emissive?.[1] ?? 0, input.emissive?.[2] ?? 0],
      roughness: input.roughness ?? 0.5,
      metallic: input.metallic ?? 0.0,
      baseColorTexId: resolved.baseColorTexId,
      normalTexId: resolved.normalTexId,
      metallicRoughnessTexId: resolved.metallicRoughnessTexId,
      emissiveTexId: resolved.emissiveTexId,
      occlusionTexId: resolved.occlusionTexId,
      samplerId: resolved.samplerId,
      customBindingTexIds: this.resolveCustomBindingTexIds(input.customBindings),
    });
    this.recovery.saveMaterial(input, paramCopy);
    return matIdRes;
  }

  get defaultWhiteTexture(): TextureId {
    return this.resources.defaultWhiteTexture;
  }

  get postSampler(): SamplerId {
    return this.resources.postSampler;
  }

  getMeshRecord(key: KernelResourceKey): Readonly<CachedMeshRecord> | undefined {
    return this.meshes.get(key);
  }

  getMaterialRecord(key: KernelResourceKey): Readonly<CachedMaterialRecord> | undefined {
    return this.materials.get(key);
  }

  getTextureId(key: KernelResourceKey): TextureId | undefined {
    return this.textures.get(key);
  }

  updateMeshVertices(
    key: KernelResourceKey,
    vertices: Float32Array,
    bounds?: Pick<CachedMeshRecord, 'boundsMin' | 'boundsMax'>,
    invalidateShadow = true,
  ): Result<boolean, KernelError> {
    const rec = this.meshes.get(key);
    if (rec === undefined || this.assets.updateMeshVertices === undefined) return ok(false);
    const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
    const res = this.assets.updateMeshVertices(rec.meshId, bytes);
    if (!res.ok) return res;
    if (bounds !== undefined) {
      rec.boundsMin = bounds.boundsMin;
      rec.boundsMax = bounds.boundsMax;
    }
    if (invalidateShadow) this.passes.invalidateShadowCache();
    return ok(true);
  }

  updateMeshIndices(
    key: KernelResourceKey,
    indexBytes: Uint8Array,
    byteOffset = 0,
  ): Result<boolean, KernelError> {
    const rec = this.meshes.get(key);
    if (rec === undefined || this.assets.updateMeshIndices === undefined) return ok(false);
    const res = this.assets.updateMeshIndices(rec.meshId, indexBytes, byteOffset);
    if (!res.ok) return res;
    this.passes.invalidateShadowCache();
    return ok(true);
  }

  updateMeshSubmeshes(
    key: KernelResourceKey,
    submeshes: readonly KernelStandardSubmeshInput[],
  ): Result<boolean, KernelError> {
    const rec = this.meshes.get(key);
    if (rec === undefined || this.assets.updateMeshSubmeshes === undefined) return ok(false);
    const normalized = submeshes.map((s) => ({
      firstIndex: s.firstIndex ?? 0,
      indexCount: s.indexCount ?? 0,
      baseVertex: s.baseVertex ?? 0,
      firstVertex: s.firstVertex ?? 0,
      vertexCount: s.vertexCount ?? rec.vertexCount,
    }));
    const res = this.assets.updateMeshSubmeshes(rec.meshId, normalized);
    if (!res.ok) return res;
    rec.submeshes = normalized;
    this.passes.invalidateShadowCache();
    return ok(true);
  }

  removeMesh(key: KernelResourceKey): boolean {
    const rec = this.meshes.get(key);
    if (rec === undefined) return false;
    this.assets.destroyMesh(rec.meshId);
    this.meshesById.delete(rec.meshId);
    this.meshes.delete(key);
    this.recovery.deleteMesh(key);
    return true;
  }

  removeTexture(key: KernelResourceKey): boolean {
    const id = this.textures.get(key);
    if (id === undefined) return false;
    if (!this.externalTextureKeys.delete(key)) {
      this.assets.destroyTexture(id);
    }
    this.textures.delete(key);
    this.externalImageTexMeta.delete(key);
    this.recovery.deleteTexture(key);
    for (let i = this.pendingMipGenTextures.length - 1; i >= 0; i--) {
      if (this.pendingMipGenTextures[i] === id) {
        this.pendingMipGenTextures.splice(i, 1);
      }
    }
    return true;
  }

  /** Associates an externally owned GPU `TextureId` (such as an offscreen render target) with `key`. */
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void {
    this.textures.set(key, textureId);
    this.externalTextureKeys.add(key);
  }

  /** Detaches an externally owned texture key without destroying the underlying GPU texture. */
  unregisterExternalTexture(key: KernelResourceKey): boolean {
    if (!this.externalTextureKeys.delete(key)) return false;
    return this.textures.delete(key);
  }

  private destroyMaterialVariants(mat: CachedMaterialRecord): void {
    this.materialMetaById.delete(mat.materialId);
    if (mat.skinnedMaterialId !== undefined) this.materialMetaById.delete(mat.skinnedMaterialId);
    if (mat.clipCapMaterialId !== undefined) this.materialMetaById.delete(mat.clipCapMaterialId);
    if (mat.clipCapSkinnedMaterialId !== undefined) {
      this.materialMetaById.delete(mat.clipCapSkinnedMaterialId);
    }
    this.pendingMaterialParamUpdates.destroyMaterialIds(this.assets, [
      mat.materialId,
      mat.skinnedMaterialId,
      mat.clipCapMaterialId,
      mat.clipCapSkinnedMaterialId,
    ]);
  }

  removeMaterial(key: KernelResourceKey): boolean {
    const rec = this.materials.get(key);
    if (rec === undefined) return false;
    if (this.supportsScene4Bgl) {
      this.destroyMaterialVariants(rec);
    }
    this.materials.delete(key);
    this.alphaHashMaterials.delete(key);
    this.alphaToCoverageMaterials.delete(key);
    this.unfoggedOpaqueMaterials.delete(key);
    this.clipMaterials.delete(key);
    this.clipShadowMaterials.delete(key);
    this.recovery.deleteMaterial(key);
    return true;
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError> {
    this.objects.dynamicShadowChanges.markUnbounded();
    this.internalShadowCastersRevision += 1;
    if (this.assets.setSkinJoints === undefined) return ok(undefined);
    return this.assets.setSkinJoints(slotOffset, jointMatrices);
  }

  /**
   * Allocates or updates a named GPU skinning joint palette and returns its 1-based slot index
   * (`0` means unskinned), usable via `obj.skinKey` or `obj.skinSlot`.
   */
  setSkinPalette(
    skinKey: KernelResourceKey,
    matrices: Float32Array,
    jointCount = Math.floor(matrices.length / 16),
  ): number {
    if (jointCount <= 0) return 0;
    const needed = jointCount * 16;
    let entry = this.skinPalettes.get(skinKey);
    if (entry === undefined || entry.jointCount < jointCount) {
      entry = {
        offset: this.nextSkinJointOffset,
        jointCount,
        matrices: new Float32Array(needed),
      };
      this.nextSkinJointOffset += jointCount;
      this.skinPalettes.set(skinKey, entry);
    }
    entry.matrices.set(matrices.subarray(0, needed));
    this.setSkinJoints(entry.offset, entry.matrices.subarray(0, needed));
    return entry.offset + 1;
  }

  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    revision?: number,
  ): Result<boolean, KernelError> {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (this.uiDynamicTexId === undefined) {
      const created = this.assets.createDynamicTexture({
        width: w,
        height: h,
        format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
        label: 'standard.ui-overlay',
      });
      if (!created.ok) return created;
      this.uiDynamicTexId = created.value;
    }
    const rev = revision ?? this.uiRevision + 1;
    this.uiRevision = rev;
    const up = this.assets.uploadDynamicTexture(this.uiDynamicTexId, rev, w, h, rgbaBytes);
    if (!up.ok) return up;
    this.recovery.saveUiOverlay(w, h, rgbaBytes, rev);
    if (!this.uiOverlayActive) {
      this.uiOverlayActive = true;
      this.graphCache.invalidate();
    }
    return up;
  }

  clearUiOverlay(): void {
    this.recovery.clearUiOverlay();
    if (this.uiOverlayActive) {
      this.uiOverlayActive = false;
      this.graphCache.invalidate();
    }
  }

  setDebugLines(vertices: Float32Array | null): Result<void, KernelError> {
    if (vertices === null || vertices.length < 7) {
      this.recovery.saveDebugLines(null);
      if (this.debugLineVertexCount > 0) {
        this.debugLineVertexCount = 0;
        this.graphCache.invalidate();
      }
      return ok(undefined);
    }
    const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
    if (this.debugLineBuffer === undefined || bytes.byteLength > this.debugLineCapacityBytes) {
      if (this.debugLineBuffer !== undefined) this.assets.destroyBuffer(this.debugLineBuffer);
      const cap = Math.max(4096, bytes.byteLength * 2);
      const created = this.assets.createBuffer(
        { size: cap, usage: GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST, label: 'standard.debug-lines' },
        bytes,
      );
      if (!created.ok) return created;
      this.debugLineBuffer = created.value;
      this.debugLineCapacityBytes = cap;
    } else {
      const w = this.assets.writeBuffer(this.debugLineBuffer, 0, bytes);
      if (!w.ok) return w;
    }
    this.recovery.saveDebugLines(vertices);
    const hadLines = this.debugLineVertexCount > 0;
    this.debugLineVertexCount = Math.floor(vertices.length / 7);
    if (!hadLines && this.debugLineVertexCount > 0) this.graphCache.invalidate();
    return ok(undefined);
  }

  clearDebugLines(): void {
    this.recovery.saveDebugLines(null);
    if (this.debugLineVertexCount > 0) {
      this.debugLineVertexCount = 0;
      this.graphCache.invalidate();
    }
  }

  private flushPendingMaterialRebinds(): void {
    if (this.pendingMaterialRebinds.size === 0) return;
    for (const tracked of this.objects.rows.values()) {
      if (!this.pendingMaterialRebinds.has(tracked.materialKey)) continue;
      const meshRec = this.meshes.get(tracked.meshKey);
      const matRec = this.materials.get(tracked.materialKey);
      if (meshRec === undefined || matRec === undefined) continue;
      const nextMatId = this.resolveMaterialIdForMesh(matRec, meshRec.skinned);
      if (tracked.materialId !== nextMatId) {
        tracked.materialId = nextMatId;
        this.objects.upserts.push(tracked);
      }
    }
    this.pendingMaterialRebinds.clear();
  }

  private encodeSnapshotDelta(input: KernelStandardFrameInput) {
    this.syncClipCapsState(input.camera);
    const scene = this.objects;
    scene.begin();
    for (const obj of input.objects) this.syncObject(obj);
    scene.finishSnapshot();
    this.pendingMaterialRebinds.clear();
    return this.finishEncodedDelta(input);
  }

  private encodeIncrementalDelta(input: KernelStandardIncrementalFrameInput) {
    this.syncClipCapsState(input.camera);
    const scene = this.objects;
    scene.begin();
    if (input.removedEntityIds !== undefined) {
      for (const id of input.removedEntityIds) scene.remove(id);
    }
    if (input.upserts !== undefined) {
      for (const obj of input.upserts) this.syncObject(obj);
    }
    const {
      dirtyTransformEntityIds: ids,
      dirtyTransformMatrices: mats,
      dirtyTransformCount = 0,
    } = input;
    if (ids && mats) scene.moveBatch(ids, mats, dirtyTransformCount);
    this.flushPendingMaterialRebinds();
    return this.finishEncodedDelta(input);
  }

  private finishEncodedDelta(input: Omit<KernelStandardFrameInput, 'objects'>) {
    const scene = this.objects;
    this.lastDirtyTransformCount = scene.transforms.length;
    this.lastUpsertCount = scene.upserts.length;
    this.lastRemoveCount = scene.removed.length;
    const writer = this.kernel.beginSceneDelta?.();
    if (writer !== undefined) {
      this.publication.begin(writer, input.elapsedSeconds, input.deltaSeconds);
      scene.write(writer);
      this.pendingMaterialParamUpdates.flushToWriter(writer);
      this.publication.lights(writer, input.lights);
    }
    return {
      writer,
      hasDelta: writer !== undefined && writer.byteLength > SCENE_DELTA_HEADER_BYTES,
      hasTransparent: scene.transparent > 0,
      skinnedCount: scene.skinned,
      hasSceneEdits:
        scene.upserts.length > 0 ||
        scene.removed.length > 0 ||
        scene.transforms.length > 0 ||
        scene.skinned > 0,
    };
  }

  private syncSceneDelta(input: KernelStandardFrameInput): Result<
    {
      readonly hasTransparent: boolean;
      readonly skinnedCount: number;
      readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
    },
    KernelError
  > {
    if (!this.supportsScene4Bgl) {
      return ok(
        collectUniformFallbackDraws(
          input.objects,
          this.meshes,
          this.materials,
          isCameraClipCapsActive(input.camera),
          this.skinPalettes,
        ),
      );
    }

    const kernel = this.kernel;
    if (!kernel.beginSceneDelta || !kernel.commitSceneDelta) {
      return ok({ hasTransparent: false, skinnedCount: 0, fallbackDraws: [] });
    }
    const retry = this.publication.retry(kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeSnapshotDelta(input);
    if (encoded.writer !== undefined && encoded.hasDelta) {
      const committed = kernel.commitSceneDelta(encoded.writer);
      if (!committed.ok) {
        this.publication.reject(encoded.writer);
        return committed;
      }
      this.publication.accept(encoded.writer);
    }
    this.acceptObjectChanges();
    return ok({
      hasTransparent: encoded.hasTransparent,
      skinnedCount: encoded.skinnedCount,
      fallbackDraws: [],
    });
  }

  private acceptObjectChanges(): void {
    const scene = this.objects;
    if (scene.upserts.length || scene.removed.length || scene.transforms.length || scene.skinned) {
      this.internalShadowCastersRevision++;
    }
  }

  private syncObjectDrawParams(
    row: ReturnType<KernelSceneObjects['update']>,
    obj: KernelStandardRenderObjectInput,
    skinSlot: number,
  ): void {
    const skinLocal = obj.skinInLocalSpace === true || obj.skinAffinePoint === true;
    const invChannels = encodeInvertedChannelMask(obj.lightingChannels);
    const paramX = obj.lodFade ?? 0;
    if (paramX !== 0) this.ensureDiscardFeaturesActive();
    if (obj.drawParams !== undefined) {
      this.objects.updateParams(
        row,
        obj.drawParams,
        skinLocal ? 1 : (obj.drawParams[6] ?? 0),
        skinSlot || (obj.drawParams[7] ?? 0),
        invChannels,
        paramX,
      );
      return;
    }
    this.objects.updateParams(row, obj.tint, skinLocal ? 1 : 0, skinSlot, invChannels, paramX);
  }

  private syncObject(obj: KernelStandardRenderObjectInput): void {
    const mesh = this.meshes.get(obj.meshKey);
    const mat = this.materials.get(obj.materialKey);
    if (!mesh || !mat) return;
    const namedSkin = obj.skinKey !== undefined ? this.skinPalettes.get(obj.skinKey) : undefined;
    const skinSlot = obj.skinSlot ?? (namedSkin === undefined ? 0 : namedSkin.offset + 1);
    const baseQueue = obj.queue ?? mat.queue;
    const transparent = mat.transparent || baseQueue > 2500;
    const queue =
      mesh.skinned && mat.input.customShadowShaderKey === undefined
        ? this.resolveSkinnedQueueForBase(baseQueue, transparent)
        : baseQueue;
    const materialId = this.resolveMaterialIdForMesh(mat, mesh.skinned);
    const isSurfaceTopology =
      mat.input.primitiveTopology === undefined || mat.input.primitiveTopology === 'triangle-list';
    const row = this.objects.update(
      obj,
      mesh.meshId,
      materialId,
      mesh,
      sceneObjectFlags(
        obj,
        transparent,
        mat.canDiscard,
        obj.castShadow !== false && !transparent && isSurfaceTopology,
      ),
      queue,
      skinSlot,
      mesh.skinned,
    );
    this.syncObjectDrawParams(row, obj, skinSlot);
  }

  /**
   * Returns the single-tile `[0..1]x[0..1]` `DEPTH32_FLOAT` texture for the primary directional
   * shadow caster (aliasing `cachedShadowTextureId` directly on 1x1 layouts or returning the
   * extracted tile-0 texture on tiled atlases).
   */
  getPrimaryDirShadowTexture():
    | { readonly textureId: TextureId; readonly width: number; readonly height: number }
    | undefined {
    return this.passes.getPrimaryDirShadowTexture();
  }

  /** Resolves the GPU `s_objects` slot index (`RenderObjectId`) for a registered scene entity id. */
  getSceneObjectId(entityId: number): number | undefined {
    return this.objects.getObjectId(entityId);
  }

  /**
   * Ensures a persistent single-sample `DEPTH32_FLOAT` opaque-scene depth snapshot texture
   * matching `(width, height)` for transparent materials sampling viewport depth.
   */
  ensureOpaqueDepthSnapshotTexture(width: number, height: number): Result<TextureId, KernelError> {
    return this.opaqueDepthSnapshot.ensure(
      this.assets,
      width,
      height,
      'standard.opaque-depth-snapshot',
    );
  }

  /**
   * Ensures a persistent single-sample linear-HDR opaque-scene color snapshot texture
   * matching `(width, height)` for transparent materials sampling viewport color.
   */
  ensureOpaqueColorSnapshotTexture(width: number, height: number): Result<TextureId, KernelError> {
    return this.opaqueColorSnapshot.ensure(
      this.assets,
      width,
      height,
      'standard.opaque-color-snapshot',
      gpuTextureFormatToCode(this.hdrFormat),
      0x04 | 0x10 | 0x02,
    );
  }

  renderFrame(input: KernelStandardFrameInput): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const syncRes = this.syncSceneDelta(input);
    if (!syncRes.ok) return syncRes;
    return this.renderPreparedFrame(
      input,
      syncRes.value.hasTransparent,
      syncRes.value.skinnedCount,
      syncRes.value.fallbackDraws,
    );
  }

  private aggregateSceneSourceState(
    baseHasTransparent: boolean,
    baseSkinnedCount: number,
    baseFallbackDraws: readonly KernelUniformFallbackDraw[] | undefined,
  ): {
    readonly hasTransparent: boolean;
    readonly skinnedCount: number;
    readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
  } {
    let hasTransparent = baseHasTransparent || this.objects.transparent > 0;
    let skinnedCount = baseSkinnedCount + this.objects.skinned;
    let fallbackDraws: KernelUniformFallbackDraw[] | readonly KernelUniformFallbackDraw[] =
      baseFallbackDraws ?? [];
    for (const source of this.sceneSources.values()) {
      if (source.hasTransparent) hasTransparent = true;
      skinnedCount += source.skinnedObjectCount;
      if (!this.supportsScene4Bgl && source.fallbackDraws.length > 0) {
        if (fallbackDraws === baseFallbackDraws || fallbackDraws.length === 0) {
          fallbackDraws = [...fallbackDraws, ...source.fallbackDraws];
        } else {
          (fallbackDraws as KernelUniformFallbackDraw[]).push(...source.fallbackDraws);
        }
      }
    }
    return { hasTransparent, skinnedCount, fallbackDraws };
  }

  /**
   * Renders a frame whose `FXK1 SceneDelta` was already committed directly to `kernel`
   * by an external scene owner (such as `ThreeDirectSceneSink`), avoiding redundant object diffing.
   * Automatically aggregates any attached `KernelSceneSource` partitions into the same frame.
   */
  renderExternalSceneFrame(
    input: KernelStandardExternalSceneFrameInput,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderExternalSceneFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const agg = this.aggregateSceneSourceState(
      input.hasTransparent,
      input.skinnedObjectCount ?? 0,
      input.fallbackDraws,
    );
    return this.renderPreparedFrame(input, agg.hasTransparent, agg.skinnedCount, agg.fallbackDraws);
  }

  /**
   * Non-blocking pipelined counterpart of `renderExternalSceneFrame`. Coalesces any staged
   * partition `SceneDelta` with frustum/shadow culls and recorded frame commands into a single
   * `submitPipelinedFrameAsync` FIFO handoff to the dedicated render thread.
   * Falls back to synchronous `renderPreparedFrame` whenever async pipelining is unsupported,
   * readback is requested, or uniform fallback draws are present.
   */
  private canUsePipelinedExternalAsync(
    input: KernelStandardExternalSceneFrameInput,
    fallbackDrawCount: number,
  ): boolean {
    if (!this.supportsPipelinedAsync || fallbackDrawCount > 0) return false;
    if (
      input.readbackTicketId !== undefined ||
      input.hdrReadbackTicketId !== undefined ||
      input.ldrReadbackTicketId !== undefined ||
      input.visibleSurfaceReadbackTicketId !== undefined
    ) {
      return false;
    }
    const hasExtraWork =
      (input.snapshotCopies !== undefined && input.snapshotCopies.length > 0) ||
      (input.extraReadbacks !== undefined && input.extraReadbacks.length > 0);
    if (hasExtraWork) return false;
    return (
      this.kernel.preparePipelinedRecorder !== undefined &&
      this.kernel.submitPipelinedFrameAsync !== undefined
    );
  }

  submitExternalSceneFrameAsync(
    input: KernelStandardExternalSceneFrameInput,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.submitExternalSceneFrameAsync',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const agg = this.aggregateSceneSourceState(
      input.hasTransparent,
      input.skinnedObjectCount ?? 0,
      input.fallbackDraws,
    );
    const kernel = this.kernel;
    if (
      !this.canUsePipelinedExternalAsync(input, agg.fallbackDraws.length) ||
      kernel.preparePipelinedRecorder === undefined ||
      kernel.submitPipelinedFrameAsync === undefined
    ) {
      return this.renderPreparedFrame(
        input,
        agg.hasTransparent,
        agg.skinnedCount,
        agg.fallbackDraws,
      );
    }

    let stagedDelta = this.stagedPartitionDelta;
    const stagedShadow = this.stagedPartitionShadowChanged;
    this.stagedPartitionDelta = undefined;
    this.stagedPartitionShadowChanged = false;
    if (this.pendingMaterialParamUpdates.size > 0) {
      if (stagedDelta === undefined && kernel.beginSceneDelta !== undefined) {
        stagedDelta = kernel.beginSceneDelta();
        this.publication.begin(stagedDelta);
      }
      if (stagedDelta !== undefined) {
        this.pendingMaterialParamUpdates.flushToWriter(stagedDelta);
      } else {
        this.pendingMaterialParamUpdates.flushDirect(this.assets);
      }
    }

    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const hadShadowAtlasBeforeFrame = this.passes.snapshotPrevShadowStateForPlanar(
      input.planarCaptures,
    );
    const shadowRev = this.internalShadowCastersRevision + (stagedShadow ? 1 : 0);
    const prepRes = this.passes.prepareFrameGraph(
      input,
      width,
      height,
      agg.hasTransparent,
      shadowRev,
      false,
      agg.skinnedCount > 0,
    );
    if (!prepRes.ok) {
      if (stagedDelta !== undefined) this.publication.reject(stagedDelta);
      return prepRes;
    }
    const prepared = prepRes.value;
    const frameId = ++this.framesSubmitted;
    const rec = kernel.preparePipelinedRecorder(frameId, width, height);
    this.flushPendingMipGens(rec);

    const { culls, mainCullId, shadowCullIds, planarCullIds } = this.passes.buildPipelinedCulls(
      prepared.sh.renderShadowPass,
      prepared.sh.cascadeCount,
      input.camera,
      input.skipScene4BglDraw === true,
      input.planarCaptures,
    );
    this.passes.recordPlanarCapturePasses(
      rec,
      input,
      prepared,
      planarCullIds,
      hadShadowAtlasBeforeFrame,
    );
    const framePayload = this.passes.buildPipelineFramePayload(
      input,
      rec,
      width,
      height,
      prepared,
      mainCullId,
      shadowCullIds,
      agg.skinnedCount,
      [],
    );
    this.labelPasses(prepared.graph);
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds);

    const submitted = kernel.submitPipelinedFrameAsync(rec, {
      ...(stagedDelta !== undefined ? { delta: stagedDelta } : {}),
      culls,
    });
    if (!submitted.ok) {
      if (stagedDelta !== undefined) this.publication.reject(stagedDelta);
      return submitted;
    }
    if (stagedDelta !== undefined) this.publication.accept(stagedDelta);
    if (stagedShadow) this.internalShadowCastersRevision++;
    this.historyPool.advanceFrame();
    const asyncReceipt = buildAsyncExternalReceipt(submitted.value, this.publication.revision);
    const graphMerged = prepared.graph.getLastMergedPassCount();
    return ok(
      graphMerged > 0
        ? { ...asyncReceipt, mergedPassCount: asyncReceipt.mergedPassCount + graphMerged }
        : asyncReceipt,
    );
  }

  /**
   * Renders a single unified frame across all committed `KernelSceneSource` partitions
   * (e.g. Native ECS + Three.js Direct) using one explicit camera/environment/post authority.
   */
  renderCompositeFrame(
    input: KernelStandardCompositeFrameInput,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderCompositeFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    this.syncClipCapsState(input.camera);
    const lightsCommit = this.commitPartitionedDelta(
      (writer) => {
        if (this.pendingMaterialRebinds.size === 0) return;
        for (const source of this.sceneSources.values()) {
          source.rebindMaterials(this.pendingMaterialRebinds, writer);
        }
        this.pendingMaterialRebinds.clear();
      },
      {
        elapsedSeconds: input.elapsedSeconds,
        deltaSeconds: input.deltaSeconds,
        lights: input.lights,
      },
    );
    if (!lightsCommit.ok) return lightsCommit;
    const normalizedInput = input.lights === undefined ? { ...input, lights: [] } : input;
    const agg = this.aggregateSceneSourceState(
      normalizedInput.hasTransparent === true,
      normalizedInput.skinnedObjectCount ?? 0,
      normalizedInput.fallbackDraws,
    );
    return this.renderPreparedFrame(
      normalizedInput,
      agg.hasTransparent,
      agg.skinnedCount,
      agg.fallbackDraws,
    );
  }

  private flushPendingMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
  ): void {
    if (this.pendingMipGenTextures.length === 0) return;
    for (let i = 0; i < this.pendingMipGenTextures.length; i++) {
      rec.generateMips(this.pendingMipGenTextures[i] as TextureId);
    }
    this.pendingMipGenTextures.length = 0;
  }

  private emitPostMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
    ids: readonly TextureId[] | undefined,
  ): void {
    if (ids === undefined || ids.length === 0) return;
    for (let i = 0; i < ids.length; i++) {
      rec.generateMips(ids[i] as TextureId);
    }
  }

  /**
   * Computes current-frame shadow matrices and ensures the persistent shadow atlas texture exists
   * so custom GLSL / hooked materials drawn in `standard-forward-opaque` can sample the same atlas.
   */
  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
  ): KernelStandardShadowAtlasState | undefined {
    return this.passes.prepareShadowAtlas(camera, lights);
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
    return this.passes.getLastForwardScreenShadowState();
  }

  private resolveFrameShaders(
    directTargetOutput: boolean,
    directMergedPass: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
    hasColorLut: boolean,
    useAeTex: boolean,
  ): KernelStandardPipelineFrame['shaders'] {
    return this.passes.resolveFrameShaders(
      directTargetOutput,
      directMergedPass,
      activeSceneFormats,
      forceWitnessRgba8,
      hasColorLut,
      useAeTex,
    );
  }

  private syncVisibleSurfaceFrame(
    vs: KernelVisibleSurfaceData | undefined,
    deferredPath: boolean,
    geometryLane: 'automatic' | 'direct' | undefined,
    width: number,
    height: number,
    camera?: KernelStandardCameraInput | undefined,
    needsTemporalUpload?: boolean | undefined,
  ): void {
    if (vs === undefined) {
      if (needsTemporalUpload === true && this.supportsScene4Bgl) {
        this.temporalObjectTracker.sync(
          this.objects,
          this.sceneSources.values(),
          camera,
          this.assets,
          () => {
            this.commitPartitionedDelta((writer) => this.objects.write(writer));
          },
        );
      }
      return;
    }
    if (!deferredPath && needsTemporalUpload !== true) return;
    for (const src of this.sceneSources.values()) {
      src.syncVisibleSurfaceCandidates(vs.candidateByObjectId);
    }
    const f32 = new Float32Array(
      vs.temporalViewBytes.buffer,
      vs.temporalViewBytes.byteOffset,
      Math.floor(vs.temporalViewBytes.byteLength / 4),
    );
    const twoPhase =
      geometryLane !== 'direct' && f32.length >= 32
        ? {
            width,
            height,
            currVp: f32.subarray(0, 16),
            prevVp: f32.subarray(16, 32),
            resetHzb: vs.resetHzb === true,
          }
        : undefined;
    this.assets.uploadVisibleSurfaceData?.(
      vs.visibleSurfaceRows,
      vs.prevObjectsBytes,
      vs.temporalViewBytes,
      twoPhase,
    );
  }

  private supportsHzbOcclusion(): boolean {
    return (
      this.supportsScene4Bgl && typeof this.kernel.assets?.uploadOcclusionCullingData === 'function'
    );
  }

  private resolveDirectRowObject = (objectId: number): DirectRowIndirectObjectInfo | undefined => {
    let row = this.objects.getByObjectId(objectId);
    if (row === undefined) {
      for (const src of this.sceneSources.values()) {
        row = src.getObjectByObjectId(objectId);
        if (row !== undefined) break;
      }
    }
    return row;
  };

  private encodeDirectRowIndirectDraws = (
    pass: KernelGraphRasterEncoder,
    opts: DirectRowIndirectDrawOptions,
  ): boolean => {
    const rowToObjectId = this.assets.getSceneRowToObjectId?.();
    if (rowToObjectId === undefined) return false;
    return this.directRowIndirect.encodeDraws(
      pass,
      opts,
      rowToObjectId,
      this.resolveDirectRowObject,
      this.meshesById,
      this.materialMetaById,
    );
  };

  private resolveOcclusionBoundsRow = (objectId: number): OcclusionBoundsRowSource | undefined => {
    let row = this.objects.getByObjectId(objectId);
    if (row === undefined) {
      for (const src of this.sceneSources.values()) {
        row = src.getObjectByObjectId(objectId);
        if (row !== undefined) break;
      }
    }
    if (row === undefined) return undefined;
    const scratch = this.occlusionRowScratch;
    scratch.world = row.world;
    scratch.worldOffset = row.offset;
    scratch.boundsMin = row.localBoundsMin;
    scratch.boundsMax = row.localBoundsMax;
    scratch.frustumCulled = (row.objFlags & 8) !== 0; // OBJ_FLAG_FRUSTUM_CULLED
    scratch.bypassOcclusion = row.skinned || row.skinSlot !== 0;
    return scratch;
  };

  private syncOcclusionCullingFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    active: boolean,
    width: number,
    height: number,
  ): void {
    this.occlusionFramePrepared = false;
    if (!active) {
      return;
    }
    const rowToObjectId = this.assets.getSceneRowToObjectId?.();
    if (rowToObjectId === undefined) return;
    const scale =
      input.renderScale !== undefined && input.renderScale < 0.999
        ? Math.max(0.5, Math.min(1, Math.round(input.renderScale * 100) / 100))
        : 1;
    const hzbW = Math.max(1, Math.round(width * scale));
    const hzbH = Math.max(1, Math.round(height * scale));
    const sizeChanged = hzbW !== this.occlusionLastWidth || hzbH !== this.occlusionLastHeight;
    this.occlusionLastWidth = hzbW;
    this.occlusionLastHeight = hzbH;
    const prep = this.occlusionBoundsTable.prepare(
      rowToObjectId,
      this.resolveOcclusionBoundsRow,
      input.camera.viewProj,
      sizeChanged,
    );
    this.assets.uploadOcclusionCullingData?.(prep.bytes, prep.byteLength, {
      width: hzbW,
      height: hzbH,
      currVp: prep.currVp,
      prevVp: prep.prevVp,
      resetHzb: prep.resetHzb,
      frustumCullEnabled: true,
    });
    this.occlusionFramePrepared = true;
  }

  /** Returns the active GPU HZB occlusion controller when supported by the backend. */
  getHzbController(): KernelHzbController | undefined {
    return this.kernel.assets?.getHzbController?.();
  }

  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    forceWitnessRgba8 = false,
  ): Result<FrameSubmitReceipt, KernelError> {
    const flushed = this.flushStagedSceneDelta();
    if (!flushed.ok) return flushed;
    const flushedMatParams = this.pendingMaterialParamUpdates.flushSync(
      this.kernel,
      this.publication,
      this.assets,
    );
    if (!flushedMatParams.ok) return flushedMatParams;
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);

    this.passes.updateClusterLightingForFrame(input, width, height);

    if (!this.supportsScene4Bgl) {
      this.passes.selectFallbackDraws(fallbackDraws, input.camera);
      fallbackDraws = this.passes.visibleFallbackDraws;
      hasTransparent = this.passes.transparentFallbackDraws.length > 0;
    }

    const hadShadowAtlasBeforeFrame = this.passes.snapshotPrevShadowStateForPlanar(
      input.planarCaptures,
    );
    const prepRes = this.passes.prepareFrameGraph(
      input,
      width,
      height,
      hasTransparent,
      undefined,
      forceWitnessRgba8,
      skinnedObjectCount > 0,
    );
    if (!prepRes.ok) return prepRes;
    const prepared = prepRes.value;

    const frameId = ++this.framesSubmitted;
    const recRes = this.kernel.beginFrame(frameId, width, height);
    if (!recRes.ok) return recRes;
    const rec = recRes.value;
    this.flushPendingMipGens(rec);

    const skip4Bgl = input.skipScene4BglDraw === true;
    const cullsRes = skip4Bgl
      ? ok({
          mainCullId: 1 as CullId,
          shadowCullIds: [] as readonly CullId[],
          planarCullIds: [] as readonly CullId[],
        })
      : runStandardFrameCulls(
          this.kernel,
          this.supportsScene4Bgl,
          prepared.sh.renderShadowPass,
          prepared.sh.cascadeCount,
          this.passes.cascadeCullVps,
          this.passes.cascadeCamPositions,
          this.passes.cascadeLayerMasks,
          input.camera,
          input.planarCaptures,
        );
    if (!cullsRes.ok) return cullsRes;

    this.passes.recordPlanarCapturePasses(
      rec,
      input,
      prepared,
      cullsRes.value.planarCullIds,
      hadShadowAtlasBeforeFrame,
    );
    const framePayload = this.passes.buildPipelineFramePayload(
      input,
      rec,
      width,
      height,
      prepared,
      cullsRes.value.mainCullId,
      cullsRes.value.shadowCullIds,
      skinnedObjectCount,
      fallbackDraws,
    );
    this.labelPasses(prepared.graph);
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds);
    const receipt = this.kernel.submitFrame(rec);
    if (receipt.ok) {
      this.historyPool.advanceFrame();
      if (this.occlusionFramePrepared) {
        this.occlusionBoundsTable.commitFrame();
        this.occlusionFramePrepared = false;
      }
      const graphMerged = prepared.graph.getLastMergedPassCount();
      if (graphMerged > 0) {
        return ok({
          ...receipt.value,
          mergedPassCount: receipt.value.mergedPassCount + graphMerged,
        });
      }
    } else if (this.occlusionFramePrepared) {
      this.occlusionBoundsTable.discardPreparedFrame();
      this.occlusionFramePrepared = false;
    }
    return receipt;
  }

  getLastClusterLightingStats(): KernelClusterLightingStats {
    return this.passes.getLastClusterLightingStats();
  }

  getLastClusterFallbackUpload(): {
    readonly writeBytes: number;
    readonly rows: number;
    readonly rowBytes: number;
    readonly generation: number;
  } {
    return this.passes.getLastClusterFallbackUpload();
  }

  private submitEncodedFrameSyncFallback(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    encoded: ReturnType<KernelStandardSceneRenderer['finishEncodedDelta']>,
  ): Result<number, KernelError> {
    const kernel = this.kernel;
    if (encoded.writer !== undefined && encoded.hasDelta && kernel.commitSceneDelta) {
      const committed = kernel.commitSceneDelta(encoded.writer);
      if (!committed.ok) {
        this.publication.reject(encoded.writer);
        return committed;
      }
      this.publication.accept(encoded.writer);
    }
    this.acceptObjectChanges();
    const rendered = this.renderPreparedFrame(
      input,
      encoded.hasTransparent,
      encoded.skinnedCount,
      [],
    );
    return rendered.ok ? ok(rendered.value.frameId) : rendered;
  }

  private submitEncodedFrameAsync(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    encoded: ReturnType<KernelStandardSceneRenderer['finishEncodedDelta']>,
  ): Result<number, KernelError> {
    const kernel = this.kernel;
    if (!kernel.preparePipelinedRecorder || !kernel.submitPipelinedFrameAsync) {
      return this.submitEncodedFrameSyncFallback(input, encoded);
    }

    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const hadShadowAtlasBeforeFrame = this.passes.snapshotPrevShadowStateForPlanar(
      input.planarCaptures,
    );
    const shadowRev = this.internalShadowCastersRevision + (encoded.hasSceneEdits ? 1 : 0);
    const prepRes = this.passes.prepareFrameGraph(
      input,
      width,
      height,
      encoded.hasTransparent,
      shadowRev,
      false,
      encoded.skinnedCount > 0,
    );
    if (!prepRes.ok) {
      if (encoded.writer !== undefined && encoded.hasDelta) this.publication.reject(encoded.writer);
      return prepRes;
    }
    const prepared = prepRes.value;
    const frameId = ++this.framesSubmitted;
    const rec = kernel.preparePipelinedRecorder(frameId, width, height);
    this.flushPendingMipGens(rec);

    const { culls, mainCullId, shadowCullIds, planarCullIds } = this.passes.buildPipelinedCulls(
      prepared.sh.renderShadowPass,
      prepared.sh.cascadeCount,
      input.camera,
      input.skipScene4BglDraw === true,
      input.planarCaptures,
    );
    this.passes.recordPlanarCapturePasses(
      rec,
      input,
      prepared,
      planarCullIds,
      hadShadowAtlasBeforeFrame,
    );
    const framePayload = this.passes.buildPipelineFramePayload(
      input,
      rec,
      width,
      height,
      prepared,
      mainCullId,
      shadowCullIds,
      encoded.skinnedCount,
      [],
    );
    this.labelPasses(prepared.graph);
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds);

    const submitted = kernel.submitPipelinedFrameAsync(rec, {
      ...(encoded.writer !== undefined && encoded.hasDelta ? { delta: encoded.writer } : {}),
      culls,
    });
    if (!submitted.ok) {
      if (encoded.writer !== undefined && encoded.hasDelta) this.publication.reject(encoded.writer);
      return submitted;
    }
    if (encoded.writer !== undefined && encoded.hasDelta) this.publication.accept(encoded.writer);
    this.acceptObjectChanges();
    this.historyPool.advanceFrame();
    return submitted;
  }

  /**
   * Non-blocking pipelined frame submission using a full snapshot object list (diffed incrementally
   * into an FXK1 SceneDelta and executed on the render thread when supported).
   */
  submitFrameAsync(input: KernelStandardFrameInput): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.submitFrameAsync',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (!this.supportsScene4Bgl) {
      const rendered = this.renderFrame(input);
      return rendered.ok ? ok(rendered.value.frameId) : rendered;
    }
    const flushed = this.flushStagedSceneDelta();
    if (!flushed.ok) return flushed;
    const retry = this.publication.retry(this.kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeSnapshotDelta(input);
    return this.submitEncodedFrameAsync(input, encoded);
  }

  /**
   * Non-blocking pipelined frame submission from an incremental ECS delta (upserts, removals, and
   * dirty transform matrices only), avoiding O(N) unchanged-entity scans on the main thread.
   */
  submitIncrementalFrameAsync(
    input: KernelStandardIncrementalFrameInput,
  ): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.submitIncrementalFrameAsync',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const flushed = this.flushStagedSceneDelta();
    if (!flushed.ok) return flushed;
    const retry = this.publication.retry(this.kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeIncrementalDelta(input);
    return this.submitEncodedFrameAsync(input, encoded);
  }

  /**
   * Executes one deterministic synchronous frame to an `rgba8unorm` target and returns both the
   * `FrameSubmitReceipt` and readback RGBA8 pixels for visual/pixel-witness verification.
   */
  renderWitnessFrame(
    input: KernelStandardFrameInput,
  ): Result<KernelStandardWitnessFrameResult, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderWitnessFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (this.kernel.readbackTicketSync === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.renderWitnessFrame',
        'kernel with synchronous readbackTicketSync support',
        'use renderFrame({ readbackTicketId }) + await readbackTicket() on async WebGPU/WASM kernels',
      );
    }
    const syncRes = this.syncSceneDelta(input);
    if (!syncRes.ok) return syncRes;
    const ticketId = this.nextWitnessTicketId++;
    const receiptRes = this.renderPreparedFrame(
      { ...input, readbackTicketId: ticketId },
      syncRes.value.hasTransparent,
      syncRes.value.skinnedCount,
      syncRes.value.fallbackDraws,
      true,
    );
    if (!receiptRes.ok) return receiptRes;
    const imageRes = this.kernel.readbackTicketSync(ticketId);
    if (!imageRes.ok) return imageRes;
    return ok({ receipt: receiptRes.value, image: imageRes.value });
  }

  /**
   * Recovers from GPU device loss: recreates the backend device, rebuilds builtin resources,
   * clears GPU handles, and replays all retained assets (`retainForRecovery: true`).
   */
  recover(): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.recover',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (this.kernel.recoverDevice === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.recover',
        'kernel with recoverDevice support',
        'backend does not expose recoverDevice',
      );
    }
    const genRes = this.kernel.recoverDevice();
    if (!genRes.ok) return genRes;

    this.directRowIndirect.resetForRecovery();
    const capabilities: StandardResourceCapabilities = {
      supportsCubeArrayDepth: this.supportsCubeArrayDepth,
      float16Filterable: this.float16Filterable,
      r16floatRenderable: this.r16floatRenderable,
      rg16floatRenderable: this.rg16floatRenderable,
      rgba16floatRenderable: this.rgba16floatRenderable,
      supportsStorageTexture: this.supportsStorageTexture,
    };
    const builtinRes = createStandardResources(
      this.directRowIndirect.wrapAssets(this.assets),
      this.supportsScene4Bgl,
      this.hdrFormat,
      this.outputFormat,
      this.uiOverlayStraight,
      this.specularAaWgsl,
      this.environmentMultiScatteringWgsl,
      this.bloomFormat,
      this.supportsForwardExtras,
      this.supportsCompute,
      capabilities,
    );
    if (!builtinRes.ok) return builtinRes;
    this.resources = builtinRes.value;
    this.assets.setScenePlanarReflection?.(0, 0);
    this.biasedPbrShaders.clear();
    this.alphaToCoverageMaterials.clear();
    this.unfoggedOpaqueMaterials.clear();

    const savedCustomShaders = new Map(this.customShaders);
    const wasUiActive = this.uiOverlayActive;
    this.meshes.clear();
    this.meshesById.clear();
    this.materialMetaById.clear();
    this.textures.clear();
    this.externalTextureKeys.clear();
    this.samplers.clear();
    this.materials.clear();
    this.customShaders.clear();
    this.pendingMaterialRebinds.clear();
    this.pendingMaterialParamUpdates.clear();
    this.skinPalettes.clear();
    this.nextSkinJointOffset = 0;
    this.objects.clear();
    this.occlusionBoundsTable.clear();
    this.occlusionFramePrepared = false;
    this.occlusionLastWidth = 0;
    this.occlusionLastHeight = 0;
    this.publication.clear();
    this.pendingMipGenTextures.length = 0;
    this.opaqueDepthSnapshot.reset();
    this.opaqueColorSnapshot.reset();
    this.passes.resetForRecovery();
    this.uiDynamicTexId = undefined;
    this.uiOverlayActive = false;
    this.debugLineBuffer = undefined;
    this.debugLineCapacityBytes = 0;
    this.debugLineVertexCount = 0;
    this.graphCache.invalidate();

    const replayRes = this.recovery.replay(this, savedCustomShaders, wasUiActive);
    if (!replayRes.ok) return replayRes;
    return genRes;
  }

  flush(): Result<void, KernelError> {
    return this.kernel.flush ? this.kernel.flush() : ok(undefined);
  }

  /** Registers an optional host callback invoked whenever `trimPoolTextures()` reclaims transient memory. */
  setTrimHook(hook: (() => void) | undefined): void {
    this.trimHook = hook;
  }

  private releaseTransientResourcesUnchecked(): void {
    this.historyPool.releaseAll();
    this.passes.releaseTransientResources();
    this.opaqueDepthSnapshot.destroy(this.assets);
    this.opaqueColorSnapshot.destroy(this.assets);
    this.occlusionBoundsTable.resetHistory();
    this.occlusionFramePrepared = false;
    this.trimHook?.();
  }

  private releaseTransientResources(): void {
    if (this.disposed || this.releasingTransientResources) return;
    this.releasingTransientResources = true;
    try {
      this.releaseTransientResourcesUnchecked();
    } finally {
      this.releasingTransientResources = false;
    }
  }

  trimPoolTextures(): Result<number, KernelError> {
    if (this.disposed || this.releasingTransientResources) return ok(0);
    this.releasingTransientResources = true;
    try {
      this.releaseTransientResourcesUnchecked();
      return this.kernel.trimPoolTextures ? this.kernel.trimPoolTextures() : ok(0);
    } finally {
      this.releasingTransientResources = false;
    }
  }

  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>> {
    if (this.kernel.readbackTicket === undefined) {
      return Promise.resolve(
        kernelErr(
          'kernel-capability-unsupported',
          'KernelStandardSceneRenderer.readbackTicket',
          'kernel with readbackTicket support',
          'backend does not expose readbackTicket',
          ticketId,
        ),
      );
    }
    return this.kernel.readbackTicket(ticketId);
  }

  abortInFlightReadbacks(): void {
    this.kernel.abortInFlightReadbacks?.();
  }

  discardReadbackTicket(ticketId: number): void {
    this.kernel.assets?.discardReadbackTicket?.(ticketId);
  }

  resetVisibleSurfaceHzb(): void {
    this.temporalObjectTracker.reset();
    this.kernel.assets?.resetVisibleSurfaceHzb?.();
  }

  /** Gives the kernel the graph's pass names so a frame capture shows them. */
  private labelPasses(graph: { inspect(): CompiledKernelGraphInfo }): void {
    if (graph === this.labelledGraph) return;
    this.labelledGraph = graph;
    const info = graph.inspect();
    const labels = ['', ...info.passes.map((pass) => pass.name)];
    for (const batch of info.rasterBatches) {
      labels[batch.first + 1] = batch.name;
    }
    this.kernel.setPassLabels?.(labels);
  }

  inspectGraph(): CompiledKernelGraphInfo | undefined {
    return this.graphCache.current?.inspect();
  }

  getLastGtaoHistoryFrames(): number {
    return this.passes.getLastGtaoHistoryFrames();
  }

  getExecutedPassNames(): readonly string[] {
    return this.graphCache.current?.getExecutedPassNames() ?? [];
  }

  stats(): KernelStandardSceneStats {
    const cacheStats = this.graphCache.stats();
    const shadowInspect = this.passes.shadowCache.inspect();
    return {
      supportsScene4Bgl: this.supportsScene4Bgl,
      graphCompilations: cacheStats.compilations,
      graphCacheHits: cacheStats.cacheHits,
      installedFeatureCount: this.features.filter((f) => f.enabled !== false).length,
      objectCount:
        this.objects.rows.size +
        Array.from(this.sceneSources.values()).reduce((acc, s) => acc + s.ownedObjectCount, 0),
      meshCount: this.meshes.size,
      materialCount: this.materials.size,
      textureCount: this.textures.size,
      samplerCount: this.samplers.size,
      customShaderCount: this.customShaders.size,
      shadowCacheHits: this.passes.shadowCache.hits,
      shadowCacheMisses: this.passes.shadowCache.misses,
      shadowStaticLayerHits: shadowInspect.staticLayerHits,
      shadowStaticLayerRebuilds: shadowInspect.staticLayerRebuilds,
      shadowSkippedSlots: shadowInspect.skippedSlots,
      framesSubmitted: this.framesSubmitted,
      sceneRevision: this.publication.revision,
      lastDirtyTransformCount: this.lastDirtyTransformCount,
      lastUpsertCount: this.lastUpsertCount,
      lastRemoveCount: this.lastRemoveCount,
    };
  }

  beginObserverFrame(): void {
    this.kernel.beginObserverFrame?.();
  }

  endObserverFrame(): void {
    this.kernel.endObserverFrame?.();
  }

  beginFrameBatch(): void {
    this.directRowIndirect.beginBatch();
    this.kernel.beginFrameBatch?.();
  }

  endFrameBatch(): Result<void, KernelError> {
    const res =
      this.kernel.endFrameBatch !== undefined ? this.kernel.endFrameBatch() : ok(undefined);
    this.directRowIndirect.endBatch();
    return res;
  }

  abortFrameBatch(): void {
    this.kernel.abortFrameBatch?.();
    this.directRowIndirect.endBatch();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stagedPartitionDelta = undefined;
    this.stagedPartitionShadowChanged = false;
    for (const source of Array.from(this.sceneSources.values())) {
      source.dispose();
    }
    this.sceneSources.clear();
    this.historyPool.dispose();
    this.disposed = true;
    this.unregisterKernelTrimListener?.();
    this.unregisterKernelTrimListener = undefined;
    this.trimHook = undefined;
    for (const m of this.meshes.values()) this.assets.destroyMesh(m.meshId);
    for (const [key, t] of this.textures) {
      if (!this.externalTextureKeys.has(key)) this.assets.destroyTexture(t);
    }
    this.externalTextureKeys.clear();
    for (const smp of this.samplers.values()) this.assets.destroySampler(smp);
    this.samplers.clear();
    if (this.supportsScene4Bgl) {
      for (const mat of this.materials.values()) this.destroyMaterialVariants(mat);
    }
    for (const cs of this.customShaders.values()) {
      if (cs.shaderId !== 0) this.assets.destroyShaderProgram(cs.shaderId);
    }
    for (const bs of this.biasedPbrShaders.values()) this.assets.destroyShaderProgram(bs);
    this.biasedPbrShaders.clear();
    this.alphaToCoverageMaterials.clear();
    this.unfoggedOpaqueMaterials.clear();
    this.passes.dispose();
    this.opaqueDepthSnapshot.destroy(this.assets);
    this.opaqueColorSnapshot.destroy(this.assets);
    if (this.uiDynamicTexId !== undefined) this.assets.destroyDynamicTexture(this.uiDynamicTexId);
    if (this.debugLineBuffer !== undefined) this.assets.destroyBuffer(this.debugLineBuffer);
    this.directRowIndirect.dispose();
    this.resources.disposeShaders();
    this.assets.destroyTexture(this.resources.defaultWhiteTexture);
    this.assets.destroyTexture(this.resources.defaultFlatNormalTexture);
    this.assets.destroyTexture(this.resources.defaultShadowTexture);
    this.assets.destroyTexture(this.resources.defaultSpotShadowTexture);
    this.assets.destroyTexture(this.resources.defaultEnvCubeTexture);
    this.assets.destroyTexture(this.resources.defaultLutTexture);
    this.assets.destroyTexture(this.resources.ltcLambertTexture);
    this.assets.destroyTexture(this.resources.ltcGgxTexture);
    this.assets.destroyTexture(this.resources.defaultPlanarReflectionTexture);
    this.assets.destroyBuffer(this.resources.defaultPlanarReflectionUniformBuffer);
    this.assets.destroyBuffer(this.resources.neutralAutoExposureCandidateBuf);
    this.assets.destroySampler(this.resources.postSampler);
    this.assets.destroySampler(this.resources.defaultMaterialSampler);
    this.assets.destroySampler(this.resources.defaultShadowSampler);
    this.meshes.clear();
    this.meshesById.clear();
    this.materialMetaById.clear();
    this.textures.clear();
    this.materials.clear();
    this.customShaders.clear();
    this.pendingMaterialRebinds.clear();
    this.pendingMaterialParamUpdates.clear();
    this.skinPalettes.clear();
    this.recovery.clear();
    this.objects.clear();
    this.occlusionBoundsTable.clear();
    this.occlusionFramePrepared = false;
    this.occlusionLastWidth = 0;
    this.occlusionLastHeight = 0;
    this.publication.clear();
    this.pendingMipGenTextures.length = 0;
    this.features.length = 0;
    this.graphCache.invalidate();
  }
}

// Device-agnostic Standard 3D PBR Scene Renderer built directly on RenderKernel + KernelRenderGraph.
// Runs identically on Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn,
// and Browser WebGL2 WASM closure (WasmWgpuRenderKernel) with hot-pluggable KernelRenderFeatures.

import type {
  ClusterLodAssetTables,
  ClusterLodFrameDiagnostics,
  ClusterLodPreparedInstanceDraw,
  ClusterLodPreparedViewPlan,
  ClusterLodRejectionReason,
  CustomCardCaptureQueueEntry,
  CustomQueueTableState,
  DynamicGiCustomHitMaterialEntry,
  KernelCustomDeferredGbufferQueue,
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
  KernelTextureRegionUpdateInput,
  KernelUniformFallbackDraw,
  KernelVisibleSurfaceData,
  PassShaderResolution,
  PlanarPrefilterMipGenDesc,
  PreparedVisibilityViewPlan,
  SceneShaderSource,
  VirtualShadowMapAttributionSnapshot,
  VirtualShadowMapDirtyTarget,
  VirtualShadowMapFrameDiagnostics,
  VirtualShadowMapGpuTelemetry,
  VirtualShadowMapOwnershipSnapshot,
  VisibilityBufferFrameDiagnostics,
  VisibilityBufferInspectionBuffers,
} from '@forgeax/engine-shader/kernel-frame';
import {
  assignCustomCardCaptureQueueEntry,
  buildAsyncExternalReceipt,
  buildCustomGBufferQueueEntry,
  buildCustomScreenShadowQueueEntry,
  buildCustomShadowQueueEntry,
  buildKernelTextureDesc,
  buildLazyDeferredGbufferQueueEntry,
  canAssignAutoQueue,
  collectUniformFallbackDraws,
  collectUsedCustomQueues,
  commitScenePublication,
  computeInterleavedBounds,
  createStandardTranslucencyCullScratch,
  createWaveERendererState,
  DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
  type DirectRowIndirectDrawOptions,
  DirectRowIndirectDrawPool,
  type DirectRowIndirectMaterialMeta,
  type DirectRowIndirectObjectInfo,
  EMPTY_CLUSTER_LOD_BUNDLE,
  EMPTY_CLUSTER_LOD_MAIN_DRAWS,
  findFreeCustomGBufferQueue,
  findFreeCustomShadowQueue,
  findFreeForwardOnlyCustomQueue,
  floatArraysEqual,
  hasActiveGpuDrivenCpuPrep,
  isCustomShaderRegisteredForQueue,
  isVirtualShadowMapPlanCurrent,
  KernelSceneSource,
  type KernelSceneSourceHost,
  KernelStandardRecoveryStore,
  KernelTemporalObjectTracker,
  MATERIAL_UBO_FLOATS,
  materialRequiresRebuild,
  PendingMaterialParamQueue,
  packMaterialParams,
  prepareWaveEMaterialInput,
  resetWaveERendererState,
  resolveCachedCustomShader,
  resolveCustomBindingTexIds,
  resolveForwardOnlyDeferredQueue,
  resolveRoundedScaledExtent,
  resolveSkinnedQueueForBase,
  resolveTextureUploadConfig,
  resolveUnfoggedOpaqueQueue,
  resolveUniformFallbackDraw,
  retireCustomPassQueuesFromState,
  runStandardFrameCulls,
  type ShadowCacheInspection,
  SINGLE_WEIGHT_VERTEX_BYTES,
  uniformVertexLayoutId,
  updateCustomShadowQueueListEntry,
} from '@forgeax/engine-shader/kernel-frame';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelHzbController,
  KernelReadbackResult,
  KernelSamplerDesc,
  PendingFrameSubmission,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { pendingFrameSubmission, toKernelMeshCardLayoutDesc } from '../contract.js';
import { gpuTextureFormatToCode } from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, RejectedSceneDelta, type Result } from '../errors.js';
import { type OcclusionBoundsRowSource, PersistentObjectBoundsTable } from '../gpu-driven-batch.js';
import { KernelGraphCache } from '../graph/cache.js';
import {
  createStandardSlotCapabilities,
  RenderPluginSlotRegistry,
  resolveStandardSlotCapabilities,
} from '../graph/render-plugin-host.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphRasterEncoder,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../graph/types.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import { LAYOUT_FAMILY_SCENE_4BGL } from '../pso-key.js';
import {
  adaptRenderPathFeatureToKernel,
  type RenderPathFeature,
  type RenderPathKernelGraphSink,
} from '../render-paths/index.js';
import {
  KernelScenePublication,
  SCENE_DELTA_HEADER_BYTES,
  type SceneDeltaWriter,
} from '../scene-delta.js';
import { KernelSceneObjects, sceneObjectFlags } from '../scene-objects.js';
import { PendingMipGenQueue } from './alpha-coverage-mipgen.js';
import type { KernelClusterLightingStats } from './cluster-lighting.js';
import {
  acceptsVertexReplacement,
  bindStandardSlotSubsystems,
  buildCachedStandardMeshRecord,
  buildCompiledGraphPassLabels,
  buildCustomHitEvalMaterials,
  buildCustomShaderDesc,
  buildStandardRendererStats,
  clearStandardRendererResources,
  type DisplaySubmission,
  disposeStandardRendererSubsystems,
  emitStandardPostMipGens,
  ensureStandardUiTarget,
  expandStandardFrame,
  FrameBatchNotificationTracker,
  isExternalTransparentView,
  normalizeStandardSubmeshes,
  type PacketAdmission,
  type RecordingTarget,
  removeDerivedCustomShaders,
  requiresSynchronousReadback,
  resolveSplitMesh,
  resolveStandardMeshVertexCount,
  resolveWaterSlwDynamicGiPrepassKey,
  type ScenePacket,
  type StagedScene,
  type StandardFrameShorthand,
  type StandardUiOverlayUploadState,
  supportsRecording,
  uploadStandardDebugLines,
  uploadStandardUiOverlay,
  upsertCustomSlwDeferredQueue,
} from './standard-renderer-helpers.js';
import {
  needsForwardInDeferred,
  prepareStandardVsmRasterPrograms,
  StandardRendererPasses,
  type StandardRendererPassHost,
  unavailableVsmPlan,
} from './standard-renderer-passes.js';
import {
  type CachedCustomShaderRecord,
  CachedDepthTextureSlot,
  type CachedMaterialRecord,
  type CachedMeshRecord,
  canUseStandardOpaquePbr,
  createStandardResources,
  encodeInvertedChannelMask,
  isCameraClipCapsActive,
  isClipCapCandidate,
  materialCanDiscard,
  resolveFloat16Filterable,
  resolveMaxColorAttachmentBytesPerSample,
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
  type StandardResources,
  topologyToMeshCode,
  updateCachedMaterialRecord,
} from './standard-renderer-resources.js';
import {
  applyStandardTextureRegionUpdate,
  buildKernelTextureUploadMeta,
  type ExternalImageTextureInput,
  type ExternalImageTextureMeta,
  type KernelTextureUploadMeta,
  uploadStandardExternalImageTexture,
} from './standard-renderer-textures.js';

export const MAX_KERNEL_LIGHTS = 1024;
const GPU_USAGE_VERTEX = 0x20;
const GPU_USAGE_COPY_DST = 0x08;
const EMPTY_FALLBACK_DRAWS: readonly KernelUniformFallbackDraw[] = Object.freeze([]);
const EMPTY_SCENE_SOURCES: readonly never[] = Object.freeze([]);
type StandardView = Omit<KernelStandardFrameInput, 'objects'>;

interface FrameRecording {
  readonly input: StandardView;
  readonly width: number;
  readonly height: number;
  readonly hasTransparent: boolean;
  readonly skinnedObjectCount: number;
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
  readonly forceWitnessRgba8: boolean;
}

function meshBytes(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

export class KernelStandardSceneRenderer {
  readonly kernel: RenderKernelExecutionTarget;
  readonly supportsScene4Bgl: boolean;
  readonly supportsSplitVertexStreams: boolean;
  supportsCompute: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  readonly supportsCubeArrayDepth: boolean;
  readonly float16Filterable: boolean;
  readonly r16floatRenderable: boolean;
  readonly rg16floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
  supportsStorageTexture: boolean;
  readonly maxColorAttachmentBytesPerSample: number | undefined;
  readonly headless: boolean;
  /** Shared double-buffered temporal history pool for RenderPath features (GTAO, TAA, Volumetric Fog, SSR). */
  readonly historyPool: TemporalHistoryPool;
  /** Thin RenderGraph Slot Host carrying only installed pure-ESM Cordis render plugins. */
  readonly slots: RenderPluginSlotRegistry;
  private readonly assets: KernelAssetApi;
  private shadowMapSize: number;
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
  private readonly slotSubs: ReturnType<typeof bindStandardSlotSubsystems>;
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
  private materialsRevision = 0;
  private readonly alphaHashMaterials = new Set<KernelResourceKey>();
  private readonly alphaToCoverageMaterials = new Set<KernelResourceKey>();
  private readonly unfoggedOpaqueMaterials = new Set<KernelResourceKey>();
  private readonly clipMaterials = new Set<KernelResourceKey>();
  private readonly clipShadowMaterials = new Set<KernelResourceKey>();
  private readonly customShaders = new Map<KernelResourceKey, CachedCustomShaderRecord>();
  private readonly customShadowQueueByShader = new Map<number | string, number>();
  private customShadowQueueList: CustomQueueTableState['customShadowQueueList'] = [];
  private customDeferredGbufferQueueList: KernelCustomDeferredGbufferQueue[] = [];
  private customSlwDeferredQueueList: KernelCustomDeferredGbufferQueue[] = [];
  private customScreenShadowQueueList: CustomQueueTableState['customScreenShadowQueueList'] = [];
  private readonly customGBufferQueueByKey = new Map<string, number>();
  private customGBufferQueueList: (CustomCardCaptureQueueEntry & { readonly skinned?: boolean })[] =
    [];
  private customCardCaptureQueueList: CustomCardCaptureQueueEntry[] = [];
  private customHitEvalCacheRev = -1;
  private customHitEvalCache: readonly DynamicGiCustomHitMaterialEntry[] = [];
  private readonly occlusionBoundsTable = new PersistentObjectBoundsTable();
  private readonly translucencyCullScratch = createStandardTranslucencyCullScratch();
  private occlusionFramePrepared = false;
  private readonly batchNotifications = new FrameBatchNotificationTracker();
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
  private readonly waveEState = createWaveERendererState();
  private discardFeaturesActive = false;
  private lodFadeUsed = false;
  private readonly skinPalettes = new Map<
    KernelResourceKey,
    { offset: number; jointCount: number; matrices: Float32Array; linearJointCount: number }
  >();
  private nextSkinJointOffset = 0;
  private readonly freeSkinRanges: { offset: number; jointCount: number }[] = [];
  private readonly recovery: KernelStandardRecoveryStore;
  readonly retainsForRecovery: boolean;
  private readonly mipGenQueue = new PendingMipGenQueue();
  private readonly textureUploadMeta = new Map<KernelResourceKey, KernelTextureUploadMeta>();
  private readonly planarPrefilterShaders = new Map<GPUTextureFormat, ShaderProgramId>();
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
  private lastDirtyTransformCount = 0;
  private lastUpsertCount = 0;
  private lastRemoveCount = 0;
  private nextWitnessTicketId = 0x7fff_0001;

  private readonly uiOverlay: StandardUiOverlayUploadState = {
    texId: undefined,
    revision: 0,
    width: 0,
    height: 0,
    active: false,
    nativeRoute: undefined,
  };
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
    slots: RenderPluginSlotRegistry,
  ) {
    this.slots = slots;
    this.kernel = kernel;
    this.assets = assets;
    this.directRowIndirect = directRowIndirect;
    this.supportsScene4Bgl = resolveSupportsScene4Bgl(kernel);
    this.supportsSplitVertexStreams =
      this.supportsScene4Bgl && this.assets.supportsSplitVertexStreams === true;
    this.supportsCompute = resolveSupportsCompute(kernel);
    this.supportsForwardExtras = resolveSupportsForwardExtras(kernel);
    this.supportsExtendedLighting = resolveSupportsExtendedLighting(kernel);
    this.supportsCubeArrayDepth = resolveSupportsCubeArrayDepth(kernel);
    this.float16Filterable = resolveFloat16Filterable(kernel);
    this.r16floatRenderable = resolveR16FloatRenderable(kernel);
    this.rg16floatRenderable = resolveRg16FloatRenderable(kernel);
    this.rgba16floatRenderable = resolveRgba16FloatRenderable(kernel);
    this.supportsStorageTexture = resolveSupportsStorageTexture(kernel);
    this.maxColorAttachmentBytesPerSample = resolveMaxColorAttachmentBytesPerSample(kernel);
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
    const gpuDrivenHost = {
      objects: this.objects,
      sceneSources: this.sceneSources,
      meshesById: this.meshesById,
      materials: this.materials,
      materialMetaById: this.materialMetaById,
      customShaders: this.customShaders,
      get clusterController() {
        return owner.slotSubs.clusterLod?.controller;
      },
      defaultWhiteTexture: this.resources.defaultWhiteTexture,
      defaultMaterialSampler: this.resources.defaultMaterialSampler,
      getRowToObjectId: () => this.assets.getSceneRowToObjectId?.(),
      resolveObject: this.resolveDirectRowObject,
      supportsGpu: () => this.supportsCompute && this.supportsScene4Bgl,
    };
    this.slotSubs = bindStandardSlotSubsystems(this.slots, gpuDrivenHost, kernel, assets);
    const passHost: StandardRendererPassHost = {
      kernel: this.kernel,
      assets: this.assets,
      supportsScene4Bgl: this.supportsScene4Bgl,
      supportsSplitVertexStreams:
        this.supportsScene4Bgl && this.assets.supportsSplitVertexStreams === true,
      get supportsCompute() {
        return owner.supportsCompute;
      },
      supportsForwardExtras: this.supportsForwardExtras,
      supportsExtendedLighting: this.supportsExtendedLighting,
      supportsCubeArrayDepth: this.supportsCubeArrayDepth,
      float16Filterable: this.float16Filterable,
      r16floatRenderable: this.r16floatRenderable,
      rg16floatRenderable: this.rg16floatRenderable,
      rgba16floatRenderable: this.rgba16floatRenderable,
      get supportsStorageTexture() {
        return owner.supportsStorageTexture;
      },
      maxColorAttachmentBytesPerSample: this.maxColorAttachmentBytesPerSample,
      headless: this.headless,
      get shadowMapSize() {
        return owner.shadowMapSize;
      },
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
      slots: this.slots,
      objects: this.objects,
      publication: this.publication,
      features: this.features,
      materials: this.materials,
      alphaHashMaterials: this.alphaHashMaterials,
      alphaToCoverageMaterials: this.alphaToCoverageMaterials,
      unfoggedOpaqueMaterials: this.unfoggedOpaqueMaterials,
      clipMaterials: this.clipMaterials,
      clipShadowMaterials: this.clipShadowMaterials,
      get hasLodFade() {
        if (owner.lodFadeUsed) return true;
        for (const source of owner.sceneSources.values()) {
          if (source.hasLodFade) {
            owner.lodFadeUsed = true;
            return true;
          }
        }
        return false;
      },
      opaqueDepthSnapshot: this.opaqueDepthSnapshot,
      opaqueColorSnapshot: this.opaqueColorSnapshot,
      get resources() {
        return owner.resources;
      },
      get cloudShadowSource() {
        return owner.cloudShadowSource;
      },
      get internalShadowCastersRevision() {
        return owner.publication.shadowRevision;
      },
      get customShadowQueueList() {
        return owner.customShadowQueueList;
      },
      get materialsRevision() {
        return owner.materialsRevision;
      },
      get customDeferredGbufferQueueList() {
        return owner.customDeferredGbufferQueueList;
      },
      get customScreenShadowQueueList() {
        return owner.customScreenShadowQueueList;
      },
      get customGBufferQueueList() {
        return owner.customGBufferQueueList;
      },
      get customCardCaptureQueueList() {
        return owner.customCardCaptureQueueList;
      },
      get customHitEvalMaterials() {
        return owner.getCustomHitEvalMaterials();
      },
      resolveShaderForPass: (key) => owner.resolveShaderForPass(key),
      get waterSlwDynamicGiPrepassShaderKey() {
        return resolveWaterSlwDynamicGiPrepassKey(owner.customShaders);
      },
      get waterSlwDynamicGiPrepassShaderId() {
        const key = resolveWaterSlwDynamicGiPrepassKey(owner.customShaders);
        return key === undefined ? undefined : owner.customShaders.get(key)?.compiledShaderId;
      },
      get uiDynamicTexId() {
        return owner.uiOverlay.texId;
      },
      get nativeUi() {
        return owner.uiOverlay.nativeRoute;
      },
      get uiOverlayActive() {
        return owner.uiOverlay.active;
      },
      get debugLineBuffer() {
        return owner.debugLineBuffer;
      },
      get debugLineVertexCount() {
        return owner.debugLineVertexCount;
      },
      syncVisibleSurfaceFrame: this.syncVisibleSurfaceFrame.bind(this),
      supportsHzbOcclusion: this.supportsHzbOcclusion.bind(this),
      prepareClusterLodForTopology: (i, sh, vps, cullVps, camPos, masks, w, h) =>
        this.slotSubs.clusterLod?.prepareFromPassHost(i, sh, vps, cullVps, camPos, masks, w, h) ??
        EMPTY_CLUSTER_LOD_BUNDLE,
      prepareGeometryRoutingForTopology: (i, sc, vb, mainPlan) =>
        this.slotSubs.clusterLod?.prepareGeometryRoutingFromPassHost(i, sc, vb, mainPlan),
      prepareVisibilityBufferForTopology: this.prepareVisibilityBufferForTopology.bind(this),
      capturePendingVirtualShadowBounds: (o) => this.slotSubs.shadowBounds.capturePendingBounds(o),
      prepareVirtualShadowMapForTopology: (i, t, w, h, s, c) =>
        this.slotSubs.vsm?.prepareFromPassHost(i, t, w, h, s, c),
      syncOcclusionCullingFrame: this.syncOcclusionCullingFrame.bind(this),
      encodeDirectRowIndirectDraws: this.encodeDirectRowIndirectDraws,
      resolveFrameShaders: this.resolveFrameShaders.bind(this),
    };
    this.passes = new StandardRendererPasses(passHost, () => owner.customSlwDeferredQueueList);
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
    const slots = new RenderPluginSlotRegistry();
    const capabilities = resolveStandardSlotCapabilities(slots, kernel);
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
        slots,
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
    return this.supportsScene4Bgl && supportsRecording(this.kernel, 'submitPipelinedFrameAsync');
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
    const committed = commitScenePublication(this.publication, this.kernel, staged, shadowChanged);
    return committed.ok ? ok(undefined) : committed;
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
    this.slotSubs.shadowBounds.attachSceneSource(source);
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

  get assetApi(): KernelAssetApi {
    return this.assets;
  }

  private createSceneSourceHost(): KernelSceneSourceHost {
    return {
      assetApi: this.assets,
      supportsScene4Bgl: this.supportsScene4Bgl,
      supportsForwardExtras: this.supportsForwardExtras,
      supportsSplitVertexStreams:
        this.supportsScene4Bgl && this.assets.supportsSplitVertexStreams === true,
      allocateRenderObjectId: () => this.allocateRenderObjectId(),
      allocateSkinRange: (jointCount) => this.allocateSkinRange(jointCount),
      releaseSkinRange: (offset, jointCount) => this.releaseSkinRange(offset, jointCount),
      getSceneRevision: () => this.publication.revision,
      bumpShadowCastersRevision: () => {
        this.publication.invalidateShadowCasters();
      },
      commitPartitionedDelta: (write, opts) => this.commitPartitionedDelta(write, opts),
      resolveObjectBinding: (meshKey, materialKey, skinKey) => {
        const mesh = this.meshes.get(meshKey);
        const mat = this.materials.get(materialKey);
        if (mesh === undefined || mat === undefined) return undefined;
        const namedSkin = skinKey !== undefined ? this.skinPalettes.get(skinKey) : undefined;
        const materialId = this.resolveMaterialIdForMesh(mat, mesh.skinned);
        const queue = this.resolveObjectQueueForMesh(mat, mesh.skinned);
        const hasCustomShadow =
          mesh.skinned && !mat.skinned && mat.skinnedHasCustomShadow !== undefined
            ? mat.skinnedHasCustomShadow
            : mat.input.customShadowShaderKey !== undefined;
        return {
          meshId: mesh.meshId,
          materialId,
          skinned: mesh.skinned,
          transparent: mat.transparent,
          masked: mat.masked,
          queue,
          hasTransmission: (mat.input.transmission ?? 0) > 0,
          hasCustomShadow,
          nonSurfaceTopology:
            mat.input.primitiveTopology !== undefined &&
            mat.input.primitiveTopology !== 'triangle-list',
          boundsMin: mesh.boundsMin,
          boundsMax: mesh.boundsMax,
          skinSlotFromKey: namedSkin === undefined ? 0 : namedSkin.offset + 1,
        };
      },
      collectFallbackDrawForObject: (obj, meshKey, materialKey, skinKey) =>
        resolveUniformFallbackDraw(
          obj,
          this.meshes.get(meshKey),
          this.materials.get(materialKey),
          this.activeClipCaps,
          this.skinPalettes,
          skinKey,
        ),
      ensureMesh: (input) => this.ensureMesh(input),
      setMeshExternalVertexBuffer: (key, bufferId) =>
        this.setMeshExternalVertexBuffer(key, bufferId),
      setMeshBounds: (key, boundsMin, boundsMax) => {
        this.setMeshBounds(key, boundsMin, boundsMax);
      },
      ensureTexture: (input) => this.ensureTexture(input),
      updateTextureRegion: (key, region) => this.updateTextureRegion(key, region),
      ensureExternalImageTexture: (input) => this.ensureExternalImageTexture(input),
      ensureSampler: (key, desc) => this.ensureSampler(key, desc),
      ensureMaterial: (input) => this.ensureMaterial(input),
      ensureMaterialWithParams: (input, params) => this.ensureMaterialWithParams(input, params),
      updateMaterialExtraParams: (key, extraParams) =>
        this.updateMaterialExtraParams(key, extraParams),
      getMaterialRecord: (key) => this.getMaterialRecord(key),
      registerCustomShader: (key, code, opts) => this.registerCustomShader(key, code, opts),
      getCustomShaderCode: (key) => this.getCustomShaderCode(key),
      removeCustomShader: (key) => this.removeCustomShader(key),
      setSkinPalette: (skinKey, matrices, jointCount, encoding) =>
        this.setSkinPalette(skinKey, matrices, jointCount, encoding),
      registerMeshClusterLod: (key, tables) => this.registerMeshClusterLod(key, tables),
      unregisterMeshClusterLod: (key) => {
        this.unregisterMeshClusterLod(key);
      },
      hasMeshClusterLod: (key) => this.hasMeshClusterLod(key),
      removeMesh: (key) => this.removeMesh(key),
      updateMeshVertices: (key, vertices, bounds) => this.updateMeshVertices(key, vertices, bounds),
      updateMeshIndices: (key, indexBytes, byteOffset) =>
        this.updateMeshIndices(key, indexBytes, byteOffset),
      updateMeshSubmeshes: (key, submeshes) => this.updateMeshSubmeshes(key, submeshes),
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
    if (retry && !retry.ok) return retry;
    const sortConfigChanged = this.publication.hasSortConfigChange(options?.sortConfigBits);
    const writer = kernel.beginSceneDelta();
    this.publication.begin(
      writer,
      options?.elapsedSeconds,
      options?.deltaSeconds,
      options?.sortConfigBits,
    );
    this.slotSubs.shadowBounds.runPartitionWrite(writer, write);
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
    const committed = commitScenePublication(
      this.publication,
      kernel,
      writer,
      options?.shadowCastersChanged,
    );
    return committed.ok ? ok(true) : committed;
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

  registerRenderPathFeature(
    feature: RenderPathFeature<RenderPathKernelGraphSink>,
    stage: KernelRenderFeatureStage = 'post',
    enabled = true,
  ): Result<void, KernelError> {
    return this.registerFeature(adaptRenderPathFeatureToKernel(feature, stage, enabled));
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

  ensureMesh(input: KernelStandardMeshInput): Result<MeshId, KernelError> {
    const existing = this.meshes.get(input.key);
    if (existing !== undefined) return ok(existing.meshId);
    const skinned = input.skinned === true;
    const stride = input.vertexStrideFloats ?? (skinned ? 20 : 12);
    const vertexCount = resolveStandardMeshVertexCount(input, stride);
    const indexCount = input.indices?.length ?? 0;
    const isUint32Index = input.indices instanceof Uint32Array;
    const submeshes = normalizeStandardSubmeshes(input.submeshes, vertexCount, indexCount);
    const split = resolveSplitMesh(
      input,
      this.supportsScene4Bgl,
      this.assets.supportsSplitVertexStreams,
    );
    const uvTail = this.supportsScene4Bgl ? undefined : input.uniformUvTail;
    const vBytes = meshBytes(split?.splitVertexData ?? uvTail?.data ?? input.vertices);
    const iBytes = input.indices === undefined ? undefined : meshBytes(input.indices);
    const cardLayout =
      input.cardLayout !== undefined ? toKernelMeshCardLayoutDesc(input.cardLayout) : undefined;
    const topologyCode = topologyToMeshCode(input.topology);
    const res = this.assets.createMesh(
      {
        vertexLayoutId: uniformVertexLayoutId(skinned, stride * 4 === SINGLE_WEIGHT_VERTEX_BYTES),
        vertexCount,
        indexCount,
        isUint32Index,
        topology: topologyCode,
        submeshes,
        ...(split?.vertexStreams !== undefined ? { vertexStreams: split.vertexStreams } : {}),
        ...(cardLayout === undefined ? {} : { cardLayout }),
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
    const meshRec = buildCachedStandardMeshRecord({
      meshId: res.value,
      input,
      skinned,
      stride,
      vertexCount,
      indexCount,
      isUint32Index,
      topologyCode,
      submeshes,
      split,
      uvTail,
      bounds,
    });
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
      this.slotSubs.vsm?.invalidateMesh(existing.meshId);
      this.publication.invalidateShadowCasters();
      this.passes.markShadowContentDirty();
    }
  }

  get supportsNativeEnvPrefilter(): boolean {
    return this.assets.nativeEnvPrefilter === true;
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
    this.textureUploadMeta.set(input.key, buildKernelTextureUploadMeta(input, cfg));
    this.recovery.saveTexture(input);
    if (cfg.shouldGenerateMips) {
      this.mipGenQueue.enqueueUpload(
        res.value,
        cfg,
        input.alphaCoverageThreshold,
        input.textureBindingViewDimension === 'cube',
        this.rgba16floatRenderable && this.float16Filterable,
      );
    }
    if (updateTextureId !== undefined) this.slotSubs.vsm?.invalidateTexture(input.key);
    return res;
  }

  updateTextureRegion(
    key: KernelResourceKey,
    region: KernelTextureRegionUpdateInput,
  ): Result<boolean, KernelError> {
    return applyStandardTextureRegionUpdate(
      this.assets,
      this.textures,
      this.textureUploadMeta,
      this.recovery,
      this.mipGenQueue,
      this.slotSubs.vsm,
      key,
      region,
      this.rgba16floatRenderable && this.float16Filterable,
    );
  }

  ensureExternalImageTexture(
    input: ExternalImageTextureInput,
  ): Result<{ readonly textureId: TextureId; readonly recreated: boolean }, KernelError> {
    return uploadStandardExternalImageTexture(
      this.assets,
      this.textures,
      this.textureUploadMeta,
      this.externalImageTexMeta as Map<KernelResourceKey, ExternalImageTextureMeta>,
      this.mipGenQueue,
      this.slotSubs.vsm,
      (k) => this.removeTexture(k),
      input,
    );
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
    this.slotSubs.vsm?.invalidate();
  }

  /** Returns per-slot CSM cadence, static-layer budget, and invalidation reason telemetry. */
  inspectShadowCache(): ShadowCacheInspection {
    return this.passes.inspectShadowCache();
  }

  private getCustomHitEvalMaterials(): readonly DynamicGiCustomHitMaterialEntry[] {
    if (this.customHitEvalCacheRev !== this.materialsRevision) {
      this.customHitEvalCacheRev = this.materialsRevision;
      this.customHitEvalCache = buildCustomHitEvalMaterials(this.materials, this.customShaders);
    }
    return this.customHitEvalCache;
  }

  private compileCustomShader(
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    if (options.computeEntryPoint !== undefined) {
      return this.assets.registerShaderProgram({
        code,
        computeEntryPoint: options.computeEntryPoint,
        layoutFamilyId: options.layoutFamilyId ?? 0,
        label: options.label ?? `standard.custom.${String(key)}`,
      });
    }
    const layoutFamilyId = options.layoutFamilyId ?? LAYOUT_FAMILY_SCENE_4BGL;
    if (!this.supportsScene4Bgl && layoutFamilyId !== 0) {
      return ok(0 as ShaderProgramId);
    }
    const shaderDesc = buildCustomShaderDesc(
      key,
      code,
      options,
      layoutFamilyId,
      this.hdrFormat,
      this.supportsCubeArrayDepth,
      this.supportsForwardExtras,
    );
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
    overrideKey = '',
    isMasked = false,
    forwardOnlyInDeferred = false,
  ): number | undefined {
    if (customShadowShaderKey === undefined) return undefined;
    const rec = this.customShaders.get(customShadowShaderKey);
    if (!isCustomShaderRegisteredForQueue(rec) || rec === undefined) return undefined;
    const prepassRec =
      customDepthPrepassShaderKey === undefined
        ? undefined
        : this.customShaders.get(customDepthPrepassShaderKey);
    const depthPrepassKey = isCustomShaderRegisteredForQueue(prepassRec)
      ? customDepthPrepassShaderKey
      : undefined;
    const screenKey =
      customScreenShadowShaderKey !== undefined &&
      isCustomShaderRegisteredForQueue(this.customShaders.get(customScreenShadowShaderKey))
        ? customScreenShadowShaderKey
        : undefined;
    const isSkinned = skinned || rec.skinned;
    const mapKey = `custom:${overrideKey}:${String(customShadowShaderKey)}`;
    const existing = this.customShadowQueueByShader.get(mapKey);
    if (existing !== undefined) {
      if (depthPrepassKey !== undefined || screenKey !== undefined) {
        this.customShadowQueueList = updateCustomShadowQueueListEntry(
          this.customShaders,
          this.customShadowQueueList,
          existing,
          depthPrepassKey,
          screenKey,
        );
      }
      return existing;
    }
    const nextQueue = findFreeCustomShadowQueue(
      collectUsedCustomQueues(this as unknown as CustomQueueTableState),
      transparent,
      isSkinned,
    );
    if (nextQueue === undefined) return undefined;
    this.customShadowQueueByShader.set(mapKey, nextQueue);
    this.customShadowQueueList = [
      ...this.customShadowQueueList,
      buildCustomShadowQueueEntry(
        this.customShaders,
        nextQueue,
        { key: customShadowShaderKey },
        depthPrepassKey === undefined ? undefined : { key: depthPrepassKey },
        screenKey,
        isMasked,
        isSkinned,
        forwardOnlyInDeferred,
      ),
    ];
    return nextQueue;
  }

  private registerCustomDeferredGbufferQueue(
    queue: number,
    shaderKey: KernelResourceKey,
    compactShaderKey?: KernelResourceKey,
    fullSssShaderKey?: KernelResourceKey,
    screenShadowKey?: KernelResourceKey,
    skinned = false,
  ): void {
    const rec = this.customShaders.get(shaderKey);
    if (!isCustomShaderRegisteredForQueue(rec) || rec === undefined) return;
    if (!this.supportsScene4Bgl && (rec.options.layoutFamilyId ?? LAYOUT_FAMILY_SCENE_4BGL) !== 0) {
      return;
    }
    const effScreenKey =
      screenShadowKey !== undefined &&
      isCustomShaderRegisteredForQueue(this.customShaders.get(screenShadowKey))
        ? screenShadowKey
        : undefined;
    const alreadyRegistered = this.customDeferredGbufferQueueList.some(
      (e) =>
        e.queue === queue &&
        e.shaderKey === shaderKey &&
        e.compactShaderKey === compactShaderKey &&
        e.fullSssShaderKey === fullSssShaderKey &&
        e.screenShadowShaderKey === effScreenKey &&
        Boolean(e.skinned) === skinned,
    );
    if (alreadyRegistered) return;
    this.customDeferredGbufferQueueList = [
      ...this.customDeferredGbufferQueueList.filter((e) => e.queue !== queue),
      buildLazyDeferredGbufferQueueEntry(
        this.customShaders,
        queue,
        shaderKey,
        compactShaderKey,
        fullSssShaderKey,
        effScreenKey,
        skinned,
      ),
    ];
  }

  private registerCustomGBufferQueue(
    queue: number,
    shaderKey: KernelResourceKey,
    skinned: boolean,
  ): void {
    if (this.customGBufferQueueList.some((e) => e.queue === queue && e.shaderKey === shaderKey)) {
      return;
    }
    this.customGBufferQueueList = [
      ...this.customGBufferQueueList.filter((e) => e.queue !== queue),
      buildCustomGBufferQueueEntry(this.customShaders, queue, shaderKey, skinned),
    ];
  }

  private assignCustomGBufferQueue(
    customGBufferShaderKey: KernelResourceKey | undefined,
    existingShadowQueue: number | undefined,
    transparent: boolean,
    skinned: boolean,
    isMasked: boolean,
    overrideKey: string,
  ): number | undefined {
    if (transparent || customGBufferShaderKey === undefined) return existingShadowQueue;
    const gbufRec = this.customShaders.get(customGBufferShaderKey);
    if (!isCustomShaderRegisteredForQueue(gbufRec) || gbufRec === undefined) {
      return existingShadowQueue;
    }
    const isSkinned = skinned || gbufRec.skinned;
    if (existingShadowQueue !== undefined) {
      this.registerCustomGBufferQueue(existingShadowQueue, customGBufferShaderKey, isSkinned);
      return existingShadowQueue;
    }
    const existing = this.customGBufferQueueByKey.get(overrideKey);
    if (existing !== undefined) return existing;
    const used = collectUsedCustomQueues(this as unknown as CustomQueueTableState);
    const needsCustomShadowBand = isMasked || isSkinned;
    const nextQueue = needsCustomShadowBand
      ? findFreeCustomShadowQueue(used, false, isSkinned)
      : findFreeCustomGBufferQueue(used);
    if (nextQueue === undefined) return undefined;
    this.customGBufferQueueByKey.set(overrideKey, nextQueue);
    if (needsCustomShadowBand) {
      this.customShadowQueueList = [
        ...this.customShadowQueueList,
        {
          queue: nextQueue,
          defaultShadowFallback: isSkinned ? 'skinned' : 'masked',
          ...(isMasked ? { masked: true } : {}),
          ...(isSkinned ? { skinned: true } : {}),
        },
      ];
    }
    this.registerCustomGBufferQueue(nextQueue, customGBufferShaderKey, isSkinned);
    return nextQueue;
  }

  removeCustomShader(key: KernelResourceKey): boolean {
    if (this.disposed) return false;
    const existing = this.customShaders.get(key);
    if (existing === undefined) return false;
    retireCustomPassQueuesFromState(
      this as unknown as CustomQueueTableState,
      key,
      existing.compiledShaderId,
    );
    this.customShaders.delete(key);
    const compiledId = existing.compiledShaderId;
    if (compiledId !== undefined && compiledId !== 0) {
      this.directRowIndirect.deleteShaderDesc(compiledId);
      this.assets.destroyShaderProgram(compiledId);
    }
    removeDerivedCustomShaders(this.customShaders, key, existing, (id) => {
      this.directRowIndirect.deleteShaderDesc(id);
      this.assets.destroyShaderProgram(id);
    });
    return true;
  }

  /**
   * Explicitly resolves (and compiles on first use) a registered custom shader descriptor for a
   * concrete pass or prewarm boundary. Distinguishes `not-needed`, `ready`, `unavailable`, and
   * `error` without hidden property getters and never returns `0` as a shader ID.
   */
  resolveShaderForPass(key: KernelResourceKey): PassShaderResolution {
    return resolveCachedCustomShader(
      this.customShaders,
      key,
      this.supportsScene4Bgl,
      (source) => this.resources.linkSceneProgram(source),
      (k, code, opts) => this.compileCustomShader(k, code, opts),
    );
  }

  registerCustomShader(
    key: KernelResourceKey,
    source: SceneShaderSource,
    options: KernelStandardCustomShaderOptions = {},
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    if (existing !== undefined) {
      const previous = existing.source ?? existing.code;
      if (
        previous === source ||
        (typeof previous !== 'string' &&
          typeof source !== 'string' &&
          previous.forwardBody === source.forwardBody)
      ) {
        return ok(existing.compiledShaderId ?? (0 as ShaderProgramId));
      }
      return this.reloadCustomShader(key, source, options);
    }
    return this.installCustomShader(key, source, options, options.lazy === true);
  }

  private installCustomShader(
    key: KernelResourceKey,
    source: SceneShaderSource,
    options: KernelStandardCustomShaderOptions,
    lazy: boolean,
  ): Result<ShaderProgramId, KernelError> {
    const { code, passVariant } = this.resources.linkSceneProgram(source);
    const shared = { source, code, passVariant, options, skinned: options.skinned === true };
    if (!lazy) {
      const res = this.compileCustomShader(key, code, options);
      if (res.ok) {
        const ready = res.value !== 0;
        this.customShaders.set(key, {
          ...shared,
          compiledShaderId: ready ? res.value : undefined,
          resolutionState: ready ? 'ready' : 'unavailable',
        });
      }
      return res;
    }
    this.customShaders.set(key, {
      ...shared,
      compiledShaderId: undefined,
      resolutionState: 'pending',
    });
    return ok(0 as ShaderProgramId);
  }

  getCustomShaderCode(key: KernelResourceKey): string | undefined {
    const rec = this.customShaders.get(key);
    if (rec === undefined || rec.compiledShaderId === undefined) return undefined;
    return this.assets.getShaderProgramCode?.(rec.compiledShaderId) ?? (rec.code || undefined);
  }

  reloadCustomShader(
    key: KernelResourceKey,
    source: SceneShaderSource,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    const mergedOpts = options ?? existing?.options ?? {};
    const res = this.installCustomShader(key, source, mergedOpts, false);
    if (!res.ok) return res;
    const oldShaderId = existing?.compiledShaderId;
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
    // A delta-only target must use the same revision and retry path as other scene edits.
    if (
      this.supportsScene4Bgl &&
      this.kernel.beginSceneDelta !== undefined &&
      this.kernel.commitSceneDelta !== undefined &&
      (this.assets.updateMaterialParams === undefined ||
        (p.byteLength <= 0xffff && this.supportsPipelinedAsync))
    ) {
      this.pendingMaterialParamUpdates.set(materialId, mat);
      return;
    }
    this.assets.updateMaterialParams?.(
      materialId,
      new Uint8Array(p.buffer, p.byteOffset, p.byteLength),
    );
  }

  private resolveMaterialSetup(input: KernelStandardMaterialInput) {
    if (input.customShaderKey !== undefined) {
      this.resolveShaderForPass(input.customShaderKey);
    }
    return resolveNewMaterialSetup(
      input,
      this.customShaders,
      this.textures,
      this.samplers,
      this.resources.materialPrograms,
      !this.discardFeaturesActive,
      this.resources.defaultMaterialSampler,
      this.resources.getStandardParent,
      !this.supportsScene4Bgl,
    );
  }

  private assignOrReuseCustomScreenShadowOnlyQueue(
    screenShadowKey: KernelResourceKey | undefined,
    skinned: boolean,
  ): number | undefined {
    if (screenShadowKey === undefined || !this.supportsScene4Bgl) return undefined;
    if (!isCustomShaderRegisteredForQueue(this.customShaders.get(screenShadowKey)))
      return undefined;
    const mapKey = `fss:${String(screenShadowKey)}:${skinned ? 1 : 0}`;
    let q = this.customShadowQueueByShader.get(mapKey);
    if (q === undefined) {
      const used = collectUsedCustomQueues(this as unknown as CustomQueueTableState);
      q = findFreeForwardOnlyCustomQueue(used, skinned);
      if (q === undefined) return undefined;
      this.customShadowQueueByShader.set(mapKey, q);
    }
    const exists = this.customScreenShadowQueueList.some(
      (e) => e.queue === q && e.screenShadowShaderKey === screenShadowKey,
    );
    if (!exists) {
      this.customScreenShadowQueueList = [
        ...this.customScreenShadowQueueList.filter((e) => e.queue !== q),
        buildCustomScreenShadowQueueEntry(this.customShaders, q, screenShadowKey, skinned),
      ];
    }
    return q;
  }

  private assignOrReuseCustomDeferredQueue(
    existingQueue: number | undefined,
    gbufferKey: KernelResourceKey,
    compactKey: KernelResourceKey | undefined,
    fullSssKey: KernelResourceKey | undefined,
    screenShadowKey: KernelResourceKey | undefined,
    skinned: boolean,
  ): number | undefined {
    let q = existingQueue;
    if (q === undefined) {
      const mapKey = `dgbuf:${JSON.stringify([gbufferKey, compactKey, fullSssKey, screenShadowKey, skinned])}`;
      q = this.customShadowQueueByShader.get(mapKey);
      if (q === undefined) {
        const used = collectUsedCustomQueues(this as unknown as CustomQueueTableState);
        q = skinned
          ? findFreeCustomShadowQueue(used, false, true)
          : findFreeCustomGBufferQueue(used);
        if (q !== undefined) this.customShadowQueueByShader.set(mapKey, q);
      }
    }
    if (q !== undefined) {
      this.registerCustomDeferredGbufferQueue(
        q,
        gbufferKey,
        compactKey,
        fullSssKey,
        screenShadowKey,
        skinned,
      );
    }
    return q;
  }

  private resolveFallbackOpaqueQueue(
    input: KernelStandardMaterialInput,
    isTrans: boolean,
    forwardOnlyInDef: boolean,
  ): number | undefined {
    if (isTrans) return undefined;
    if (input.fog === false) return resolveUnfoggedOpaqueQueue(input, this.customShaders);
    if (forwardOnlyInDef) return resolveForwardOnlyDeferredQueue(input);
    return undefined;
  }

  private assignCustomPassQueue(
    input: KernelStandardMaterialInput,
    isTrans: boolean,
    forwardOnlyInDef: boolean,
  ): number | undefined {
    const extDef = input as KernelStandardMaterialInput & {
      readonly __fullSssDeferredShaderKey?: KernelResourceKey;
    };
    const customCode =
      input.customShaderKey === undefined
        ? undefined
        : this.customShaders.get(input.customShaderKey)?.code;
    const isMasked = materialCanDiscard(input, customCode);
    const overrideKey = JSON.stringify([
      isTrans,
      input.skinned === true,
      isMasked,
      forwardOnlyInDef,
      input.customShadowShaderKey,
      input.customDepthPrepassShaderKey,
      input.customScreenShadowShaderKey,
      input.customGBufferShaderKey,
      input.customDeferredGbufferShaderKey,
      input.customCardCaptureShaderKey,
      input.compactDeferredShaderKey,
      extDef.__fullSssDeferredShaderKey,
    ]);
    const customShadowQueue = this.assignCustomShadowQueue(
      input.customShadowShaderKey,
      isTrans,
      input.customDepthPrepassShaderKey,
      input.customScreenShadowShaderKey,
      input.skinned === true,
      overrideKey,
      isMasked,
      forwardOnlyInDef,
    );
    let customPassQueue = this.assignCustomGBufferQueue(
      input.customGBufferShaderKey,
      customShadowQueue,
      isTrans,
      input.skinned === true,
      isMasked,
      overrideKey,
    );
    if (!isTrans && input.queue === 2550 && input.customDeferredGbufferShaderKey !== undefined) {
      this.customSlwDeferredQueueList = upsertCustomSlwDeferredQueue(
        this.customSlwDeferredQueueList,
        this.customShaders,
        input,
        extDef.__fullSssDeferredShaderKey,
      );
      return 2550;
    }
    if (!isTrans && !forwardOnlyInDef && input.customDeferredGbufferShaderKey !== undefined) {
      customPassQueue = this.assignOrReuseCustomDeferredQueue(
        customPassQueue,
        input.customDeferredGbufferShaderKey,
        input.compactDeferredShaderKey ?? input.customDeferredGbufferCompactShaderKey,
        extDef.__fullSssDeferredShaderKey,
        input.customScreenShadowShaderKey,
        input.skinned === true,
      );
    } else if (!isTrans && forwardOnlyInDef && customPassQueue === undefined) {
      customPassQueue = this.assignOrReuseCustomScreenShadowOnlyQueue(
        input.customScreenShadowShaderKey,
        input.skinned === true,
      );
    }
    if (!isTrans && input.customCardCaptureShaderKey !== undefined) {
      const cardKey = input.customCardCaptureShaderKey;
      const cardRec = this.customShaders.get(cardKey);
      if (isCustomShaderRegisteredForQueue(cardRec) && cardRec !== undefined) {
        const res = assignCustomCardCaptureQueueEntry(
          this.customCardCaptureQueueList,
          customPassQueue,
          { key: cardKey, compiledShaderId: cardRec.compiledShaderId },
          () => {
            const used = collectUsedCustomQueues(this as unknown as CustomQueueTableState);
            return forwardOnlyInDef
              ? findFreeForwardOnlyCustomQueue(used, input.skinned === true)
              : findFreeCustomGBufferQueue(used);
          },
        );
        customPassQueue = res.queue;
        this.customCardCaptureQueueList = res.list;
      }
    }
    return customPassQueue;
  }

  private resolveEffectiveMaterialInput(
    input: KernelStandardMaterialInput,
  ): KernelStandardMaterialInput {
    const isTrans =
      input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
    const forwardOnlyInDef = !isTrans && needsForwardInDeferred(input);
    const customPassQueue = this.assignCustomPassQueue(input, isTrans, forwardOnlyInDef);
    const assignedQueue =
      customPassQueue ?? this.resolveFallbackOpaqueQueue(input, isTrans, forwardOnlyInDef);
    if (assignedQueue !== undefined && canAssignAutoQueue(input.queue)) {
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
    const resolved = this.resolveMaterialSetup(effectiveInput);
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
    existing.standardParent = resolved.standardParent;
    existing.uniformLayers = resolved.uniformLayers;
    existing.uniformStandardOnly = !this.supportsScene4Bgl && canUseStandardOpaquePbr(input);
    existing.revision = (existing.revision ?? 1) + 1;
    this.materialMetaById.set(rebuilt.value, {
      shaderProgramId: resolved.desc.shaderProgramId,
      renderStateBits: resolved.desc.renderStateBits,
    });
    if (prevId !== rebuilt.value) this.materialMetaById.delete(prevId);
    if (prevSkinnedId !== undefined) this.materialMetaById.delete(prevSkinnedId);
    if (prevClipCapId !== undefined) this.materialMetaById.delete(prevClipCapId);
    if (prevClipCapSkinnedId !== undefined) this.materialMetaById.delete(prevClipCapSkinnedId);
    existing.skinnedMaterialId = undefined;
    existing.skinnedQueue = undefined;
    existing.skinnedHasCustomShadow = undefined;
    existing.clipCapMaterialId = undefined;
    existing.clipCapSkinnedMaterialId = undefined;
    const prevInput = existing.input;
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
    existing.customBindingTexIds = resolveCustomBindingTexIds(this.textures, input.customBindings);
    existing.uniformFallbackSurface = resolved.uniformFallbackSurface;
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
    this.slotSubs.vsm?.onMaterialUpdated(prevInput, input, [
      prevId,
      prevSkinnedId,
      prevClipCapId,
      prevClipCapSkinnedId,
      rebuilt.value,
    ]);
    this.pendingMaterialRebinds.add(key);
    this.materialsRevision++;
    return rebuilt;
  }

  private createMaterialVariant(
    mat: CachedMaterialRecord,
    variantInput: KernelStandardMaterialInput,
  ): MaterialId | undefined {
    const resolved = this.resolveMaterialSetup(variantInput);
    const paramSlice =
      variantInput.extraParams === undefined && mat.params.length > MATERIAL_UBO_FLOATS
        ? mat.params.subarray(0, MATERIAL_UBO_FLOATS)
        : mat.params;
    const bytes = new Uint8Array(paramSlice.buffer, paramSlice.byteOffset, paramSlice.byteLength);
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
    if (mat.transparent) return resolveSkinnedQueueForBase(mat.queue, true);
    if (mat.input.fog === false || mat.queue === 2346 || mat.queue === 2347 || mat.queue === 2348) {
      return resolveSkinnedQueueForBase(mat.queue, false);
    }
    return mat.masked || mat.input.alphaHash === true ? 2490 : 2460;
  }

  private ensureClipCapVariant(mat: CachedMaterialRecord): MaterialId {
    if (mat.clipCapMaterialId !== undefined) return mat.clipCapMaterialId;
    const created = this.createMaterialVariant(mat, { ...mat.input, cullMode: 'none' });
    if (created !== undefined) mat.clipCapMaterialId = created;
    return created ?? mat.materialId;
  }

  private buildSkinnedVariantBaseInput(
    mat: CachedMaterialRecord,
    clipCap: boolean,
  ): KernelStandardMaterialInput {
    const isAutoWaveE =
      typeof mat.input.customShaderKey === 'string' &&
      mat.input.customShaderKey.startsWith('__wave_e_fwd_');
    if (!isAutoWaveE) {
      return {
        ...mat.input,
        skinned: true,
        customShaderKey: undefined,
        ...(clipCap ? { cullMode: 'none' as const } : {}),
        queue: this.resolveSkinnedVariantQueue(mat),
      };
    }
    return this.prepareWaveEMaterialInput({
      ...mat.input,
      skinned: true,
      queue: undefined,
      customShaderKey: undefined,
      customGBufferShaderKey: undefined,
      customDeferredGbufferShaderKey: undefined,
      compactDeferredShaderKey: undefined,
      __fullSssDeferredShaderKey: undefined,
      customScreenShadowShaderKey: undefined,
      customDepthPrepassShaderKey: undefined,
      customShadowShaderKey: undefined,
      customBindings: undefined,
      extraParams: undefined,
      ...(clipCap ? { cullMode: 'none' as const } : {}),
    } as KernelStandardMaterialInput);
  }

  private ensureSkinnedVariant(mat: CachedMaterialRecord, clipCap: boolean): MaterialId {
    const cached = clipCap ? mat.clipCapSkinnedMaterialId : mat.skinnedMaterialId;
    if (cached !== undefined) return cached;
    const effectiveVariant = this.resolveEffectiveMaterialInput(
      this.buildSkinnedVariantBaseInput(mat, clipCap),
    );
    const created = this.createMaterialVariant(mat, effectiveVariant);
    if (created !== undefined) {
      const rawVarQ = effectiveVariant.queue;
      mat.skinnedQueue =
        rawVarQ !== undefined
          ? resolveSkinnedQueueForBase(rawVarQ, mat.transparent)
          : this.resolveSkinnedVariantQueue(mat);
      mat.skinnedHasCustomShadow = effectiveVariant.customShadowShaderKey !== undefined;
      if (clipCap) mat.clipCapSkinnedMaterialId = created;
      else mat.skinnedMaterialId = created;
      this.materialsRevision++;
    }
    return created ?? mat.materialId;
  }

  private resolveObjectQueueForMesh(
    mat: CachedMaterialRecord,
    meshSkinned: boolean,
    explicitObjQueue?: number | undefined,
    transparentOverride?: boolean | undefined,
  ): number {
    const baseQueue = explicitObjQueue ?? mat.queue;
    if (!meshSkinned) return baseQueue;
    if (
      !mat.skinned &&
      mat.skinnedQueue !== undefined &&
      (explicitObjQueue === undefined || explicitObjQueue === mat.queue)
    ) {
      return mat.skinnedQueue;
    }
    if (mat.input.customShadowShaderKey === undefined) {
      return resolveSkinnedQueueForBase(
        baseQueue,
        transparentOverride ?? (mat.transparent || baseQueue > 2500),
      );
    }
    return baseQueue;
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
    const hasExtPlanes = (camera.clippingPlanes?.length ?? 0) > 0;
    if (camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined || hasExtPlanes) {
      this.ensureDiscardFeaturesActive();
    }
    if (!this.discardFeaturesActive && this.sceneSources.size > 0) {
      for (const source of this.sceneSources.values()) {
        if (source.hasLodFade) {
          this.lodFadeUsed = true;
          this.ensureDiscardFeaturesActive();
          break;
        }
      }
    }
    const nextClipCaps =
      isCameraClipCapsActive(camera) || (hasExtPlanes && camera.clipCaps === true);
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

  private prepareWaveEMaterialInput(raw: KernelStandardMaterialInput): KernelStandardMaterialInput {
    return prepareWaveEMaterialInput(
      {
        supportsScene4Bgl: this.supportsScene4Bgl,
        supportsSplitVertexStreams: this.assets.supportsSplitVertexStreams,
        supportsForwardExtras: this.supportsForwardExtras,
        supportsCubeArrayDepth: this.supportsCubeArrayDepth,
        float16Filterable: this.float16Filterable,
        hdrFormat: this.hdrFormat,
        resources: this.resources,
        ensureTexture: (t) => this.ensureTexture(t),
        ensureSampler: (k, d) => this.ensureSampler(k, d),
        registerCustomShader: (k, c, o) => this.registerCustomShader(k, c, o),
        markSynthesizedStandardShadow: (k) => {
          const rec = this.customShaders.get(k);
          if (rec !== undefined) rec.synthesizedStandardShadow = true;
        },
      },
      this.waveEState,
      raw,
    );
  }

  ensureMaterial(rawInput: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
    const input = this.prepareWaveEMaterialInput(rawInput);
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
    existing.revision = (existing.revision ?? 1) + 1;
    this.recovery.updateMaterial(existing.input, dst);
    this.uploadAllMaterialVariantParams(existing);
    this.slotSubs.vsm?.onMaterialExtraParamsUpdated(existing);
    if (existing.input.customShadowShaderKey !== undefined) {
      this.passes.shadowCache.invalidate();
    }
    return true;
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
      return this.updateExistingMaterial(existing, input, params);
    }

    const effectiveInput = this.resolveEffectiveMaterialInput(input);
    const resolved = this.resolveMaterialSetup(effectiveInput);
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
      standardParent: resolved.standardParent,
      uniformLayers: resolved.uniformLayers,
      uniformStandardOnly: !this.supportsScene4Bgl && canUseStandardOpaquePbr(input),
      revision: 1,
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
      customBindingTexIds: resolveCustomBindingTexIds(this.textures, input.customBindings),
      uniformFallbackSurface: resolved.uniformFallbackSurface,
    });
    this.materialsRevision++;
    this.recovery.saveMaterial(input, paramCopy);
    return matIdRes;
  }

  private updateExistingMaterial(
    existing: CachedMaterialRecord,
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    if (
      materialRequiresRebuild(
        this.textures,
        this.samplers,
        existing,
        input,
        params,
        !this.supportsScene4Bgl ||
          (!this.discardFeaturesActive && this.kernel.prefersSpecializedOpaquePbr === true),
        !this.supportsScene4Bgl,
      )
    ) {
      return this.rebuildMaterialRecord(input.key, existing, input, params);
    }
    if (!floatArraysEqual(existing.params, params)) {
      const prevInput = existing.input;
      existing.params.set(params);
      existing.input = input;
      existing.revision = (existing.revision ?? 1) + 1;
      updateCachedMaterialRecord(existing, input);
      this.recovery.updateMaterial(input, existing.params);
      this.uploadAllMaterialVariantParams(existing);
      this.slotSubs.vsm?.onMaterialRecordUpdated(prevInput, existing);
      if (input.customShadowShaderKey !== undefined) {
        this.passes.shadowCache.invalidate();
      }
    } else if (
      existing.standardParent !== undefined &&
      existing.input !== input &&
      (existing.input.baseColorTextureKey !== input.baseColorTextureKey ||
        existing.input.normalTextureKey !== input.normalTextureKey ||
        existing.input.metallicRoughnessTextureKey !== input.metallicRoughnessTextureKey ||
        existing.input.emissiveTextureKey !== input.emissiveTextureKey ||
        existing.input.occlusionTextureKey !== input.occlusionTextureKey ||
        existing.input.samplerKey !== input.samplerKey)
    ) {
      // Unresolved and aliased resources can have equal GPU IDs. Keep the
      // instance's new keys for replay without touching the live bindings.
      existing.input = input;
      this.recovery.updateMaterial(input, existing.params);
    }
    return ok(existing.materialId);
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
    if (!acceptsVertexReplacement(rec, vertices)) return ok(false);
    const bytes = meshBytes(vertices);
    const res = this.assets.updateMeshVertices(rec.meshId, bytes);
    if (!res.ok) return res;
    // Replacement bytes do not carry a source-weight proof.
    rec.singleJointMax = undefined;
    rec.revision = (rec.revision ?? 1) + 1;
    if (bounds !== undefined) {
      rec.boundsMin = bounds.boundsMin;
      rec.boundsMax = bounds.boundsMax;
    }
    if (invalidateShadow) {
      this.slotSubs.vsm?.invalidateMesh(rec.meshId);
      this.passes.markShadowContentDirty();
    }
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
    rec.revision = (rec.revision ?? 1) + 1;
    this.slotSubs.vsm?.invalidateMesh(rec.meshId);
    this.passes.markShadowContentDirty();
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
      vertexCount: s.vertexCount ?? (s.indexCount !== undefined ? 0 : rec.vertexCount),
    }));
    const res = this.assets.updateMeshSubmeshes(rec.meshId, normalized);
    if (!res.ok) return res;
    rec.submeshes = normalized;
    rec.revision = (rec.revision ?? 1) + 1;
    this.slotSubs.vsm?.invalidateMesh(rec.meshId);
    this.passes.markShadowContentDirty();
    return ok(true);
  }

  registerMeshClusterLod(
    key: KernelResourceKey,
    tables: ClusterLodAssetTables,
  ): {
    readonly ok: boolean;
    readonly reason?: ClusterLodRejectionReason | undefined;
    readonly detail?: string | undefined;
  } {
    const rec = this.meshes.get(key);
    const cl = this.slotSubs.clusterLod;
    if (cl === undefined) {
      return { ok: false, reason: 'disabled', detail: 'clusterLodPlugin is not installed' };
    }
    const res = cl.register(key, rec, tables);
    if (res.ok && rec !== undefined) this.slotSubs.vsm?.invalidateMesh(rec.meshId);
    return res;
  }

  unregisterMeshClusterLod(key: KernelResourceKey): boolean {
    const rec = this.meshes.get(key);
    const okUnreg = this.slotSubs.clusterLod?.unregister(key, rec) ?? false;
    if (okUnreg && rec !== undefined) this.slotSubs.vsm?.invalidateMesh(rec.meshId);
    return okUnreg;
  }

  hasMeshClusterLod(key: KernelResourceKey): boolean {
    return this.slotSubs.clusterLod?.has(this.meshes.get(key)) ?? false;
  }

  removeMesh(key: KernelResourceKey): boolean {
    const rec = this.meshes.get(key);
    if (rec === undefined) return false;
    this.slotSubs.clusterLod?.onRemoveMesh(key, rec.meshId);
    if (!this.supportsScene4Bgl) {
      for (const source of this.sceneSources.values()) source.retireFallbackMesh(rec.meshId);
    }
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
    this.textureUploadMeta.delete(key);
    this.externalImageTexMeta.delete(key);
    this.recovery.deleteTexture(key);
    this.mipGenQueue.remove(id);
    return true;
  }

  /** Associates an externally owned GPU `TextureId` (such as an offscreen render target) with `key`. */
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void {
    this.textures.set(key, textureId);
    this.textureUploadMeta.delete(key);
    this.externalTextureKeys.add(key);
  }

  /** Detaches an externally owned texture key without destroying the underlying GPU texture. */
  unregisterExternalTexture(key: KernelResourceKey): boolean {
    if (!this.externalTextureKeys.delete(key)) return false;
    this.textureUploadMeta.delete(key);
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
    this.materialsRevision++;
    this.alphaHashMaterials.delete(key);
    this.alphaToCoverageMaterials.delete(key);
    this.unfoggedOpaqueMaterials.delete(key);
    this.clipMaterials.delete(key);
    this.clipShadowMaterials.delete(key);
    this.recovery.deleteMaterial(key);
    return true;
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError> {
    this.slotSubs.shadowBounds.markSkinPoseDirty();
    this.publication.invalidateShadowCasters();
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
    encoding?: 'linear',
  ): number {
    let entry = this.skinPalettes.get(skinKey);
    if (entry) entry.linearJointCount = 0;
    if (jointCount <= 0) return 0;
    const needed = jointCount * 16;
    if (entry === undefined || entry.jointCount < jointCount) {
      entry = {
        offset: this.nextSkinJointOffset,
        jointCount,
        linearJointCount: 0,
        matrices: new Float32Array(needed),
      };
      this.nextSkinJointOffset += jointCount;
      this.skinPalettes.set(skinKey, entry);
    }
    const dst = entry.matrices;
    dst.set(matrices.length === needed ? matrices : matrices.subarray(0, needed));
    this.setSkinJoints(entry.offset, dst.length === needed ? dst : dst.subarray(0, needed));
    if (encoding === 'linear' && matrices.length >= needed) entry.linearJointCount = jointCount;
    return entry.offset + 1;
  }

  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    revision?: number,
  ): Result<boolean, KernelError> {
    const state = this.uiOverlay;
    const res = uploadStandardUiOverlay(this.assets, state, width, height, rgbaBytes, revision);
    if (!res.ok) return res;
    if (res.value.invalidated) this.graphCache.invalidate();
    this.recovery.saveUiOverlay(state.width, state.height, rgbaBytes, res.value.rev);
    return ok(res.value.resized);
  }

  /** The document retains clean frames. Only an accepted recording advances its target revision. */
  paintNativeUi(
    timeMs: number,
    width: number,
    height: number,
    paint: (
      timeMs: number,
      kernel: unknown,
      id: number,
      revision: number,
      reset: boolean,
    ) => 'compositor' | 'texture' | null,
  ): Result<void, KernelError> {
    const state = this.uiOverlay;
    // Retained layers draw directly over the scene. Reserve the ID only. The native
    // executor sizes the texture before a full-scene recording or standalone readback.
    const target = ensureStandardUiTarget(this.assets, state, 1, 1);
    if (!target.ok) return target;
    const route = paint(
      timeMs,
      this.kernel,
      target.value,
      state.revision + 1,
      !state.active && state.revision !== 0,
    );
    if (route === null) return ok(undefined);
    if (!state.active || route !== state.nativeRoute) this.graphCache.invalidate();
    if (state.nativeRoute === undefined) this.recovery.clearUiOverlay();
    state.nativeRoute = route;
    state.active = true;
    state.revision++;
    state.width = width;
    state.height = height;
    return ok(undefined);
  }

  clearUiOverlay(): void {
    this.recovery.clearUiOverlay();
    if (this.uiOverlay.active) {
      this.uiOverlay.active = false;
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
    const state = {
      buffer: this.debugLineBuffer,
      capacityBytes: this.debugLineCapacityBytes,
      vertexCount: this.debugLineVertexCount,
    };
    const res = uploadStandardDebugLines(
      this.assets,
      state,
      vertices,
      GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST,
    );
    if (!res.ok) return res;
    this.debugLineBuffer = state.buffer;
    this.debugLineCapacityBytes = state.capacityBytes;
    this.debugLineVertexCount = state.vertexCount;
    this.recovery.saveDebugLines(vertices);
    if (res.value.invalidated) this.graphCache.invalidate();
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
      const nextQueue = this.resolveObjectQueueForMesh(matRec, meshRec.skinned);
      if (tracked.materialId !== nextMatId || tracked.queue !== nextQueue) {
        tracked.materialId = nextMatId;
        tracked.queue = nextQueue;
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
      hasTransparent: scene.transparent > (this.supportsScene4Bgl ? scene.waterSlw : 0),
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
    if (retry && !retry.ok) return retry;
    const encoded = this.encodeSnapshotDelta(input);
    const committed = this.commitEncodedDelta(encoded);
    if (!committed.ok) return committed;
    return ok({
      hasTransparent: encoded.hasTransparent,
      skinnedCount: encoded.skinnedCount,
      fallbackDraws: [],
    });
  }

  private commitEncodedDelta(
    encoded: ReturnType<KernelStandardSceneRenderer['finishEncodedDelta']>,
  ): Result<void, KernelError> {
    if (encoded.writer && encoded.hasDelta) {
      const committed = commitScenePublication(
        this.publication,
        this.kernel,
        encoded.writer,
        encoded.hasSceneEdits,
      );
      if (!committed.ok) return committed;
    } else if (encoded.hasSceneEdits) {
      // Skinning can change caster bounds without a new object row.
      this.publication.invalidateShadowCasters();
    }
    return ok(undefined);
  }

  private syncObjectDrawParams(
    row: ReturnType<KernelSceneObjects['update']>,
    obj: KernelStandardRenderObjectInput,
    skinSlot: number,
  ): void {
    const skinLocal = obj.skinInLocalSpace === true || obj.skinAffinePoint === true;
    const invChannels = encodeInvertedChannelMask(obj.lightingChannels);
    const paramX = obj.lodFade ?? 0;
    if (paramX !== 0) {
      this.lodFadeUsed = true;
      this.ensureDiscardFeaturesActive();
    }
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
    const materialId = this.resolveMaterialIdForMesh(mat, mesh.skinned);
    const baseQueue = obj.queue ?? mat.queue;
    const transparent = mat.transparent || baseQueue > 2500;
    const queue = this.resolveObjectQueueForMesh(mat, mesh.skinned, obj.queue, transparent);
    const topo = mat.input.primitiveTopology;
    const canCast =
      obj.castShadow !== false &&
      (!transparent || (mat.input.transmission ?? 0) > 0) &&
      (topo === undefined || topo === 'triangle-list');
    const row = this.objects.update(
      obj,
      mesh.meshId,
      materialId,
      mesh,
      sceneObjectFlags(obj, transparent, mat.canDiscard, canCast),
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

  /**
   * Shorthand frame submission helper accepting flat camera/sun/draws fields
   * (used by WebGL2 uniform PBR & parity test harnesses).
   */
  render(input: StandardFrameShorthand): Result<FrameSubmitReceipt, KernelError> {
    return this.renderFrame(expandStandardFrame(input));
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
    let hasTransparent =
      baseHasTransparent ||
      this.objects.transparent > (this.supportsScene4Bgl ? this.objects.waterSlw : 0);
    let skinnedCount = baseSkinnedCount + this.objects.skinned;
    let fallbackDraws: KernelUniformFallbackDraw[] | readonly KernelUniformFallbackDraw[] =
      baseFallbackDraws ?? EMPTY_FALLBACK_DRAWS;
    if (this.sceneSources.size > 0) {
      for (const source of this.sceneSources.values()) {
        if (source.hasTransparent) hasTransparent = true;
        skinnedCount += source.skinnedObjectCount;
        if (this.supportsScene4Bgl || source.fallbackDraws.length === 0) continue;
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

  private takeStagedScene(): StagedScene {
    const kernel = this.kernel;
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

    return { delta: stagedDelta, shadowChanged: stagedShadow };
  }

  /** Deferred scene changes are safe only for a view without synchronous consumers.
   * An admission-only transport cannot advance a feature's visual history. */
  private scenePacketTarget(
    input: StandardView,
    fallbackDrawCount: number,
  ): RecordingTarget<'submitPipelinedFrameAsync'> | undefined {
    if (
      !this.supportsScene4Bgl ||
      !supportsRecording(this.kernel, 'submitPipelinedFrameAsync') ||
      fallbackDrawCount > 0 ||
      requiresSynchronousReadback(input) ||
      input.occlusionCulling === true ||
      input.forwardInlineSsr?.enabled === true ||
      input.deferredSsr?.enabled === true ||
      input.camera.autoExposure !== undefined ||
      input.camera.motionBlur !== undefined ||
      this.historyPool.slotCount > 0 ||
      this.features.some((feature) => feature.onFrameSubmitted || feature.onFrameDiscarded) ||
      hasActiveGpuDrivenCpuPrep(
        input,
        this.slotSubs.vis?.hasRetainedState() ?? false,
        this.slotSubs.clusterLod?.hadQueueOverrides ?? false,
        this.slotSubs.vsm?.hasRetainedState() ?? false,
      )
    )
      return undefined;
    return this.kernel;
  }

  /** A queued result acknowledges handoff. Fallback returns an executed receipt. */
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
    const target = this.scenePacketTarget(input, agg.fallbackDraws.length);
    if (!target) {
      return this.renderPreparedFrame(
        input,
        agg.hasTransparent,
        agg.skinnedCount,
        agg.fallbackDraws,
      );
    }

    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const lighting = this.stageViewLighting(input, width, height);
    if (!lighting.ok) return lighting;
    const admitted = this.recordStandardFrame(
      {
        input,
        width,
        height,
        hasTransparent: agg.hasTransparent,
        skinnedObjectCount: agg.skinnedCount,
        fallbackDraws: agg.fallbackDraws,
        forceWitnessRgba8: false,
      },
      { kind: 'packet', culls: [], target, ...this.takeStagedScene() },
    );
    if (!admitted.ok) return admitted;
    const receipt = buildAsyncExternalReceipt(admitted.value.frameId, this.publication.revision);
    const mergedPassCount = admitted.value.mergedPassCount;
    return ok(mergedPassCount > 0 ? { ...receipt, mergedPassCount } : receipt);
  }

  /**
   * Renders a single unified frame across all committed `KernelSceneSource` partitions
   * (e.g. Native ECS + Three.js Direct) using one explicit camera/environment/post authority.
   */
  // Callers that project this method with ReturnType keep the ordinary
  // synchronous contract. A pending receipt requires an explicit opt-in.
  renderCompositeFrame(
    input: KernelStandardCompositeFrameInput,
    allowQueue: boolean,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError>;
  renderCompositeFrame(
    input: KernelStandardCompositeFrameInput,
  ): Result<FrameSubmitReceipt, KernelError>;
  renderCompositeFrame(
    input: KernelStandardCompositeFrameInput,
    allowQueue = false,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderCompositeFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    this.syncClipCapsState(input.camera);
    const normalizedInput = input.lights === undefined ? { ...input, lights: [] } : input;
    const display =
      allowQueue &&
      supportsRecording(this.kernel, 'enqueueFrame') &&
      input.outputTextureId === undefined &&
      !requiresSynchronousReadback(normalizedInput)
        ? this.kernel
        : undefined;
    const bundle =
      this.supportsScene4Bgl &&
      display?.supportsQueuedSceneDelta === true &&
      input.occlusionCulling !== true &&
      input.occlusionCandidates !== true &&
      !hasActiveGpuDrivenCpuPrep(
        normalizedInput,
        this.slotSubs.vis?.hasRetainedState() ?? false,
        this.slotSubs.clusterLod?.hadQueueOverrides ?? false,
        this.slotSubs.vsm?.hasRetainedState() ?? false,
      );
    // Only append to this view's staged partition. An authored light table can
    // differ from the culled table; acknowledge it before deriving the next one.
    const staged =
      bundle && !this.publication.hasStagedLights ? this.stagedPartitionDelta : undefined;
    if (staged) {
      this.rebindSceneMaterials(staged);
      if (input.lights !== undefined) this.publication.lights(staged, input.lights);
    } else {
      const lightsCommit = this.commitPartitionedDelta(
        (writer) => this.rebindSceneMaterials(writer),
        {
          elapsedSeconds: input.elapsedSeconds,
          deltaSeconds: input.deltaSeconds,
          lights: input.lights,
          deferCommit: bundle,
        },
      );
      if (!lightsCommit.ok) return lightsCommit;
    }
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
      false,
      display,
      bundle,
    );
  }

  private rebindSceneMaterials(writer: SceneDeltaWriter): void {
    if (this.pendingMaterialRebinds.size === 0) return;
    for (const source of this.sceneSources.values()) {
      source.rebindMaterials(this.pendingMaterialRebinds, writer);
    }
    this.pendingMaterialRebinds.clear();
  }

  private flushPendingMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
  ): void {
    this.mipGenQueue.flush(rec, this.assets);
  }

  private emitPostMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
    ids: readonly TextureId[] | undefined,
    prefilters?: readonly PlanarPrefilterMipGenDesc[] | undefined,
  ): void {
    emitStandardPostMipGens({
      rec,
      ids,
      prefilters,
      hdrFormat: this.hdrFormat,
      postSampler: this.resources.postSampler,
      assets: this.assets,
      planarPrefilterShaders: this.planarPrefilterShaders,
      planarSlot: this.slots.get('planar-reflection'),
    });
  }

  /** Prepare only traditional shadows needed by the selected method and local lights. */
  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
    virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
  ): KernelStandardShadowAtlasState | undefined {
    return this.passes.prepareShadowAtlas(camera, lights, virtualShadowMap);
  }

  getLastForwardScreenShadowState(): ReturnType<
    StandardRendererPasses['getLastForwardScreenShadowState']
  > {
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
    invalidMotionObjectIds?: ReadonlySet<number> | undefined,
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
          invalidMotionObjectIds,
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

  private findSceneObjectRow(objectId: number) {
    const direct = this.objects.getByObjectId(objectId);
    if (direct !== undefined) return direct;
    for (const src of this.sceneSources.values()) {
      const found = src.getObjectByObjectId(objectId);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private resolveDirectRowObject = (objectId: number): DirectRowIndirectObjectInfo | undefined =>
    this.findSceneObjectRow(objectId);

  private encodeDirectRowIndirectDraws = (
    pass: KernelGraphRasterEncoder,
    opts: DirectRowIndirectDrawOptions,
  ): boolean => {
    const rowToObjectId = this.assets.getSceneRowToObjectId?.();
    return rowToObjectId !== undefined
      ? this.directRowIndirect.encodeDraws(
          pass,
          opts,
          rowToObjectId,
          this.resolveDirectRowObject,
          this.meshesById,
          this.materialMetaById,
        )
      : false;
  };

  private resolveOcclusionBoundsRow = (objectId: number): OcclusionBoundsRowSource | undefined => {
    const row = this.findSceneObjectRow(objectId);
    if (row === undefined) return undefined;
    const scratch = this.occlusionRowScratch;
    scratch.world = row.world;
    scratch.worldOffset = row.offset;
    scratch.boundsMin = row.localBoundsMin;
    scratch.boundsMax = row.localBoundsMax;
    scratch.frustumCulled = (row.objFlags & 8) !== 0;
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
    const rowToObjectId = active ? this.assets.getSceneRowToObjectId?.() : undefined;
    if (rowToObjectId === undefined) return;
    const [hzbW, hzbH] = resolveRoundedScaledExtent(
      input.renderScale,
      width,
      height,
      input.fixedSceneScale,
    );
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

  /** Updates the default directional/spot shadow tile resolution ceiling at runtime. */
  setDefaultShadowMapSize(size: number): void {
    if (Number.isFinite(size) && size >= 256) {
      this.shadowMapSize = Math.max(256, Math.round(size));
    }
  }

  /** Returns the active GPU HZB occlusion controller when supported by the backend. */
  getHzbController(): KernelHzbController | undefined {
    return this.kernel.assets?.getHzbController?.();
  }

  getClusterLodDiagnostics(): ClusterLodFrameDiagnostics | undefined {
    return this.slotSubs.clusterLod?.diagnostics;
  }
  readClusterLodGpuCounters() {
    return this.slotSubs.clusterLod?.readGpuCounters() ?? Promise.resolve(undefined);
  }
  getClusterLodMainDraws(): readonly ClusterLodPreparedInstanceDraw[] {
    return this.slotSubs.clusterLod?.mainDraws ?? EMPTY_CLUSTER_LOD_MAIN_DRAWS;
  }
  getVirtualShadowMapDiagnostics(): VirtualShadowMapFrameDiagnostics | undefined {
    return this.slotSubs.vsm?.diagnostics;
  }
  readVirtualShadowMapTelemetry(): Promise<VirtualShadowMapGpuTelemetry | undefined> {
    return this.slotSubs.vsm?.readGpuTelemetry() ?? Promise.resolve(undefined);
  }
  readVirtualShadowMapOwnership(): Promise<VirtualShadowMapOwnershipSnapshot | undefined> {
    return this.slotSubs.vsm?.readGpuOwnership() ?? Promise.resolve(undefined);
  }
  readVirtualShadowMapAttribution(): Promise<VirtualShadowMapAttributionSnapshot | undefined> {
    return this.slotSubs.vsm?.readGpuAttribution() ?? Promise.resolve(undefined);
  }
  invalidateVirtualShadowMap(target: VirtualShadowMapDirtyTarget = 'all'): void {
    this.slotSubs.vsm?.invalidate(target);
  }
  private notifyFeatures(submitted: boolean): void {
    if (submitted) this.slotSubs.clusterLod?.controller.commitSubmittedShadowCuts();
    else this.slotSubs.clusterLod?.controller.discardPreparedCuts();
    if (!submitted) this.passes.invalidateShadowCache();
    for (let i = 0; i < this.features.length; i++) {
      const f = this.features[i];
      if (submitted) f?.onFrameSubmitted?.();
      else f?.onFrameDiscarded?.();
    }
  }
  private discardPreparedFrame(abortEpoch: number, packet?: StagedScene): void {
    if (packet?.delta) this.publication.reject(packet.delta, packet.shadowChanged);
    this.historyPool.discardPendingFrame();
    this.passes.discardSubmittedElapsedTime();
    this.slotSubs.vsm?.discardPreparedFrame();
    if (this.batchNotifications.discardFrame(abortEpoch)) this.notifyFeatures(false);
    if (this.occlusionFramePrepared) {
      this.occlusionBoundsTable.discardPreparedFrame();
      this.occlusionFramePrepared = false;
    }
  }
  getVisibilityBufferDiagnostics(): VisibilityBufferFrameDiagnostics | undefined {
    return this.slotSubs.vis?.diagnostics;
  }

  getVisibilityBufferInspectionBuffers(): VisibilityBufferInspectionBuffers | undefined {
    const plan = this.slotSubs.vis?.currentPlan;
    return plan?.active === true ? plan.buffers : undefined;
  }

  /** @internal Query Visibility Buffer surface shade program cache counters. */
  _getVisibilityBufferShadeCacheState(): {
    readonly maxPrograms: number;
    readonly cachedCount: number;
    readonly pendingRetiredCount: number;
  } {
    return {
      maxPrograms: this.slotSubs.vis?.maxCachedSurfaceShadePrograms ?? 0,
      cachedCount: this.slotSubs.vis?.cachedSurfaceShadeProgramCount ?? 0,
      pendingRetiredCount: this.slotSubs.vis?.pendingRetiredShaderCount ?? 0,
    };
  }

  /** @internal Override Visibility Buffer surface shade program cache capacity for testing. */
  _setVisibilityBufferMaxCachedShadePrograms(maxPrograms: number): void {
    this.slotSubs.vis?.setMaxCachedSurfaceShadePrograms(maxPrograms);
  }

  private prepareVisibilityBufferForTopology(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    topology: import('./standard-graph.js').KernelStandardGraphTopology,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
    clusterLodPlan?: ClusterLodPreparedViewPlan | undefined,
  ): PreparedVisibilityViewPlan | undefined {
    if (this.slotSubs.vis === undefined) return undefined;
    const requested = input.visibilityBuffer === true;
    if (!requested && !this.slotSubs.vis.hasRetainedState()) {
      return undefined;
    }
    const [scaledW, scaledH] = resolveRoundedScaledExtent(
      topology.renderScale,
      width,
      height,
      topology.fixedSceneScale,
    );
    const { customDeferredQueueSet, excludedNonDeferredQueueSet } =
      this.slotSubs.vis.prepareQueueSets(
        this.customDeferredGbufferQueueList,
        this.customScreenShadowQueueList,
        this.customGBufferQueueList,
        topology.hasForwardOnlyDeferred === true,
      );
    const hasAfterOpaqueRetest = activeFeatures.some(
      (f) => f.enabled !== false && f.stage === 'after-opaque-visible',
    );
    const twoPhaseOcclusion =
      hasAfterOpaqueRetest ||
      topology.deferredVisibleSurfaceTwoPhase === true ||
      topology.opaqueHzbTwoPhase === true;
    const velocityPrimed =
      topology.hasVelocityFeature === true &&
      activeFeatures.some((f) => f.enabled !== false && f.name === 'kernel.scene-velocity');
    const requestedSamples = input.camera.sampleCount === 4 ? 4 : (topology.sampleCount ?? 1);
    return this.slotSubs.vis.prepareView(
      {
        viewName: 'main',
        requested,
        shadeMode: input.visibilityBufferShadeMode,
        forceManualIndexRaster: input.visibilityForceManualIndexRaster,
        deferredPath: topology.deferredPath === true,
        compactGbuffer: topology.compactGbuffer === true,
        compactGbufferChannels: topology.compactGbufferChannels === true,
        hasTemporalAttachment:
          topology.hasDeferredSceneData === true || topology.deferredSsr === true,
        hasSubsurfaceAttachment: topology.deferredSubsurface === true,
        hasVisibleSurfaceAttachment: topology.deferredVisibleSurface === true,
        sampleCount: requestedSamples,
        multiView: input.visibilityMultiView === true,
        hasStencil: topology.hasStencil === true,
        velocityPrimedMainDepth: velocityPrimed,
        twoPhaseOcclusion,
        hasForwardOnlyDeferred: topology.hasForwardOnlyDeferred === true,
        unfoggedOpaque: topology.unfoggedOpaque === true,
        hdrFormat: topology.hdrFormat,
        width: scaledW,
        height: scaledH,
        viewport: input.camera.viewport,
        layerMask: input.camera.cullMask ?? 0xffff_ffff,
        viewProj: input.camera.viewProj,
        customDeferredQueueSet,
        excludedNonDeferredQueueSet,
        rowToObjectId: this.assets.getSceneRowToObjectId?.(),
        resolveObject: this.resolveDirectRowObject,
        meshesById: this.meshesById,
        materialsByKey: this.materials,
        materialMetaById: this.materialMetaById,
        customShaders: this.customShaders,
        clusterLodPlan,
      },
      this.supportsCompute,
    );
  }

  /** Append the view table to the same scene revision on both synchronous and pipelined hosts. */
  private stageViewLighting(
    input: StandardView,
    width: number,
    height: number,
    encoded?: SceneDeltaWriter,
  ): Result<void, KernelError> {
    const words = this.passes.updateClusterLightingForFrame(input, width, height);
    if (!words || !this.kernel.beginSceneDelta || !this.kernel.commitSceneDelta)
      return ok(undefined);
    if (!encoded && this.stagedPartitionDelta === undefined) {
      const retry = this.publication.retry(this.kernel);
      if (retry && !retry.ok) return retry;
    }
    if (!this.publication.hasClusterChange(words)) return ok(undefined);
    let writer = encoded ?? this.stagedPartitionDelta;
    if (!writer) {
      writer = this.kernel.beginSceneDelta();
      this.publication.begin(writer, input.elapsedSeconds, input.deltaSeconds);
      this.stagedPartitionDelta = writer;
    }
    this.publication.clusters(writer, words);
    return ok(undefined);
  }

  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    forceWitnessRgba8?: boolean,
  ): Result<FrameSubmitReceipt, KernelError>;
  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    forceWitnessRgba8: boolean,
    display: RecordingTarget<'enqueueFrame'> | undefined,
    bundle: boolean,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError>;
  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    forceWitnessRgba8 = false,
    display?: RecordingTarget<'enqueueFrame'>,
    bundle = false,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError> {
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const lighting = this.stageViewLighting(input, width, height);
    if (!lighting.ok) return lighting;
    if (!bundle) {
      const flushed = this.flushStagedSceneDelta();
      if (!flushed.ok) return flushed;
      const flushedMatParams = this.pendingMaterialParamUpdates.flushSync(
        this.kernel,
        this.publication,
        this.assets,
      );
      if (!flushedMatParams.ok) return flushedMatParams;
    }
    this.slotSubs.clusterLod?.syncQueues({
      opt: input.clusterLod,
      camera: input.camera,
      width,
      height,
      supportsScene4Bgl: this.supportsScene4Bgl,
      supportsCompute: this.supportsCompute,
      materials: this.materials,
      rootObjects: this.objects,
      sceneSources: this.sceneSources.size === 0 ? EMPTY_SCENE_SOURCES : this.sceneSources.values(),
      meshesById: this.meshesById,
      commitRootDelta: () => this.commitPartitionedDelta((w) => this.objects.write(w)),
    });

    if (!this.supportsScene4Bgl) {
      this.passes.selectFallbackDraws(fallbackDraws, input.camera);
      fallbackDraws = this.passes.visibleFallbackDraws;
      hasTransparent = this.passes.transparentFallbackDraws.length > 0;
    }

    return this.recordStandardFrame(
      {
        input,
        width,
        height,
        hasTransparent,
        skinnedObjectCount,
        fallbackDraws,
        forceWitnessRgba8,
      },
      display
        ? { kind: 'display', culls: [], target: display, ...this.takeStagedScene() }
        : 'immediate',
    );
  }

  private recordStandardFrame(
    view: FrameRecording,
    transport: ScenePacket,
  ): Result<PacketAdmission, KernelError>;
  private recordStandardFrame(
    view: FrameRecording,
    transport: 'immediate' | DisplaySubmission,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission, KernelError>;
  /** One graph, cull order and command stream for local, Worker and native callers. */
  private recordStandardFrame(
    view: FrameRecording,
    transport: 'immediate' | DisplaySubmission | ScenePacket,
  ): Result<FrameSubmitReceipt | PendingFrameSubmission | PacketAdmission, KernelError> {
    const { input, width, height, hasTransparent, skinnedObjectCount, fallbackDraws } = view;
    const abortEpoch = this.batchNotifications.beginPreparation();
    const scenePacket = transport !== 'immediate' ? transport : undefined;
    const hadShadowAtlasBeforeFrame = this.passes.snapshotPrevShadowStateForPlanar(
      input.planarCaptures,
    );
    const prepRes = this.passes.prepareFrameGraph(
      input,
      width,
      height,
      hasTransparent,
      scenePacket ? this.publication.shadowRevision + Number(scenePacket.shadowChanged) : undefined,
      view.forceWitnessRgba8,
      skinnedObjectCount > 0,
    );
    if (!prepRes.ok) {
      this.discardPreparedFrame(abortEpoch, scenePacket);
      return prepRes;
    }
    const prepared = prepRes.value;
    const shadowPlan = prepared.virtualShadowMapPlan;
    if (!prepareStandardVsmRasterPrograms(shadowPlan)) {
      this.discardPreparedFrame(abortEpoch, scenePacket);
      return unavailableVsmPlan('prepare');
    }
    const frameId = ++this.framesSubmitted;
    const recRes =
      transport !== 'immediate'
        ? ok(transport.target.preparePipelinedRecorder(frameId, width, height))
        : this.kernel.beginFrame(frameId, width, height);
    if (!recRes.ok) {
      this.discardPreparedFrame(abortEpoch);
      return recRes;
    }
    const rec = recRes.value;
    this.flushPendingMipGens(rec);
    const cullsRes = runStandardFrameCulls(
      transport === 'immediate' ? this.kernel : transport.culls,
      this.supportsScene4Bgl && input.skipScene4BglDraw !== true,
      prepared.sh.renderShadowPass,
      prepared.sh.cascadeCount,
      this.passes.cascadeCullVps,
      this.passes.cascadeCamPositions,
      this.passes.cascadeLayerMasks,
      input.camera,
      input.planarCaptures,
      {
        rootObjects: this.objects,
        sceneSources: this.sceneSources,
        externalHasTransparent: isExternalTransparentView(input),
        hasWaterSlw: prepared.topology.hasWaterSlw === true,
        customTransparentCount: prepared.customTransparentDraws.length,
        fallbackTransparentCount: this.passes.transparentFallbackDraws.length,
        scratch: this.translucencyCullScratch,
      },
    );
    if (!cullsRes.ok) {
      this.discardPreparedFrame(abortEpoch, scenePacket);
      return cullsRes;
    }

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
      this.translucencyCullScratch.result,
    );
    this.labelPasses(prepared.graph);
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds, input.postPrefilterMipGens);
    const graphMerged = prepared.graph.getLastMergedPassCount();
    if (shadowPlan && !isVirtualShadowMapPlanCurrent(shadowPlan)) {
      this.discardPreparedFrame(abortEpoch, scenePacket);
      return unavailableVsmPlan('record');
    }
    if (transport === 'immediate')
      return this.finishPreparedFrame(abortEpoch, this.kernel.submitFrame(rec), graphMerged);
    if (transport.kind === 'packet') {
      const packet = transport;
      const submitted = packet.target.submitPipelinedFrameAsync(rec, {
        ...(packet.delta ? { delta: packet.delta } : {}),
        culls: packet.culls,
      });
      if (!submitted.ok) {
        this.discardPreparedFrame(abortEpoch, packet);
        return submitted;
      }
      if (packet.delta) this.publication.accept(packet.delta, packet.shadowChanged);
      else if (packet.shadowChanged) this.publication.invalidateShadowCasters();
      // Only the source revision is accepted by this FIFO handoff. No GPU
      // receipt exists for this path, so it must not rotate temporal history.
      this.historyPool.discardPendingFrame();
      this.passes.discardSubmittedElapsedTime();
      return ok({ frameId: submitted.value, mergedPassCount: graphMerged });
    }
    const queued = transport.delta
      ? transport.target.enqueueFrame(rec, transport.culls, transport.delta)
      : transport.target.enqueueFrame(rec, transport.culls);
    if (!queued.ok) {
      this.discardPreparedFrame(abortEpoch, transport);
      return queued;
    }
    const submission = queued.value;
    return ok(
      pendingFrameSubmission((wait) => {
        const receipt = submission.finish(wait);
        if (!receipt) return undefined;
        if (transport.delta) {
          if (!receipt.ok && receipt.error instanceof RejectedSceneDelta) {
            this.publication.reject(transport.delta, transport.shadowChanged);
          } else {
            // Scene publication precedes plan/execute; failed draws still consume the revision.
            this.publication.accept(transport.delta, transport.shadowChanged);
          }
        }
        return this.finishPreparedFrame(abortEpoch, receipt, graphMerged);
      }),
    );
  }

  private finishPreparedFrame(
    abortEpoch: number,
    receipt: Result<FrameSubmitReceipt, KernelError>,
    graphMerged: number,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (receipt.ok && (receipt.value.status === 'failed' || receipt.value.queued)) {
      receipt = kernelErr<FrameSubmitReceipt>(
        'kernel-backend-runtime-error',
        'KernelStandardSceneRenderer.finishPreparedFrame',
        'an executed frame receipt',
        'The backend did not confirm frame submission.',
        receipt.value.frameId,
      );
    }
    if (receipt.ok) {
      this.passes.commitSubmittedElapsedTime();
      this.slotSubs.vsm?.commitPreparedFrame();
      this.historyPool.advanceFrame();
      this.batchNotifications.settleFrame(
        receipt.value.status !== 'pending-pipelines',
        (ok) => this.notifyFeatures(ok),
        abortEpoch,
      );
      if (this.occlusionFramePrepared) {
        this.occlusionBoundsTable.commitFrame();
        this.occlusionFramePrepared = false;
      }
      if (graphMerged > 0) {
        return ok({
          ...receipt.value,
          mergedPassCount: receipt.value.mergedPassCount + graphMerged,
        });
      }
    } else {
      this.discardPreparedFrame(abortEpoch);
    }
    return receipt;
  }

  getLastClusterLightingStats(): KernelClusterLightingStats {
    return this.passes.getLastClusterLightingStats();
  }

  getLastClusterFallbackUpload(): ReturnType<
    StandardRendererPasses['getLastClusterFallbackUpload']
  > {
    return this.passes.getLastClusterFallbackUpload();
  }

  private submitEncodedFrameSyncFallback(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    encoded: ReturnType<KernelStandardSceneRenderer['finishEncodedDelta']>,
  ): Result<number, KernelError> {
    const committed = this.commitEncodedDelta(encoded);
    if (!committed.ok) return committed;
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
    const target = this.scenePacketTarget(input, 0);
    if (!target) return this.submitEncodedFrameSyncFallback(input, encoded);
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const lighting = this.stageViewLighting(input, width, height, encoded.writer);
    if (!lighting.ok) return lighting;
    const delta =
      encoded.writer && encoded.writer.byteLength > SCENE_DELTA_HEADER_BYTES
        ? encoded.writer
        : undefined;
    const submitted = this.recordStandardFrame(
      {
        input,
        width,
        height,
        hasTransparent: encoded.hasTransparent,
        skinnedObjectCount: encoded.skinnedCount,
        fallbackDraws: [],
        forceWitnessRgba8: false,
      },
      { kind: 'packet', culls: [], target, delta, shadowChanged: encoded.hasSceneEdits },
    );
    return submitted.ok ? ok(submitted.value.frameId) : submitted;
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
    if (retry && !retry.ok) return retry;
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
    if (retry && !retry.ok) return retry;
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

    const savedClusterLodByKey = this.slotSubs.clusterLod?.snapshotForRecovery();
    this.directRowIndirect.resetForRecovery();
    this.slotSubs.vis?.resetForRecovery();
    this.slotSubs.vsm?.recover();
    this.supportsCompute = resolveSupportsCompute(this.kernel);
    this.supportsStorageTexture = resolveSupportsStorageTexture(this.kernel);
    const capabilities = createStandardSlotCapabilities(this.slots, this.kernel, this);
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
    resetWaveERendererState(this.waveEState);
    this.alphaToCoverageMaterials.clear();
    this.unfoggedOpaqueMaterials.clear();

    const savedCustomShaders = new Map(this.customShaders);
    const wasUiActive = this.uiOverlay.active;
    this.meshes.clear();
    this.meshesById.clear();
    this.materialMetaById.clear();
    this.textures.clear();
    this.externalTextureKeys.clear();
    this.samplers.clear();
    this.materials.clear();
    this.materialsRevision++;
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
    this.stagedPartitionDelta = undefined;
    this.stagedPartitionShadowChanged = false;
    this.publication.clear();
    this.mipGenQueue.resetForRecovery();
    this.textureUploadMeta.clear();
    this.opaqueDepthSnapshot.reset();
    this.opaqueColorSnapshot.reset();
    this.historyPool.resetForRecovery();
    this.temporalObjectTracker.reset();
    this.labelledGraph = undefined;
    this.passes.resetForRecovery();
    this.uiOverlay.texId = undefined;
    this.uiOverlay.nativeRoute = undefined;
    this.uiOverlay.width = 0;
    this.uiOverlay.height = 0;
    this.uiOverlay.active = false;
    this.debugLineBuffer = undefined;
    this.debugLineCapacityBytes = 0;
    this.debugLineVertexCount = 0;
    this.graphCache.invalidate();

    const replayRes = this.recovery.replay(this, savedCustomShaders, wasUiActive);
    if (!replayRes.ok) return replayRes;
    for (const src of this.sceneSources.values()) src.replayAfterRecovery();
    if (savedClusterLodByKey !== undefined) {
      this.slotSubs.clusterLod?.replayAfterRecovery(savedClusterLodByKey, this.meshes);
    }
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
    this.slotSubs.vis?.releaseGpuBuffers();
    this.passes.releaseTransientResources();
    this.opaqueDepthSnapshot.destroy(this.assets);
    this.opaqueColorSnapshot.destroy(this.assets);
    this.occlusionBoundsTable.resetHistory();
    this.occlusionFramePrepared = false;
    this.trimHook?.();
    // Standard companion programs are shared across scene sources. Only retire
    // their bundle when no material can still reference any of its passes.
    if (this.materials.size === 0) {
      for (const bundle of this.waveEState.shaderBundles.values()) {
        for (const key of Object.values(bundle)) this.removeCustomShader(key);
      }
      this.waveEState.shaderBundles.clear();
    }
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
    this.kernel.setPassLabels?.(buildCompiledGraphPassLabels(graph.inspect()));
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
    const objectCount =
      this.objects.rows.size +
      Array.from(this.sceneSources.values()).reduce((acc, s) => acc + s.ownedObjectCount, 0);
    return buildStandardRendererStats(
      {
        supportsScene4Bgl: this.supportsScene4Bgl,
        localExposure: this.passes.localExposureStatus,
        installedFeatureCount: this.features.filter((f) => f.enabled !== false).length,
        objectCount,
        meshCount: this.meshes.size,
        materialCount: this.materials.size,
        textureCount: this.textures.size,
        samplerCount: this.samplers.size,
        customShaderCount: this.customShaders.size,
        shadowCacheHits: this.passes.shadowCache.hits,
        shadowCacheMisses: this.passes.shadowCache.misses,
        framesSubmitted: this.framesSubmitted,
        sceneRevision: this.publication.revision,
        lastDirtyTransformCount: this.lastDirtyTransformCount,
        lastUpsertCount: this.lastUpsertCount,
        lastRemoveCount: this.lastRemoveCount,
      },
      this.graphCache.stats(),
      this.passes.shadowCache.inspect(),
    );
  }

  beginObserverFrame(): void {
    this.kernel.beginObserverFrame?.();
  }

  endObserverFrame(): void {
    this.kernel.endObserverFrame?.();
  }

  beginFrameBatch(): void {
    this.batchNotifications.begin();
    this.directRowIndirect.beginBatch();
    if (!this.batchNotifications.nested) this.slotSubs.clusterLod?.controller.beginBatch();
    this.slotSubs.vis?.beginBatch();
    this.slotSubs.vsm?.beginFrameBatch();
    this.kernel.beginFrameBatch?.();
  }

  private finishSubControllerBatches(submitted: boolean): void {
    if (submitted) this.slotSubs.vsm?.endFrameBatch();
    else this.slotSubs.vsm?.abortFrameBatch();
    this.directRowIndirect.endBatch();
    if (!submitted || !this.batchNotifications.nested)
      this.slotSubs.clusterLod?.controller.endBatch(
        submitted && this.batchNotifications.readyForSubmission,
      );
    this.slotSubs.vis?.endBatch();
  }

  endFrameBatch(): Result<void, KernelError> {
    const res = this.kernel.endFrameBatch ? this.kernel.endFrameBatch() : ok(undefined);
    this.finishSubControllerBatches(res.ok);
    this.batchNotifications.end(res.ok, (submitted) => this.notifyFeatures(submitted));
    return res;
  }

  abortFrameBatch(): void {
    this.historyPool.discardPendingFrame();
    this.kernel.abortFrameBatch?.();
    this.finishSubControllerBatches(false);
    this.batchNotifications.abort((submitted) => this.notifyFeatures(submitted));
  }

  dispose(): void {
    if (this.disposed) return;
    this.stagedPartitionDelta = undefined;
    this.stagedPartitionShadowChanged = false;
    for (const source of Array.from(this.sceneSources.values())) source.dispose();
    this.sceneSources.clear();
    this.historyPool.dispose();
    this.slots.dispose();
    this.disposed = true;
    this.unregisterKernelTrimListener?.();
    this.unregisterKernelTrimListener = undefined;
    this.trimHook = undefined;
    if (this.supportsScene4Bgl) {
      for (const mat of this.materials.values()) this.destroyMaterialVariants(mat);
    }
    clearStandardRendererResources(this.assets, {
      meshes: this.meshes,
      textures: this.textures,
      externalTextureKeys: this.externalTextureKeys,
      samplers: this.samplers,
      customShaders: this.customShaders,
      planarPrefilterShaders: this.planarPrefilterShaders,
    });
    resetWaveERendererState(this.waveEState);
    this.customSlwDeferredQueueList = [];
    this.opaqueDepthSnapshot.destroy(this.assets);
    this.opaqueColorSnapshot.destroy(this.assets);
    if (this.uiOverlay.texId !== undefined) this.assets.destroyDynamicTexture(this.uiOverlay.texId);
    if (this.debugLineBuffer !== undefined) this.assets.destroyBuffer(this.debugLineBuffer);
    disposeStandardRendererSubsystems(
      [
        this.passes,
        this.directRowIndirect,
        ...(this.slotSubs.clusterLod !== undefined ? [this.slotSubs.clusterLod] : []),
        ...(this.slotSubs.vis !== undefined ? [this.slotSubs.vis] : []),
        ...(this.slotSubs.vsm !== undefined ? [this.slotSubs.vsm] : []),
        this.resources,
      ],
      [
        this.alphaToCoverageMaterials,
        this.unfoggedOpaqueMaterials,
        this.meshesById,
        this.materialMetaById,
        this.materials,
        this.pendingMaterialRebinds,
        this.pendingMaterialParamUpdates,
        this.skinPalettes,
        this.recovery,
        this.objects,
        this.occlusionBoundsTable,
        this.publication,
      ],
    );
    this.materialsRevision++;
    this.occlusionFramePrepared = false;
    this.occlusionLastWidth = 0;
    this.occlusionLastHeight = 0;
    this.mipGenQueue.dispose(this.assets);
    this.textureUploadMeta.clear();
    this.features.length = 0;
    this.graphCache.invalidate();
  }
}

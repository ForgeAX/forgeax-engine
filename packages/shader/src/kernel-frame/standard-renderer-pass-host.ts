import type { KernelVisibleSurfaceData } from './deferred-visible-surface.js';
import type {
  DirectRowIndirectDrawOptions,
  DirectRowIndirectDrawPool,
} from './direct-row-indirect.js';
import type {
  KernelAssetApi,
  KernelGraphRasterEncoder,
  KernelRenderFeature,
  RenderKernelExecutionTarget,
} from './kernel-interfaces.js';
import type { BufferId, DynamicTextureId, ShaderProgramId } from './kernel-primitives.js';
import type { KernelScenePublication } from './scene-delta.js';
import type { KernelSceneObjects } from './scene-objects.js';
import type {
  CachedDepthTextureSlot,
  CachedMaterialRecord,
  StandardResources,
} from './standard-renderer-resources.js';
import type { TemporalHistoryPool } from './temporal-history.js';
import type {
  DynamicGiCustomHitMaterialEntry,
  KernelCustomDeferredGbufferQueue,
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCloudShadowSource,
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
} from './types.js';

export interface StandardRendererPassHost<TGraphCache = unknown> {
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly supportsSplitVertexStreams?: boolean | undefined;
  readonly supportsCompute: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  readonly supportsCubeArrayDepth: boolean;
  readonly float16Filterable: boolean;
  readonly r16floatRenderable: boolean;
  readonly rg16floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
  readonly supportsStorageTexture: boolean;
  readonly maxColorAttachmentBytesPerSample?: number | undefined;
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
  readonly graphCache: TGraphCache;
  readonly objects: KernelSceneObjects;
  readonly publication: KernelScenePublication;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly materialsRevision: number;
  readonly alphaHashMaterials: ReadonlySet<KernelResourceKey>;
  readonly alphaToCoverageMaterials: ReadonlySet<KernelResourceKey>;
  readonly unfoggedOpaqueMaterials: ReadonlySet<KernelResourceKey>;
  readonly clipMaterials: ReadonlySet<KernelResourceKey>;
  readonly clipShadowMaterials: ReadonlySet<KernelResourceKey>;
  readonly hasLodFade?: boolean | undefined;
  readonly opaqueDepthSnapshot: CachedDepthTextureSlot;
  readonly opaqueColorSnapshot: CachedDepthTextureSlot;
  readonly resources: StandardResources;
  readonly cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  readonly internalShadowCastersRevision: number;
  readonly customShadowQueueList: KernelStandardPipelineFrame['customShadowQueues'];
  readonly customDeferredGbufferQueueList: readonly KernelCustomDeferredGbufferQueue[];
  readonly customScreenShadowQueueList: NonNullable<
    KernelStandardPipelineFrame['customScreenShadowQueues']
  >;
  readonly customGBufferQueueList: NonNullable<KernelStandardPipelineFrame['customGBufferQueues']>;
  readonly customCardCaptureQueueList: NonNullable<
    KernelStandardPipelineFrame['customCardCaptureQueues']
  >;
  readonly customHitEvalMaterials: readonly DynamicGiCustomHitMaterialEntry[];
  readonly resolveShaderForPass: NonNullable<KernelStandardPipelineFrame['resolveShaderForPass']>;
  readonly waterSlwDynamicGiPrepassShaderKey?: KernelResourceKey | undefined;
  readonly waterSlwDynamicGiPrepassShaderId?: ShaderProgramId | undefined;
  readonly uiDynamicTexId: DynamicTextureId | undefined;
  readonly uiOverlayActive: boolean;
  readonly nativeUi?: 'compositor' | 'texture' | undefined;
  readonly debugLineBuffer: BufferId | undefined;
  readonly debugLineVertexCount: number;
  syncVisibleSurfaceFrame(
    vs: KernelVisibleSurfaceData | undefined,
    deferredPath: boolean,
    geometryLane: 'automatic' | 'direct' | undefined,
    width: number,
    height: number,
    camera?: KernelStandardCameraInput | undefined,
    needsTemporalUpload?: boolean | undefined,
    invalidMotionObjectIds?: ReadonlySet<number> | undefined,
  ): void;
  supportsHzbOcclusion(): boolean;
  prepareClusterLodForTopology(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sh: Omit<
      import('./cluster-lod/cluster-lod-renderer-bridge.js').ShadowViewsClusterLodInput,
      'cascadeVps' | 'cascadeCullVps' | 'cascadeCamPositions' | 'cascadeLayerMasks'
    >,
    cascadeVps: readonly Float32Array[],
    cascadeCullVps: readonly Float32Array[],
    cascadeCamPositions: readonly (readonly [number, number, number])[],
    cascadeLayerMasks: ArrayLike<number>,
    width: number,
    height: number,
  ): import('./cluster-lod/cluster-lod-renderer-bridge.js').PreparedClusterLodFrameBundle;
  prepareGeometryRoutingForTopology(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    sampleCount: number,
    visibilityBufferActive: boolean,
    clusterLodMainPlan:
      | import('./cluster-lod/cluster-lod-controller.js').ClusterLodPreparedViewPlan
      | undefined,
  ): import('./cluster-lod/geometry-routing-debug.js').PreparedGeometryRoutingPlan | undefined;
  prepareVisibilityBufferForTopology(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    topology: import('./standard-graph-passes.js').KernelStandardGraphTopology,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
    clusterLodPlan?:
      | import('./cluster-lod/cluster-lod-controller.js').ClusterLodPreparedViewPlan
      | undefined,
  ): import('./visibility-buffer/vb-controller.js').PreparedVisibilityViewPlan | undefined;
  capturePendingVirtualShadowBounds(
    virtualShadowMap: KernelStandardFrameInput['virtualShadowMap'],
  ): { readonly staticCasterCount: number; readonly dynamicCasterCount: number } | undefined;
  prepareVirtualShadowMapForTopology(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    topology: import('./standard-graph-passes.js').KernelStandardGraphTopology,
    width: number,
    height: number,
    shadowLightIdx: number,
    hasContactShadow: boolean,
  ):
    | ReturnType<
        import('./virtual-shadow-map/vsm-renderer-bridge.js').RendererVirtualShadowMapState['prepareFromPassHost']
      >
    | undefined;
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

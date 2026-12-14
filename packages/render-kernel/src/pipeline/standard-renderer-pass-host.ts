import type { KernelAssetApi, RenderKernelExecutionTarget } from '../contract.js';
import type { KernelGraphCache } from '../graph/cache.js';
import type { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelGraphRasterEncoder, KernelRenderFeature } from '../graph/types.js';
import type { BufferId, DynamicTextureId, ShaderProgramId } from '../handles.js';
import type { KernelScenePublication } from '../scene-delta.js';
import type { KernelSceneObjects } from '../scene-objects.js';
import type { KernelVisibleSurfaceData } from './deferred-visible-surface.js';
import type {
  DirectRowIndirectDrawOptions,
  DirectRowIndirectDrawPool,
} from './direct-row-indirect.js';
import type {
  CachedDepthTextureSlot,
  CachedMaterialRecord,
  StandardResources,
} from './standard-renderer-resources.js';
import type {
  KernelCustomDeferredGbufferQueue,
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCloudShadowSource,
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
} from './types.js';

export interface StandardRendererPassHost {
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
  readonly materialsRevision: number;
  readonly alphaHashMaterials: ReadonlySet<KernelResourceKey>;
  readonly alphaToCoverageMaterials: ReadonlySet<KernelResourceKey>;
  readonly unfoggedOpaqueMaterials: ReadonlySet<KernelResourceKey>;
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
    readonly masked?: boolean | undefined;
  }[];
  readonly customDeferredGbufferQueueList: readonly KernelCustomDeferredGbufferQueue[];
  readonly customScreenShadowQueueList: readonly {
    readonly queue: number;
    readonly screenShadowShaderId?: ShaderProgramId | undefined;
    readonly skinned?: boolean | undefined;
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
    camera?: KernelStandardCameraInput | undefined,
    needsTemporalUpload?: boolean | undefined,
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

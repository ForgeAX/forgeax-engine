// Declarative cross-backend RenderGraph & RenderPipeline/RenderFeature contract over RenderKernel.
// Low-frequency topology/access/MSAA compilation runs in TS without requiring a TS RhiDevice;
// steady-state frames lower directly into FrameRecorder bytecode and execute identically on
// WebGPU/Dawn and Browser WebGL2 (WasmWgpuRenderKernel), and Desktop Native (kernel-wgpu).

import type { BindingSetBuilder, KernelDrawRenderersDesc } from '../command-stream.js';
import type { KernelError, Result } from '../errors.js';
import type {
  BindingSetId,
  BufferId,
  MaterialId,
  MeshId,
  PipelineId,
  SamplerId,
  ShaderProgramId,
  TextureOrTempId,
} from '../handles.js';

export type KernelGraphResourceOrigin = 'transient' | 'imported' | 'surface';

export type KernelGraphTextureUsage =
  | 'color-write'
  | 'depth-write'
  | 'depth-read'
  | 'sampled-read'
  | 'storage-write'
  | 'copy-src'
  | 'copy-dst';

export type KernelGraphBufferUsage =
  | 'uniform-read'
  | 'storage-read'
  | 'storage-read-write'
  | 'vertex-read'
  | 'index-read'
  | 'indirect-read'
  | 'copy-src'
  | 'copy-dst';

export interface KernelGraphTextureDesc {
  readonly format: GPUTextureFormat;
  /** Explicit width in pixels; omit or 0 to derive from `surfaceSize.width * scale`. */
  readonly width?: number;
  /** Explicit height in pixels; omit or 0 to derive from `surfaceSize.height * scale`. */
  readonly height?: number;
  /** Resolution scale relative to `surfaceSize` when `width`/`height` are omitted (default 1). */
  readonly scale?: number;
  readonly sampleCount?: 1 | 4;
  readonly mipLevelCount?: number;
  /** When true, derives the complete mip chain `floor(log2(max(width, height))) + 1` from the compiled extent. */
  readonly fullMipChain?: boolean | undefined;
  readonly arrayLayerCount?: number;
  /** Texture dimensionality (`'3d'` uses `depth ?? arrayLayerCount` as depth slices). */
  readonly dimension?: '2d' | '3d';
  /** Explicit depth slice count when `dimension === '3d'`. */
  readonly depth?: number;
  readonly colorDomain?: number;
  /** Optional extra `GPUTextureUsageFlags` preserved on the created texture (e.g., `COPY_SRC`). */
  readonly usage?: number;
}

export interface KernelGraphImportedTextureDesc {
  readonly format: GPUTextureFormat;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly depth?: number | undefined;
  readonly dimension?: '2d' | '3d' | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly arrayLayerCount?: number | undefined;
  readonly mipLevelCount?: number | undefined;
}

export interface KernelGraphTextureHandle {
  readonly kind: 'graph-texture';
  readonly id: number;
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
}

export interface KernelGraphTextureViewDesc {
  readonly baseMipLevel?: number;
  readonly mipLevelCount?: number;
  readonly baseArrayLayer?: number;
  readonly aspect?: 'all' | 'depth-only' | 'stencil-only';
}

export interface KernelGraphTextureViewHandle {
  readonly kind: 'graph-texture-view';
  readonly texture: KernelGraphTextureHandle;
  readonly baseMipLevel: number;
  readonly mipLevelCount?: number;
  readonly baseArrayLayer: number;
  readonly aspect: 'all' | 'depth-only' | 'stencil-only';
}

export type KernelGraphTextureRef = KernelGraphTextureHandle | KernelGraphTextureViewHandle;

export interface KernelGraphBufferHandle {
  readonly kind: 'graph-buffer';
  readonly id: number;
  readonly name: string;
}

export type KernelGraphLoadOp<Frame> = 'clear' | 'load' | ((frame: Frame) => 'clear' | 'load');
export type KernelGraphColorStoreOp = 'store' | 'discard' | 'auto';
export type KernelGraphClearColor<Frame> =
  | readonly [number, number, number, number]
  | ((frame: Frame) => readonly [number, number, number, number]);

export interface KernelGraphColorAttachment<Frame> {
  readonly target: KernelGraphTextureRef;
  readonly resolveTarget?: KernelGraphTextureRef;
  readonly mipLevel?: number | ((frame: Frame) => number);
  readonly arrayLayer?: number | ((frame: Frame) => number);
  readonly loadOp: KernelGraphLoadOp<Frame>;
  readonly storeOp?: KernelGraphColorStoreOp;
  readonly clearColor?: KernelGraphClearColor<Frame>;
}

export interface KernelGraphDepthAttachment<Frame> {
  readonly target: KernelGraphTextureRef;
  readonly loadOp?: KernelGraphLoadOp<Frame>;
  readonly storeOp?: 'store' | 'discard';
  readonly readOnly?: boolean;
  readonly clearDepth?: number;
  readonly stencilLoadOp?: KernelGraphLoadOp<Frame>;
  readonly stencilStoreOp?: 'store' | 'discard';
  readonly stencilReadOnly?: boolean;
  readonly clearStencil?: number;
}

export interface KernelGraphFrameResources {
  texture(ref: KernelGraphTextureRef): TextureOrTempId;
  buffer(handle: KernelGraphBufferHandle): BufferId;
  writeUniform(data: ArrayBufferView): { readonly offset: number; readonly length: number };
  beginBindingSet(): BindingSetBuilder;
  /** Binds a graph texture or subresource view (honoring mip/layer/aspect) into `builder`. */
  bindTexture(builder: BindingSetBuilder, slot: number, ref: KernelGraphTextureRef): void;
  /** Binds the engine-owned scene TLAS (`acceleration_structure`) into `builder`. */
  bindSceneTlas(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned `SceneRtInstance` storage buffer into `builder`. */
  bindSceneRtInstances(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned packed 48-byte triangle attribute storage buffer into `builder`. */
  bindSceneRtTriangles(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned bindless RT sampled texture array (`binding_array<texture_2d<f32>, 1024>`) into `builder`. */
  bindSceneRtTexTable(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned `SceneLightGpu` storage buffer into `builder`. */
  bindSceneLights(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned world-space 3D `LightTreeNode` BVH storage buffer into `builder`. */
  bindSceneLightTree(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned world bounds of the scene's object rows into `builder`. */
  bindSceneBounds(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned instance-row indirection buffer into `builder`. */
  bindSceneInstanceRows(builder: BindingSetBuilder, slot: number): void;
  /** Binds the frame's occluded-draw arguments, slot-to-draw table and visible rows. */
  bindSceneOcclusionDraws(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    visibleRowsSlot: number,
  ): void;
  /** Binds the argument records of the first test and of the retest, to read their counts. */
  bindSceneOcclusionArguments(
    builder: BindingSetBuilder,
    firstSlot: number,
    retestSlot: number,
  ): void;
  /** Binds the retest's arguments, the slot-to-draw table and the retest's rows. */
  bindSceneOcclusionRetest(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    rowsSlot: number,
  ): void;
}

/** Declarative raster pass encoder lowering directly into `FrameRecorder` (zero JS heap allocs). */
export interface KernelGraphRasterEncoder {
  drawRenderers(desc: KernelDrawRenderersDesc): void;
  drawFullscreen(
    shader: ShaderProgramId,
    bindings?: BindingSetId | 0,
    uniformOffset?: number,
    uniformLength?: number,
  ): void;
  drawMesh(
    mesh: MeshId,
    material: MaterialId,
    transformUniformOffset: number,
    passTag?: number,
    passAttachmentId?: number,
  ): void;
  setShaderPipeline(
    shader: ShaderProgramId,
    renderStateBits?: number,
    passAttachmentId?: number,
    vertexLayoutId?: number,
  ): void;
  setPipeline(pso: PipelineId): void;
  setBindGroup(slot: number, bindingSet: BindingSetId, dynamicOffsets?: Uint32Array): void;
  setVertexBuffer(slot: number, bufferOrMesh: BufferId | MeshId, offsetBytes?: number): void;
  setIndexBuffer(
    bufferOrMesh: BufferId | MeshId,
    isUint32?: boolean,
    offsetBytes?: number,
    rawBuffer?: boolean,
  ): void;
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
  drawIndirect(indirectBuffer: BufferId, offsetBytes?: number): void;
  drawIndexedIndirect(indirectBuffer: BufferId, offsetBytes?: number): void;
  setViewport(
    x: number,
    y: number,
    width: number,
    height: number,
    minDepth?: number,
    maxDepth?: number,
  ): void;
  setScissor(x: number, y: number, width: number, height: number): void;
  setStencilReference(reference: number): void;
  /** Draws the frame's occluded draws again from the retest arguments and rows. */
  drawOcclusionRetest(): void;
}

/** Declarative compute pass encoder lowering directly into `FrameRecorder`. */
export interface KernelGraphComputeEncoder {
  dispatch(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    uniformOffset: number,
    uniformLength: number,
    x: number,
    y?: number,
    z?: number,
  ): void;
  dispatchIndirect(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    indirectBuffer: BufferId,
    offsetBytes?: number,
  ): void;
}

export interface KernelGraphRasterPassDesc<Frame> {
  readonly colorAttachments: readonly KernelGraphColorAttachment<Frame>[];
  readonly depthAttachment?: KernelGraphDepthAttachment<Frame>;
  /** Textures sampled or read inside this pass (used for RAW/WAR tracking and usage derivation). */
  readonly reads?: readonly KernelGraphTextureRef[];
  readonly bufferReads?: readonly KernelGraphBufferHandle[];
  readonly when?: (frame: Frame) => boolean;
  /** A pure frame predicate may run before preceding batch members prepare or encode. */
  readonly allowEarlyWhen?: boolean;
  /** Optional pre-pass hook for defining `BindingSet`s and writing frame uniforms before `beginRenderPass`. */
  readonly prepare?: (frame: Frame, resources: KernelGraphFrameResources) => void;
  readonly encode: (
    pass: KernelGraphRasterEncoder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ) => void;
}

export interface KernelGraphComputePassDesc<Frame> {
  readonly textureReads?: readonly KernelGraphTextureRef[];
  /** Storage textures written via `textureStore` in this compute pass (`STORAGE_BINDING`). */
  readonly textureWrites?: readonly KernelGraphTextureRef[];
  readonly bufferReads?: readonly KernelGraphBufferHandle[];
  readonly bufferWrites?: readonly KernelGraphBufferHandle[];
  readonly when?: (frame: Frame) => boolean;
  readonly prepare?: (frame: Frame, resources: KernelGraphFrameResources) => void;
  readonly encode: (
    pass: KernelGraphComputeEncoder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ) => void;
}

export interface KernelGraphCopyTexturePassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly destination: KernelGraphTextureRef;
  readonly width?: number | ((frame: Frame) => number);
  readonly height?: number | ((frame: Frame) => number);
  readonly depth?: number | ((frame: Frame) => number);
  /** Texel origin of the copied region in the source and in the destination; the default is 0. */
  readonly origin?: (frame: Frame) => KernelGraphCopyTextureOrigin | undefined;
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphCopyTextureOrigin {
  readonly srcX: number;
  readonly srcY: number;
  readonly dstX?: number | undefined;
  readonly dstY?: number | undefined;
}

/** Rasterizes native UI against the specified color before it is composited. */
export interface KernelGraphNativeUiPassDesc {
  readonly backdrop: KernelGraphTextureHandle;
  /** Imported, persistent dynamic texture used by the native UI document. */
  readonly output: KernelGraphTextureHandle;
  /**
   * Optional unblitted 3D scene color texture to upscale as Draw #0 inside the same swapchain
   * RenderPass (`LoadOp::Clear`), eliminating a separate `standard-present-copy` pass.
   */
  readonly background?: KernelGraphTextureHandle | undefined;
  /** Optional pre-encode hook / predicate evaluated right before emitting `CMD_RASTER_NATIVE_UI`. */
  readonly when?: () => boolean;
}

export interface KernelGraphCopyBufferPassDesc<Frame> {
  readonly source: KernelGraphBufferHandle;
  readonly sourceOffset?: number;
  readonly destination: KernelGraphBufferHandle;
  readonly destinationOffset?: number;
  readonly byteLength: number;
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphCopyTextureToBufferPassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly destination: KernelGraphBufferHandle;
  readonly width?: number | ((frame: Frame) => number);
  readonly height?: number | ((frame: Frame) => number);
  readonly bytesPerRow: number | ((frame: Frame) => number);
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphMipGenFilter {
  readonly shaderId: ShaderProgramId;
  readonly samplerId: SamplerId;
}

export interface KernelGraphReadbackPassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly ticketId: number | ((frame: Frame) => number);
  readonly mipLevel?: number | ((frame: Frame) => number);
  readonly arrayLayer?: number | ((frame: Frame) => number);
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphSurfaceCachePrepareParams {
  readonly atlasSize: number;
  readonly defaultCardShaderId: ShaderProgramId;
  readonly cameraPos: readonly [number, number, number];
  readonly cachedPreExposure?: number | undefined;
  readonly maxCapturesPerFrame?: number | undefined;
  readonly customQueues?:
    | readonly { readonly queue: number; readonly shaderId: ShaderProgramId }[]
    | undefined;
}

export interface KernelGraphSurfaceCachePreparePassDesc<Frame> {
  readonly getParams: (frame: Frame) => KernelGraphSurfaceCachePrepareParams | undefined;
  readonly when?: (frame: Frame) => boolean;
}

export type KernelGraphPassKind =
  | 'raster'
  | 'compute'
  | 'copy-texture'
  | 'copy-texture-to-buffer'
  | 'native-ui'
  | 'surface-cache-prepare'
  | 'copy-buffer'
  | 'mipgen'
  | 'readback';

export type KernelGraphDependencyKind = 'RAW' | 'WAR' | 'WAW';

export interface KernelGraphDependencyInfo {
  readonly kind: KernelGraphDependencyKind;
  readonly resource: string;
  readonly fromPass: string;
  readonly toPass: string;
}

export interface KernelGraphResourceInfo {
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly sampleCount: 1 | 4;
  readonly mipLevelCount: number;
  readonly arrayLayerCount: number;
  readonly dimension?: '2d' | '3d';
  readonly derivedUsage: number;
  readonly firstPass: number;
  readonly lastPass: number;
  readonly estimatedBytes: number;
}

export interface KernelGraphColorAttachmentInfo {
  readonly target: string;
  readonly resolveTarget?: string | undefined;
  readonly resolveOmitted: boolean;
  readonly loadOp: 'clear' | 'load' | 'dynamic';
  readonly storeOp: 'store' | 'discard';
  readonly requestedStoreOp: KernelGraphColorStoreOp;
}

export interface KernelGraphDepthAttachmentInfo {
  readonly target: string;
  readonly loadOp: 'clear' | 'load' | 'dynamic';
  readonly storeOp: 'store' | 'discard';
  readonly readOnly: boolean;
  readonly stencilLoadOp?: 'clear' | 'load' | 'dynamic' | undefined;
  readonly stencilStoreOp?: 'store' | 'discard' | undefined;
  readonly stencilReadOnly: boolean;
}

export interface KernelGraphRasterBatchInfo {
  readonly batchId: number;
  readonly first: number;
  readonly last: number;
  readonly name: string;
  readonly names: readonly string[];
  /** GPU label when the final, optional color draw is skipped. */
  readonly nameWithoutTail?: string;
  readonly colorAttachments: readonly KernelGraphColorAttachmentInfo[];
  readonly depthAttachment?: KernelGraphDepthAttachmentInfo | undefined;
}

export interface KernelGraphPassInfo {
  readonly name: string;
  readonly kind: KernelGraphPassKind;
  readonly index: number;
  readonly rasterBatch: number;
  readonly rasterBatchNames?: readonly string[] | undefined;
  readonly autoDiscardedAttachments: readonly string[];
  readonly colorAttachments?: readonly KernelGraphColorAttachmentInfo[] | undefined;
  readonly depthAttachment?: KernelGraphDepthAttachmentInfo | undefined;
}

export interface CompiledKernelGraphInfo {
  readonly surfaceSize: { readonly width: number; readonly height: number };
  readonly resources: readonly KernelGraphResourceInfo[];
  readonly passes: readonly KernelGraphPassInfo[];
  readonly rasterBatches: readonly KernelGraphRasterBatchInfo[];
  readonly dependencies: readonly KernelGraphDependencyInfo[];
  readonly installedFeatures: readonly {
    readonly name: string;
    readonly stage: KernelRenderFeatureStage;
  }[];
}

export type KernelRenderFeatureStage =
  | 'before-shadow'
  | 'after-shadow'
  | 'environment'
  | 'before-scene'
  | 'before-opaque'
  | 'after-depth'
  /** Between the opaque pass and its occlusion retest pass: depth holds what the first pass drew. */
  | 'after-opaque-visible'
  | 'after-opaque'
  | 'before-medium'
  | 'before-transparent'
  | 'after-transparent'
  | 'scene'
  | 'before-post'
  | 'after-motion-blur'
  | 'after-tonemap'
  | 'post'
  | 'after-post'
  | 'before-present';

/** Named logical pipeline targets exposed to `KernelRenderFeature` authors. */
export interface KernelPipelineTargets {
  readonly sceneColor: KernelGraphTextureHandle;
  /** Multisampled HDR scene color target (`4x MSAA`) when Forward MSAA is active (`SceneTextures.Color.Target`). */
  readonly msaaColor?: KernelGraphTextureHandle;
  readonly sceneDepth?: KernelGraphTextureHandle;
  /** Single-sample resolved depth (`depth32float`) when `sceneDepth` is multisampled (4x MSAA). */
  readonly resolvedDepth?: KernelGraphTextureHandle;
  readonly shadowMap?: KernelGraphTextureHandle;
  /** Number of 2D array layers on `shadowMap` (`> 1` for typed CSM `2d-array` targets). */
  readonly shadowMapArrayLayers?: number | undefined;
  readonly ldrColor?: KernelGraphTextureHandle;
  /** Active color texture in the ping-pong chain (defaults to `sceneColor`). */
  readonly currentColor?: KernelGraphTextureHandle;
  readonly outputTarget: KernelGraphTextureHandle;
  /** Effective linear HDR format chosen for this view (`'rgba16float'` or `'rg11b10ufloat'`). */
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Render-domain resolution scale relative to `outputTarget` (e.g. `0.5..1.0` for TemporalUpscaler). */
  readonly sceneScale?: number;
  /** Aligned render-domain extent when `sceneScale < 1` (matches `render-extent.ts` 8-px alignment). */
  readonly sceneExtent?: { readonly width: number; readonly height: number };
  /** Output surface extent known at graph compilation time when available. */
  readonly surfaceExtent?: { readonly width: number; readonly height: number } | undefined;
  /** True when the compiled graph includes post-opaque transparent draws. */
  readonly hasTransparent?: boolean | undefined;
  readonly extras?: Readonly<Record<string, KernelGraphTextureHandle>>;
  readonly extraBuffers?: Readonly<Record<string, KernelGraphBufferHandle>>;
  readonly extraBufferResolvers?: Readonly<Record<string, () => BufferId>>;
  readonly extraMeta?: Readonly<Record<string, unknown>>;
  /** Advance the active color texture so subsequent features and output passes read `next`. */
  setCurrentColor?(next: KernelGraphTextureHandle): void;
  /** Publish a named intermediate texture handle for downstream features. */
  setExtra?(name: string, handle: KernelGraphTextureHandle): void;
  /** Publish a named intermediate buffer handle and per-frame resolver for downstream passes. */
  setExtraBuffer?(name: string, handle: KernelGraphBufferHandle, resolveId?: () => BufferId): void;
  /** Publish named non-resource metadata for downstream features and passes. */
  setExtraMeta?(name: string, value: unknown): void;
}

/** Mutable pipeline target carrier constructed by pipeline builders for ping-pong handoff. */
export interface MutableKernelPipelineTargets extends KernelPipelineTargets {
  sceneColor: KernelGraphTextureHandle;
  msaaColor?: KernelGraphTextureHandle;
  sceneDepth?: KernelGraphTextureHandle;
  resolvedDepth?: KernelGraphTextureHandle;
  shadowMap?: KernelGraphTextureHandle;
  ldrColor?: KernelGraphTextureHandle;
  currentColor: KernelGraphTextureHandle;
  outputTarget: KernelGraphTextureHandle;
  hdrFormat?: GPUTextureFormat | undefined;
  readonly sceneScale?: number;
  readonly sceneExtent?: { readonly width: number; readonly height: number };
  readonly surfaceExtent?: { readonly width: number; readonly height: number } | undefined;
  readonly extras: Record<string, KernelGraphTextureHandle>;
  readonly extraBuffers: Record<string, KernelGraphBufferHandle>;
  readonly extraBufferResolvers: Record<string, () => BufferId>;
  readonly extraMeta: Record<string, unknown>;
  setCurrentColor(next: KernelGraphTextureHandle): void;
  setExtra(name: string, handle: KernelGraphTextureHandle): void;
  setExtraBuffer(name: string, handle: KernelGraphBufferHandle, resolveId?: () => BufferId): void;
  setExtraMeta(name: string, value: unknown): void;
}

export interface KernelRenderFeature<Frame> {
  readonly name: string;
  readonly stage: KernelRenderFeatureStage;
  /** Optional feature names that must execute before this feature within the same stage (hard requirement). */
  readonly dependencies?: readonly string[];
  /** Optional peer feature names in the same stage that this feature must execute before (soft ordering). */
  readonly before?: readonly string[];
  /** Optional peer feature names in the same stage that this feature must execute after (soft ordering). */
  readonly after?: readonly string[];
  /** When explicitly `false`, this feature is skipped during graph compilation. */
  readonly enabled?: boolean;
  /** Optional structural cache key suffix evaluated before graph cache lookup. */
  readonly topologyKey?:
    | ((topology: {
        readonly surfaceWidth?: number | undefined;
        readonly surfaceHeight?: number | undefined;
        readonly renderScale?: number | undefined;
        readonly hasTransparent?: boolean | undefined;
      }) => string)
    | undefined;
  /**
   * When true on a `before-present` feature, the feature consumes an unblitted `targets.currentColor`
   * directly into `targets.outputTarget` (e.g. TBDR fused 3D upscale + native UI), allowing the
   * standard graph to omit a standalone `standard-present-copy` pass.
   */
  readonly consumesUnblittedSceneColor?: boolean | undefined;
  /** When true on a post/after-tonemap feature, requests an unjittered output-domain depth pass (`output-depth`). */
  readonly needsOutputDepth?: boolean | undefined;
  /** Whether this feature requires a separate 1x depth texture for a multisampled view. */
  readonly needsResolvedDepth?: boolean | undefined;
  /** Request the current standard light grid in sampled form for a pass that owns its bind group. */
  readonly requiresLightGridTexture?: (() => boolean) | undefined;
  /** Prepare before SLW and return the scene draw. Only intersecting views also need refraction. */
  installBeforeWater?(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
    backdrop?: KernelGraphTextureHandle,
  ): Result<() => Result<void, KernelError>, KernelError>;
  /**
   * True when the feature only samples `targets.sceneColor` and writes its own attachment
   * (handed on through `setCurrentColor`). Such a feature never renders into `sceneColor`,
   * so it does not pin the scene HDR format to `rgba16float`: enabling it keeps packed
   * `rg11b10ufloat` scenes packed and leaves pixels it does not touch unchanged.
   */
  readonly samplesSceneColorOnly?: boolean | undefined;
  /**
   * Optional hint for `'post'`-stage features that read `targets.sceneColor` (HDR) directly and
   * write `targets.outputTarget`, allowing the standard graph to omit allocating the unused
   * intermediate LDR tonemap target and skip the redundant built-in `standard-tonemap` pass.
   */
  readonly replacesTonemap?: boolean;
  /** Optional auto-exposure state reader exposed by the auto-exposure feature for zero-stall PreExposure feedback. */
  readonly autoExposureSource?: {
    readonly getReadStateBuffer: () => BufferId;
    readonly getMode: (cameraAutoMode?: string) => string;
  };
  install(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError>;
  /** Called only after the prepared frame is accepted by GPU submission. */
  onFrameSubmitted?(): void;
  /** Called when a prepared frame is aborted or GPU submission fails before taking effect. */
  onFrameDiscarded?(): void;
  getOpaqueIndirectOwnership?(): { readonly diffuse: boolean; readonly specular: boolean };
}

export interface KernelRenderPipeline<Frame> {
  readonly name: string;
  build(
    builder: KernelRenderGraphBuilderLike<Frame>,
    features: readonly KernelRenderFeature<Frame>[],
  ): Result<void, KernelError>;
}

/** Structural interface implemented by `KernelRenderGraphBuilder<Frame>`. */
export interface KernelRenderGraphBuilderLike<Frame> {
  createTexture(
    name: string,
    desc: KernelGraphTextureDesc,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importTexture(
    name: string,
    desc: KernelGraphImportedTextureDesc,
    resolve: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importSurface(
    name: string,
    desc: { readonly format: GPUTextureFormat },
    resolve?: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importBuffer(
    name: string,
    resolve: (frame: Frame) => BufferId,
  ): Result<KernelGraphBufferHandle, KernelError>;
  view(
    texture: KernelGraphTextureHandle,
    desc: KernelGraphTextureViewDesc,
  ): KernelGraphTextureViewHandle;
  addRasterPass(name: string, desc: KernelGraphRasterPassDesc<Frame>): Result<void, KernelError>;
  addComputePass(name: string, desc: KernelGraphComputePassDesc<Frame>): Result<void, KernelError>;
  addCopyTexturePass(
    name: string,
    desc: KernelGraphCopyTexturePassDesc<Frame>,
  ): Result<void, KernelError>;
  addNativeUiPass(name: string, desc: KernelGraphNativeUiPassDesc): Result<void, KernelError>;
  addSurfaceCachePreparePass?(
    name: string,
    desc: KernelGraphSurfaceCachePreparePassDesc<Frame>,
  ): Result<void, KernelError>;
  addCopyBufferPass(
    name: string,
    desc: KernelGraphCopyBufferPassDesc<Frame>,
  ): Result<void, KernelError>;
  addCopyTextureToBufferPass?(
    name: string,
    desc: KernelGraphCopyTextureToBufferPassDesc<Frame>,
  ): Result<void, KernelError>;
  addMipGenPass(
    name: string,
    target: KernelGraphTextureHandle,
    when?: (frame: Frame) => boolean,
    filter?: (frame: Frame, format: GPUTextureFormat) => KernelGraphMipGenFilter | undefined,
  ): Result<void, KernelError>;
  addReadbackPass(
    name: string,
    desc: KernelGraphReadbackPassDesc<Frame>,
  ): Result<void, KernelError>;
  installFeatures(
    stage: KernelRenderFeatureStage,
    features: readonly KernelRenderFeature<Frame>[],
    targets: KernelPipelineTargets,
  ): Result<void, KernelError>;
  textureWriteRevision?(texture: KernelGraphTextureHandle): number;
}

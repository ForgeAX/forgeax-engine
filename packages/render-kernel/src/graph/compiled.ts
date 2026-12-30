// Immutable compiled KernelRenderGraph: lowers declared passes directly into FrameRecorder
// bytecode with zero per-frame graph recompilation and executes identically across WebGPU,
// Dawn, Browser WebGL2 (WasmWgpuRenderKernel), and Desktop Native (NativeRenderKernel).

import {
  BINDING_TEX_ASPECT_ALL,
  BINDING_TEX_ASPECT_DEPTH_ONLY,
  BINDING_TEX_ASPECT_STENCIL_ONLY,
  BINDING_TEX_SUBRESOURCE_FLAG,
  type BindingSetBuilder,
  type FrameRecorder,
  type KernelColorAttachmentDesc,
  type KernelDepthAttachmentDesc,
  type KernelDrawRenderersDesc,
} from '../command-stream.js';
import type { FrameSubmitReceipt, RenderKernelExecutionTarget } from '../contract.js';
import { gpuTextureFormatToCode } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  BindingSetId,
  BufferId,
  MaterialId,
  MeshId,
  PipelineId,
  ShaderProgramId,
  TempTextureId,
  TextureOrTempId,
} from '../handles.js';
import { SURFACE_SWAPCHAIN_HANDLE } from '../pso-key.js';
import {
  type CompiledRasterBatch,
  type PlacedColorAttachment,
  unwrapTextureHandle,
} from './raster-batching.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphBufferHandle,
  KernelGraphComputeEncoder,
  KernelGraphComputePassDesc,
  KernelGraphCopyBufferPassDesc,
  KernelGraphCopyTexturePassDesc,
  KernelGraphCopyTextureToBufferPassDesc,
  KernelGraphDepthAttachment,
  KernelGraphFrameResources,
  KernelGraphMipGenFilter,
  KernelGraphNativeUiPassDesc,
  KernelGraphRasterEncoder,
  KernelGraphRasterPassDesc,
  KernelGraphReadbackPassDesc,
  KernelGraphResourceInfo,
  KernelGraphSurfaceCachePreparePassDesc,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
} from './types.js';

export { unwrapTextureHandle };

export const SURFACE_SWAPCHAIN_TARGET = SURFACE_SWAPCHAIN_HANDLE as TextureOrTempId;

/** @internal */
export interface CompiledTextureSlot<Frame> {
  readonly id: number;
  readonly name: string;
  readonly origin: 'transient' | 'imported' | 'surface';
  readonly format: GPUTextureFormat;
  readonly formatCode: number;
  readonly width: number;
  readonly height: number;
  readonly extentKnown: boolean;
  readonly sampleCount: 1 | 4;
  readonly mipLevelCount: number;
  readonly arrayLayerCount: number;
  readonly is3d: boolean;
  readonly colorDomain: number;
  readonly derivedUsage: number;
  readonly resolve?: (frame: Frame) => TextureOrTempId;
}

/** @internal */
export interface CompiledBufferSlot<Frame> {
  readonly id: number;
  readonly name: string;
  readonly resolve: (frame: Frame) => BufferId;
}

/** @internal */
export type CompiledGraphPassEntry<Frame> =
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly labelId: number;
      readonly desc: KernelGraphRasterPassDesc<Frame>;
      readonly placedColorAttachments: readonly PlacedColorAttachment<Frame>[];
    }
  | {
      readonly kind: 'compute';
      readonly name: string;
      readonly labelId: number;
      readonly desc: KernelGraphComputePassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-texture';
      readonly name: string;
      readonly desc: KernelGraphCopyTexturePassDesc<Frame>;
    }
  | {
      readonly kind: 'native-ui';
      readonly name: string;
      readonly desc: KernelGraphNativeUiPassDesc;
    }
  | {
      readonly kind: 'surface-cache-prepare';
      readonly name: string;
      readonly desc: KernelGraphSurfaceCachePreparePassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-buffer';
      readonly name: string;
      readonly desc: KernelGraphCopyBufferPassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-texture-to-buffer';
      readonly name: string;
      readonly desc: KernelGraphCopyTextureToBufferPassDesc<Frame>;
    }
  | {
      readonly kind: 'mipgen';
      readonly name: string;
      readonly labelId: number;
      readonly target: KernelGraphTextureHandle;
      readonly when?: (frame: Frame) => boolean;
      readonly filter?: (
        frame: Frame,
        format: GPUTextureFormat,
      ) => KernelGraphMipGenFilter | undefined;
    }
  | {
      readonly kind: 'readback';
      readonly name: string;
      readonly desc: KernelGraphReadbackPassDesc<Frame>;
    };

type RasterCompiledPassEntry<Frame> = Extract<CompiledGraphPassEntry<Frame>, { kind: 'raster' }>;

type MutableColorAttachmentDesc = {
  -readonly [K in keyof KernelColorAttachmentDesc]: KernelColorAttachmentDesc[K];
};

type MutableDepthAttachmentDesc = {
  -readonly [K in keyof KernelDepthAttachmentDesc]: KernelDepthAttachmentDesc[K];
};

interface RetainedRasterPassDesc {
  labelId: number;
  readonly colorAttachments: MutableColorAttachmentDesc[];
  readonly depthAttachment?: MutableDepthAttachmentDesc;
}

class ReusableRasterEncoder implements KernelGraphRasterEncoder {
  recorder!: FrameRecorder;
  viewportDirty = false;
  scissorDirty = false;
  stencilRefDirty = false;

  resetDirtyState(): void {
    this.viewportDirty = false;
    this.scissorDirty = false;
    this.stencilRefDirty = false;
  }

  drawRenderers(desc: KernelDrawRenderersDesc): void {
    this.recorder.drawRenderers(desc);
  }
  drawFullscreen(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0 = 0,
    uniformOffset = 0,
    uniformLength = 0,
  ): void {
    this.recorder.drawFullscreen(shader, bindings, uniformOffset, uniformLength);
  }
  drawMesh(
    mesh: MeshId,
    material: MaterialId,
    transformUniformOffset: number,
    passTag = 0,
    passAttachmentId = 1,
  ): void {
    this.recorder.drawMesh(mesh, material, transformUniformOffset, passTag, passAttachmentId);
  }
  setShaderPipeline(
    shader: ShaderProgramId,
    renderStateBits = 0,
    passAttachmentId = 1,
    vertexLayoutId = 0,
  ): void {
    this.recorder.setShaderPipeline(shader, renderStateBits, passAttachmentId, vertexLayoutId);
  }
  setPipeline(pso: PipelineId): void {
    this.recorder.rhiSetPipeline(pso);
  }
  setBindGroup(slot: number, bindingSet: BindingSetId, dynamicOffsets?: Uint32Array): void {
    this.recorder.rhiSetBindGroup(slot, bindingSet, dynamicOffsets);
  }
  setVertexBuffer(slot: number, bufferOrMesh: BufferId | MeshId, offsetBytes = 0): void {
    this.recorder.rhiSetVertexBuffer(slot, bufferOrMesh as unknown as BufferId, offsetBytes);
  }
  setIndexBuffer(
    bufferOrMesh: BufferId | MeshId,
    isUint32 = false,
    offsetBytes = 0,
    rawBuffer = false,
  ): void {
    this.recorder.rhiSetIndexBuffer(
      bufferOrMesh as unknown as BufferId,
      isUint32,
      offsetBytes,
      rawBuffer,
    );
  }
  draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0): void {
    this.recorder.rhiDraw(vertexCount, instanceCount, firstVertex, firstInstance);
  }
  drawIndexed(
    indexCount: number,
    instanceCount = 1,
    firstIndex = 0,
    baseVertex = 0,
    firstInstance = 0,
  ): void {
    this.recorder.rhiDrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
  }
  drawIndirect(indirectBuffer: BufferId, offsetBytes = 0): void {
    this.recorder.rhiDrawIndirect(indirectBuffer, offsetBytes, false);
  }
  drawIndexedIndirect(indirectBuffer: BufferId, offsetBytes = 0): void {
    this.recorder.rhiDrawIndirect(indirectBuffer, offsetBytes, true);
  }
  setViewport(x: number, y: number, w: number, h: number, minD = 0, maxD = 1): void {
    this.viewportDirty = true;
    this.recorder.setViewport(x, y, w, h, minD, maxD);
  }
  setScissor(x: number, y: number, w: number, h: number): void {
    this.scissorDirty = true;
    this.recorder.setScissor(x, y, w, h);
  }
  setStencilReference(reference: number): void {
    this.stencilRefDirty = true;
    this.recorder.setStencilReference(reference);
  }
  drawOcclusionRetest(): void {
    this.recorder.drawOcclusionRetest();
  }
}

class ReusableComputeEncoder implements KernelGraphComputeEncoder {
  recorder!: FrameRecorder;

  dispatch(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    uniformOffset: number,
    uniformLength: number,
    x: number,
    y = 1,
    z = 1,
  ): void {
    this.recorder.dispatch(shader, bindings, uniformOffset, uniformLength, x, y, z);
  }
  dispatchIndirect(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    indirectBuffer: BufferId,
    offsetBytes = 0,
  ): void {
    this.recorder.dispatchIndirect(shader, bindings, indirectBuffer, offsetBytes);
  }
}

class ReusableFrameResources implements KernelGraphFrameResources {
  recorder!: FrameRecorder;

  constructor(
    private readonly resolveTex: (id: number) => TextureOrTempId,
    private readonly bufHandles: Uint32Array,
  ) {}

  texture(ref: KernelGraphTextureRef): TextureOrTempId {
    const handle = unwrapTextureHandle(ref);
    return this.resolveTex(handle.id);
  }
  buffer(handle: KernelGraphBufferHandle): BufferId {
    return this.bufHandles[handle.id] as number as BufferId;
  }
  writeUniform(data: ArrayBufferView): { readonly offset: number; readonly length: number } {
    return this.recorder.writeUniform(data);
  }
  beginBindingSet(): BindingSetBuilder {
    return this.recorder.beginBindingSet();
  }
  bindTexture(builder: BindingSetBuilder, slot: number, ref: KernelGraphTextureRef): void {
    const handle = unwrapTextureHandle(ref);
    const texId = this.resolveTex(handle.id);
    if (ref.kind === 'graph-texture-view') {
      const baseMip = ref.baseMipLevel & 0xff;
      const mipCount = (ref.mipLevelCount ?? 0) & 0xff;
      const baseLayer = ref.baseArrayLayer & 0xfff;
      const aspectCode =
        ref.aspect === 'depth-only'
          ? BINDING_TEX_ASPECT_DEPTH_ONLY
          : ref.aspect === 'stencil-only'
            ? BINDING_TEX_ASPECT_STENCIL_ONLY
            : BINDING_TEX_ASPECT_ALL;
      const packed =
        baseMip === 0 && mipCount === 0 && baseLayer === 0 && aspectCode === 0
          ? 0
          : (BINDING_TEX_SUBRESOURCE_FLAG |
              ((aspectCode & 0x3) << 28) |
              (baseLayer << 16) |
              (mipCount << 8) |
              baseMip) >>>
            0;
      builder.bindTexture(slot, texId, packed);
    } else {
      builder.bindTexture(slot, texId, 0);
    }
  }
  bindSceneBounds(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneBounds(slot);
  }
  bindSceneInstanceRows(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneInstanceRows(slot);
  }
  bindSceneOcclusionDraws(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    visibleRowsSlot: number,
  ): void {
    builder.bindSceneOcclusionArgs(argsSlot);
    builder.bindSceneSlotDraw(slotDrawSlot);
    builder.bindSceneVisibleRows(visibleRowsSlot);
  }
  bindSceneOcclusionArguments(
    builder: BindingSetBuilder,
    firstSlot: number,
    retestSlot: number,
  ): void {
    builder.bindSceneOcclusionArgs(firstSlot);
    builder.bindSceneRetestArgs(retestSlot);
  }
  bindSceneOcclusionRetest(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    rowsSlot: number,
  ): void {
    builder.bindSceneRetestArgs(argsSlot);
    builder.bindSceneSlotDraw(slotDrawSlot);
    builder.bindSceneRetestRows(rowsSlot);
  }
  bindSceneTlas(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneTlas(slot);
  }
  bindSceneRtInstances(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneRtInstances(slot);
  }
  bindSceneRtTriangles(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneRtTriangles(slot);
  }
  bindSceneRtTexTable(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneRtTexTable(slot);
  }
  bindSceneLights(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneLights(slot);
  }
  bindSceneLightTree(builder: BindingSetBuilder, slot: number): void {
    builder.bindSceneLightTree(slot);
  }
}

export interface KernelGraphExecuteOptions<Frame> {
  readonly frameId?: number;
  /** Optional hook executed after `beginFrame` and before passes (e.g., for `kernel.cull`). */
  readonly beforePasses?: (frame: Frame, resources: KernelGraphFrameResources) => void;
}

export class CompiledKernelGraph<Frame> {
  private readonly texHandles: Uint32Array;
  private readonly bufHandles: Uint32Array;
  private readonly frameResources: ReusableFrameResources;
  private readonly rasterEncoder = new ReusableRasterEncoder();
  private readonly computeEncoder = new ReusableComputeEncoder();
  private readonly rasterPassDescs: (RetainedRasterPassDesc | undefined)[];
  private readonly executedPassNames: string[] = [];
  private readonly mipViewSubresource = { baseMipLevel: 0, mipLevelCount: 1 };
  private readonly mipColorAttachment: MutableColorAttachmentDesc = {
    texture: 0 as TextureOrTempId,
    mipLevel: 0,
    arrayLayer: 0,
    loadOp: 'clear',
    storeOp: 'store',
    clearColor: [0, 0, 0, 1],
  };
  private readonly mipPassDesc: RetainedRasterPassDesc = {
    labelId: 0,
    colorAttachments: [this.mipColorAttachment],
  };
  private activeRecorder: FrameRecorder | undefined;
  private lastBatchMergedPassCount = 0;
  private nextFrameId = 1;

  /** @internal */
  constructor(
    readonly surfaceSize: { readonly width: number; readonly height: number },
    private readonly textures: readonly CompiledTextureSlot<Frame>[],
    private readonly buffers: readonly CompiledBufferSlot<Frame>[],
    private readonly passes: readonly CompiledGraphPassEntry<Frame>[],
    private readonly rasterBatches: readonly (CompiledRasterBatch<Frame> | undefined)[],
    private readonly graphInfo: CompiledKernelGraphInfo,
  ) {
    this.texHandles = new Uint32Array(textures.length);
    this.bufHandles = new Uint32Array(buffers.length);
    this.frameResources = new ReusableFrameResources(
      (id) => this.ensureTexture(id),
      this.bufHandles,
    );
    this.rasterPassDescs = this.allocateRetainedRasterDescs();
  }

  inspect(): CompiledKernelGraphInfo {
    return this.graphInfo;
  }

  /** Pass names that actually executed (passed their `when(frame)` predicate) on the most recent `record()`. */
  getExecutedPassNames(): readonly string[] {
    return this.executedPassNames;
  }

  /** Number of logical raster passes fused into native render-pass batches on the last `record()`. */
  getLastMergedPassCount(): number {
    return this.lastBatchMergedPassCount;
  }

  /**
   * Records every compiled pass directly onto an already-begun `FrameRecorder`.
   * Enables lock-free async pipelined submission (e.g. `NativeRenderKernel.preparePipelinedRecorder`)
   * to share the exact same `CompiledKernelGraph` as synchronous `execute()`.
   */
  record(
    recorder: FrameRecorder,
    frame: Frame,
    options?: Pick<KernelGraphExecuteOptions<Frame>, 'beforePasses'>,
  ): void {
    this.activeRecorder = recorder;
    this.bindFrameResources(frame);
    this.frameResources.recorder = recorder;
    options?.beforePasses?.(frame, this.frameResources);

    this.executedPassNames.length = 0;
    this.lastBatchMergedPassCount = 0;
    this.rasterEncoder.recorder = recorder;
    this.computeEncoder.recorder = recorder;
    for (let i = 0; i < this.passes.length; ) {
      const batch = this.rasterBatches[i];
      if (batch !== undefined && batch.first === i) {
        this.emitRasterBatch(batch, recorder, frame, this.frameResources);
        i = batch.last + 1;
      } else {
        const pass = this.passes[i];
        if (pass !== undefined) {
          this.emitPass(pass, i, recorder, frame, this.frameResources);
        }
        i += 1;
      }
    }
  }

  /**
   * Executes this immutable compiled graph on any `RenderKernelExecutionTarget`
   * (WebGPU, Dawn, WebGL2 WASM closure, or Desktop Native) in one `submitFrame` crossing.
   */
  execute(
    kernel: RenderKernelExecutionTarget,
    frame: Frame,
    options?: KernelGraphExecuteOptions<Frame>,
  ): Result<FrameSubmitReceipt, KernelError> {
    const frameId = options?.frameId ?? this.nextFrameId++;
    const recRes = kernel.beginFrame(frameId, this.surfaceSize.width, this.surfaceSize.height);
    if (!recRes.ok) return recRes;
    this.record(recRes.value, frame, options);
    const submitted = kernel.submitFrame(recRes.value);
    if (!submitted.ok || this.lastBatchMergedPassCount === 0) return submitted;
    return ok({
      ...submitted.value,
      mergedPassCount: submitted.value.mergedPassCount + this.lastBatchMergedPassCount,
    });
  }

  private allocateRetainedRasterDescs(): (RetainedRasterPassDesc | undefined)[] {
    const descs: (RetainedRasterPassDesc | undefined)[] = new Array(this.passes.length);
    for (let i = 0; i < this.passes.length; i++) {
      const batch = this.rasterBatches[i];
      if (batch !== undefined) {
        if (batch.first === i) {
          descs[i] = this.createRetainedRasterPassDesc(
            batch.labelId,
            batch.colorAttachments,
            batch.depthAttachment,
          );
        }
        continue;
      }
      const pass = this.passes[i];
      if (pass?.kind === 'raster') {
        descs[i] = this.createRetainedRasterPassDesc(
          pass.labelId,
          pass.placedColorAttachments,
          pass.desc.depthAttachment,
        );
      }
    }
    return descs;
  }

  private createRetainedRasterPassDesc(
    labelId: number,
    attachments: readonly PlacedColorAttachment<Frame>[],
    depth: KernelGraphDepthAttachment<Frame> | undefined,
  ): RetainedRasterPassDesc {
    const colorAttachments: MutableColorAttachmentDesc[] = attachments.map((a) => {
      const texHandle = unwrapTextureHandle(a.target);
      const texSlot = this.textures[texHandle.id];
      return {
        texture: 0 as TextureOrTempId,
        ...(a.resolveTarget === undefined ? {} : { resolveTarget: 0 as TextureOrTempId }),
        mipLevel: 0,
        arrayLayer: 0,
        loadOp: typeof a.loadOp === 'function' ? 'clear' : a.loadOp,
        storeOp: a.storeOp,
        isSurface: texSlot?.origin === 'surface',
        ...(a.clearColor === undefined
          ? {}
          : { clearColor: typeof a.clearColor === 'function' ? [0, 0, 0, 1] : a.clearColor }),
      };
    });
    const depthAttachment: MutableDepthAttachmentDesc | undefined =
      depth === undefined
        ? undefined
        : {
            texture: 0 as TextureOrTempId,
            mipLevel: depth.target.kind === 'graph-texture-view' ? depth.target.baseMipLevel : 0,
            arrayLayer:
              depth.target.kind === 'graph-texture-view' ? depth.target.baseArrayLayer : 0,
            loadOp:
              depth.loadOp === undefined
                ? 'clear'
                : typeof depth.loadOp === 'function'
                  ? 'clear'
                  : depth.loadOp,
            storeOp: depth.storeOp ?? 'store',
            readOnly: depth.readOnly === true,
            ...(depth.clearDepth === undefined ? {} : { clearDepth: depth.clearDepth }),
            ...(depth.stencilLoadOp === undefined
              ? {}
              : {
                  stencilLoadOp:
                    typeof depth.stencilLoadOp === 'function' ? 'clear' : depth.stencilLoadOp,
                }),
            ...(depth.stencilStoreOp === undefined ? {} : { stencilStoreOp: depth.stencilStoreOp }),
            ...(depth.stencilReadOnly === undefined
              ? {}
              : { stencilReadOnly: depth.stencilReadOnly }),
            ...(depth.clearStencil === undefined ? {} : { clearStencil: depth.clearStencil }),
          };
    return {
      labelId,
      colorAttachments,
      ...(depthAttachment === undefined ? {} : { depthAttachment }),
    };
  }

  private updateRetainedRasterPassDesc(
    slotIndex: number,
    attachments: readonly PlacedColorAttachment<Frame>[],
    depth: KernelGraphDepthAttachment<Frame> | undefined,
    frame: Frame,
  ): RetainedRasterPassDesc {
    const retained = this.rasterPassDescs[slotIndex] as RetainedRasterPassDesc;
    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i];
      const dst = retained.colorAttachments[i];
      if (a === undefined || dst === undefined) continue;
      const texHandle = unwrapTextureHandle(a.target);
      dst.texture = this.ensureTexture(texHandle.id);
      if (a.resolveTarget !== undefined) {
        const resolveHandle = unwrapTextureHandle(a.resolveTarget);
        dst.resolveTarget = this.ensureTexture(resolveHandle.id);
      }
      dst.mipLevel =
        a.mipLevel !== undefined
          ? typeof a.mipLevel === 'function'
            ? a.mipLevel(frame)
            : a.mipLevel
          : a.target.kind === 'graph-texture-view'
            ? a.target.baseMipLevel
            : 0;
      dst.arrayLayer =
        a.arrayLayer !== undefined
          ? typeof a.arrayLayer === 'function'
            ? a.arrayLayer(frame)
            : a.arrayLayer
          : a.target.kind === 'graph-texture-view'
            ? a.target.baseArrayLayer
            : 0;
      dst.loadOp = typeof a.loadOp === 'function' ? a.loadOp(frame) : a.loadOp;
      if (a.clearColor !== undefined) {
        dst.clearColor = typeof a.clearColor === 'function' ? a.clearColor(frame) : a.clearColor;
      }
    }
    if (depth !== undefined && retained.depthAttachment !== undefined) {
      const dDst = retained.depthAttachment;
      const dHandle = unwrapTextureHandle(depth.target);
      dDst.texture = this.ensureTexture(dHandle.id);
      dDst.loadOp =
        depth.loadOp === undefined
          ? 'clear'
          : typeof depth.loadOp === 'function'
            ? depth.loadOp(frame)
            : depth.loadOp;
      if (depth.stencilLoadOp !== undefined) {
        dDst.stencilLoadOp =
          typeof depth.stencilLoadOp === 'function'
            ? depth.stencilLoadOp(frame)
            : depth.stencilLoadOp;
      }
    }
    return retained;
  }

  private ensureTexture(id: number): TextureOrTempId {
    let handle = this.texHandles[id] as number;
    if (handle === 0) {
      const slot = this.textures[id];
      const recorder = this.activeRecorder;
      if (slot !== undefined && slot.origin === 'transient' && recorder !== undefined) {
        const tempId: TempTextureId = recorder.acquireTempTexture(
          slot.formatCode,
          slot.width,
          slot.height,
          slot.sampleCount,
          slot.arrayLayerCount,
          slot.mipLevelCount,
          slot.derivedUsage,
          slot.colorDomain,
          slot.is3d,
          slot.name,
        );
        handle = tempId >>> 0;
        this.texHandles[id] = handle;
      }
    }
    return handle as TextureOrTempId;
  }

  private bindFrameResources(frame: Frame): void {
    for (let i = 0; i < this.textures.length; i++) {
      const slot = this.textures[i];
      if (slot === undefined) continue;
      if (slot.origin === 'transient') {
        // Lazily acquire transient pool textures only when an active pass references them.
        this.texHandles[i] = 0;
      } else if (slot.resolve !== undefined) {
        this.texHandles[i] = slot.resolve(frame) >>> 0;
      } else {
        this.texHandles[i] = SURFACE_SWAPCHAIN_TARGET >>> 0;
      }
    }
    for (let i = 0; i < this.buffers.length; i++) {
      const bufSlot = this.buffers[i];
      if (bufSlot !== undefined) {
        this.bufHandles[i] = bufSlot.resolve(frame) >>> 0;
      }
    }
  }

  private emitSurfaceCachePreparePass(
    name: string,
    desc: KernelGraphSurfaceCachePreparePassDesc<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
  ): void {
    if (desc.when !== undefined && !desc.when(frame)) return;
    const scParams = desc.getParams(frame);
    if (scParams === undefined) return;
    this.executedPassNames.push(name);
    recorder.prepareSurfaceCache(
      scParams.atlasSize,
      scParams.defaultCardShaderId,
      scParams.cameraPos,
      scParams.cachedPreExposure ?? 1,
      scParams.maxCapturesPerFrame ?? 300,
      scParams.customQueues,
    );
  }

  private emitPass(
    entry: CompiledGraphPassEntry<Frame>,
    passIndex: number,
    recorder: FrameRecorder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ): void {
    switch (entry.kind) {
      case 'raster':
        this.emitRasterPass(entry, passIndex, recorder, frame, resources);
        break;
      case 'compute':
        this.emitComputePass(entry, recorder, frame, resources);
        break;
      case 'copy-texture':
        if (this.emitCopyTexturePass(entry.desc, recorder, frame)) {
          this.executedPassNames.push(entry.name);
        }
        break;
      case 'native-ui':
        if (entry.desc.when === undefined || entry.desc.when()) {
          this.executedPassNames.push(entry.name);
          recorder.rasterNativeUi(
            this.ensureTexture(entry.desc.backdrop.id),
            this.ensureTexture(entry.desc.output.id) as number,
            entry.desc.background !== undefined
              ? this.ensureTexture(entry.desc.background.id)
              : undefined,
          );
        }
        break;
      case 'surface-cache-prepare':
        this.emitSurfaceCachePreparePass(entry.name, entry.desc, recorder, frame);
        break;
      case 'copy-buffer':
        if (this.emitCopyBufferPass(entry.desc, recorder, frame)) {
          this.executedPassNames.push(entry.name);
        }
        break;
      case 'copy-texture-to-buffer':
        if (this.emitCopyTextureToBufferPass(entry.desc, recorder, frame)) {
          this.executedPassNames.push(entry.name);
        }
        break;
      case 'mipgen':
        if (entry.when === undefined || entry.when(frame)) {
          this.executedPassNames.push(entry.name);
          this.emitMipGenPass(entry, recorder, frame);
        }
        break;
      case 'readback':
        if (this.emitReadbackPass(entry.desc, recorder, frame)) {
          this.executedPassNames.push(entry.name);
        }
        break;
    }
  }

  private emitMipGenPass(
    entry: Extract<CompiledGraphPassEntry<Frame>, { kind: 'mipgen' }>,
    recorder: FrameRecorder,
    frame: Frame,
  ): void {
    const texId = this.ensureTexture(entry.target.id);
    const slot = this.textures[entry.target.id];
    const filter = slot !== undefined ? entry.filter?.(frame, slot.format) : undefined;
    if (
      filter === undefined ||
      slot === undefined ||
      slot.arrayLayerCount !== 1 ||
      slot.is3d ||
      slot.mipLevelCount <= 1
    ) {
      recorder.generateMips(texId);
      return;
    }
    this.mipPassDesc.labelId = entry.labelId;
    this.mipColorAttachment.texture = texId;
    for (let level = 1; level < slot.mipLevelCount; level++) {
      this.mipViewSubresource.baseMipLevel = level - 1;
      const bgId = recorder
        .beginBindingSet()
        .bindTextureView(0, texId, this.mipViewSubresource)
        .bindSampler(1, filter.samplerId)
        .finish();
      this.mipColorAttachment.mipLevel = level;
      recorder.beginRenderPass(this.mipPassDesc);
      recorder.drawFullscreen(filter.shaderId, bgId);
      recorder.endRenderPass();
    }
  }

  private emitRasterBatch(
    batch: CompiledRasterBatch<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ): void {
    // Emit all member binding sets & frame uniforms before beginRenderPass so CMD_DEF_BINDING_SET
    // stays strictly outside the GPU render pass scope.
    const last =
      batch.tailWhen === undefined || batch.tailWhen(frame) ? batch.last : batch.last - 1;
    this.lastBatchMergedPassCount += last - batch.first;
    for (let i = batch.first; i <= last; i++) {
      const member = this.passes[i] as RasterCompiledPassEntry<Frame>;
      this.executedPassNames.push(member.name);
      member.desc.prepare?.(frame, resources);
    }
    const passDesc = this.updateRetainedRasterPassDesc(
      batch.first,
      batch.colorAttachments,
      batch.depthAttachment,
      frame,
    );
    if (batch.tailWhen !== undefined) {
      passDesc.labelId = last === batch.last ? batch.labelId : batch.last + 1;
    }
    const resetTargetRef = batch.colorAttachments[0]?.target ?? batch.depthAttachment?.target;
    const resetMip =
      passDesc.colorAttachments[0]?.mipLevel ?? passDesc.depthAttachment?.mipLevel ?? 0;
    const resetSlot =
      resetTargetRef === undefined
        ? undefined
        : this.textures[unwrapTextureHandle(resetTargetRef).id];
    const hasExtent = resetSlot !== undefined;
    const resetW = hasExtent ? Math.max(1, resetSlot.width >>> resetMip) : 0;
    const resetH = hasExtent ? Math.max(1, resetSlot.height >>> resetMip) : 0;
    const extentKnown = resetSlot?.extentKnown === true;

    recorder.beginRenderPass(passDesc);
    try {
      for (let i = batch.first; i <= last; i++) {
        const member = this.passes[i] as RasterCompiledPassEntry<Frame>;
        if (i === batch.first) {
          this.rasterEncoder.resetDirtyState();
        } else {
          // Independent native passes start with full-attachment viewport/scissor and stencil ref 0.
          // Restore defaults between logical members so dynamic state never leaks across passes.
          if (hasExtent && (extentKnown || this.rasterEncoder.viewportDirty)) {
            recorder.setViewport(0, 0, resetW, resetH, 0, 1);
          }
          if (hasExtent && (extentKnown || this.rasterEncoder.scissorDirty)) {
            recorder.setScissor(0, 0, resetW, resetH);
          }
          recorder.setStencilReference(0);
          this.rasterEncoder.resetDirtyState();
        }
        member.desc.encode(this.rasterEncoder, frame, resources);
      }
    } finally {
      recorder.endRenderPass();
    }
  }

  private emitRasterPass(
    entry: RasterCompiledPassEntry<Frame>,
    passIndex: number,
    recorder: FrameRecorder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ): void {
    if (entry.desc.when !== undefined && !entry.desc.when(frame)) return;
    this.executedPassNames.push(entry.name);
    entry.desc.prepare?.(frame, resources);
    const passDesc = this.updateRetainedRasterPassDesc(
      passIndex,
      entry.placedColorAttachments,
      entry.desc.depthAttachment,
      frame,
    );
    recorder.beginRenderPass(passDesc);
    try {
      entry.desc.encode(this.rasterEncoder, frame, resources);
    } finally {
      recorder.endRenderPass();
    }
  }

  private emitComputePass(
    entry: Extract<CompiledGraphPassEntry<Frame>, { kind: 'compute' }>,
    recorder: FrameRecorder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ): void {
    if (entry.desc.when !== undefined && !entry.desc.when(frame)) return;
    this.executedPassNames.push(entry.name);
    entry.desc.prepare?.(frame, resources);
    recorder.beginComputePass(entry.labelId);
    entry.desc.encode(this.computeEncoder, frame, resources);
    recorder.endComputePass();
  }

  private emitCopyTexturePass(
    desc: KernelGraphCopyTexturePassDesc<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
  ): boolean {
    if (desc.when !== undefined && !desc.when(frame)) return false;
    const srcH = unwrapTextureHandle(desc.source);
    const dstH = unwrapTextureHandle(desc.destination);
    const srcSlot = this.textures[srcH.id];
    const srcMip = desc.source.kind === 'graph-texture-view' ? desc.source.baseMipLevel : 0;
    const srcLayer = desc.source.kind === 'graph-texture-view' ? desc.source.baseArrayLayer : 0;
    const dstMip =
      desc.destination.kind === 'graph-texture-view' ? desc.destination.baseMipLevel : 0;
    const dstLayer =
      desc.destination.kind === 'graph-texture-view' ? desc.destination.baseArrayLayer : 0;
    const copyW =
      typeof desc.width === 'function'
        ? desc.width(frame)
        : (desc.width ?? Math.max(1, (srcSlot?.width ?? 1) >>> srcMip));
    const copyH =
      typeof desc.height === 'function'
        ? desc.height(frame)
        : (desc.height ?? Math.max(1, (srcSlot?.height ?? 1) >>> srcMip));
    const origin = desc.origin?.(frame);
    recorder.copyTexture(
      this.ensureTexture(srcH.id),
      this.ensureTexture(dstH.id),
      copyW,
      copyH,
      typeof desc.depth === 'function' ? desc.depth(frame) : (desc.depth ?? 1),
      srcMip,
      srcLayer,
      dstMip,
      dstLayer,
      origin?.srcX ?? 0,
      origin?.srcY ?? 0,
      origin?.dstX ?? 0,
      origin?.dstY ?? 0,
    );
    return true;
  }

  private emitCopyBufferPass(
    desc: KernelGraphCopyBufferPassDesc<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
  ): boolean {
    if (desc.when !== undefined && !desc.when(frame)) return false;
    recorder.copyBuffer(
      this.bufHandles[desc.source.id] as BufferId,
      desc.sourceOffset ?? 0,
      this.bufHandles[desc.destination.id] as BufferId,
      desc.destinationOffset ?? 0,
      desc.byteLength,
    );
    return true;
  }

  private emitCopyTextureToBufferPass(
    desc: KernelGraphCopyTextureToBufferPassDesc<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
  ): boolean {
    if (desc.when !== undefined && !desc.when(frame)) return false;
    const srcH = unwrapTextureHandle(desc.source);
    const srcSlot = this.textures[srcH.id];
    const srcMip = desc.source.kind === 'graph-texture-view' ? desc.source.baseMipLevel : 0;
    const srcLayer = desc.source.kind === 'graph-texture-view' ? desc.source.baseArrayLayer : 0;
    const copyW =
      typeof desc.width === 'function'
        ? desc.width(frame)
        : (desc.width ?? Math.max(1, (srcSlot?.width ?? 1) >>> srcMip));
    const copyH =
      typeof desc.height === 'function'
        ? desc.height(frame)
        : (desc.height ?? Math.max(1, (srcSlot?.height ?? 1) >>> srcMip));
    const bytesPerRow =
      typeof desc.bytesPerRow === 'function' ? desc.bytesPerRow(frame) : desc.bytesPerRow;
    recorder.copyTextureToBuffer(
      this.ensureTexture(srcH.id),
      this.bufHandles[desc.destination.id] as BufferId,
      copyW,
      copyH,
      bytesPerRow,
      srcMip,
      srcLayer,
    );
    return true;
  }

  private emitReadbackPass(
    desc: KernelGraphReadbackPassDesc<Frame>,
    recorder: FrameRecorder,
    frame: Frame,
  ): boolean {
    if (desc.when !== undefined && !desc.when(frame)) return false;
    const handle = unwrapTextureHandle(desc.source);
    const ticketId = typeof desc.ticketId === 'function' ? desc.ticketId(frame) : desc.ticketId;
    const mip =
      typeof desc.mipLevel === 'function'
        ? desc.mipLevel(frame)
        : (desc.mipLevel ??
          (desc.source.kind === 'graph-texture-view' ? desc.source.baseMipLevel : 0));
    const layer =
      typeof desc.arrayLayer === 'function'
        ? desc.arrayLayer(frame)
        : (desc.arrayLayer ??
          (desc.source.kind === 'graph-texture-view' ? desc.source.baseArrayLayer : 0));
    recorder.requestReadback(this.ensureTexture(handle.id), ticketId, mip, layer);
    return true;
  }
}

export function buildCompiledTextureSlot<Frame>(
  id: number,
  info: KernelGraphResourceInfo,
  colorDomain: number,
  resolve?: (frame: Frame) => TextureOrTempId,
  extentKnown = true,
): CompiledTextureSlot<Frame> {
  return {
    id,
    name: info.name,
    origin: info.origin,
    format: info.format,
    formatCode: gpuTextureFormatToCode(info.format),
    width: info.width,
    height: info.height,
    extentKnown,
    sampleCount: info.sampleCount,
    mipLevelCount: info.mipLevelCount,
    arrayLayerCount: info.arrayLayerCount,
    is3d: info.dimension === '3d',
    colorDomain,
    derivedUsage: info.derivedUsage,
    ...(resolve === undefined ? {} : { resolve }),
  };
}

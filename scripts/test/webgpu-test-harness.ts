/// <reference types="@webgpu/types" />

import {
  attachGpuDeviceRecorder,
  type CaptureFrameOptions,
  createRhiDebugError,
  type EncodedTape,
  type RecorderAttachment,
  type RecorderOptions,
  type RhiDebugError,
} from '../../packages/rhi-debug/src/index';
import { bufferWriteRange } from '../../packages/rhi-debug/src/internal/buffer-write-range';
import { normalizeDeviceDescriptor } from '../../packages/rhi-debug/src/internal/webgpu-dictionaries';
import { err, ok, type Result } from '../../packages/types/src/index';
import { type RhiCaps, RhiError } from '../../packages/types/src/internal/rhi';

const KERNEL_DEVICE_OBSERVER_FACTORY = Symbol.for('forgeax.rhiDebug.createKernelDeviceObserver');

export interface GpuLike {
  requestAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null>;
}

export interface TestGpuBuffer extends Omit<GPUBuffer, 'mapAsync' | 'getMappedRange'> {
  readonly _rawGpuBuffer: GPUBuffer;
  mapAsync(
    mode: GPUMapModeFlags,
    offset?: GPUSize64,
    size?: GPUSize64,
  ): Promise<Result<TestGpuBuffer, RhiError>>;
  getMappedRange(offset?: GPUSize64, size?: GPUSize64): Result<ArrayBuffer, RhiError>;
}

export type AnyGpuBuffer = GPUBuffer | TestGpuBuffer;

function unwrapBuffer(buffer: AnyGpuBuffer): GPUBuffer {
  if (typeof buffer === 'object' && buffer !== null && '_rawGpuBuffer' in buffer) {
    return buffer._rawGpuBuffer;
  }
  return buffer;
}

function wrapGpuBuffer(raw: GPUBuffer): TestGpuBuffer {
  const wrapped: TestGpuBuffer = {
    __brand: 'GPUBuffer',
    _rawGpuBuffer: raw,
    get label() {
      return raw.label;
    },
    set label(next: string) {
      raw.label = next;
    },
    get size() {
      return raw.size;
    },
    get usage() {
      return raw.usage;
    },
    get mapState() {
      return raw.mapState;
    },
    mapAsync: async (mode: GPUMapModeFlags, offset?: GPUSize64, size?: GPUSize64) => {
      try {
        if (offset === undefined && size === undefined) await raw.mapAsync(mode);
        else if (size === undefined) await raw.mapAsync(mode, offset);
        else await raw.mapAsync(mode, offset ?? 0, size);
        return ok(wrapped);
      } catch (cause) {
        return err(toRhiError('buffer-map-failed', cause));
      }
    },
    getMappedRange: (offset?: GPUSize64, size?: GPUSize64) =>
      tryCall('buffer-mapped-range-failed', () => {
        if (offset === undefined && size === undefined) return raw.getMappedRange();
        if (size === undefined) return raw.getMappedRange(offset);
        return raw.getMappedRange(offset ?? 0, size);
      }),
    unmap: () => {
      try {
        raw.unmap();
      } catch {
        // spec silent no-op on already-unmapped/destroyed buffer
      }
      return undefined;
    },
    destroy: () => {
      raw.destroy();
      return undefined;
    },
  };
  return wrapped;
}

export interface TestBindGroupResource {
  readonly kind?:
    | 'buffer'
    | 'textureView'
    | 'sampler'
    | 'externalTexture'
    | 'accelerationStructure';
  readonly value?: unknown;
  readonly buffer?: AnyGpuBuffer;
  readonly offset?: number;
  readonly size?: number;
}

export interface TestBindGroupDescriptor {
  readonly label?: string;
  readonly layout: GPUBindGroupLayout;
  readonly entries: readonly {
    readonly binding: number;
    readonly resource: GPUBindingResource | TestBindGroupResource;
  }[];
}

export interface TestCanvasConfiguration {
  readonly format: GPUTextureFormat;
  readonly alphaMode?: GPUCanvasAlphaMode;
  readonly usage?: number;
  readonly viewFormats?: readonly GPUTextureFormat[];
  readonly colorSpace?: PredefinedColorSpace;
}

function toRhiError(code: string, cause: unknown): RhiError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new RhiError({
    code: code as never,
    expected: code,
    hint: message,
  });
}

function tryCall<T>(code: string, fn: () => T): Result<T, RhiError> {
  try {
    return ok(fn());
  } catch (cause) {
    return err(toRhiError(code, cause));
  }
}

function unwrapBufferBinding(value: unknown): GPUBufferBinding {
  const binding = value as {
    readonly buffer: AnyGpuBuffer;
    readonly offset?: number;
    readonly size?: number;
  };
  return {
    buffer: unwrapBuffer(binding.buffer),
    ...(binding.offset === undefined ? {} : { offset: binding.offset }),
    ...(binding.size === undefined ? {} : { size: binding.size }),
  };
}

function unwrapBindResource(
  resource: GPUBindingResource | TestBindGroupResource,
): GPUBindingResource {
  if (typeof resource === 'object' && resource !== null) {
    if ('kind' in resource && 'value' in resource) {
      const tagged = resource as { readonly kind: string; readonly value: unknown };
      if (tagged.kind === 'buffer') return unwrapBufferBinding(tagged.value);
      return tagged.value as GPUBindingResource;
    }
    if ('buffer' in resource && resource.buffer !== undefined) {
      return unwrapBufferBinding(resource);
    }
  }
  return resource as GPUBindingResource;
}

export function deriveTestRhiCaps(gpuDevice: GPUDevice): RhiCaps {
  const f = gpuDevice.features;
  const hasTimestamp = f.has('timestamp-query');
  return {
    backendKind: 'webgpu',
    compute: true,
    timestampQuery: hasTimestamp,
    timestampPeriodNanoseconds: hasTimestamp ? 1 : null,
    indirectDrawing: true,
    textureCompressionBc: f.has('texture-compression-bc'),
    textureCompressionEtc2: f.has('texture-compression-etc2'),
    textureCompressionAstc: f.has('texture-compression-astc'),
    multiDrawIndirect: false,
    pushConstants: false,
    textureBindingArray: false,
    samplerAliasing: true,
    firstInstanceIndirect: f.has('indirect-first-instance'),
    storageBuffer: true,
    storageTexture: true,
    depthTextureLoad: true,
    rgba16floatRenderable: true,
    rgba32floatRenderable: true,
    rgba16floatArrayRenderable: true,
    rgba32floatArrayRenderable: true,
    depth32floatSampled: true,
    rg16floatRenderable: true,
    rgba16floatStorage: true,
    rgba32floatStorage: true,
    rg11b10ufloatRenderable: f.has('rg11b10ufloat-renderable'),
    float32Filterable: f.has('float32-filterable'),
    textureImport: true,
    externalTexture: true,
    maxColorAttachments: gpuDevice.limits.maxColorAttachments || 8,
    rayQuery: { supported: false, reason: 'backend-has-no-ray-query' },
  };
}

function wrapRenderPass(raw: GPURenderPassEncoder) {
  return {
    setPipeline: (pipeline: GPURenderPipeline) => raw.setPipeline(pipeline),
    setBindGroup: (
      index: GPUIndex32,
      bindGroup: GPUBindGroup | null | undefined,
      dynamicOffsets?: Iterable<GPUBufferDynamicOffset> | Uint32Array,
      dynamicOffsetsDataStart?: GPUSize64,
      dynamicOffsetsDataLength?: GPUSize32,
    ) => {
      if (dynamicOffsets instanceof Uint32Array && dynamicOffsetsDataStart !== undefined) {
        raw.setBindGroup(
          index,
          bindGroup,
          dynamicOffsets,
          dynamicOffsetsDataStart,
          dynamicOffsetsDataLength ?? 0,
        );
      } else if (dynamicOffsets !== undefined) {
        raw.setBindGroup(index, bindGroup, dynamicOffsets as Iterable<GPUBufferDynamicOffset>);
      } else {
        raw.setBindGroup(index, bindGroup);
      }
    },
    setVertexBuffer: (
      slot: GPUIndex32,
      buffer: AnyGpuBuffer | null | undefined,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) => {
      raw.setVertexBuffer(slot, buffer == null ? buffer : unwrapBuffer(buffer), offset, size);
    },
    setIndexBuffer: (
      buffer: AnyGpuBuffer,
      indexFormat: GPUIndexFormat,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) => {
      raw.setIndexBuffer(unwrapBuffer(buffer), indexFormat, offset, size);
    },
    draw: (
      vertexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstVertex?: GPUSize32,
      firstInstance?: GPUSize32,
    ) => raw.draw(vertexCount, instanceCount, firstVertex, firstInstance),
    drawIndexed: (
      indexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstIndex?: GPUSize32,
      baseVertex?: GPUSignedOffset32,
      firstInstance?: GPUSize32,
    ) => raw.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance),
    drawIndirect: (indirectBuffer: AnyGpuBuffer, indirectOffset: GPUSize64) =>
      raw.drawIndirect(unwrapBuffer(indirectBuffer), indirectOffset),
    drawIndexedIndirect: (indirectBuffer: AnyGpuBuffer, indirectOffset: GPUSize64) =>
      raw.drawIndexedIndirect(unwrapBuffer(indirectBuffer), indirectOffset),
    setViewport: (
      x: number,
      y: number,
      width: number,
      height: number,
      minDepth: number,
      maxDepth: number,
    ) => raw.setViewport(x, y, width, height, minDepth, maxDepth),
    setScissorRect: (
      x: GPUIntegerCoordinate,
      y: GPUIntegerCoordinate,
      width: GPUIntegerCoordinate,
      height: GPUIntegerCoordinate,
    ) => raw.setScissorRect(x, y, width, height),
    setBlendConstant: (color: GPUColor) => raw.setBlendConstant(color),
    setStencilReference: (reference: GPUStencilValue) => raw.setStencilReference(reference),
    beginOcclusionQuery: (queryIndex: GPUSize32) =>
      tryCall('occlusion-query-failed', () => {
        raw.beginOcclusionQuery(queryIndex);
      }),
    endOcclusionQuery: () =>
      tryCall('occlusion-query-failed', () => {
        raw.endOcclusionQuery();
      }),
    executeBundles: (bundles: Iterable<GPURenderBundle>) =>
      tryCall('execute-bundles-failed', () => {
        raw.executeBundles(bundles);
      }),
    pushDebugGroup: (groupLabel: string) => raw.pushDebugGroup(groupLabel),
    popDebugGroup: () => raw.popDebugGroup(),
    insertDebugMarker: (markerLabel: string) => raw.insertDebugMarker(markerLabel),
    end: () => raw.end(),
  };
}

function wrapComputePass(raw: GPUComputePassEncoder) {
  return {
    setPipeline: (pipeline: GPUComputePipeline) => raw.setPipeline(pipeline),
    setBindGroup: (
      index: GPUIndex32,
      bindGroup: GPUBindGroup | null | undefined,
      dynamicOffsets?: Iterable<GPUBufferDynamicOffset> | Uint32Array,
      dynamicOffsetsDataStart?: GPUSize64,
      dynamicOffsetsDataLength?: GPUSize32,
    ) => {
      if (dynamicOffsets instanceof Uint32Array && dynamicOffsetsDataStart !== undefined) {
        raw.setBindGroup(
          index,
          bindGroup,
          dynamicOffsets,
          dynamicOffsetsDataStart,
          dynamicOffsetsDataLength ?? 0,
        );
      } else if (dynamicOffsets !== undefined) {
        raw.setBindGroup(index, bindGroup, dynamicOffsets as Iterable<GPUBufferDynamicOffset>);
      } else {
        raw.setBindGroup(index, bindGroup);
      }
    },
    dispatchWorkgroups: (
      workgroupCountX: GPUSize32,
      workgroupCountY?: GPUSize32,
      workgroupCountZ?: GPUSize32,
    ) => raw.dispatchWorkgroups(workgroupCountX, workgroupCountY, workgroupCountZ),
    dispatchWorkgroupsIndirect: (indirectBuffer: AnyGpuBuffer, indirectOffset: GPUSize64) =>
      raw.dispatchWorkgroupsIndirect(unwrapBuffer(indirectBuffer), indirectOffset),
    pushDebugGroup: (groupLabel: string) => raw.pushDebugGroup(groupLabel),
    popDebugGroup: () => raw.popDebugGroup(),
    insertDebugMarker: (markerLabel: string) => raw.insertDebugMarker(markerLabel),
    end: () => raw.end(),
  };
}

type TestTexelCopyBufferInfo = Omit<GPUTexelCopyBufferInfo, 'buffer'> & {
  readonly buffer: AnyGpuBuffer;
};

function unwrapCopyBufferInfo(info: TestTexelCopyBufferInfo): GPUTexelCopyBufferInfo {
  return {
    ...info,
    buffer: unwrapBuffer(info.buffer),
  };
}

function wrapCommandEncoder(raw: GPUCommandEncoder) {
  return {
    beginRenderPass: (desc: GPURenderPassDescriptor) => wrapRenderPass(raw.beginRenderPass(desc)),
    beginComputePass: (desc?: GPUComputePassDescriptor) =>
      wrapComputePass(raw.beginComputePass(desc)),
    encodeEmptyComputePass: (desc?: GPUComputePassDescriptor) => {
      raw.beginComputePass(desc).end();
    },
    copyBufferToBuffer: (
      source: AnyGpuBuffer,
      sourceOffset: GPUSize64,
      destination: AnyGpuBuffer,
      destinationOffset?: GPUSize64,
      size?: GPUSize64,
    ) => {
      if (destinationOffset === undefined && size === undefined) {
        raw.copyBufferToBuffer(unwrapBuffer(source), unwrapBuffer(destination), sourceOffset);
      } else {
        raw.copyBufferToBuffer(
          unwrapBuffer(source),
          sourceOffset,
          unwrapBuffer(destination),
          destinationOffset ?? 0,
          size,
        );
      }
    },
    copyBufferToTexture: (
      source: TestTexelCopyBufferInfo,
      destination: GPUTexelCopyTextureInfo,
      copySize: GPUExtent3DStrict,
    ) => {
      raw.copyBufferToTexture(unwrapCopyBufferInfo(source), destination, copySize);
    },
    copyTextureToBuffer: (
      source: GPUTexelCopyTextureInfo,
      destination: TestTexelCopyBufferInfo,
      copySize: GPUExtent3DStrict,
    ) => {
      raw.copyTextureToBuffer(source, unwrapCopyBufferInfo(destination), copySize);
    },
    copyTextureToTexture: (...args: Parameters<GPUCommandEncoder['copyTextureToTexture']>) => {
      raw.copyTextureToTexture(...args);
    },
    clearBuffer: (buffer: AnyGpuBuffer, offset?: GPUSize64, size?: GPUSize64) => {
      raw.clearBuffer(unwrapBuffer(buffer), offset, size);
    },
    resolveQuerySet: (
      querySet: GPUQuerySet,
      firstQuery: GPUSize32,
      queryCount: GPUSize32,
      destination: AnyGpuBuffer,
      destinationOffset: GPUSize64,
    ) => {
      raw.resolveQuerySet(
        querySet,
        firstQuery,
        queryCount,
        unwrapBuffer(destination),
        destinationOffset,
      );
    },
    pushDebugGroup: (label: string) => raw.pushDebugGroup(label),
    popDebugGroup: () => raw.popDebugGroup(),
    insertDebugMarker: (label: string) => raw.insertDebugMarker(label),
    finish: (desc?: GPUCommandBufferDescriptor) =>
      tryCall('encoder-finish-failed', () => raw.finish(desc)),
  };
}

function wrapRenderBundleEncoder(raw: GPURenderBundleEncoder) {
  return {
    setPipeline: (pipeline: GPURenderPipeline) => raw.setPipeline(pipeline),
    setBindGroup: (
      index: GPUIndex32,
      bindGroup: GPUBindGroup | null | undefined,
      dynamicOffsets?: Iterable<GPUBufferDynamicOffset> | Uint32Array,
      dynamicOffsetsDataStart?: GPUSize64,
      dynamicOffsetsDataLength?: GPUSize32,
    ) => {
      if (dynamicOffsets instanceof Uint32Array && dynamicOffsetsDataStart !== undefined) {
        raw.setBindGroup(
          index,
          bindGroup,
          dynamicOffsets,
          dynamicOffsetsDataStart,
          dynamicOffsetsDataLength ?? 0,
        );
      } else if (dynamicOffsets !== undefined) {
        raw.setBindGroup(index, bindGroup, dynamicOffsets as Iterable<GPUBufferDynamicOffset>);
      } else {
        raw.setBindGroup(index, bindGroup);
      }
    },
    setVertexBuffer: (
      slot: GPUIndex32,
      buffer: AnyGpuBuffer | null | undefined,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) => {
      raw.setVertexBuffer(slot, buffer == null ? buffer : unwrapBuffer(buffer), offset, size);
    },
    setIndexBuffer: (
      buffer: AnyGpuBuffer,
      indexFormat: GPUIndexFormat,
      offset?: GPUSize64,
      size?: GPUSize64,
    ) => {
      raw.setIndexBuffer(unwrapBuffer(buffer), indexFormat, offset, size);
    },
    draw: (
      vertexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstVertex?: GPUSize32,
      firstInstance?: GPUSize32,
    ) => raw.draw(vertexCount, instanceCount, firstVertex, firstInstance),
    drawIndexed: (
      indexCount: GPUSize32,
      instanceCount?: GPUSize32,
      firstIndex?: GPUSize32,
      baseVertex?: GPUSignedOffset32,
      firstInstance?: GPUSize32,
    ) => raw.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance),
    drawIndirect: (indirectBuffer: AnyGpuBuffer, indirectOffset: GPUSize64) =>
      raw.drawIndirect(unwrapBuffer(indirectBuffer), indirectOffset),
    drawIndexedIndirect: (indirectBuffer: AnyGpuBuffer, indirectOffset: GPUSize64) =>
      raw.drawIndexedIndirect(unwrapBuffer(indirectBuffer), indirectOffset),
    pushDebugGroup: (groupLabel: string) => raw.pushDebugGroup(groupLabel),
    popDebugGroup: () => raw.popDebugGroup(),
    insertDebugMarker: (markerLabel: string) => raw.insertDebugMarker(markerLabel),
    finish: (desc?: GPURenderBundleDescriptor) =>
      tryCall('bundle-finish-failed', () => raw.finish(desc)),
  };
}

const R32FLOAT_STAGES = [
  'texture-create',
  'mip-view',
  'sampled-storage-bind-group',
  'pipeline-bind',
  'finish',
  'submit',
  'completion',
  'readback',
] as const;

async function runRealR32FloatProbe(rawDevice: GPUDevice) {
  let stage: (typeof R32FLOAT_STAGES)[number] = 'texture-create';
  let texture: GPUTexture | undefined;
  let readback: GPUBuffer | undefined;
  let scopeOpen = true;
  rawDevice.pushErrorScope('validation');
  try {
    texture = rawDevice.createTexture({
      size: { width: 2, height: 2, depthOrArrayLayers: 1 },
      format: 'r32float',
      mipLevelCount: 2,
      usage: 0x04 | 0x08 | 0x01 | 0x02,
    });
    stage = 'mip-view';
    const sourceView = texture.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    const destinationView = texture.createView({ baseMipLevel: 1, mipLevelCount: 1 });
    stage = 'sampled-storage-bind-group';
    const layout = rawDevice.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' },
        },
      ],
    });
    const bindGroup = rawDevice.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: destinationView },
      ],
    });
    stage = 'pipeline-bind';
    const shader = rawDevice.createShaderModule({
      code: `
        @group(0) @binding(0) var source: texture_2d<f32>;
        @group(0) @binding(1) var destination: texture_storage_2d<r32float, write>;
        @compute @workgroup_size(1) fn main() {
          let value = textureLoad(source, vec2i(0, 0), 0).r;
          textureStore(destination, vec2i(0, 0), vec4f(value));
        }
      `,
    });
    const pipeline = rawDevice.createComputePipeline({
      layout: rawDevice.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: shader, entryPoint: 'main' },
    });
    const encoder = rawDevice.createCommandEncoder({ label: 'r32float-profile' });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
    stage = 'finish';
    readback = rawDevice.createBuffer({ size: 256, usage: 0x0001 | 0x0008 });
    encoder.copyTextureToBuffer(
      { texture, mipLevel: 1 },
      { buffer: readback, bytesPerRow: 256, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    const commandBuffer = encoder.finish();
    stage = 'submit';
    rawDevice.queue.submit([commandBuffer]);
    stage = 'completion';
    const completion = rawDevice.queue.onSubmittedWorkDone();
    const validation = rawDevice.popErrorScope();
    scopeOpen = false;
    const [, validationError] = await Promise.all([completion, validation]);
    if (validationError !== null) {
      throw new Error(`WebGPU validation: ${validationError.message}`);
    }
    stage = 'readback';
    await readback.mapAsync(0x0001);
    const values = Array.from(new Float32Array(readback.getMappedRange(0, 4)));
    readback.unmap();
    return ok({
      profile: 'r32float-mip-sampled-storage' as const,
      verdict: 'admitted' as const,
      evidence: 'real' as const,
      deviceGeneration: 0,
      stages: R32FLOAT_STAGES.map((entry) => ({
        stage: entry,
        verdict: 'admitted' as const,
        evidence: 'real' as const,
      })),
      sampleType: 'unfilterable-float' as const,
      usages: ['texture-binding', 'storage-binding', 'copy-src'] as const,
      readback: { byteLength: 4, values },
      probeExecutions: 1,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return err(
      new RhiError({
        code: 'rhi-texture-format-capability-unavailable',
        expected: `r32float profile stage ${stage} to complete on the live WebGPU device`,
        hint: 'retain fallback-only rendering and inspect the device validation error',
        detail: { stage, deviceGeneration: 0, reason: message },
      }),
    );
  } finally {
    texture?.destroy();
    readback?.destroy();
    if (scopeOpen) await rawDevice.popErrorScope().catch(() => undefined);
  }
}

const NON_REQUESTABLE_TEST_LIMITS = new Set(['minSubgroupSize', 'maxSubgroupSize']);

function projectTestLimits(
  rawLimits: GPUSupportedLimits | Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  if (rawLimits !== null && rawLimits !== undefined) {
    for (const key in rawLimits as Record<string, unknown>) {
      if (NON_REQUESTABLE_TEST_LIMITS.has(key)) continue;
      const value = (rawLimits as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function wrapGpuDeviceForTests(gpuDevice: GPUDevice, adapterInfo?: Record<string, unknown>) {
  const caps = deriveTestRhiCaps(gpuDevice);
  const queue = {
    submit: (buffers: readonly GPUCommandBuffer[]) =>
      tryCall('queue-submit-failed', () => {
        gpuDevice.queue.submit(buffers);
      }),
    writeBuffer: (
      buffer: AnyGpuBuffer,
      bufferOffset: number,
      data: BufferSource | SharedArrayBuffer,
      dataOffset?: number,
      size?: number,
    ) => {
      const rawBuf = unwrapBuffer(buffer);
      const range = bufferWriteRange(
        data as ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
        dataOffset,
        size,
      );
      if (!range.ok) return err(toRhiError('queue-write-failed', range.error));
      if (
        !Number.isSafeInteger(bufferOffset) ||
        bufferOffset < 0 ||
        bufferOffset % 4 !== 0 ||
        bufferOffset + range.value.byteLength > rawBuf.size
      ) {
        return err(
          toRhiError(
            'queue-write-failed',
            `queue.writeBuffer destination range [${bufferOffset}, ${bufferOffset + range.value.byteLength}) exceeds buffer size ${rawBuf.size}`,
          ),
        );
      }
      return tryCall('queue-write-failed', () => {
        gpuDevice.queue.writeBuffer(rawBuf, bufferOffset, data as BufferSource, dataOffset, size);
      });
    },
    writeTexture: (
      destination: GPUTexelCopyTextureInfo,
      data: BufferSource | SharedArrayBuffer,
      dataLayout: GPUTexelCopyBufferLayout,
      size: GPUExtent3DStrict,
    ) =>
      tryCall('queue-write-failed', () => {
        gpuDevice.queue.writeTexture(destination, data as BufferSource, dataLayout, size);
      }),
    copyExternalImageToTexture: (
      source: GPUCopyExternalImageSourceInfo,
      destination: GPUCopyExternalImageDestInfo,
      copySize: GPUExtent3DStrict,
    ) =>
      tryCall('queue-copy-external-failed', () => {
        gpuDevice.queue.copyExternalImageToTexture(source, destination, copySize);
      }),
    onSubmittedWorkDone: () => gpuDevice.queue.onSubmittedWorkDone(),
  };

  return {
    _nativeGpuDevice: gpuDevice,
    caps,
    features: new Set(gpuDevice.features),
    limits: projectTestLimits(gpuDevice.limits),
    adapterInfo: adapterInfo ?? {
      vendor: '',
      architecture: '',
      device: '',
      description: '',
      isFallbackAdapter: false,
    },
    lost: gpuDevice.lost,
    queue,
    nativeDevice: () => ok(gpuDevice),
    createBuffer: (desc: GPUBufferDescriptor) =>
      tryCall('create-buffer-failed', () => wrapGpuBuffer(gpuDevice.createBuffer(desc))),
    destroyBuffer: (buffer: AnyGpuBuffer) =>
      tryCall('destroy-buffer-failed', () => {
        unwrapBuffer(buffer).destroy();
      }),
    createTexture: (
      desc: GPUTextureDescriptor & {
        readonly textureBindingViewDimension?: GPUTextureViewDimension;
      },
    ) => tryCall('create-texture-failed', () => gpuDevice.createTexture(desc)),
    destroyTexture: (texture: GPUTexture) =>
      tryCall('destroy-texture-failed', () => {
        texture.destroy();
      }),
    importTexture: async (texture: GPUTexture) => ok(texture),
    importExternalTexture: (desc: GPUExternalTextureDescriptor) =>
      tryCall('import-external-texture-failed', () => gpuDevice.importExternalTexture(desc)),
    createTextureView: (texture: GPUTexture, desc?: GPUTextureViewDescriptor) =>
      tryCall('create-view-failed', () => texture.createView(desc)),
    createSampler: (desc?: GPUSamplerDescriptor) =>
      tryCall('create-sampler-failed', () => gpuDevice.createSampler(desc)),
    destroySampler: (_sampler: GPUSampler) => ok(undefined),
    createBindGroupLayout: (desc: GPUBindGroupLayoutDescriptor) =>
      tryCall('create-bgl-failed', () => gpuDevice.createBindGroupLayout(desc)),
    destroyBindGroupLayout: (_bgl: GPUBindGroupLayout) => ok(undefined),
    createPipelineLayout: (desc: GPUPipelineLayoutDescriptor) =>
      tryCall('create-pl-failed', () => gpuDevice.createPipelineLayout(desc)),
    destroyPipelineLayout: (_pl: GPUPipelineLayout) => ok(undefined),
    createBindGroup: (desc: TestBindGroupDescriptor) =>
      tryCall('create-bg-failed', () =>
        gpuDevice.createBindGroup({
          ...(desc.label === undefined ? {} : { label: desc.label }),
          layout: desc.layout,
          entries: desc.entries.map((entry) => ({
            binding: entry.binding,
            resource: unwrapBindResource(entry.resource),
          })),
        }),
      ),
    destroyBindGroup: (_bg: GPUBindGroup) => ok(undefined),
    createShaderModule: (desc: GPUShaderModuleDescriptor) =>
      tryCall('create-shader-failed', () => gpuDevice.createShaderModule(desc)),
    createRenderPipeline: (desc: GPURenderPipelineDescriptor) =>
      tryCall('create-pipeline-failed', () => gpuDevice.createRenderPipeline(desc)),
    createRenderPipelineAsync: async (desc: GPURenderPipelineDescriptor) => {
      try {
        return ok(await gpuDevice.createRenderPipelineAsync(desc));
      } catch (cause) {
        return err(toRhiError('create-pipeline-failed', cause));
      }
    },
    destroyRenderPipeline: (_p: GPURenderPipeline) => ok(undefined),
    createComputePipeline: (desc: GPUComputePipelineDescriptor) =>
      tryCall('create-pipeline-failed', () => gpuDevice.createComputePipeline(desc)),
    createComputePipelineAsync: async (desc: GPUComputePipelineDescriptor) => {
      try {
        return ok(await gpuDevice.createComputePipelineAsync(desc));
      } catch (cause) {
        return err(toRhiError('create-pipeline-failed', cause));
      }
    },
    destroyComputePipeline: (_p: GPUComputePipeline) => ok(undefined),
    createQuerySet: (desc: GPUQuerySetDescriptor) =>
      tryCall('create-queryset-failed', () => gpuDevice.createQuerySet(desc)),
    destroyQuerySet: (qs: GPUQuerySet) =>
      tryCall('destroy-queryset-failed', () => {
        qs.destroy();
      }),
    createCommandEncoder: (desc?: GPUCommandEncoderDescriptor) =>
      tryCall('create-encoder-failed', () =>
        wrapCommandEncoder(gpuDevice.createCommandEncoder(desc)),
      ),
    createRenderBundleEncoder: (desc: GPURenderBundleEncoderDescriptor) =>
      tryCall('create-bundle-encoder-failed', () =>
        wrapRenderBundleEncoder(gpuDevice.createRenderBundleEncoder(desc)),
      ),
    configureCanvas: (
      target: HTMLCanvasElement | OffscreenCanvas,
      initial: TestCanvasConfiguration,
    ) =>
      tryCall('configure-canvas-failed', () => {
        const ctx = target.getContext('webgpu') as GPUCanvasContext | null;
        if (ctx === null) throw new Error('webgpu context unavailable');
        const apply = (cfg: TestCanvasConfiguration) =>
          tryCall('configure-canvas-failed', () => {
            ctx.configure({
              device: gpuDevice,
              format: cfg.format,
              ...(cfg.alphaMode === undefined ? {} : { alphaMode: cfg.alphaMode }),
              ...(cfg.usage === undefined ? {} : { usage: cfg.usage }),
              ...(cfg.viewFormats === undefined ? {} : { viewFormats: [...cfg.viewFormats] }),
              ...(cfg.colorSpace === undefined ? {} : { colorSpace: cfg.colorSpace }),
            });
          });
        const res = apply(initial);
        if (!res.ok) throw res.error;
        return {
          reconfigure: apply,
          getCurrentTexture: () => tryCall('current-texture-failed', () => ctx.getCurrentTexture()),
          unconfigure: () => {
            ctx.unconfigure();
          },
        };
      }),
    probeTextureFormatCapability: () => runRealR32FloatProbe(gpuDevice),
    pushErrorScope: (filter: GPUErrorFilter) => gpuDevice.pushErrorScope(filter),
    popErrorScope: () => gpuDevice.popErrorScope(),
    addEventListener: gpuDevice.addEventListener?.bind(gpuDevice),
    removeEventListener: gpuDevice.removeEventListener?.bind(gpuDevice),
    destroy: () => gpuDevice.destroy(),
  };
}

export type TestWrappedGpuDevice = ReturnType<typeof wrapGpuDeviceForTests>;

export async function requestAdapterFrom(
  gpu: GpuLike | undefined,
  options?: GPURequestAdapterOptions,
  onDevice?: (gpuDevice: GPUDevice) => Promise<void>,
) {
  if (gpu === undefined) {
    return err(toRhiError('rhi-not-available', 'navigator.gpu is unavailable'));
  }
  let rawAdapter: GPUAdapter | null;
  try {
    rawAdapter = await gpu.requestAdapter(options);
  } catch (cause) {
    return err(toRhiError('adapter-unavailable', cause));
  }
  if (rawAdapter === null) {
    return err(toRhiError('adapter-unavailable', 'requestAdapter returned null'));
  }
  const info = (rawAdapter as { readonly info?: GPUAdapterInfo }).info;
  const adapterInfo = {
    vendor: info?.vendor ?? '',
    architecture: info?.architecture ?? '',
    device: info?.device ?? '',
    description: info?.description ?? '',
    isFallbackAdapter: Boolean(
      (info as { readonly isFallbackAdapter?: boolean } | undefined)?.isFallbackAdapter ??
        (rawAdapter as { readonly isFallbackAdapter?: boolean }).isFallbackAdapter,
    ),
  };
  const projectedLimits = projectTestLimits(rawAdapter.limits);
  return ok({
    features: new Set(rawAdapter.features),
    limits: projectedLimits,
    info: adapterInfo,
    async requestDevice(descriptor?: GPUDeviceDescriptor) {
      try {
        const wanted = new Set<string>(descriptor?.requiredFeatures ?? []);
        for (const opt of [
          'timestamp-query',
          'depth32float-stencil8',
          'depth-clip-control',
          'rg11b10ufloat-renderable',
          'float32-filterable',
          'bgra8unorm-storage',
          'shader-f16',
          'texture-compression-bc',
          'texture-compression-etc2',
          'texture-compression-astc',
        ]) {
          if (rawAdapter.features.has(opt as GPUFeatureName)) wanted.add(opt);
        }
        const normalized = normalizeDeviceDescriptor(projectedLimits, {
          ...descriptor,
          ...(wanted.size > 0 ? { requiredFeatures: [...wanted] as GPUFeatureName[] } : {}),
        });
        const rawDevice = await rawAdapter.requestDevice(normalized);
        await onDevice?.(rawDevice);
        return ok(wrapGpuDeviceForTests(rawDevice, adapterInfo));
      } catch (cause) {
        return err(toRhiError('device-creation-failed', cause));
      }
    },
  });
}

export function requestAdapter(options?: GPURequestAdapterOptions) {
  const gpu = (globalThis.navigator as { readonly gpu?: GpuLike } | undefined)?.gpu;
  return requestAdapterFrom(gpu, options);
}

export const rhi = {
  requestAdapter,
  createShaderModuleImmediate,
};

export function _internal_getRawDevice(
  device: TestWrappedGpuDevice | GPUDevice,
): GPUDevice | undefined {
  if (typeof device === 'object' && device !== null && '_nativeGpuDevice' in device) {
    return device._nativeGpuDevice;
  }
  return device as GPUDevice;
}

export function disposeDevice(device: TestWrappedGpuDevice | GPUDevice): void {
  _internal_getRawDevice(device)?.destroy();
}

export function createShaderModuleImmediate(
  device: TestWrappedGpuDevice | GPUDevice,
  descriptor: GPUShaderModuleDescriptor,
): Result<GPUShaderModule, RhiError> {
  const raw = _internal_getRawDevice(device);
  if (raw === undefined) return err(toRhiError('rhi-not-available', 'missing GPUDevice'));
  return tryCall('shader-compilation-failed', () => raw.createShaderModule(descriptor));
}

export async function createShaderModule(
  device: TestWrappedGpuDevice | GPUDevice,
  descriptor: GPUShaderModuleDescriptor,
): Promise<Result<GPUShaderModule, RhiError>> {
  const raw = _internal_getRawDevice(device);
  if (raw === undefined) return err(toRhiError('rhi-not-available', 'missing GPUDevice'));
  try {
    const mod = raw.createShaderModule(descriptor);
    if (typeof mod.getCompilationInfo === 'function') {
      const info = await mod.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      if (errors.length > 0) {
        return err(
          toRhiError(
            'shader-compilation-failed',
            errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('; '),
          ),
        );
      }
    }
    return ok(mod);
  } catch (cause) {
    return err(toRhiError('shader-compilation-failed', cause));
  }
}

export function unwrapDeviceForSurface<T>(device: T): Result<T, RhiError> {
  return ok(device);
}

export interface TestRecorderAttachment extends RecorderAttachment {
  readonly backend: {
    readonly rhi: typeof rhi;
    readonly createShaderModule: typeof createShaderModule;
    readonly createShaderModuleImmediate: typeof createShaderModuleImmediate;
    readonly unwrapDeviceForSurface: typeof unwrapDeviceForSurface;
  };
}

export function attachRecorder(
  _backend?: unknown,
  options: RecorderOptions = {},
): Result<TestRecorderAttachment, RhiDebugError> {
  let delegate: RecorderAttachment | undefined;
  let pendingCapture:
    | {
        readonly frames: number;
        readonly options: CaptureFrameOptions | undefined;
        readonly promise: Promise<Result<EncodedTape, RhiDebugError>>;
        resolve?: (res: Result<EncodedTape, RhiDebugError>) => void;
      }
    | undefined;

  const connectDevice = async (rawDevice: GPUDevice, surface?: GPUCanvasContext) => {
    const prev = delegate;
    delegate = undefined;
    if (prev !== undefined) {
      prev.deviceLost();
      await prev.dispose();
    }
    const attached = await attachGpuDeviceRecorder(rawDevice, {
      ...options,
      ...(surface === undefined ? {} : { surface }),
    });
    if (!attached.ok) throw attached.error;
    delegate = attached.value;
    if (pendingCapture !== undefined && pendingCapture.resolve !== undefined) {
      const req = pendingCapture;
      pendingCapture = undefined;
      const run =
        req.frames > 1 && delegate.captureFrames !== undefined
          ? delegate.captureFrames(req.frames, req.options)
          : delegate.captureFrame(req.options);
      void run.then(req.resolve);
    }
  };

  const backendRhi: typeof rhi = {
    requestAdapter: (adapterOpts?: GPURequestAdapterOptions) => {
      const gpu = (globalThis.navigator as { readonly gpu?: GpuLike } | undefined)?.gpu;
      return requestAdapterFrom(gpu, adapterOpts, (rawDevice) => connectDevice(rawDevice));
    },
    createShaderModuleImmediate,
  };

  Object.defineProperty(backendRhi, KERNEL_DEVICE_OBSERVER_FACTORY, {
    configurable: true,
    enumerable: false,
    value: (getSurface?: () => unknown) => ({
      async deviceCreated(rawDevice: GPUDevice): Promise<void> {
        await connectDevice(rawDevice, getSurface?.() as GPUCanvasContext | undefined);
      },
    }),
  });

  const queueOrRunCapture = (
    frames: number,
    captureOptions?: CaptureFrameOptions,
  ): Promise<Result<EncodedTape, RhiDebugError>> => {
    if (delegate !== undefined) {
      return frames > 1 && delegate.captureFrames !== undefined
        ? delegate.captureFrames(frames, captureOptions)
        : delegate.captureFrame(captureOptions);
    }
    let resolveFn!: (res: Result<EncodedTape, RhiDebugError>) => void;
    const promise = new Promise<Result<EncodedTape, RhiDebugError>>((resolve) => {
      resolveFn = resolve;
    });
    pendingCapture = { frames, options: captureOptions, promise, resolve: resolveFn };
    return promise;
  };

  const attachment: TestRecorderAttachment = {
    backend: {
      rhi: backendRhi,
      createShaderModule,
      createShaderModuleImmediate,
      unwrapDeviceForSurface,
    },
    get captureGeneration() {
      return delegate?.captureGeneration ?? 0;
    },
    isRecordingCapture: (gen) => delegate?.isRecordingCapture(gen) ?? false,
    readPipelineReference: (dev, pipeline, gen) =>
      delegate?.readPipelineReference(
        (_internal_getRawDevice(dev as GPUDevice) ?? dev) as GPUDevice,
        pipeline,
        gen,
      ),
    captureFrame: (captureOptions) => queueOrRunCapture(1, captureOptions),
    captureFrames: (frames, captureOptions) => queueOrRunCapture(frames, captureOptions),
    frameBoundary: async () =>
      delegate === undefined
        ? err(
            createRhiDebugError('capture-unavailable', {
              stage: 'capture',
              cause: 'no WebGPU device attached to test recorder yet',
            }),
          )
        : delegate.frameBoundary(),
    deviceLost: () => delegate?.deviceLost(),
    dispose: async () => {
      const cur = delegate;
      delegate = undefined;
      pendingCapture = undefined;
      return cur === undefined ? ok(undefined) : cur.dispose();
    },
  };
  return ok(attachment);
}

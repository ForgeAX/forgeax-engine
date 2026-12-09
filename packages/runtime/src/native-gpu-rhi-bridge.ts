// Lightweight bridge adapting a WebGPU `GPUDevice` owned by `WasmWgpuRenderKernel`
// to the `@forgeax/engine-rhi` `RhiDevice` surface required by engine-internal
// compositors (`createUiCompositor`) and GPU Viewport Hit Proxy (`createViewportHitProxy`).
//
// Preserves native WebGPU handles directly wherever possible so RHI Debug's
// `attachGpuDeviceRecorder` observes every created resource, pipeline, pass, and
// queue submission natively on the recorded `GPUDevice`.

import type {
  BindGroup,
  BindGroupDescriptor,
  BindGroupEntry,
  BindGroupLayout,
  BindGroupLayoutDescriptor,
  Buffer,
  BufferDescriptor,
  CommandBuffer,
  PipelineLayout,
  PipelineLayoutDescriptor,
  RenderPassDescriptor,
  RenderPipeline,
  RenderPipelineDescriptor,
  Result,
  RhiCaps,
  RhiCommandEncoder,
  RhiDevice,
  RhiRenderPassEncoder,
  Sampler,
  SamplerDescriptor,
  Texture,
  TextureDescriptor,
  TextureView,
  TextureViewDescriptor,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-types';

const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_DST = 0x0008;

const rawBuffers = new WeakMap<object, GPUBuffer>();

function unwrapBuffer(buffer: Buffer): GPUBuffer {
  return rawBuffers.get(buffer as unknown as object) ?? (buffer as unknown as GPUBuffer);
}

function wrapBuffer(raw: GPUBuffer): Buffer {
  const proxy = {
    async mapAsync(mode: number, offset?: number, size?: number) {
      try {
        await raw.mapAsync(mode, offset, size);
        return ok({
          getMappedRange(rangeOffset?: number, rangeSize?: number) {
            try {
              return ok(raw.getMappedRange(rangeOffset, rangeSize));
            } catch (cause) {
              return err(
                RhiError.runtimeFailure('GPUBuffer.getMappedRange to succeed', String(cause)),
              );
            }
          },
          unmap() {
            raw.unmap();
          },
        });
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUBuffer.mapAsync to succeed', String(cause)));
      }
    },
    destroy() {
      raw.destroy();
    },
  };
  rawBuffers.set(proxy, raw);
  return proxy as unknown as Buffer;
}

function toNativeBindGroupEntry(entry: BindGroupEntry): GPUBindGroupEntry {
  const resource = entry.resource as
    | {
        readonly kind: 'buffer';
        readonly value: {
          readonly buffer: Buffer;
          readonly offset?: number | undefined;
          readonly size?: number | undefined;
        };
      }
    | { readonly kind: 'textureView'; readonly value: TextureView }
    | { readonly kind: 'sampler'; readonly value: Sampler };
  if (resource.kind === 'buffer') {
    return {
      binding: entry.binding,
      resource: {
        buffer: unwrapBuffer(resource.value.buffer),
        ...(resource.value.offset === undefined ? {} : { offset: resource.value.offset }),
        ...(resource.value.size === undefined ? {} : { size: resource.value.size }),
      },
    };
  }
  if (resource.kind === 'textureView') {
    return { binding: entry.binding, resource: resource.value as unknown as GPUTextureView };
  }
  return { binding: entry.binding, resource: resource.value as unknown as GPUSampler };
}

function wrapRenderPass(pass: GPURenderPassEncoder): RhiRenderPassEncoder {
  return {
    setPipeline(pipeline: RenderPipeline) {
      pass.setPipeline(pipeline as unknown as GPURenderPipeline);
    },
    setBindGroup(index: number, bindGroup: BindGroup, dynamicOffsets?: readonly number[]) {
      if (dynamicOffsets !== undefined && dynamicOffsets.length > 0) {
        pass.setBindGroup(index, bindGroup as unknown as GPUBindGroup, dynamicOffsets);
      } else {
        pass.setBindGroup(index, bindGroup as unknown as GPUBindGroup);
      }
    },
    setVertexBuffer(slot: number, buffer: Buffer, offset?: number, size?: number) {
      pass.setVertexBuffer(slot, unwrapBuffer(buffer), offset, size);
    },
    setIndexBuffer(buffer: Buffer, indexFormat: GPUIndexFormat, offset?: number, size?: number) {
      pass.setIndexBuffer(unwrapBuffer(buffer), indexFormat, offset, size);
    },
    setViewport(
      x: number,
      y: number,
      width: number,
      height: number,
      minDepth: number,
      maxDepth: number,
    ) {
      pass.setViewport(x, y, width, height, minDepth, maxDepth);
    },
    setScissorRect(x: number, y: number, width: number, height: number) {
      pass.setScissorRect(x, y, width, height);
    },
    setBlendConstant(color: GPUColor) {
      pass.setBlendConstant(color);
    },
    setStencilReference(reference: number) {
      pass.setStencilReference(reference);
    },
    draw(
      vertexCount: number,
      instanceCount?: number,
      firstVertex?: number,
      firstInstance?: number,
    ) {
      pass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
    },
    drawIndexed(
      indexCount: number,
      instanceCount?: number,
      firstIndex?: number,
      baseVertex?: number,
      firstInstance?: number,
    ) {
      pass.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
    },
    end() {
      pass.end();
    },
  } as unknown as RhiRenderPassEncoder;
}

export function wrapNativeCommandEncoder(encoder: GPUCommandEncoder): RhiCommandEncoder {
  return {
    beginRenderPass(descriptor: RenderPassDescriptor) {
      const nativePass = encoder.beginRenderPass(descriptor as unknown as GPURenderPassDescriptor);
      return wrapRenderPass(nativePass);
    },
    copyBufferToBuffer(
      source: Buffer,
      sourceOffset: number,
      destination: Buffer,
      destinationOffset: number,
      size: number,
    ) {
      encoder.copyBufferToBuffer(
        unwrapBuffer(source),
        sourceOffset,
        unwrapBuffer(destination),
        destinationOffset,
        size,
      );
    },
    copyTextureToBuffer(
      source: { readonly texture: Texture; readonly mipLevel?: number; readonly origin?: unknown },
      destination: {
        readonly buffer: Buffer;
        readonly offset?: number;
        readonly bytesPerRow?: number;
        readonly rowsPerImage?: number;
      },
      copySize: GPUExtent3DStrict,
    ) {
      encoder.copyTextureToBuffer(
        source as unknown as GPUTexelCopyTextureInfo,
        {
          ...destination,
          buffer: unwrapBuffer(destination.buffer),
        } as GPUTexelCopyBufferInfo,
        copySize,
      );
    },
    finish(descriptor?: GPUCommandBufferDescriptor): Result<CommandBuffer, RhiError> {
      try {
        return ok(encoder.finish(descriptor) as unknown as CommandBuffer);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUCommandEncoder.finish to succeed', String(cause)));
      }
    },
  } as unknown as RhiCommandEncoder;
}

/**
 * Wraps a native WebGPU `GPUDevice` as an `RhiDevice` for internal runtime helpers
 * (sparse-strips GPU UI compositor and GPU Viewport Hit Proxy).
 */
export function wrapNativeGpuDeviceAsRhiDevice(gpuDevice: GPUDevice): RhiDevice {
  const caps: RhiCaps = {
    backendKind: 'webgpu',
    compute: true,
    storageBuffer: true,
    indirectDrawing: true,
    multiDrawIndirect: false,
    timestampQuery: gpuDevice.features.has('timestamp-query'),
    timestampPeriodNanoseconds: null,
    float32Filterable: gpuDevice.features.has('float32-filterable'),
    textureCompressionBc: gpuDevice.features.has('texture-compression-bc'),
    textureCompressionEtc2: gpuDevice.features.has('texture-compression-etc2'),
    textureCompressionAstc: gpuDevice.features.has('texture-compression-astc'),
    rayQuery: false,
  } as unknown as RhiCaps;

  return {
    caps,
    limits: gpuDevice.limits,
    features: gpuDevice.features,
    createBuffer(descriptor: BufferDescriptor): Result<Buffer, RhiError> {
      try {
        const raw = gpuDevice.createBuffer(descriptor as unknown as GPUBufferDescriptor);
        return ok(wrapBuffer(raw));
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUDevice.createBuffer to succeed', String(cause)));
      }
    },
    destroyBuffer(buffer: Buffer): Result<void, RhiError> {
      try {
        unwrapBuffer(buffer).destroy();
        return ok(undefined);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUBuffer.destroy to succeed', String(cause)));
      }
    },
    createTexture(descriptor: TextureDescriptor): Result<Texture, RhiError> {
      try {
        const raw = gpuDevice.createTexture(descriptor as unknown as GPUTextureDescriptor);
        return ok(raw as unknown as Texture);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUDevice.createTexture to succeed', String(cause)));
      }
    },
    destroyTexture(texture: Texture): Result<void, RhiError> {
      try {
        (texture as unknown as GPUTexture).destroy();
        return ok(undefined);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUTexture.destroy to succeed', String(cause)));
      }
    },
    createTextureView(
      texture: Texture,
      descriptor?: TextureViewDescriptor,
    ): Result<TextureView, RhiError> {
      try {
        const view = (texture as unknown as GPUTexture).createView(
          descriptor as GPUTextureViewDescriptor | undefined,
        );
        return ok(view as unknown as TextureView);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUTexture.createView to succeed', String(cause)));
      }
    },
    createSampler(descriptor?: SamplerDescriptor): Result<Sampler, RhiError> {
      try {
        const sampler = gpuDevice.createSampler(descriptor as GPUSamplerDescriptor | undefined);
        return ok(sampler as unknown as Sampler);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUDevice.createSampler to succeed', String(cause)));
      }
    },
    destroySampler(): Result<void, RhiError> {
      return ok(undefined);
    },
    createBindGroupLayout(
      descriptor: BindGroupLayoutDescriptor,
    ): Result<BindGroupLayout, RhiError> {
      try {
        const bgl = gpuDevice.createBindGroupLayout(
          descriptor as unknown as GPUBindGroupLayoutDescriptor,
        );
        return ok(bgl as unknown as BindGroupLayout);
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createBindGroupLayout to succeed', String(cause)),
        );
      }
    },
    createPipelineLayout(descriptor: PipelineLayoutDescriptor): Result<PipelineLayout, RhiError> {
      try {
        const layout = gpuDevice.createPipelineLayout(
          descriptor as unknown as GPUPipelineLayoutDescriptor,
        );
        return ok(layout as unknown as PipelineLayout);
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createPipelineLayout to succeed', String(cause)),
        );
      }
    },
    createBindGroup(descriptor: BindGroupDescriptor): Result<BindGroup, RhiError> {
      try {
        const bg = gpuDevice.createBindGroup({
          ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
          layout: descriptor.layout as unknown as GPUBindGroupLayout,
          entries: Array.from(descriptor.entries, toNativeBindGroupEntry),
        });
        return ok(bg as unknown as BindGroup);
      } catch (cause) {
        return err(RhiError.runtimeFailure('GPUDevice.createBindGroup to succeed', String(cause)));
      }
    },
    createRenderPipeline(descriptor: RenderPipelineDescriptor): Result<RenderPipeline, RhiError> {
      try {
        const pipeline = gpuDevice.createRenderPipeline(
          descriptor as unknown as GPURenderPipelineDescriptor,
        );
        return ok(pipeline as unknown as RenderPipeline);
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createRenderPipeline to succeed', String(cause)),
        );
      }
    },
    async createRenderPipelineAsync(
      descriptor: RenderPipelineDescriptor,
    ): Promise<Result<RenderPipeline, RhiError>> {
      try {
        const pipeline = await gpuDevice.createRenderPipelineAsync(
          descriptor as unknown as GPURenderPipelineDescriptor,
        );
        return ok(pipeline as unknown as RenderPipeline);
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createRenderPipelineAsync to succeed', String(cause)),
        );
      }
    },
    createCommandEncoder(
      descriptor?: GPUCommandEncoderDescriptor,
    ): Result<RhiCommandEncoder, RhiError> {
      try {
        return ok(wrapNativeCommandEncoder(gpuDevice.createCommandEncoder(descriptor)));
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createCommandEncoder to succeed', String(cause)),
        );
      }
    },
    queue: {
      writeBuffer(
        buffer: Buffer,
        bufferOffset: number,
        data: BufferSource,
        dataOffset?: number,
        size?: number,
      ): Result<void, RhiError> {
        try {
          gpuDevice.queue.writeBuffer(
            unwrapBuffer(buffer),
            bufferOffset,
            data as GPUAllowSharedBufferSource,
            dataOffset,
            size,
          );
          return ok(undefined);
        } catch (cause) {
          return err(RhiError.runtimeFailure('GPUQueue.writeBuffer to succeed', String(cause)));
        }
      },
      writeTexture(
        destination: GPUTexelCopyTextureInfo,
        data: BufferSource,
        dataLayout: GPUTexelCopyBufferLayout,
        size: GPUExtent3DStrict,
      ): Result<void, RhiError> {
        try {
          gpuDevice.queue.writeTexture(
            destination,
            data as GPUAllowSharedBufferSource,
            dataLayout,
            size,
          );
          return ok(undefined);
        } catch (cause) {
          return err(RhiError.runtimeFailure('GPUQueue.writeTexture to succeed', String(cause)));
        }
      },
      submit(commandBuffers: readonly CommandBuffer[]): Result<void, RhiError> {
        try {
          gpuDevice.queue.submit(commandBuffers as unknown as GPUCommandBuffer[]);
          return ok(undefined);
        } catch (cause) {
          return err(RhiError.runtimeFailure('GPUQueue.submit to succeed', String(cause)));
        }
      },
      onSubmittedWorkDone(): Promise<void> {
        return gpuDevice.queue.onSubmittedWorkDone();
      },
    },
  } as unknown as RhiDevice;
}

export interface NativeSurfaceReadbackCapture {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly bytesPerRow: number;
  readPixels(): Promise<Uint8Array>;
  dispose(): void;
}

/**
 * Encodes a 2D texture-to-buffer copy into an existing `GPUCommandEncoder` so a
 * caller can read back the exact post-composited presentation surface pixels.
 */
export function encodeNativeTextureReadback(
  gpuDevice: GPUDevice,
  encoder: GPUCommandEncoder,
  texture: GPUTexture,
  width: number,
  height: number,
  format: GPUTextureFormat,
): NativeSurfaceReadbackCapture {
  const bytesPerPixel = 4;
  const bytesPerRow = Math.ceil((width * bytesPerPixel) / 256) * 256;
  const byteLength = bytesPerRow * height;
  const staging = gpuDevice.createBuffer({
    label: 'forgeax::ui-surface-readback',
    size: byteLength,
    usage: GPU_BUF_MAP_READ | GPU_BUF_COPY_DST,
  });
  encoder.copyTextureToBuffer(
    { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    { buffer: staging, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
  let destroyed = false;
  let cached: Promise<Uint8Array> | undefined;
  return {
    width,
    height,
    format,
    bytesPerRow,
    readPixels() {
      if (cached !== undefined) return cached;
      cached = (async () => {
        try {
          await staging.mapAsync(GPU_BUF_MAP_READ);
          const mapped = staging.getMappedRange(0, byteLength);
          const copy = new Uint8Array(byteLength);
          copy.set(new Uint8Array(mapped));
          staging.unmap();
          return copy;
        } finally {
          if (!destroyed) {
            destroyed = true;
            staging.destroy();
          }
        }
      })();
      return cached;
    },
    dispose() {
      if (!destroyed) {
        destroyed = true;
        staging.destroy();
      }
    },
  };
}

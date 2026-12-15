/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import type { RhiDebugError } from '../../errors';
import {
  type BlasDescriptor,
  type GPUBlas,
  type GPUBlasBuildEntry,
  type GPUTlas,
  type GPUTlasBuildEntry,
  RAY_QUERY_FEATURE,
  type RecordableGPUCommandEncoder,
  type RecordableGPUDevice,
  type TlasDescriptor,
} from '../../ray-query';

export interface StubGpuDeviceOptions {
  readonly features?: readonly string[];
  readonly limits?: Readonly<Record<string, number>>;
  readonly rayQuery?: boolean;
  readonly timestampPeriod?: number;
  readonly adapterInfo?: Partial<GPUAdapterInfo>;
}

export interface StubGpuBuffer extends GPUBuffer {
  /** @internal */
  readonly _backing: ArrayBuffer;
  /** @internal */
  readonly _destroyed: boolean;
}

const DEFAULT_STUB_FEATURES = [
  'depth-clip-control',
  'depth32float-stencil8',
  'texture-compression-bc',
  'texture-compression-etc2',
  'texture-compression-astc',
  'timestamp-query',
  'indirect-first-instance',
  'shader-f16',
  'rg11b10ufloat-renderable',
  'bgra8unorm-storage',
  'float32-filterable',
] as const;

const DEFAULT_STUB_LIMITS: Readonly<Record<string, number>> = {
  maxTextureDimension1D: 8192,
  maxTextureDimension2D: 8192,
  maxTextureDimension3D: 2048,
  maxTextureArrayLayers: 256,
  maxBindGroups: 4,
  maxBindGroupsPlusVertexBuffers: 24,
  maxBindingsPerBindGroup: 1000,
  maxDynamicUniformBuffersPerPipelineLayout: 8,
  maxDynamicStorageBuffersPerPipelineLayout: 4,
  maxSampledTexturesPerShaderStage: 16,
  maxSamplersPerShaderStage: 16,
  maxStorageBuffersPerShaderStage: 8,
  maxStorageTexturesPerShaderStage: 4,
  maxUniformBuffersPerShaderStage: 12,
  maxUniformBufferBindingSize: 65536,
  maxStorageBufferBindingSize: 134217728,
  minUniformBufferOffsetAlignment: 256,
  minStorageBufferOffsetAlignment: 256,
  maxVertexBuffers: 8,
  maxBufferSize: 268435456,
  maxVertexAttributes: 16,
  maxVertexBufferArrayStride: 2048,
  maxInterStageShaderVariables: 16,
  maxColorAttachments: 8,
  maxColorAttachmentBytesPerSample: 32,
  maxComputeWorkgroupStorageSize: 16384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256,
  maxComputeWorkgroupSizeZ: 64,
  maxComputeWorkgroupsPerDimension: 65535,
};

function resolveExtent3D(size: GPUExtent3DStrict): {
  width: number;
  height: number;
  depthOrArrayLayers: number;
} {
  if (Array.isArray(size)) {
    const seq = size as readonly number[];
    return {
      width: seq[0] ?? 1,
      height: seq[1] ?? 1,
      depthOrArrayLayers: seq[2] ?? 1,
    };
  }
  const dict = size as GPUExtent3DDictStrict;
  return {
    width: dict.width,
    height: dict.height ?? 1,
    depthOrArrayLayers: dict.depthOrArrayLayers ?? 1,
  };
}

function createStubBuffer(descriptor: GPUBufferDescriptor): StubGpuBuffer {
  const backing = new ArrayBuffer(Math.max(0, descriptor.size));
  let mapState: GPUBufferMapState = descriptor.mappedAtCreation ? 'mapped' : 'unmapped';
  let destroyed = false;
  let label = descriptor.label ?? '';
  return {
    __brand: 'GPUBuffer',
    get label() {
      return label;
    },
    set label(next: string) {
      label = next;
    },
    size: descriptor.size,
    usage: descriptor.usage,
    get mapState() {
      return mapState;
    },
    get _backing() {
      return backing;
    },
    get _destroyed() {
      return destroyed;
    },
    async mapAsync(_mode: GPUMapModeFlags, _offset?: number, _size?: number): Promise<undefined> {
      if (destroyed) throw new Error('GPUBuffer is destroyed');
      mapState = 'mapped';
      return undefined;
    },
    getMappedRange(offset = 0, size = descriptor.size - offset): ArrayBuffer {
      if (destroyed) throw new Error('GPUBuffer is destroyed');
      if (offset === 0 && size === backing.byteLength) return backing;
      // Return a live sub-buffer copy or backing slice; for mappedAtCreation writes, tests writing
      // at offset 0 with full size mutate `backing` directly.
      return backing.slice(offset, offset + size);
    },
    unmap(): undefined {
      mapState = 'unmapped';
      return undefined;
    },
    destroy(): undefined {
      destroyed = true;
      mapState = 'unmapped';
      return undefined;
    },
  } as StubGpuBuffer;
}

export function createStubTexture(descriptor: GPUTextureDescriptor): GPUTexture {
  const extent = resolveExtent3D(descriptor.size);
  let label = descriptor.label ?? '';
  const texture: GPUTexture = {
    __brand: 'GPUTexture',
    get label() {
      return label;
    },
    set label(next: string) {
      label = next;
    },
    width: extent.width,
    height: extent.height,
    depthOrArrayLayers: extent.depthOrArrayLayers,
    mipLevelCount: descriptor.mipLevelCount ?? 1,
    sampleCount: descriptor.sampleCount ?? 1,
    dimension: descriptor.dimension ?? '2d',
    format: descriptor.format,
    usage: descriptor.usage,
    createView(viewDesc?: GPUTextureViewDescriptor): GPUTextureView {
      return {
        __brand: 'GPUTextureView',
        label: viewDesc?.label ?? '',
      } as GPUTextureView;
    },
    destroy(): undefined {
      return undefined;
    },
  };
  return texture;
}

function createNoopRenderPassEncoder(label = ''): GPURenderPassEncoder {
  return {
    __brand: 'GPURenderPassEncoder',
    label,
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    drawIndirect() {},
    drawIndexedIndirect() {},
    setViewport() {},
    setScissorRect() {},
    setBlendConstant() {},
    setStencilReference() {},
    beginOcclusionQuery() {},
    endOcclusionQuery() {},
    executeBundles() {},
    pushDebugGroup() {},
    popDebugGroup() {},
    insertDebugMarker() {},
    end() {},
  } as unknown as GPURenderPassEncoder;
}

function createNoopComputePassEncoder(label = ''): GPUComputePassEncoder {
  return {
    __brand: 'GPUComputePassEncoder',
    label,
    setPipeline() {},
    setBindGroup() {},
    dispatchWorkgroups() {},
    dispatchWorkgroupsIndirect() {},
    pushDebugGroup() {},
    popDebugGroup() {},
    insertDebugMarker() {},
    end() {},
  } as unknown as GPUComputePassEncoder;
}

function createNoopRenderBundleEncoder(label = ''): GPURenderBundleEncoder {
  return {
    __brand: 'GPURenderBundleEncoder',
    label,
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    drawIndirect() {},
    drawIndexedIndirect() {},
    pushDebugGroup() {},
    popDebugGroup() {},
    insertDebugMarker() {},
    finish(desc?: GPURenderBundleDescriptor): GPURenderBundle {
      return {
        __brand: 'GPURenderBundle',
        label: desc?.label ?? '',
      } as GPURenderBundle;
    },
  } as unknown as GPURenderBundleEncoder;
}

export function createStubGpuDevice(options?: StubGpuDeviceOptions): RecordableGPUDevice {
  const featureSet = new Set<string>(options?.features ?? DEFAULT_STUB_FEATURES);
  if (options?.rayQuery) featureSet.add(RAY_QUERY_FEATURE);
  const limitsRecord = {
    ...DEFAULT_STUB_LIMITS,
    ...(options?.rayQuery
      ? {
          maxBlasGeometryCount: 256,
          maxBlasPrimitiveCount: 1048576,
          maxTlasInstanceCount: 65536,
          maxAccelerationStructuresPerShaderStage: 4,
        }
      : {}),
    ...(options?.limits ?? {}),
  };
  let deviceLabel = '';

  const queue: GPUQueue = {
    __brand: 'GPUQueue',
    label: '',
    submit(_commandBuffers: Iterable<GPUCommandBuffer>): undefined {
      return undefined;
    },
    async onSubmittedWorkDone(): Promise<undefined> {
      return undefined;
    },
    writeBuffer(
      buffer: GPUBuffer,
      bufferOffset: GPUSize64,
      data: BufferSource | SharedArrayBuffer,
      dataOffset = 0,
      size?: GPUSize64,
    ): undefined {
      const backing = (buffer as Partial<StubGpuBuffer>)._backing;
      if (backing !== undefined) {
        const view = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        const elemSize =
          ArrayBuffer.isView(data) && 'BYTES_PER_ELEMENT' in data
            ? (data as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT
            : 1;
        const startByte = dataOffset * elemSize;
        const byteCount = size === undefined ? view.byteLength - startByte : size * elemSize;
        new Uint8Array(backing).set(view.subarray(startByte, startByte + byteCount), bufferOffset);
      }
      return undefined;
    },
    writeTexture(): undefined {
      return undefined;
    },
    copyExternalImageToTexture(): undefined {
      return undefined;
    },
  } as GPUQueue;

  const createPipeline = <T extends 'GPURenderPipeline' | 'GPUComputePipeline'>(
    brand: T,
    label = '',
  ) =>
    ({
      __brand: brand,
      label,
      getBindGroupLayout(_index: number): GPUBindGroupLayout {
        return { __brand: 'GPUBindGroupLayout', label: '' } as GPUBindGroupLayout;
      },
    }) as unknown as T extends 'GPURenderPipeline' ? GPURenderPipeline : GPUComputePipeline;

  const device: RecordableGPUDevice = {
    __brand: 'GPUDevice',
    get label() {
      return deviceLabel;
    },
    set label(next: string) {
      deviceLabel = next;
    },
    features: featureSet as unknown as GPUSupportedFeatures,
    limits: limitsRecord as unknown as GPUSupportedLimits,
    adapterInfo: {
      vendor: options?.adapterInfo?.vendor ?? 'stub',
      architecture: options?.adapterInfo?.architecture ?? 'stub',
      device: options?.adapterInfo?.device ?? 'stub-gpu',
      description: options?.adapterInfo?.description ?? 'In-memory WebGPU stub',
      subgroupMinSize: options?.adapterInfo?.subgroupMinSize ?? 4,
      subgroupMaxSize: options?.adapterInfo?.subgroupMaxSize ?? 128,
      isFallbackAdapter: options?.adapterInfo?.isFallbackAdapter ?? false,
      __brand: 'GPUAdapterInfo',
    } as GPUAdapterInfo,
    queue,
    lost: new Promise<GPUDeviceLostInfo>(() => {}),
    onuncapturederror: null,
    ...(options?.timestampPeriod === undefined ? {} : { timestampPeriod: options.timestampPeriod }),
    destroy(): undefined {
      return undefined;
    },
    createBuffer(desc: GPUBufferDescriptor): GPUBuffer {
      return createStubBuffer(desc);
    },
    createTexture(desc: GPUTextureDescriptor): GPUTexture {
      return createStubTexture(desc);
    },
    createSampler(desc?: GPUSamplerDescriptor): GPUSampler {
      return { __brand: 'GPUSampler', label: desc?.label ?? '' } as GPUSampler;
    },
    importExternalTexture(desc: GPUExternalTextureDescriptor): GPUExternalTexture {
      void desc;
      return { __brand: 'GPUExternalTexture', label: desc.label ?? '' } as GPUExternalTexture;
    },
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
      return { __brand: 'GPUBindGroupLayout', label: desc.label ?? '' } as GPUBindGroupLayout;
    },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
      return { __brand: 'GPUPipelineLayout', label: desc.label ?? '' } as GPUPipelineLayout;
    },
    createBindGroup(desc: GPUBindGroupDescriptor): GPUBindGroup {
      return { __brand: 'GPUBindGroup', label: desc.label ?? '' } as GPUBindGroup;
    },
    createShaderModule(desc: GPUShaderModuleDescriptor): GPUShaderModule {
      return {
        __brand: 'GPUShaderModule',
        label: desc.label ?? '',
        async getCompilationInfo(): Promise<GPUCompilationInfo> {
          return { __brand: 'GPUCompilationInfo', messages: [] };
        },
      } as GPUShaderModule;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor): GPUComputePipeline {
      return createPipeline('GPUComputePipeline', desc.label ?? '');
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor): GPURenderPipeline {
      return createPipeline('GPURenderPipeline', desc.label ?? '');
    },
    async createComputePipelineAsync(
      desc: GPUComputePipelineDescriptor,
    ): Promise<GPUComputePipeline> {
      return createPipeline('GPUComputePipeline', desc.label ?? '');
    },
    async createRenderPipelineAsync(desc: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
      return createPipeline('GPURenderPipeline', desc.label ?? '');
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor): RecordableGPUCommandEncoder {
      const encoder: RecordableGPUCommandEncoder = {
        __brand: 'GPUCommandEncoder',
        label: desc?.label ?? '',
        beginRenderPass(passDesc: GPURenderPassDescriptor): GPURenderPassEncoder {
          return createNoopRenderPassEncoder(passDesc.label ?? '');
        },
        beginComputePass(passDesc?: GPUComputePassDescriptor): GPUComputePassEncoder {
          return createNoopComputePassEncoder(passDesc?.label ?? '');
        },
        copyBufferToBuffer(
          source: GPUBuffer,
          arg1: GPUBuffer | GPUSize64,
          arg2?: GPUBuffer | GPUSize64,
          arg3?: GPUSize64,
          arg4?: GPUSize64,
        ): undefined {
          const isFiveArg = typeof arg1 === 'number';
          const sourceOffset = isFiveArg ? arg1 : 0;
          const destination = (isFiveArg ? arg2 : arg1) as GPUBuffer;
          const destinationOffset = isFiveArg ? (arg3 ?? 0) : 0;
          const size = isFiveArg ? arg4 : (arg2 as number | undefined);
          const srcBacking = (source as Partial<StubGpuBuffer>)._backing;
          const dstBacking = (destination as Partial<StubGpuBuffer>)._backing;
          if (srcBacking !== undefined && dstBacking !== undefined) {
            const copyBytes =
              size ??
              Math.min(
                srcBacking.byteLength - sourceOffset,
                dstBacking.byteLength - destinationOffset,
              );
            new Uint8Array(dstBacking).set(
              new Uint8Array(srcBacking, sourceOffset, copyBytes),
              destinationOffset,
            );
          }
          return undefined;
        },
        copyBufferToTexture(): undefined {
          return undefined;
        },
        copyTextureToBuffer(): undefined {
          return undefined;
        },
        copyTextureToTexture(): undefined {
          return undefined;
        },
        clearBuffer(buffer: GPUBuffer, offset = 0, size?: GPUSize64): undefined {
          const backing = (buffer as Partial<StubGpuBuffer>)._backing;
          if (backing !== undefined) {
            const clearBytes = size ?? backing.byteLength - offset;
            new Uint8Array(backing, offset, clearBytes).fill(0);
          }
          return undefined;
        },
        resolveQuerySet(): undefined {
          return undefined;
        },
        pushDebugGroup(): undefined {
          return undefined;
        },
        popDebugGroup(): undefined {
          return undefined;
        },
        insertDebugMarker(): undefined {
          return undefined;
        },
        finish(finishDesc?: GPUCommandBufferDescriptor): GPUCommandBuffer {
          return {
            __brand: 'GPUCommandBuffer',
            label: finishDesc?.label ?? '',
          } as GPUCommandBuffer;
        },
        ...(featureSet.has(RAY_QUERY_FEATURE)
          ? {
              buildAccelerationStructures(
                _blas: readonly GPUBlasBuildEntry[],
                _tlas: readonly GPUTlasBuildEntry[],
              ): void {},
            }
          : {}),
      } as unknown as RecordableGPUCommandEncoder;
      return encoder;
    },
    createRenderBundleEncoder(desc: GPURenderBundleEncoderDescriptor): GPURenderBundleEncoder {
      return createNoopRenderBundleEncoder(desc.label ?? '');
    },
    createQuerySet(desc: GPUQuerySetDescriptor): GPUQuerySet {
      return {
        __brand: 'GPUQuerySet',
        label: desc.label ?? '',
        type: desc.type,
        count: desc.count,
        destroy(): undefined {
          return undefined;
        },
      } as GPUQuerySet;
    },
    pushErrorScope(): undefined {
      return undefined;
    },
    async popErrorScope(): Promise<GPUError | null> {
      return null;
    },
    addEventListener(): void {},
    removeEventListener(): void {},
    dispatchEvent(): boolean {
      return true;
    },
    ...(featureSet.has(RAY_QUERY_FEATURE)
      ? {
          createBlas(desc: BlasDescriptor): GPUBlas {
            return {
              label: desc.label ?? '',
              destroy(): void {},
            };
          },
          createTlas(desc: TlasDescriptor): GPUTlas {
            return {
              label: desc.label ?? '',
              destroy(): void {},
            };
          },
        }
      : {}),
  } as unknown as RecordableGPUDevice;

  return device;
}

export interface StubGpuCanvasContext extends GPUCanvasContext {
  nextTexture(): GPUTexture;
  readonly currentConfiguration: GPUCanvasConfiguration | null;
}

export function createStubGpuCanvasContext(width = 64, height = 64): StubGpuCanvasContext {
  let config: GPUCanvasConfiguration | null = null;
  let current: GPUTexture | undefined;
  return {
    __brand: 'GPUCanvasContext',
    canvas: { width, height } as unknown as HTMLCanvasElement,
    get currentConfiguration() {
      return config;
    },
    configure(configuration: GPUCanvasConfiguration): undefined {
      config = configuration;
      current = undefined;
      return undefined;
    },
    unconfigure(): undefined {
      config = null;
      current = undefined;
      return undefined;
    },
    getConfiguration(): GPUCanvasConfigurationOut | null {
      return config as unknown as GPUCanvasConfigurationOut | null;
    },
    nextTexture(): GPUTexture {
      current = createStubTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        format: config?.format ?? 'bgra8unorm',
        usage: config?.usage ?? 0x10,
      });
      return current;
    },
    getCurrentTexture(): GPUTexture {
      if (current === undefined) {
        current = createStubTexture({
          size: { width, height, depthOrArrayLayers: 1 },
          format: config?.format ?? 'bgra8unorm',
          usage: config?.usage ?? 0x10,
        });
      }
      return current;
    },
  } as StubGpuCanvasContext;
}

export async function compileStubShaderModule(
  device: GPUDevice,
  descriptor: { readonly code: string; readonly label?: string | undefined },
): Promise<Result<GPUShaderModule, RhiDebugError>> {
  return ok(
    device.createShaderModule({
      code: descriptor.code,
      ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
    }),
  );
}

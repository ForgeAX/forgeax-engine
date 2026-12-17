import type { ReplayBackend } from '@forgeax/engine-rhi-debug';

type GPUDevice = ReplayBackend['device'];

export function createStubReplayDevice(features: readonly string[] = []): GPUDevice {
  const featureSet = new Set<string>(features);
  const noopPass = {
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    drawIndirect() {},
    drawIndexedIndirect() {},
    dispatchWorkgroups() {},
    dispatchWorkgroupsIndirect() {},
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
  };
  return {
    __brand: 'GPUDevice',
    label: 'devkit-stub-device',
    features: featureSet as unknown as GPUSupportedFeatures,
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxBufferSize: 268435456,
    } as unknown as GPUSupportedLimits,
    queue: {
      submit() {},
      async onSubmittedWorkDone() {
        return undefined;
      },
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
    } as unknown as GPUQueue,
    createBuffer(desc: GPUBufferDescriptor): GPUBuffer {
      const backing = new ArrayBuffer(Math.max(0, desc.size));
      return {
        __brand: 'GPUBuffer',
        label: desc.label ?? '',
        size: desc.size,
        usage: desc.usage,
        mapState: desc.mappedAtCreation ? 'mapped' : 'unmapped',
        async mapAsync() {
          return undefined;
        },
        getMappedRange(offset = 0, size = desc.size - offset) {
          return offset === 0 && size === backing.byteLength
            ? backing
            : backing.slice(offset, offset + size);
        },
        unmap() {
          return undefined;
        },
        destroy() {
          return undefined;
        },
      } as GPUBuffer;
    },
    createTexture(desc: GPUTextureDescriptor): GPUTexture {
      return {
        __brand: 'GPUTexture',
        label: desc.label ?? '',
        createView: () => ({ __brand: 'GPUTextureView', label: '' }) as GPUTextureView,
        destroy() {
          return undefined;
        },
      } as unknown as GPUTexture;
    },
    createSampler: () => ({ __brand: 'GPUSampler', label: '' }) as GPUSampler,
    createBindGroupLayout: () =>
      ({ __brand: 'GPUBindGroupLayout', label: '' }) as GPUBindGroupLayout,
    createPipelineLayout: () => ({ __brand: 'GPUPipelineLayout', label: '' }) as GPUPipelineLayout,
    createBindGroup: () => ({ __brand: 'GPUBindGroup', label: '' }) as GPUBindGroup,
    createShaderModule: () =>
      ({
        __brand: 'GPUShaderModule',
        label: '',
        async getCompilationInfo() {
          return { __brand: 'GPUCompilationInfo', messages: [] };
        },
      }) as GPUShaderModule,
    createComputePipeline: () =>
      ({
        __brand: 'GPUComputePipeline',
        label: '',
        getBindGroupLayout: () =>
          ({ __brand: 'GPUBindGroupLayout', label: '' }) as GPUBindGroupLayout,
      }) as unknown as GPUComputePipeline,
    createRenderPipeline: () =>
      ({
        __brand: 'GPURenderPipeline',
        label: '',
        getBindGroupLayout: () =>
          ({ __brand: 'GPUBindGroupLayout', label: '' }) as GPUBindGroupLayout,
      }) as unknown as GPURenderPipeline,
    createQuerySet: (desc: GPUQuerySetDescriptor) =>
      ({
        __brand: 'GPUQuerySet',
        label: desc.label ?? '',
        type: desc.type,
        count: desc.count,
        destroy() {
          return undefined;
        },
      }) as GPUQuerySet,
    createCommandEncoder: () =>
      ({
        __brand: 'GPUCommandEncoder',
        label: '',
        beginRenderPass: () => noopPass,
        beginComputePass: () => noopPass,
        copyBufferToBuffer() {},
        copyBufferToTexture() {},
        copyTextureToBuffer() {},
        copyTextureToTexture() {},
        clearBuffer() {},
        resolveQuerySet() {},
        pushDebugGroup() {},
        popDebugGroup() {},
        insertDebugMarker() {},
        finish: () => ({ __brand: 'GPUCommandBuffer', label: '' }) as GPUCommandBuffer,
      }) as unknown as GPUCommandEncoder,
    destroy() {
      return undefined;
    },
  } as unknown as GPUDevice;
}

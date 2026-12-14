import { ok, type Result } from '../../packages/types/src/index';
import type { RhiCaps, RhiError } from '../../packages/types/src/internal/rhi';

export const STRUCTURAL_LIMITS = {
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
} as const;

export function createStructuralRhiCaps(overrides?: Partial<RhiCaps>): RhiCaps {
  return {
    backendKind: 'null',
    compute: true,
    timestampQuery: false,
    timestampPeriodNanoseconds: null,
    indirectDrawing: true,
    textureCompressionBc: false,
    textureCompressionEtc2: false,
    textureCompressionAstc: false,
    multiDrawIndirect: false,
    pushConstants: false,
    textureBindingArray: false,
    samplerAliasing: true,
    firstInstanceIndirect: true,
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
    rg11b10ufloatRenderable: true,
    float32Filterable: true,
    textureImport: true,
    externalTexture: true,
    maxColorAttachments: 8,
    rayQuery: { supported: false, reason: 'backend-has-no-ray-query' },
    ...overrides,
  };
}

function createStubPipeline(label?: string) {
  return {
    label: label ?? '',
    getBindGroupLayout: (_index: number) => ({ label: `${label ?? 'pipeline'}:bgl` }),
  };
}

function createStubBuffer(desc: {
  readonly size: number;
  readonly usage: number;
  readonly label?: string;
  readonly mappedAtCreation?: boolean;
}) {
  const backing = new ArrayBuffer(Math.max(0, desc.size));
  return {
    size: desc.size,
    usage: desc.usage,
    label: desc.label ?? '',
    mapState: desc.mappedAtCreation ? 'mapped' : 'unmapped',
    mapAsync: async () => ok(undefined),
    getMappedRange: (offset = 0, size?: number) =>
      size === undefined ? backing.slice(offset) : backing.slice(offset, offset + size),
    unmap() {},
    destroy() {},
  };
}

function createStubTexture(desc: {
  readonly label?: string;
  readonly format?: string;
  readonly usage?: number;
  readonly size?: unknown;
  readonly mipLevelCount?: number;
  readonly sampleCount?: number;
  readonly dimension?: string;
}) {
  return {
    ...desc,
    label: desc.label ?? '',
    createView: (viewDesc?: { readonly label?: string }) => ({
      label: viewDesc?.label ?? desc.label ?? '',
    }),
    destroy() {},
  };
}

function createStubRenderPass() {
  return {
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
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
    draw() {},
    drawIndexed() {},
    drawIndirect() {},
    drawIndexedIndirect() {},
    end() {},
  };
}

function createStubComputePass() {
  return {
    setPipeline() {},
    setBindGroup() {},
    pushDebugGroup() {},
    popDebugGroup() {},
    insertDebugMarker() {},
    dispatchWorkgroups() {},
    dispatchWorkgroupsIndirect() {},
    end() {},
  };
}

export function createStructuralStubDevice(capsOverrides?: Partial<RhiCaps>) {
  const caps = createStructuralRhiCaps(capsOverrides);
  const queue = {
    writeBuffer: (
      _buffer: object,
      _bufferOffset: number,
      _data: BufferSource | SharedArrayBuffer,
      _dataOffset?: number,
      _size?: number,
    ): Result<void, RhiError> => ok(undefined),
    writeTexture: (
      _dest: unknown,
      _data: BufferSource | SharedArrayBuffer,
      _layout: unknown,
      _size: unknown,
    ): Result<void, RhiError> => ok(undefined),
    copyExternalImageToTexture: (): Result<void, RhiError> => ok(undefined),
    submit: (_buffers: readonly object[]): Result<void, RhiError> => ok(undefined),
    onSubmittedWorkDone: async () => undefined,
  };
  return {
    caps,
    features: new Set<string>(),
    limits: STRUCTURAL_LIMITS,
    lost: new Promise<never>(() => {}),
    queue,
    probeTextureFormatCapability: async () =>
      ok({
        profile: 'r32float-mip-sampled-storage' as const,
        verdict: 'structural-only' as const,
        evidence: 'structural' as const,
        deviceGeneration: 0,
        stages: [],
        sampleType: 'unfilterable-float' as const,
        usages: ['texture-binding', 'storage-binding', 'copy-src'] as const,
        probeExecutions: 1,
      }),
    createBuffer: (desc: {
      readonly size: number;
      readonly usage: number;
      readonly label?: string;
      readonly mappedAtCreation?: boolean;
    }) => ok(createStubBuffer(desc)),
    destroyBuffer: (_buffer: object): Result<void, RhiError> => ok(undefined),
    createTexture: (desc: {
      readonly label?: string;
      readonly format?: string;
      readonly usage?: number;
      readonly size?: unknown;
    }) => ok(createStubTexture(desc)),
    destroyTexture: (_texture: object): Result<void, RhiError> => ok(undefined),
    createTextureView: (texture: { readonly label?: string }, desc?: { readonly label?: string }) =>
      ok({ label: desc?.label ?? texture.label ?? '' }),
    createSampler: (desc?: { readonly label?: string }) => ok({ label: desc?.label ?? '' }),
    destroySampler: (_sampler: object): Result<void, RhiError> => ok(undefined),
    importExternalTexture: (desc?: { readonly label?: string }) => ok({ label: desc?.label ?? '' }),
    createBindGroupLayout: (desc: { readonly label?: string }) => ok({ label: desc.label ?? '' }),
    destroyBindGroupLayout: (_bgl: object): Result<void, RhiError> => ok(undefined),
    createPipelineLayout: (desc?: { readonly label?: string }) => ok({ label: desc?.label ?? '' }),
    destroyPipelineLayout: (_pl: object): Result<void, RhiError> => ok(undefined),
    createBindGroup: (desc: { readonly label?: string }) => ok({ label: desc.label ?? '' }),
    destroyBindGroup: (_bg: object): Result<void, RhiError> => ok(undefined),
    createShaderModule: (desc: { readonly code: string; readonly label?: string }) =>
      ok({ label: desc.label ?? '' }),
    createRenderPipeline: (desc: { readonly label?: string }) => ok(createStubPipeline(desc.label)),
    createRenderPipelineAsync: async (desc: { readonly label?: string }) =>
      ok(createStubPipeline(desc.label)),
    destroyRenderPipeline: (_p: object): Result<void, RhiError> => ok(undefined),
    createComputePipeline: (desc: { readonly label?: string }) =>
      ok(createStubPipeline(desc.label)),
    createComputePipelineAsync: async (desc: { readonly label?: string }) =>
      ok(createStubPipeline(desc.label)),
    destroyComputePipeline: (_p: object): Result<void, RhiError> => ok(undefined),
    createQuerySet: (desc: {
      readonly count: number;
      readonly type: string;
      readonly label?: string;
    }) => ok({ count: desc.count, type: desc.type, label: desc.label ?? '', destroy() {} }),
    destroyQuerySet: (_qs: object): Result<void, RhiError> => ok(undefined),
    createCommandEncoder: (_desc?: { readonly label?: string }) =>
      ok({
        copyBufferToBuffer() {},
        copyBufferToTexture() {},
        copyTextureToBuffer() {},
        copyTextureToTexture() {},
        clearBuffer() {},
        resolveQuerySet() {},
        pushDebugGroup() {},
        popDebugGroup() {},
        insertDebugMarker() {},
        beginComputePass: () => createStubComputePass(),
        beginRenderPass: () => createStubRenderPass(),
        finish: () => ok({}),
      }),
    createRenderBundleEncoder: (_desc?: { readonly label?: string }) =>
      ok({
        ...createStubRenderPass(),
        finish: () => ok({}),
      }),
  };
}

export class RhiNullAdapter {
  readonly features = new Set<string>();
  readonly limits = STRUCTURAL_LIMITS;
  async requestDevice() {
    return ok(createStructuralStubDevice());
  }
}

export const rhi = {
  async requestAdapter() {
    return ok(new RhiNullAdapter());
  },
};

export async function createShaderModule(
  _device: unknown,
  desc: { readonly code: string; readonly label?: string },
) {
  return ok({ label: desc.label ?? '' });
}

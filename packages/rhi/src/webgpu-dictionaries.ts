import type { BindGroupEntry, Buffer, RhiAdapter, RhiAdapterInfo } from './index';

/** Structural adapter metadata source accepted by `projectAdapterInfo`. */
export interface RawAdapterInfoSource {
  readonly info?:
    | {
        readonly vendor?: unknown;
        readonly architecture?: unknown;
        readonly device?: unknown;
        readonly description?: unknown;
        readonly isFallbackAdapter?: unknown;
      }
    | null
    | undefined;
  readonly isFallbackAdapter?: unknown;
}

function adapterInfoString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Snapshot WebGPU-shaped adapter identity without retaining live native adapter objects. */
export function projectAdapterInfo(
  rawAdapter: RawAdapterInfoSource | null | undefined,
): RhiAdapterInfo | undefined {
  if (rawAdapter === null || rawAdapter === undefined) return undefined;
  const rawInfo = rawAdapter.info;
  const hasInfo = rawInfo !== null && rawInfo !== undefined && typeof rawInfo === 'object';
  const hasFallbackFlag = typeof rawAdapter.isFallbackAdapter === 'boolean';
  if (!hasInfo && !hasFallbackFlag) return undefined;
  const infoRecord = hasInfo ? rawInfo : undefined;
  const isFallbackAdapter =
    typeof infoRecord?.isFallbackAdapter === 'boolean'
      ? infoRecord.isFallbackAdapter
      : rawAdapter.isFallbackAdapter === true;
  return Object.freeze({
    vendor: adapterInfoString(infoRecord?.vendor),
    architecture: adapterInfoString(infoRecord?.architecture),
    device: adapterInfoString(infoRecord?.device),
    description: adapterInfoString(infoRecord?.description),
    isFallbackAdapter,
  });
}

/** Snapshot WebGPU-shaped adapter facts without retaining mutable native collections. */
export function projectAdapterCapabilities(
  rawFeatures: ReadonlySet<GPUFeatureName> | null | undefined,
  rawLimits: Readonly<Record<string, unknown>> | null | undefined,
): Pick<RhiAdapter, 'features' | 'limits'> {
  const features = new Set(rawFeatures ?? []);
  const limits: Record<string, number> = {};
  for (const key in rawLimits ?? {}) {
    const value = rawLimits?.[key];
    if (typeof value === 'number') limits[key] = value;
  }
  return { features, limits };
}

// The native field projection and public descriptor types admit the same members.
const descriptorFields = {
  buffer: ['label', 'size', 'usage', 'mappedAtCreation'],
  texture: [
    'label',
    'size',
    'mipLevelCount',
    'sampleCount',
    'dimension',
    'format',
    'usage',
    'viewFormats',
    'textureBindingViewDimension',
  ],
  sampler: [
    'label',
    'addressModeU',
    'addressModeV',
    'addressModeW',
    'magFilter',
    'minFilter',
    'mipmapFilter',
    'lodMinClamp',
    'lodMaxClamp',
    'compare',
    'maxAnisotropy',
  ],
  bindGroupLayout: ['label', 'entries'],
  pipelineLayout: ['label', 'bindGroupLayouts'],
  commandEncoder: ['label'],
  textureView: [
    'label',
    'format',
    'dimension',
    'usage',
    'aspect',
    'baseMipLevel',
    'mipLevelCount',
    'baseArrayLayer',
    'arrayLayerCount',
  ],
  computePipeline: ['label', 'layout', 'compute'],
  querySet: ['label', 'type', 'count'],
  canvas: ['device', 'format', 'usage', 'viewFormats', 'colorSpace', 'toneMapping', 'alphaMode'],
} as const;
export type DescriptorField<K extends keyof typeof descriptorFields> =
  (typeof descriptorFields)[K][number];

/** Copy admitted WebGPU dictionary members, including inherited and explicitly undefined members. */
export function projectWebGpuDescriptor(
  kind: keyof typeof descriptorFields,
  source: object,
  includeUndefined = true,
): Record<string, unknown> {
  const input = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of descriptorFields[kind]) {
    if (key in input) {
      const value = input[key];
      if (includeUndefined || value !== undefined) out[key] = value;
    }
  }
  return out;
}

/** Buffer wrappers are backend-owned. Other ordinary bindings carry the native handle directly.
 * Acceleration structure admission requires the device that built it. */
export function nativeBindGroupEntry(
  { binding, resource }: BindGroupEntry,
  nativeBuffer: (buffer: Buffer) => unknown,
): GPUBindGroupEntry | undefined {
  switch (resource.kind) {
    case 'buffer': {
      const { buffer, offset, size } = resource.value;
      const value: GPUBufferBinding = { buffer: nativeBuffer(buffer) as GPUBuffer };
      if (offset !== undefined) value.offset = offset;
      if (size !== undefined) value.size = size;
      return { binding, resource: value };
    }
    case 'sampler':
    case 'textureView':
    case 'externalTexture':
      return { binding, resource: resource.value as unknown as GPUBindingResource };
    case 'accelerationStructure':
      return undefined;
    default:
      resource satisfies never;
      return undefined;
  }
}

/** Numeric WebGPU IDL constants for hosts without native globals. Each realm owns its copies. */
export function createWebGpuFlags() {
  return {
    GPUBufferUsage: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    },
    GPUTextureUsage: {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    },
    GPUMapMode: { READ: 1, WRITE: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
  } as const;
}

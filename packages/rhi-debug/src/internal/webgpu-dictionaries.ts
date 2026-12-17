/// <reference types="@webgpu/types" />

/** Structural `GPU` subset accepted at replay and test provider boundaries. */
export interface GpuLike {
  // forgeax-async-whitelist: dom-native - spec `GPU.requestAdapter()` raw entry
  requestAdapter(options?: GPURequestAdapterOptions | undefined): Promise<GpuAdapterLike | null>;
}

/** Structural `GPUAdapter` subset accepted at replay and test provider boundaries. */
export interface GpuAdapterLike {
  readonly info?: GPUAdapterInfo | null | undefined;
  readonly isFallbackAdapter?: boolean | undefined;
  readonly features?: ReadonlySet<string> | GPUSupportedFeatures | undefined;
  readonly limits?: Readonly<Record<string, unknown>> | GPUSupportedLimits | undefined;
  // forgeax-async-whitelist: dom-native - spec `GPUAdapter.requestDevice()` raw entry
  requestDevice(descriptor?: GPUDeviceDescriptor | undefined): Promise<GPUDevice>;
}

/** Snapshot WebGPU-shaped adapter features and numeric limits into detached collections. */
export function projectAdapterCapabilities(
  rawFeatures: Iterable<string> | null | undefined,
  rawLimits: Readonly<Record<string, unknown>> | null | undefined,
): {
  readonly features: ReadonlySet<GPUFeatureName>;
  readonly limits: Readonly<Record<string, number>>;
} {
  const features = new Set<GPUFeatureName>((rawFeatures ?? []) as Iterable<GPUFeatureName>);
  const limits: Record<string, number> = {};
  if (rawLimits !== null && rawLimits !== undefined) {
    for (const key in rawLimits) {
      const value = rawLimits[key];
      if (typeof value === 'number') limits[key] = value;
    }
  }
  return { features, limits };
}

const DYNAMIC_DEVICE_LIMIT_KEYS = [
  'maxDynamicUniformBuffersPerPipelineLayout',
  'maxDynamicStorageBuffersPerPipelineLayout',
] as const;
const SYNTHETIC_DAWN_DYNAMIC_LIMIT_DEFAULT = 1_000_000;

/**
 * Clamp Dawn's synthetic 1,000,000 dynamic-buffer limit defaults to the
 * adapter's actual finite limits before calling `adapter.requestDevice(...)`.
 */
export function normalizeDeviceDescriptor(
  adapterLimits: Readonly<Record<string, number>> | undefined,
  descriptor?: GPUDeviceDescriptor | undefined,
): GPUDeviceDescriptor | undefined {
  if (adapterLimits === undefined) return descriptor;
  const requiredLimits = { ...(descriptor?.requiredLimits ?? {}) };
  let changed = false;
  for (const key of DYNAMIC_DEVICE_LIMIT_KEYS) {
    const value = adapterLimits[key];
    if (value === undefined || !Number.isFinite(value) || value < 1) continue;
    const requested = requiredLimits[key];
    if (
      requested !== undefined &&
      (requested <= value || requested !== SYNTHETIC_DAWN_DYNAMIC_LIMIT_DEFAULT)
    ) {
      continue;
    }
    requiredLimits[key] = value;
    changed = true;
  }
  return changed ? { ...(descriptor ?? {}), requiredLimits } : descriptor;
}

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
} as const;

/** Copy admitted WebGPU dictionary members, omitting `undefined` keys by default for WebIDL safety. */
export function projectWebGpuDescriptor<T extends object>(
  kind: keyof typeof descriptorFields,
  source: object | undefined,
  includeUndefined = false,
): T {
  if (source === undefined) return {} as T;
  const input = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of descriptorFields[kind]) {
    if (key in input) {
      const value = input[key];
      if (includeUndefined || value !== undefined) out[key] = value;
    }
  }
  return out as T;
}

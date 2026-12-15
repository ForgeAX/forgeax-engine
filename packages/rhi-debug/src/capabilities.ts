/// <reference types="@webgpu/types" />

export interface RecordedDeviceCapabilities {
  readonly rgba16floatRenderable: boolean;
  readonly rgba32floatRenderable: boolean;
  readonly rgba16floatStorage: boolean;
  readonly rgba32floatStorage: boolean;
  readonly rg11b10ufloatRenderable: boolean;
  readonly float32Filterable: boolean;
  readonly firstInstanceIndirect: boolean;
  readonly textureCompressionBc: boolean;
  readonly textureCompressionEtc2: boolean;
  readonly textureCompressionAstc: boolean;
  readonly storageBuffer: boolean;
  readonly timestampQuery: boolean;
}

/** Device-backed facts that the portable tape records; canvas facts have a separate owner. */
export function recordReplayCapabilities(
  caps?: Partial<RecordedDeviceCapabilities>,
): RecordedDeviceCapabilities {
  return {
    rgba16floatRenderable: caps?.rgba16floatRenderable ?? false,
    rgba32floatRenderable: caps?.rgba32floatRenderable ?? false,
    rgba16floatStorage: caps?.rgba16floatStorage ?? false,
    rgba32floatStorage: caps?.rgba32floatStorage ?? false,
    rg11b10ufloatRenderable: caps?.rg11b10ufloatRenderable ?? false,
    float32Filterable: caps?.float32Filterable ?? false,
    firstInstanceIndirect: caps?.firstInstanceIndirect ?? false,
    textureCompressionBc: caps?.textureCompressionBc ?? false,
    textureCompressionEtc2: caps?.textureCompressionEtc2 ?? false,
    textureCompressionAstc: caps?.textureCompressionAstc ?? false,
    storageBuffer: caps?.storageBuffer ?? false,
    timestampQuery: caps?.timestampQuery ?? false,
  };
}

export const RECORDED_CAPABILITY_KEYS: ReadonlySet<string> = new Set(
  Object.keys(recordReplayCapabilities()),
);

const TEXTURE_BINDING = 0x04;
const STORAGE_BINDING = 0x08;
const RENDER_ATTACHMENT = 0x10;

const FLOAT_PROBES = [
  ['rgba16floatRenderable', 'rgba16float', TEXTURE_BINDING | RENDER_ATTACHMENT],
  ['rgba32floatRenderable', 'rgba32float', TEXTURE_BINDING | RENDER_ATTACHMENT],
  ['rgba16floatStorage', 'rgba16float', TEXTURE_BINDING | STORAGE_BINDING],
  ['rgba32floatStorage', 'rgba32float', TEXTURE_BINDING | STORAGE_BINDING],
] as const;

function hasStorageBuffers(limits: Record<string, unknown> | undefined): boolean {
  const stage =
    typeof limits?.maxStorageBuffersPerShaderStage === 'number'
      ? limits.maxStorageBuffersPerShaderStage
      : 8;
  const vertex =
    typeof limits?.maxStorageBuffersInVertexStage === 'number'
      ? limits.maxStorageBuffersInVertexStage
      : stage;
  const fragment =
    typeof limits?.maxStorageBuffersInFragmentStage === 'number'
      ? limits.maxStorageBuffersInFragmentStage
      : stage;
  return stage > 0 && vertex > 0 && fragment > 0;
}

function syncTextureProbe(device: GPUDevice, format: GPUTextureFormat, usage: number): boolean {
  if (typeof device.createTexture !== 'function') return true;
  let texture: { destroy?: () => void } | undefined;
  try {
    texture = device.createTexture({
      label: `rhi-debug-caps-probe-${format}-${usage}`,
      format,
      usage,
      size: [1, 1, 1],
    }) as { destroy?: () => void } | undefined;
    return true;
  } catch {
    return false;
  } finally {
    try {
      texture?.destroy?.();
    } catch {
      // Ignore invalid probe handle cleanup failures.
    }
  }
}

export async function probeGpuTextureUsage(
  device: GPUDevice,
  format: GPUTextureFormat,
  usage: number,
): Promise<boolean> {
  if (typeof device.pushErrorScope !== 'function' || typeof device.popErrorScope !== 'function') {
    return syncTextureProbe(device, format, usage);
  }
  let texture: GPUTexture | undefined;
  let scopeOpen = false;
  let created = false;
  try {
    device.pushErrorScope('validation');
    scopeOpen = true;
    try {
      texture = device.createTexture({
        label: `rhi-debug-caps-probe-${format}-${usage}`,
        format,
        usage,
        size: [1, 1, 1],
      });
      created = true;
    } catch {
      created = false;
    }
    const validationError = await device.popErrorScope();
    scopeOpen = false;
    return created && validationError === null;
  } catch {
    return false;
  } finally {
    if (scopeOpen) {
      try {
        await device.popErrorScope();
      } catch {
        // Error scope unavailable during teardown.
      }
    }
    try {
      texture?.destroy?.();
    } catch {
      // Rejected probe handle may throw on destroy.
    }
  }
}

/** Synchronous feature/limit capability snapshot for a WebGPU device. */
export function deriveGpuDeviceCapabilitiesSync(device: GPUDevice): RecordedDeviceCapabilities {
  const features = device.features as ReadonlySet<string> | undefined;
  const has = (name: string): boolean => features?.has(name) === true;
  const limits = (device.limits ?? undefined) as unknown as Record<string, unknown> | undefined;
  return {
    rgba16floatRenderable: true,
    rgba32floatRenderable: true,
    rgba16floatStorage: true,
    rgba32floatStorage: true,
    rg11b10ufloatRenderable: has('rg11b10ufloat-renderable'),
    float32Filterable: has('float32-filterable'),
    firstInstanceIndirect: has('indirect-first-instance'),
    textureCompressionBc: has('texture-compression-bc'),
    textureCompressionEtc2: has('texture-compression-etc2'),
    textureCompressionAstc: has('texture-compression-astc'),
    storageBuffer: hasStorageBuffers(limits),
    timestampQuery: has('timestamp-query'),
  };
}

/** Full device capability derivation including validation-scoped float texture probes. */
export async function deriveGpuDeviceCapabilities(
  device: GPUDevice,
): Promise<RecordedDeviceCapabilities> {
  const base = deriveGpuDeviceCapabilitiesSync(device);
  const floatCaps: Partial<Record<(typeof FLOAT_PROBES)[number][0], boolean>> = {};
  for (const [key, format, usage] of FLOAT_PROBES) {
    floatCaps[key] = await probeGpuTextureUsage(device, format, usage);
  }
  return { ...base, ...floatCaps };
}

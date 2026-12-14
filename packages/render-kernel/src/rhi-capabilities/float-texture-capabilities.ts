/// <reference types="@webgpu/types" />

/** Float texture usages verified against the owning WebGPU device. */
export interface VerifiedFloatTextureCapabilities {
  readonly rgba16floatRenderable: boolean;
  readonly rgba32floatRenderable: boolean;
  readonly rgba16floatStorage: boolean;
  readonly rgba32floatStorage: boolean;
  readonly rgba16floatArrayRenderable?: boolean;
  readonly rgba32floatArrayRenderable?: boolean;
  readonly depth32floatSampled?: boolean;
  readonly rg16floatRenderable?: boolean;
}

const TEXTURE_BINDING = 0x04;
const STORAGE_BINDING = 0x08;
const RENDER_ATTACHMENT = 0x10;

const SINGLE_LAYER_RGBA_PROBES = [
  {
    field: 'rgba16floatRenderable',
    format: 'rgba16float',
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
  },
  {
    field: 'rgba32floatRenderable',
    format: 'rgba32float',
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
  },
  {
    field: 'rgba16floatStorage',
    format: 'rgba16float',
    usage: TEXTURE_BINDING | STORAGE_BINDING,
  },
  {
    field: 'rgba32floatStorage',
    format: 'rgba32float',
    usage: TEXTURE_BINDING | STORAGE_BINDING,
  },
] as const;

const FLOAT_TEXTURE_PROBES = [
  ...SINGLE_LAYER_RGBA_PROBES,
  {
    field: 'rgba16floatArrayRenderable',
    format: 'rgba16float',
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
    layers: 2,
  },
  {
    field: 'rgba32floatArrayRenderable',
    format: 'rgba32float',
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
    layers: 2,
  },
  {
    field: 'depth32floatSampled',
    format: 'depth32float',
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
  },
  { field: 'rg16floatRenderable', format: 'rg16float', usage: TEXTURE_BINDING | RENDER_ATTACHMENT },
] as const satisfies readonly {
  readonly field: keyof VerifiedFloatTextureCapabilities;
  readonly format: GPUTextureFormat;
  readonly usage: GPUTextureUsageFlags;
  readonly layers?: number;
}[];

export const UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES: VerifiedFloatTextureCapabilities =
  Object.freeze({
    rgba16floatRenderable: false,
    rgba32floatRenderable: false,
    rgba16floatStorage: false,
    rgba32floatStorage: false,
  });

interface SynchronousProbeDevice {
  createTexture?(desc: GPUTextureDescriptor): unknown;
  createBindGroupLayout?(desc: GPUBindGroupLayoutDescriptor): unknown;
  createSampler?(desc: GPUSamplerDescriptor): unknown;
}

function synchronousTextureUsage(
  device: SynchronousProbeDevice,
  format: GPUTextureFormat,
  usage: number,
  label: string,
): boolean {
  let texture: { destroy?(): void } | undefined;
  try {
    if (!device.createTexture) return false;
    texture = device.createTexture({
      label,
      format,
      usage,
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    }) as typeof texture;
    return true;
  } catch {
    return false;
  } finally {
    texture?.destroy?.();
  }
}

/** Synchronous GL bindings report failures at creation; only the four base usages are qualified. */
export function probeSynchronousFloatTextureCapabilities(
  device: SynchronousProbeDevice,
): VerifiedFloatTextureCapabilities {
  const caps = { ...UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES };
  for (const probe of SINGLE_LAYER_RGBA_PROBES) {
    caps[probe.field] = synchronousTextureUsage(
      device,
      probe.format,
      probe.usage,
      `forgeax-caps-probe-${probe.format}-${probe.usage === (RENDER_ATTACHMENT | TEXTURE_BINDING) ? 'renderable' : 'storage'}`,
    );
  }
  return caps;
}

/** Feature-gated probes used by both native WebGPU and wgpu's translated binding. */
export function probeOptionalFloatFormats(
  device: SynchronousProbeDevice,
  features: Pick<ReadonlySet<GPUFeatureName>, 'has'>,
) {
  const rg11b10ufloatRenderable =
    features.has('rg11b10ufloat-renderable') &&
    synchronousTextureUsage(
      device,
      'rg11b10ufloat',
      RENDER_ATTACHMENT,
      'forgeax-caps-probe-rg11b10ufloat-renderable',
    );
  let float32Filterable = false;
  if (features.has('float32-filterable') && device.createBindGroupLayout && device.createSampler) {
    try {
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: 2, sampler: { type: 'filtering' } },
          { binding: 1, visibility: 2, texture: { sampleType: 'float' } },
        ],
      });
      device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
      float32Filterable = true;
    } catch {
      // Translated bindings can reject an advertised filterable texture.
    }
  }
  return { rg11b10ufloatRenderable, float32Filterable };
}

/** Probe texture validation serially so each error scope owns exactly one descriptor. */
export async function probeFloatTextureCapabilities(
  device: Pick<GPUDevice, 'createTexture'> &
    Partial<Pick<GPUDevice, 'pushErrorScope' | 'popErrorScope'>>,
): Promise<VerifiedFloatTextureCapabilities> {
  if (device.pushErrorScope === undefined || device.popErrorScope === undefined)
    return UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES;

  const verified: {
    -readonly [K in keyof VerifiedFloatTextureCapabilities]: VerifiedFloatTextureCapabilities[K];
  } = {
    ...UNVERIFIED_FLOAT_TEXTURE_CAPABILITIES,
  };

  for (const probe of FLOAT_TEXTURE_PROBES) {
    verified[probe.field] = await probeTextureUsage(
      device,
      probe.format,
      probe.usage,
      'layers' in probe ? probe.layers : 1,
    );
  }

  return Object.freeze(verified);
}

async function probeTextureUsage(
  device: Pick<GPUDevice, 'createTexture'> &
    Partial<Pick<GPUDevice, 'pushErrorScope' | 'popErrorScope'>>,
  format: GPUTextureFormat,
  usage: GPUTextureUsageFlags,
  layers = 1,
): Promise<boolean> {
  const pushErrorScope = device.pushErrorScope;
  const popErrorScope = device.popErrorScope;
  if (pushErrorScope === undefined || popErrorScope === undefined) return false;

  let texture: GPUTexture | undefined;
  let scopeOpen = false;
  let created = false;
  try {
    pushErrorScope.call(device, 'validation');
    scopeOpen = true;
    try {
      texture = device.createTexture({
        label: `forgeax-caps-probe-${format}-${usage}`,
        format,
        usage,
        size: [1, 1, layers],
      });
      created = true;
    } catch {
      // Synchronous descriptor exceptions are also a negative capability result.
    }

    const pendingValidationError = popErrorScope.call(device);
    scopeOpen = false;
    const validationError = await pendingValidationError;
    return created && validationError === null;
  } catch {
    return false;
  } finally {
    if (scopeOpen) {
      try {
        await popErrorScope.call(device);
      } catch {
        // An unavailable or failed scope cannot provide positive evidence.
      }
    }
    try {
      texture?.destroy?.();
    } catch {
      // A rejected descriptor may return an invalid texture handle.
    }
  }
}

import {
  GPU_SHADER_STAGE_COMPUTE,
  GPU_SHADER_STAGE_FRAGMENT,
  GPU_SHADER_STAGE_VERTEX,
} from '../gpu-stage';

export const STAGE_V = GPU_SHADER_STAGE_VERTEX;
export const STAGE_F = GPU_SHADER_STAGE_FRAGMENT;
export const STAGE_VF = GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT;
export const STAGE_C = GPU_SHADER_STAGE_COMPUTE;

export function bglBuf(
  binding: number,
  visibility: number,
  type: GPUBufferBindingType = 'uniform',
  hasDynamicOffset?: boolean,
  minBindingSize?: number,
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility,
    buffer: {
      type,
      ...(hasDynamicOffset === undefined ? {} : { hasDynamicOffset }),
      ...(minBindingSize === undefined ? {} : { minBindingSize }),
    },
  };
}

export function bglTex(
  binding: number,
  visibility: number,
  sampleType: GPUTextureSampleType = 'float',
  viewDimension: GPUTextureViewDimension = '2d',
  multisampled?: boolean,
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility,
    texture: {
      sampleType,
      viewDimension,
      ...(multisampled === undefined ? {} : { multisampled }),
    },
  };
}

export function bglSamp(
  binding: number,
  visibility: number,
  type: GPUSamplerBindingType = 'filtering',
): GPUBindGroupLayoutEntry {
  return { binding, visibility, sampler: { type } };
}

export function bglStorageTex(
  binding: number,
  visibility: number,
  format: GPUTextureFormat,
  viewDimension: GPUTextureViewDimension = '2d',
  access: GPUStorageTextureAccess = 'write-only',
): GPUBindGroupLayoutEntry {
  return { binding, visibility, storageTexture: { access, format, viewDimension } };
}

export function bgBuf(
  binding: number,
  buffer: GPUBuffer,
  offset?: number,
  size?: number,
): GPUBindGroupEntry {
  return {
    binding,
    resource: {
      buffer,
      ...(offset === undefined ? {} : { offset }),
      ...(size === undefined ? {} : { size }),
    },
  };
}

export function bgView(binding: number, value: GPUTextureView): GPUBindGroupEntry {
  return { binding, resource: value };
}

export function bgSamp(binding: number, value: GPUSampler): GPUBindGroupEntry {
  return { binding, resource: value };
}

export function createBglOrThrow(
  device: Pick<GPUDevice, 'createBindGroupLayout'>,
  descriptor: {
    readonly label?: string | undefined;
    readonly entries: readonly GPUBindGroupLayoutEntry[];
  },
): GPUBindGroupLayout {
  return device.createBindGroupLayout({
    ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
    entries: [...descriptor.entries],
  });
}

export function createLayoutOrThrow(
  device: Pick<GPUDevice, 'createPipelineLayout'>,
  label: string,
  bindGroupLayouts: readonly GPUBindGroupLayout[],
): GPUPipelineLayout {
  return device.createPipelineLayout({ label, bindGroupLayouts: [...bindGroupLayouts] });
}

export type QuadPipelineLayoutCache = WeakMap<
  GPUPipelineLayout,
  WeakMap<
    GPUBindGroupLayout,
    WeakMap<GPUBindGroupLayout, WeakMap<GPUBindGroupLayout, GPUPipelineLayout>>
  >
>;

export function getOrInit<K, V>(
  map: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const created = create();
  map.set(key, created);
  return created;
}

export function cachedQuadPipelineLayout(
  cache: QuadPipelineLayoutCache,
  root: GPUPipelineLayout,
  a: GPUBindGroupLayout,
  b: GPUBindGroupLayout,
  c: GPUBindGroupLayout,
  create: () => GPUPipelineLayout | undefined,
): GPUPipelineLayout | undefined {
  const byA = getOrInit(cache, root, () => new WeakMap());
  const byB = getOrInit(byA, a, () => new WeakMap());
  const byC = getOrInit(byB, b, () => new WeakMap());
  const cached = byC.get(c);
  if (cached !== undefined) return cached;
  const created = create();
  if (created !== undefined) byC.set(c, created);
  return created;
}

export function createFullscreenRenderPipeline(
  device: Pick<GPUDevice, 'createRenderPipeline'>,
  options: {
    readonly label: string;
    readonly layout: GPUPipelineLayout;
    readonly module: GPUShaderModule;
    readonly vertexEntry?: string;
    readonly fragmentEntry?: string;
    readonly targets: readonly (GPUColorTargetState | null)[];
    readonly depthStencil?: GPUDepthStencilState;
    readonly sampleCount?: 1 | 4;
    readonly topology?: GPUPrimitiveTopology;
    readonly cullMode?: GPUCullMode;
  },
): GPURenderPipeline {
  return device.createRenderPipeline({
    label: options.label,
    layout: options.layout,
    vertex: { module: options.module, entryPoint: options.vertexEntry ?? 'vs_main', buffers: [] },
    fragment: {
      module: options.module,
      entryPoint: options.fragmentEntry ?? 'fs_main',
      targets: [...options.targets],
    },
    primitive: {
      topology: options.topology ?? 'triangle-list',
      cullMode: options.cullMode ?? 'none',
    },
    ...(options.depthStencil === undefined ? {} : { depthStencil: options.depthStencil }),
    ...(options.sampleCount === undefined ? {} : { multisample: { count: options.sampleCount } }),
  });
}

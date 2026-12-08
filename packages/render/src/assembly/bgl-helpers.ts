import type {
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  PipelineLayout,
  RenderPipeline,
  Result,
  RhiDevice,
  RhiError,
  Sampler,
  ShaderModule,
  TextureView,
} from '@forgeax/engine-rhi';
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
  buffer: Buffer,
  offset?: number,
  size?: number,
): BindGroupEntry {
  return {
    binding,
    resource: {
      kind: 'buffer',
      value: {
        buffer,
        ...(offset === undefined ? {} : { offset }),
        ...(size === undefined ? {} : { size }),
      },
    },
  };
}

export function bgView(binding: number, value: TextureView): BindGroupEntry {
  return { binding, resource: { kind: 'textureView', value } };
}

export function bgSamp(binding: number, value: Sampler): BindGroupEntry {
  return { binding, resource: { kind: 'sampler', value } };
}

export function createBglOrThrow(
  device: Pick<RhiDevice, 'createBindGroupLayout'>,
  descriptor: {
    readonly label?: string | undefined;
    readonly entries: readonly GPUBindGroupLayoutEntry[];
  },
): BindGroupLayout {
  const res = device.createBindGroupLayout(descriptor);
  if (!res.ok) throw res.error;
  return res.value;
}

export function createLayoutOrThrow(
  device: Pick<RhiDevice, 'createPipelineLayout'>,
  label: string,
  bindGroupLayouts: readonly BindGroupLayout[],
): PipelineLayout {
  const res = device.createPipelineLayout({ label, bindGroupLayouts });
  if (!res.ok) throw res.error;
  return res.value;
}

export type QuadPipelineLayoutCache = WeakMap<
  PipelineLayout,
  WeakMap<BindGroupLayout, WeakMap<BindGroupLayout, WeakMap<BindGroupLayout, PipelineLayout>>>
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
  root: PipelineLayout,
  a: BindGroupLayout,
  b: BindGroupLayout,
  c: BindGroupLayout,
  create: () => PipelineLayout | undefined,
): PipelineLayout | undefined {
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
  device: Pick<RhiDevice, 'createRenderPipeline'>,
  options: {
    readonly label: string;
    readonly layout: PipelineLayout;
    readonly module: ShaderModule;
    readonly vertexEntry?: string;
    readonly fragmentEntry?: string;
    readonly targets: readonly (GPUColorTargetState | null)[];
    readonly depthStencil?: GPUDepthStencilState;
    readonly sampleCount?: 1 | 4;
    readonly topology?: GPUPrimitiveTopology;
    readonly cullMode?: GPUCullMode;
  },
): Result<RenderPipeline, RhiError> {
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

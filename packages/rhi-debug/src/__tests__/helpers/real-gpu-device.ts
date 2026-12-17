/// <reference types="@webgpu/types" />

import type { GpuLike } from '../../internal/webgpu-dictionaries';
import { RAY_QUERY_FEATURE, type RecordableGPUDevice } from '../../ray-query';

export interface RequestRealGpuDeviceOptions {
  readonly requiredFeatures?: readonly string[];
  readonly optionalFeatures?: readonly string[];
  readonly requiredLimits?: Readonly<Record<string, number | undefined>>;
}

export function ambientGpu(): GpuLike {
  const gpu = (globalThis.navigator as { readonly gpu?: GpuLike } | undefined)?.gpu;
  if (gpu === undefined) {
    throw new Error('navigator.gpu is unavailable in this test environment');
  }
  return gpu;
}

export async function requestRealGpuAdapter(gpu: GpuLike = ambientGpu()) {
  const adapter = await gpu.requestAdapter();
  if (adapter === null) {
    throw new Error('navigator.gpu.requestAdapter() returned null');
  }
  return adapter;
}

export async function requestRealGpuDevice(
  options?: RequestRealGpuDeviceOptions,
  gpu: GpuLike = ambientGpu(),
): Promise<RecordableGPUDevice> {
  const adapter = await requestRealGpuAdapter(gpu);
  const wanted = new Set<string>(options?.requiredFeatures ?? []);
  const optional = options?.optionalFeatures ?? [
    'timestamp-query',
    'depth32float-stencil8',
    'depth-clip-control',
    'rg11b10ufloat-renderable',
    'float32-filterable',
    'bgra8unorm-storage',
    'shader-f16',
    'texture-compression-bc',
    'texture-compression-etc2',
    'texture-compression-astc',
    RAY_QUERY_FEATURE,
  ];
  for (const feature of optional) {
    if (adapter.features?.has(feature) === true) wanted.add(feature);
  }
  for (const feature of options?.requiredFeatures ?? []) {
    if (!adapter.features?.has(feature) === true) {
      throw new Error(`Required WebGPU feature "${feature}" is not supported by adapter`);
    }
  }
  const device = await adapter.requestDevice({
    ...(wanted.size > 0 ? { requiredFeatures: [...wanted] as GPUFeatureName[] } : {}),
    ...(options?.requiredLimits === undefined ? {} : { requiredLimits: options.requiredLimits }),
  });
  return device as RecordableGPUDevice;
}

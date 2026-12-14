import type { CheckList } from '../../../lab/feature';

export interface WebGpuDevice {
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly adapterFeatures: ReadonlySet<string>;
}

/** Strict two-step discovery on the browser WebGPU API; failures land in `checks`. */
export async function webgpuDevice(
  checks: CheckList,
  requiredFeatures: readonly GPUFeatureName[] = [],
): Promise<WebGpuDevice | undefined> {
  if (typeof navigator === 'undefined' || navigator.gpu === undefined) {
    checks.ok('navigator.gpu available', false, 'navigator.gpu undefined');
    return undefined;
  }
  const adapter = await navigator.gpu.requestAdapter();
  checks.ok('navigator.gpu.requestAdapter() ok', adapter !== null);
  if (adapter === null) return undefined;
  const wanted = requiredFeatures.filter((name) => adapter.features.has(name));
  try {
    const device = await adapter.requestDevice({ requiredFeatures: wanted });
    checks.ok('adapter.requestDevice() ok', true);
    return { adapter, device, adapterFeatures: adapter.features };
  } catch (error) {
    checks.ok(
      'adapter.requestDevice() ok',
      false,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

export async function shader(
  checks: CheckList,
  device: GPUDevice,
  code: string,
): Promise<GPUShaderModule | undefined> {
  const module = device.createShaderModule({ code });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((msg) => msg.type === 'error');
  checks.ok(
    'createShaderModule ok',
    errors.length === 0,
    errors.map((msg) => msg.message).join('; ') || undefined,
  );
  return errors.length === 0 ? module : undefined;
}

/** Maps a MAP_READ buffer after queue completion and copies its bytes out. */
export async function readBack(
  device: GPUDevice,
  buffer: GPUBuffer,
  size: number,
): Promise<ArrayBuffer | string> {
  try {
    await device.queue.onSubmittedWorkDone();
    await buffer.mapAsync(GPUMapMode.READ, 0, size);
    const copy = buffer.getMappedRange(0, size).slice(0);
    buffer.unmap();
    return copy;
  } catch (error) {
    return `readBack failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

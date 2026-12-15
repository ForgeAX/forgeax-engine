import type { RendererOptions } from '@forgeax/engine-render';
import { ensureKernelModuleReady } from '@forgeax/engine-render-kernel';
import { isAndroidBrowserHost, resolveAndroidBrowserBackend } from './android-backend-policy';

/**
 * The browser GPU implementation a kernel that owns its device is created on. `'auto'` takes
 * WebGPU when the host grants an adapter and, on Android, when the Android policy admits it.
 */
export async function selectKernelDeviceBackend(options?: {
  readonly renderBackend?: RendererOptions['renderBackend'] | undefined;
  readonly androidBackendPolicy?: RendererOptions['androidBackendPolicy'] | undefined;
}): Promise<'webgpu' | 'webgl2'> {
  const preference = options?.renderBackend ?? 'auto';
  if (preference !== 'auto') return preference;
  const gpu = (globalThis.navigator as { gpu?: { requestAdapter(): Promise<unknown> } } | undefined)
    ?.gpu;
  if (gpu === undefined || gpu === null) return 'webgl2';
  if (isAndroidBrowserHost()) {
    const resolution = await resolveAndroidBrowserBackend({
      policy: options?.androidBackendPolicy ?? 'permissive',
    });
    return resolution.backend === 'webgpu' ? 'webgpu' : 'webgl2';
  }
  const adapter = await gpu.requestAdapter().catch(() => null);
  return adapter === undefined || adapter === null ? 'webgl2' : 'webgpu';
}

/**
 * Whether a kernel that owns its device will report a WebGPU device to a `gpuDeviceObserver`:
 * its own on WebGPU, or on WebGL2 the device of its WebGPU twin, which needs an adapter on the
 * host. Android never runs a twin, because its policy may have rejected WebGPU there.
 */
export async function kernelReportsGpuDevice(
  options?: Parameters<typeof selectKernelDeviceBackend>[0],
): Promise<boolean> {
  if ((await selectKernelDeviceBackend(options)) === 'webgpu') return true;
  if (isAndroidBrowserHost()) return false;
  const gpu = (globalThis.navigator as { gpu?: { requestAdapter(): Promise<unknown> } } | undefined)
    ?.gpu;
  if (gpu === undefined || gpu === null) return false;
  const adapter = await gpu.requestAdapter().catch(() => null);
  return adapter !== undefined && adapter !== null;
}

/**
 * Whether a failed kernel creation may be retried on WebGL2: only for `'auto'`, and only when
 * WebGPU failed at its adapter or device, which is before the kernel binds the canvas.
 */
export function mayRetryKernelOnWebGl2(
  renderBackend: RendererOptions['renderBackend'] | undefined,
  attempted: 'webgpu' | 'webgl2',
  failure: string,
): boolean {
  return (
    (renderBackend ?? 'auto') === 'auto' &&
    attempted === 'webgpu' &&
    /kernel-wgpu-(adapter|device)-unavailable/.test(failure)
  );
}

/**
 * The initialized render-wasm module that contains the device-owning kernel, or why this host
 * could not load it.
 */
export async function loadKernelWasmModule(): Promise<
  { readonly ok: true; readonly module: unknown } | { readonly ok: false; readonly reason: string }
> {
  try {
    const ns = (await ensureKernelModuleReady()) as
      | { createWasmWgpuKernelForCanvas?: unknown; kernelWasmMemory?: unknown }
      | undefined;
    if (
      ns !== undefined &&
      typeof ns.createWasmWgpuKernelForCanvas === 'function' &&
      typeof ns.kernelWasmMemory === 'function'
    ) {
      return { ok: true, module: ns };
    }
    return { ok: false, reason: 'the render-wasm payload has no device-owning kernel' };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
}

import { ensureReady } from '@forgeax/engine-render-wasm';
import type { KernelGpuDeviceObserver } from '../contract.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

/** A headless kernel on a WebGPU device it requests itself. */
export async function createOwnedHeadlessKernel(
  gpuDeviceObserver?: KernelGpuDeviceObserver,
  options?: { readonly disableIndirectFirstInstance?: boolean | undefined },
): Promise<WasmWgpuRenderKernel> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const createOpts =
    gpuDeviceObserver === undefined && options?.disableIndirectFirstInstance === undefined
      ? undefined
      : {
          ...(gpuDeviceObserver === undefined ? {} : { gpuDeviceObserver }),
          ...(options?.disableIndirectFirstInstance === undefined
            ? {}
            : { disableIndirectFirstInstance: options.disableIndirectFirstInstance }),
        };
  return WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', createOpts);
}

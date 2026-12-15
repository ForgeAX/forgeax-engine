import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';

/** A headless kernel on a WebGPU device it requests itself. */
export async function createOwnedHeadlessKernel(): Promise<WasmWgpuRenderKernel> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  return WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu');
}

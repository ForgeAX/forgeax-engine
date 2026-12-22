import {
  type KernelSubmitFault,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';

/** A headless kernel on a WebGPU device it requests itself, for GPU tests of the render host. */
export async function createOwnedHeadlessKernel(): Promise<WasmWgpuRenderKernel> {
  return (await createOwnedHeadlessKernelWithDevice()).kernel;
}

/**
 * The same kernel together with the device it created. `validation: true` opens a validation
 * error scope on the device before the kernel issues its first call.
 */
export async function createOwnedHeadlessKernelWithDevice(
  options: {
    readonly validation?: boolean;
    /** Called with the device before the kernel issues its first call. */
    readonly deviceCreated?: (device: GPUDevice) => void | Promise<void>;
    readonly submitFault?: (() => KernelSubmitFault | undefined) | undefined;
  } = {},
): Promise<{ readonly kernel: WasmWgpuRenderKernel; readonly native: GPUDevice }> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  let native: GPUDevice | undefined;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    ...(options.submitFault !== undefined ? { submitFault: options.submitFault } : {}),
    gpuDeviceObserver: {
      async deviceCreated(device) {
        native = device;
        if (options.validation === true) device.pushErrorScope('validation');
        await options.deviceCreated?.(device);
      },
    },
  });
  if (native === undefined) throw new Error('The kernel reported no WebGPU device');
  return { kernel, native };
}

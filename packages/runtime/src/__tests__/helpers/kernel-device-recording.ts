import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import type { CreateKernelCompatRendererOptions } from '../../createKernelCompatRenderer';

/** A recorder attached to the device a renderer's kernel creates for itself. */
export interface KernelDeviceRecording {
  /** Renderer options that select the backend and report the kernel's device to the recorder. */
  readonly options: Pick<CreateKernelCompatRendererOptions, 'renderBackend' | 'gpuDeviceObserver'>;
  /** The attached recorder; throws until the renderer has reported its device. */
  readonly recorder: RecorderAttachment;
  dispose(): Promise<void>;
}

/**
 * Records the WebGPU device of the renderer created with `options`: its own on WebGPU, the
 * WebGPU twin of its kernel on WebGL2.
 */
export function recordKernelDevice(
  canvas: HTMLCanvasElement | OffscreenCanvas | null,
  backend: 'webgpu' | 'wgpu-webgl2' = 'webgpu',
  /** Sees each device before the recorder wraps it, including the one created by a recovery. */
  onDevice?: (device: GPUDevice) => void,
): KernelDeviceRecording {
  let attached: RecorderAttachment | undefined;
  return {
    options: {
      renderBackend: backend === 'webgpu' ? 'webgpu' : 'webgl2',
      gpuDeviceObserver: {
        async deviceCreated(device) {
          // A recovery creates a new device: the recorder of the lost one is finished.
          const previous = attached;
          attached = undefined;
          if (previous !== undefined) {
            previous.deviceLost();
            await previous.dispose();
          }
          onDevice?.(device);
          const surface =
            backend === 'webgpu'
              ? ((canvas?.getContext('webgpu') as GPUCanvasContext | null | undefined) ?? undefined)
              : undefined;
          attached = (
            await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface })
          ).unwrap();
        },
      },
    },
    get recorder() {
      if (attached === undefined) throw new Error('the renderer has not reported a GPU device');
      return attached;
    },
    async dispose() {
      const current = attached;
      attached = undefined;
      if (current !== undefined) (await current.dispose()).unwrap();
    },
  };
}

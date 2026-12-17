import { attachGpuDeviceRecorder } from './gpu-device';
import type { RecorderAttachment } from './session';

/**
 * RHI Debug on the WebGPU device a renderer's kernel creates for itself. Pass `observer` as the
 * renderer's `gpuDeviceObserver`; `recorder` is available once the renderer exists. The caller
 * marks frame boundaries itself. Pass the context the renderer presents to as `surface` so the
 * tape includes the presented pass and its colour space.
 */
export function kernelDeviceRecorder(surface?: GPUCanvasContext): {
  readonly observer: { deviceCreated(device: GPUDevice): Promise<void> };
  readonly recorder: RecorderAttachment;
  dispose(): Promise<void>;
} {
  let attached: RecorderAttachment | undefined;
  return {
    observer: {
      async deviceCreated(device) {
        attached = (
          await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface })
        ).unwrap();
      },
    },
    get recorder() {
      if (attached === undefined) throw new Error('the kernel did not report its GPUDevice');
      return attached;
    },
    async dispose() {
      if (attached !== undefined) (await attached.dispose()).unwrap();
    },
  };
}

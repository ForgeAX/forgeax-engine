import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { createKernelDeviceRecorder, type KernelDeviceRecorder } from './kernel-device-recorder';

/**
 * The recorder of a Worker renderer. It attaches to the WebGPU device the kernel reports (its
 * own, or on WebGL2 its WebGPU twin's) and `observer` goes to the renderer as its
 * `gpuDeviceObserver`. On WebGL2 where the host has no WebGPU the capture is the kernel's call
 * journal. The no-op WebGPU stub is a device like any other to the kernel and the recorder.
 */
export function attachWorkerRendererRecorder(
  canvas: OffscreenCanvas,
  frameSubmitted?: (attachment: RecorderAttachment) => void,
): {
  readonly attachment: RecorderAttachment;
  readonly observer: KernelDeviceRecorder['observer'];
} {
  const recorder = createKernelDeviceRecorder(
    () => (canvas.getContext('webgpu') as GPUCanvasContext | null) ?? undefined,
    async (device, surface) => {
      const attached = await attachGpuDeviceRecorder(
        device,
        surface === undefined ? {} : { surface },
      );
      if (!attached.ok) throw attached.error;
      return attached.value;
    },
    frameSubmitted,
  );
  return { attachment: recorder.attachment, observer: recorder.observer };
}

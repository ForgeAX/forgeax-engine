import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { getRhiDebugHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { createKernelDeviceRecorder, type KernelDeviceRecorder } from './kernel-device-recorder';

/**
 * The recorder of a Worker renderer. It attaches to the WebGPU device the kernel reports (its
 * own, or on WebGL2 its WebGPU twin's) and `observer` goes to the renderer as its
 * `gpuDeviceObserver`. Requires the host/bootstrap to install `rhiDebugPlugin()` hooks when
 * capture is enabled.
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
      const attach = getRhiDebugHostHooks()?.attachGpuDeviceRecorder;
      if (attach === undefined) {
        throw new Error(
          'RHI Debug capture is not installed; mount rhiDebugPlugin() or enable FORGEAX_ENGINE_RHI_DEBUG=1',
        );
      }
      const attached = (await attach(
        device,
        surface === undefined ? {} : { surface },
      )) as import('@forgeax/engine-types').Result<RecorderAttachment, unknown>;
      if (!attached.ok) throw attached.error;
      return attached.value;
    },
    frameSubmitted,
  );
  return { attachment: recorder.attachment, observer: recorder.observer };
}

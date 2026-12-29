import type { KernelJournalReader, RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { err, ok } from '@forgeax/engine-types';
import { getRhiDebugHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { makeRhiDebugError } from './rhi-capture';

/** What a renderer without any WebGPU device may keep for a capture. */
export const KERNEL_JOURNAL_BUDGET_BYTES = 64 * 1024 * 1024;

export interface KernelDeviceRecorder {
  /** Pass to the renderer as its `gpuDeviceObserver`. */
  readonly observer: {
    deviceCreated(device: GPUDevice): Promise<void>;
    frameSubmitted(): void;
    deviceRetired(reason: string): void;
    readonly journalBudgetBytes: number;
    journalCreated(read: KernelJournalReader): void;
  };
  /** Forwards to the recorder of the kernel's current device; throws before the first device. */
  readonly attachment: RecorderAttachment;
  /** Whether the kernel has reported a device. */
  attached(): boolean;
}

/**
 * The recorder of a WebGPU device a kernel owns. The kernel reports every device it creates,
 * including the one that replaces a lost device, so one attachment forwards to the recorder of
 * the current device. `frameSubmitted` runs after each frame's commands; by default it closes
 * an armed capture.
 */
export function createKernelDeviceRecorder(
  surface: () => GPUCanvasContext | undefined,
  attach: (device: GPUDevice, surface: GPUCanvasContext | undefined) => Promise<RecorderAttachment>,
  frameSubmitted?: (attachment: RecorderAttachment) => void,
): KernelDeviceRecorder {
  let current: RecorderAttachment | undefined;
  // Set when the recorded device stopped showing the renderer's frames.
  let retired: string | undefined;
  const refused = () =>
    err(
      makeRhiDebugError('capture-unavailable', {
        stage: 'capture',
        cause:
          retired === undefined
            ? 'the renderer reported no WebGPU device; a WebGL2 renderer is captured only where the host also has WebGPU'
            : `the recorded WebGPU device no longer shows the renderer's frames: ${retired}`,
      }),
    );
  const usable = (): boolean => current !== undefined && retired === undefined;
  const live = (): RecorderAttachment => {
    if (current === undefined) throw new Error('RHI recorder has no device');
    return current;
  };
  const attachment: RecorderAttachment = {
    // Before the kernel reports a device there is no capture: these answer as an idle recorder.
    get captureGeneration() {
      return current?.captureGeneration ?? 0;
    },
    isRecordingCapture: (generation) => current?.isRecordingCapture(generation) ?? false,
    readPipelineReference: (device, pipeline, generation) =>
      live().readPipelineReference(device, pipeline, generation),
    captureFrame: async (options) => (usable() ? live().captureFrame(options) : refused()),
    captureFrames: async (frames, options) => {
      if (!usable()) return refused();
      const recorder = live();
      if (recorder.captureFrames === undefined)
        throw new Error('RHI recorder cannot capture several frames');
      return recorder.captureFrames(frames, options);
    },
    frameBoundary: async () => current?.frameBoundary() ?? ok(undefined),
    deviceLost: () => current?.deviceLost(),
    dispose: async () => {
      const recorder = current;
      current = undefined;
      return recorder === undefined ? ok(undefined) : recorder.dispose();
    },
  };
  return {
    observer: {
      async deviceCreated(device) {
        const previous = current;
        retired = undefined;
        if (previous !== undefined) {
          previous.deviceLost();
          void previous.dispose();
        }
        current = await attach(device, surface());
      },
      frameSubmitted() {
        if (current === undefined) return;
        if (frameSubmitted === undefined) void current.frameBoundary();
        else frameSubmitted(attachment);
      },
      deviceRetired(reason) {
        retired = reason;
      },
      journalBudgetBytes: KERNEL_JOURNAL_BUDGET_BYTES,
      journalCreated(read) {
        retired = undefined;
        const factory = getRhiDebugHostHooks()?.createKernelJournalRecorder;
        current = factory === undefined ? undefined : (factory(read) as RecorderAttachment);
      },
    },
    attachment,
    attached: () => current !== undefined,
  };
}

import {
  decodeKernelJournal,
  reexecuteKernelJournal,
  type WasmWgpuKernelModule,
} from '@forgeax/engine-render-kernel';
import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { loadKernelWasmModule } from '@forgeax/engine-runtime/internal/backend-selection';
import { nodeGpu, withNavigatorGpu } from '../node-gpu.js';
import { type CommandResult, failCommand } from '../types.js';

const fail = (cause: string) =>
  failCommand(
    'kernel-journal-unreplayable',
    'a kernel journal that re-executes on a WebGPU kernel under the recorder',
    'A journal is captured where the browser has no WebGPU. Recapture it with the same Engine build as this CLI, or capture on a host with WebGPU to get a tape directly.',
    { stage: 'kernel-journal', cause },
  );

/**
 * Turns a kernel journal into the tape of its last frame: the journal is re-executed on a
 * headless kernel that owns a device of the Node WebGPU provider, with RHI Debug attached to
 * that device.
 */
export async function tapeFromKernelJournal(bytes: Uint8Array): Promise<CommandResult<Uint8Array>> {
  const decoded = decodeKernelJournal(bytes);
  if (!decoded.ok) return fail(decoded.reason);
  const gpu = await nodeGpu();
  if (!gpu.ok) return fail(gpu.error.cause);
  const loaded = await loadKernelWasmModule('webgpu');
  if (!loaded.ok) return fail(`the render-wasm kernel module is unavailable: ${loaded.reason}`);
  const mod = loaded.module as WasmWgpuKernelModule;
  let recorder: RecorderAttachment | undefined;
  let pending: ReturnType<RecorderAttachment['captureFrame']> | undefined;
  try {
    const replayed = await withNavigatorGpu(gpu.value, () =>
      reexecuteKernelJournal(mod, decoded.journal, {
        async deviceCreated(device) {
          const attached = await attachGpuDeviceRecorder(device);
          if (!attached.ok) throw new Error(attached.error.hint);
          recorder = attached.value;
        },
        async beforeFinalFrame() {
          pending = recorder?.captureFrame();
          await recorder?.frameBoundary();
        },
        async afterFinalFrame() {
          await recorder?.frameBoundary();
        },
      }),
    );
    if (!replayed.ok) return fail(replayed.reason);
    if (pending === undefined) return fail('the recorder did not attach to the kernel device');
    const captured = await pending;
    return captured.ok ? { ok: true, value: captured.value.bytes } : fail(captured.error.hint);
  } finally {
    await recorder?.dispose();
  }
}

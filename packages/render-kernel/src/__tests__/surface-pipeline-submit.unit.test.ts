import { expect, it, vi } from 'vitest';
import type { MaterialId, MeshId } from '../handles.js';
import { type RawWasmWgpuKernel, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

async function setup(prewarm = true) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const submit = vi.fn(() => 0);
  const warm = vi.fn((_words: Uint32Array) => 0);
  const zero = () => 0;
  const raw = {
    supports_scene_4bgl: () => true,
    native_device: () => undefined,
    begin_frame: zero,
    ensure_cmd_buffer: zero,
    cmd_buffer_capacity: () => 8192,
    submit_frame_words: submit,
    prewarm_surface_pipelines: prewarm ? warm : undefined,
    receipt_ptr: zero,
    submitted_bitmap_ptr: zero,
    submitted_bitmap_len: zero,
    resolved_cmds_len: zero,
    free: zero,
  } as unknown as RawWasmWgpuKernel;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(
    {
      kernelWasmMemory: () => memory,
      createWasmWgpuKernelForCanvas: async () => raw,
    },
    null,
    'webgpu',
  );
  const frame = (id: number) => {
    const begun = kernel.beginFrame(id, 64, 64);
    if (!begun.ok) throw new Error(begun.error.code);
    return kernel.submitFrame(begun.value);
  };
  return { kernel, submit, warm, frame };
}

it('flushes explicit surface bindings after submission once, with the observed pass available', async () => {
  const { kernel, submit, warm, frame } = await setup();
  kernel.assets.prewarmSurfacePipeline?.(13 as MeshId, 42 as MaterialId, 2000);
  kernel.assets.prewarmSurfacePipeline?.(13 as MeshId, 53 as MaterialId, 4001);
  expect(warm).not.toHaveBeenCalled();
  expect(frame(1).ok).toBe(true);
  expect(submit).toHaveBeenCalledBefore(warm);
  expect(frame(2).ok).toBe(true);
  expect(warm).toHaveBeenCalledExactlyOnceWith(new Uint32Array([13, 42, 2000, 13, 53, 4001]));
});

it('drops rejected submissions and leaves transports without preparation unchanged', async () => {
  const { kernel, submit, warm, frame } = await setup();
  submit.mockImplementationOnce(() => {
    throw new Error('rejected');
  });
  kernel.assets.prewarmSurfacePipeline?.(13 as MeshId, 42 as MaterialId, 2000);
  expect(frame(1).ok).toBe(false);
  expect(frame(2).ok).toBe(true);
  expect(warm).not.toHaveBeenCalled();
  const older = await setup(false);
  expect(older.kernel.assets.prewarmSurfacePipeline).toBeUndefined();
  expect(older.frame(1).ok).toBe(true);
});

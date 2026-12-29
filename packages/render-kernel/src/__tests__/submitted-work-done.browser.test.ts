import { ensureReady } from '@forgeax/engine-render-wasm';
import { expect, it } from 'vitest';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

// A frame's completion is a device event. A caller that draws again as soon as it resolves
// must be paced by the device: a signal that resolved without leaving the current task would
// let such a loop starve every other task of the page.
it.each([
  'webgpu',
  'webgl2',
] as const)('reports submitted work as done only after the task that submitted it, on %s', async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 4;
  document.body.append(canvas);
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, backend);
  try {
    const rec = kernel.beginFrame(1, 4, 4).unwrap();
    const target = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, 4, 4, 1, 1, 1, 0x10 | 0x01);
    rec.beginRenderPass({
      labelId: 1,
      colorAttachments: [{ texture: target, clearColor: [1, 0, 0, 1] }],
    });
    rec.endRenderPass();
    kernel.submitFrame(rec).unwrap();

    let done = false;
    const completed = kernel.onSubmittedWorkDone().then(() => {
      done = true;
    });
    let laterTaskRan = false;
    setTimeout(() => {
      laterTaskRan = true;
    }, 0);
    for (let turn = 0; turn < 64; turn++) await Promise.resolve();
    expect(done).toBe(false);
    await completed;
    expect(done).toBe(true);
    // Requests made after the work finished still resolve, and in order.
    const order: number[] = [];
    await Promise.all([
      kernel.onSubmittedWorkDone().then(() => order.push(1)),
      kernel.onSubmittedWorkDone().then(() => order.push(2)),
    ]);
    expect(order).toEqual([1, 2]);
    expect(laterTaskRan).toBe(true);

    // Disposal releases a waiter instead of leaving it pending.
    const pending = kernel.onSubmittedWorkDone();
    kernel.dispose();
    await pending;
  } finally {
    kernel.dispose();
    canvas.remove();
  }
}, 60_000);

// On WebGPU the browser reports completion through a promise. The kernel must settle its own
// waiters in that same task: a timer poll adds its delay to every completed-frame interval
// (14.5 ms at p50 in an idle page, measured on the 600-object scene).
it('settles in the task of the browser completion promise on webgpu', async () => {
  const proto = GPUQueue.prototype;
  const original = proto.onSubmittedWorkDone;
  const browserPromises: Promise<undefined>[] = [];
  proto.onSubmittedWorkDone = function (this: GPUQueue) {
    const promise = original.call(this);
    browserPromises.push(promise);
    return promise;
  };
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 4;
  document.body.append(canvas);
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, 'webgpu');
  try {
    for (let frame = 1; frame <= 8; frame++) {
      const rec = kernel.beginFrame(frame, 4, 4).unwrap();
      const target = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, 4, 4, 1, 1, 1, 0x10 | 0x01);
      rec.beginRenderPass({
        labelId: 1,
        colorAttachments: [{ texture: target, clearColor: [0, 1, 0, 1] }],
      });
      rec.endRenderPass();
      kernel.submitFrame(rec).unwrap();
      browserPromises.length = 0;
      const completed = kernel.onSubmittedWorkDone();
      expect(browserPromises, `frame ${frame}`).toHaveLength(1);
      const browser = browserPromises.at(-1);
      if (browser === undefined) throw new Error('the kernel asked the browser for nothing');
      let laterTaskRan = false;
      void browser.then(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          laterTaskRan = true;
        };
        channel.port2.postMessage(0);
      });
      await completed;
      expect(laterTaskRan, `frame ${frame}`).toBe(false);
    }
  } finally {
    proto.onSubmittedWorkDone = original;
    kernel.dispose();
    canvas.remove();
  }
}, 60_000);

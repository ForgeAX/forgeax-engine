import { afterEach, expect, it, vi } from 'vitest';
import {
  type RawWasmWgpuKernel,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '../wasm-wgpu-kernel.js';

afterEach(() => vi.useRealTimers());

async function createKernel(queueOverride?: unknown) {
  const requests: { done: () => void; fail: () => void }[] = [];
  const defaultQueue = {
    onSubmittedWorkDone: vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          requests.push({ done: resolve, fail: () => reject(new Error('queue lost')) });
        }),
    ),
  };
  const queue = queueOverride === undefined ? defaultQueue : queueOverride;
  let loseDevice = () => {};
  let requested = 0;
  let completed = 0;
  const raw = {
    native_device: () => (queue === null ? undefined : { queue }),
    supports_scene_4bgl: () => false,
    // Web wgpu implements a serial by asking this same queue for a completion promise.
    begin_submitted_work_done: vi.fn(() => {
      const serial = ++requested;
      if (queueOverride === undefined) {
        const finish = () => {
          completed = serial;
        };
        void defaultQueue.onSubmittedWorkDone().then(finish, finish);
      }
      return serial;
    }),
    completed_work_serial: vi.fn(() => completed),
    free: vi.fn(),
  };
  const mod: WasmWgpuKernelModule = {
    kernelWasmMemory: () => new WebAssembly.Memory({ initial: 1 }),
    createWasmWgpuKernelForCanvas: async (_canvas, _backend, lost) => {
      loseDevice = () => lost('unknown', 'lost');
      return raw as unknown as RawWasmWgpuKernel;
    },
  };
  const kernel = await WasmWgpuRenderKernel.createForCanvas(mod, null, 'webgpu');
  return {
    kernel,
    queue: defaultQueue,
    requests,
    raw,
    loseDevice,
    advanceCompleted: (n: number) => {
      completed = n;
    },
  };
}

it('waits on a single WebGPU fence per request without polling outstanding frames', async () => {
  vi.useFakeTimers();
  const { kernel, requests, raw } = await createKernel();
  try {
    const first = kernel.onSubmittedWorkDone();
    let secondDone = false;
    const second = kernel.onSubmittedWorkDone().then(() => {
      secondDone = true;
    });
    expect(requests).toHaveLength(2);
    expect(raw.begin_submitted_work_done).not.toHaveBeenCalled();
    requests[0]?.done();
    await first;
    await vi.advanceTimersByTimeAsync(20);
    expect(secondDone).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(raw.completed_work_serial).not.toHaveBeenCalled();
    requests[1]?.done();
    await second;
    expect(secondDone).toBe(true);
  } finally {
    kernel.dispose();
  }
});

it('releases only the ready prefix, including a rejected notification', async () => {
  const { kernel, requests } = await createKernel();
  try {
    const order: number[] = [];
    const waits = [0, 1, 2].map((i) => kernel.onSubmittedWorkDone().then(() => order.push(i)));
    requests[2]?.done();
    requests[1]?.fail();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]);
    requests[0]?.done();
    await Promise.all(waits);
    expect(order).toEqual([0, 1, 2]);
  } finally {
    kernel.dispose();
  }
});

it.each([
  'loss',
  'dispose',
])('releases pending work on %s and ignores late notifications', async (reason) => {
  const { kernel, requests, raw, loseDevice } = await createKernel();
  const pending = kernel.onSubmittedWorkDone();
  if (reason === 'loss') loseDevice();
  else kernel.dispose();
  await pending;
  const after = kernel.onSubmittedWorkDone();
  requests[0]?.done();
  await Promise.resolve();
  expect(requests).toHaveLength(1);
  await after;
  kernel.dispose();
  expect(raw.free).toHaveBeenCalledOnce();
  expect(raw.completed_work_serial).not.toHaveBeenCalled();
});

it('does not leave a pending waiter when queue registration throws', async () => {
  const { kernel, requests, queue } = await createKernel();
  try {
    queue.onSubmittedWorkDone.mockImplementationOnce(() => {
      throw new Error('registration failed');
    });
    await expect(kernel.onSubmittedWorkDone()).rejects.toThrow('registration failed');
    const next = kernel.onSubmittedWorkDone();
    requests[0]?.done();
    await next;
  } finally {
    kernel.dispose();
  }
});

it('falls back to polled serials when native_device queue lacks onSubmittedWorkDone', async () => {
  vi.useFakeTimers();
  const { kernel, raw, advanceCompleted } = await createKernel({});
  try {
    let settled = false;
    const pending = kernel.onSubmittedWorkDone().then(() => {
      settled = true;
    });
    expect(raw.begin_submitted_work_done).toHaveBeenCalledTimes(1);
    advanceCompleted(1);
    await vi.advanceTimersByTimeAsync(5);
    await pending;
    expect(settled).toBe(true);
  } finally {
    kernel.dispose();
  }
});

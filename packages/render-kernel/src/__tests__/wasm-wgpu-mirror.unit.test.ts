import { expect, it } from 'vitest';
import type { RawWasmWgpuKernel } from '../wasm-wgpu-kernel';
import { mirrorWasmWgpuKernel } from '../wasm-wgpu-mirror';

/** A kernel stand-in over shared linear memory: staging buffers at fixed offsets, ids counted. */
function fakeKernel(memory: ArrayBuffer, base: number, firstId = 1) {
  const calls: string[] = [];
  const bytes = new Uint8Array(memory);
  let nextId = firstId;
  let failWrites = false;
  const kernel = {
    calls,
    failWrites: () => {
      failWrites = true;
    },
    committed: [] as number[][],
    submitted: [] as { words: number[]; uniforms: number[]; target: unknown }[],
    ensure_delta_buffer: () => base,
    ensure_cmd_buffer: () => base + 64,
    cull_vp_ptr: () => base + 128,
    commit_scene_delta_len(length: number) {
      kernel.committed.push([...bytes.subarray(base, base + length)]);
      return kernel.committed.length;
    },
    cull() {
      calls.push(`cull:${[...new Float32Array(memory, base + 128, 16)].join(',')}`);
      return 0;
    },
    submit_frame_words(words: number, uniforms: Uint8Array) {
      kernel.submitted.push({
        words: [...new Uint32Array(memory, base + 64, words)],
        uniforms: [...uniforms],
      });
      return 0;
    },
    create_buffer(size: number) {
      calls.push(`create_buffer:${size}`);
      return nextId++;
    },
    write_buffer(id: number, offset: number, data: Uint8Array) {
      if (failWrites) throw new Error('validation');
      calls.push(`write_buffer:${id}:${offset}:${[...data].join(',')}`);
    },
    gpu_memory_bytes() {
      calls.push('gpu_memory_bytes');
      return 7;
    },
    begin_frame(frame: number) {
      calls.push(`begin_frame:${frame}`);
    },
    surface_format: () => 'rgba8unorm',
    native_device: () => ({ createTexture: () => ({ width: 4, height: 4, destroy() {} }) }),
    set_host_surface_texture() {
      calls.push('set_host_surface_texture');
    },
    free() {
      calls.push('free');
    },
  };
  return kernel;
}

function pair(twinFirstId = 1) {
  const memory = new ArrayBuffer(1024);
  const primary = fakeKernel(memory, 0);
  const twin = fakeKernel(memory, 512, twinFirstId);
  const mirrored = mirrorWasmWgpuKernel(
    primary as unknown as RawWasmWgpuKernel,
    twin as unknown as RawWasmWgpuKernel,
    () => memory,
    { width: 4, height: 4 },
  );
  return { memory, primary, twin, mirrored };
}

it('repeats state changes on the twin and keeps queries on the primary', () => {
  const { memory, primary, twin, mirrored } = pair();
  const raw = mirrored.raw;
  expect(raw.create_buffer(16, 0)).toBe(1);
  // A view into linear memory is passed to both kernels with the same contents.
  new Uint8Array(memory, 300, 3).set([1, 2, 3]);
  raw.write_buffer(1, 4, new Uint8Array(memory, 300, 3));
  expect(raw.gpu_memory_bytes()).toBe(7);
  expect(twin.calls).toEqual([
    'set_host_surface_texture',
    'create_buffer:16',
    'write_buffer:1:4:1,2,3',
  ]);
  expect(primary.calls).toEqual(['create_buffer:16', 'write_buffer:1:4:1,2,3', 'gpu_memory_bytes']);
  expect(mirrored.diverged()).toBeUndefined();
});

it('copies staged deltas, cull matrices and frame words to the twin', () => {
  const { memory, primary, twin, mirrored } = pair();
  const raw = mirrored.raw;
  new Uint8Array(memory, raw.ensure_delta_buffer(4), 4).set([9, 8, 7, 6]);
  expect(raw.commit_scene_delta_len(4)).toBe(1);
  expect(twin.committed).toEqual([[9, 8, 7, 6]]);

  new Float32Array(memory, raw.cull_vp_ptr(), 16).fill(2);
  raw.cull(0, 0, 0, 0, 0, 0);
  expect(twin.calls.at(-1)).toBe(primary.calls.at(-1));

  raw.begin_frame(3, 4, 4);
  new Uint32Array(memory, raw.ensure_cmd_buffer(2), 2).set([11, 22]);
  raw.submit_frame_words(2, new Uint8Array([5]));
  expect(primary.submitted).toEqual([{ words: [11, 22], uniforms: [5] }]);
  // The twin draws the same words into its own target.
  expect(twin.submitted).toEqual([{ words: [11, 22], uniforms: [5] }]);
  expect(mirrored.diverged()).toBeUndefined();
});

it('stops following when the twin allocates another id, without disturbing the primary', () => {
  const { primary, twin, mirrored } = pair(5);
  expect(mirrored.raw.create_buffer(16, 0)).toBe(1);
  expect(mirrored.diverged()).toContain('create_buffer');
  mirrored.raw.write_buffer(1, 0, new Uint8Array([1]));
  expect(primary.calls.at(-1)).toBe('write_buffer:1:0:1');
  expect(twin.calls.some((call) => call.startsWith('write_buffer'))).toBe(false);
});

it('stops following when a twin call fails, without disturbing the primary', () => {
  const { primary, twin, mirrored } = pair();
  mirrored.raw.create_buffer(16, 0);
  twin.failWrites();
  mirrored.raw.write_buffer(1, 0, new Uint8Array([1]));
  expect(mirrored.diverged()).toBe('write_buffer: validation');
  expect(mirrored.raw.create_buffer(8, 0)).toBe(2);
  expect(primary.calls.at(-1)).toBe('create_buffer:8');
  expect(twin.calls.at(-1)).toBe('create_buffer:16');
});

it('bounds the twin queue to one in-flight frame and releases waiters on release', async () => {
  const memory = new ArrayBuffer(1024);
  const primary = fakeKernel(memory, 0);
  const twin = fakeKernel(memory, 512);
  const resolvers: (() => void)[] = [];
  twin.native_device = () =>
    ({
      createTexture: () => ({ width: 4, height: 4, destroy() {} }),
      queue: {
        onSubmittedWorkDone: () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    }) as ReturnType<typeof twin.native_device>;
  const mirrored = mirrorWasmWgpuKernel(
    primary as unknown as RawWasmWgpuKernel,
    twin as unknown as RawWasmWgpuKernel,
    () => memory,
    { width: 4, height: 4 },
  );

  // Frame 1 arms the first twin fence without blocking the primary frame in lockstep.
  mirrored.raw.submit_frame_words(0, new Uint8Array(0));
  await mirrored.paceSubmittedWork();
  expect(resolvers).toHaveLength(1);

  // Frame 2 awaits Frame 1's twin fence and arms Frame 2's fence (max 1 frame in flight).
  mirrored.raw.submit_frame_words(0, new Uint8Array(0));
  let frame2Settled = false;
  const frame2Wait = mirrored.paceSubmittedWork().then(() => {
    frame2Settled = true;
  });
  await Promise.resolve();
  expect(resolvers).toHaveLength(2);
  expect(frame2Settled).toBe(false);
  resolvers[0]?.();
  await frame2Wait;
  expect(frame2Settled).toBe(true);

  // Calling paceSubmittedWork again with no new submit drains Frame 2's pending fence,
  // and releaseWaiters() unblocks it immediately (e.g. on primary device loss).
  let drainSettled = false;
  const drainWait = mirrored.paceSubmittedWork().then(() => {
    drainSettled = true;
  });
  await Promise.resolve();
  expect(resolvers).toHaveLength(2);
  expect(drainSettled).toBe(false);
  mirrored.releaseWaiters();
  await drainWait;
  expect(drainSettled).toBe(true);

  // After release, further calls settle immediately without touching the queue.
  mirrored.raw.submit_frame_words(0, new Uint8Array(0));
  await mirrored.paceSubmittedWork();
  expect(resolvers).toHaveLength(2);
});

it('frees the twin and destroys its stand-in target even when primary.free throws', () => {
  const memory = new ArrayBuffer(1024);
  const primary = fakeKernel(memory, 0);
  const twin = fakeKernel(memory, 512);
  let targetDestroyed = 0;
  twin.native_device = () => ({
    createTexture: () => ({
      width: 4,
      height: 4,
      destroy() {
        targetDestroyed += 1;
      },
    }),
  });
  primary.free = () => {
    throw new Error('context lost');
  };
  const mirrored = mirrorWasmWgpuKernel(
    primary as unknown as RawWasmWgpuKernel,
    twin as unknown as RawWasmWgpuKernel,
    () => memory,
    { width: 4, height: 4 },
  );
  expect(() => mirrored.raw.free()).toThrow('context lost');
  expect(twin.calls).toContain('free');
  expect(targetDestroyed).toBe(1);
});

it('copies staged buffers across separate primary and twin WASM memories without corrupting primary', () => {
  const primaryMemory = new ArrayBuffer(1024);
  const twinMemory = new ArrayBuffer(1024);
  const sentinel = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
  new Uint8Array(primaryMemory).set(sentinel, 512);
  const primary = fakeKernel(primaryMemory, 0);
  const twin = fakeKernel(twinMemory, 512);
  const mirrored = mirrorWasmWgpuKernel(
    primary as unknown as RawWasmWgpuKernel,
    twin as unknown as RawWasmWgpuKernel,
    () => primaryMemory,
    { width: 4, height: 4 },
    undefined,
    () => twinMemory,
  );
  new Uint8Array(primaryMemory).set([1, 2, 3, 4], 0);
  mirrored.raw.commit_scene_delta_len(4);
  new Uint32Array(primaryMemory, 64, 2).set([0x11223344, 0x55667788]);
  mirrored.raw.submit_frame_words(2, new Uint8Array([9, 8]));
  // Primary bytes at twin's offset (512) must remain untouched.
  expect([...new Uint8Array(primaryMemory, 512, 4)]).toEqual([...sentinel]);
  expect(twin.committed).toEqual([[1, 2, 3, 4]]);
  expect(twin.submitted).toEqual([{ words: [0x11223344, 0x55667788], uniforms: [9, 8] }]);
});

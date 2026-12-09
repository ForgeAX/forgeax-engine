import { expect, it } from 'vitest';
import {
  applyKernelJournalCall,
  decodeKernelJournal,
  encodeKernelJournal,
  isKernelJournal,
  journalWasmWgpuKernel,
} from '../wasm-wgpu-journal';
import type { RawWasmWgpuKernel } from '../wasm-wgpu-kernel';

const SURFACE = { width: 4, height: 4, format: 'rgba8unorm' };

/** A kernel stand-in that logs every state change with the bytes it saw in linear memory. */
function fakeKernel(memory: ArrayBuffer, base: number) {
  const log: string[] = [];
  const bytes = new Uint8Array(memory);
  let nextId = 1;
  return {
    log,
    ensure_delta_buffer: () => base,
    ensure_cmd_buffer: () => base + 64,
    cull_vp_ptr: () => base + 128,
    commit_scene_delta_len(length: number) {
      log.push(`delta:${[...bytes.subarray(base, base + length)].join(',')}`);
      return 1;
    },
    cull(...args: number[]) {
      log.push(`cull:${args.join(',')}:${new Float32Array(memory, base + 128, 16)[0]}`);
      return 0;
    },
    begin_frame(frame: number, width: number, height: number) {
      log.push(`begin:${frame}:${width}x${height}`);
    },
    submit_frame_words(words: number, uniforms: Uint8Array) {
      log.push(
        `submit:${[...new Uint32Array(memory, base + 64, words)].join(',')}:${[...uniforms].join(',')}`,
      );
      return 0;
    },
    create_buffer(size: number, usage: number, data: Uint8Array | null, label: string | null) {
      log.push(
        `create_buffer:${size}:${usage}:${data === null ? 'none' : [...data].join(',')}:${label}`,
      );
      return nextId++;
    },
    set_skin_joints(offset: number, joints: Float32Array) {
      log.push(`joints:${offset}:${joints.constructor.name}:${[...joints].join(',')}`);
    },
    set_pass_labels(labels: string[]) {
      log.push(`labels:${labels.join('|')}`);
    },
    copy_external_image_to_texture(id: number) {
      log.push(`external:${id}`);
    },
    gpu_memory_bytes: () => 7,
    resize_surface() {},
  };
}

function drive(raw: RawWasmWgpuKernel, memory: ArrayBuffer, frame: number): void {
  new Uint8Array(memory, raw.ensure_delta_buffer(3), 3).set([frame, 2, 3]);
  raw.commit_scene_delta_len(3);
  raw.begin_frame(frame, 4, 4);
  new Float32Array(memory, raw.cull_vp_ptr(), 16).fill(frame + 0.5);
  raw.cull(1, 2, 3, 4, 5, 0);
  new Uint32Array(memory, raw.ensure_cmd_buffer(2), 2).set([frame, 99]);
  raw.submit_frame_words(2, new Uint8Array([frame]));
}

it('re-executes a journal to the same kernel calls, staged memory included', () => {
  const memory = new ArrayBuffer(1024);
  const source = fakeKernel(memory, 0);
  const journaled = journalWasmWgpuKernel(
    source as unknown as RawWasmWgpuKernel,
    () => memory,
    1 << 20,
    SURFACE,
  );
  const raw = journaled.raw;
  expect(raw.create_buffer(8, 3, new Uint8Array([1, 2]), 'b')).toBe(1);
  raw.create_buffer(4, 1, null, null);
  // Larger than the encoder's first allocation.
  raw.create_buffer(200_000, 1, new Uint8Array(200_000).fill(7), 'large');
  raw.set_skin_joints?.(2, new Float32Array([0.25, 4]));
  raw.set_pass_labels?.(['shadow', 'lit']);
  // A query is answered by the kernel and leaves no trace.
  expect(raw.gpu_memory_bytes()).toBe(7);
  drive(raw, memory, 1);
  drive(raw, memory, 2);
  // Calls after the last submitted frame are not part of a capture.
  raw.create_buffer(1, 1, null, 'late');

  const encoded = journaled.encode();
  if (!encoded.ok) throw new Error(encoded.reason);
  expect(isKernelJournal(encoded.bytes)).toBe(true);
  const decoded = decodeKernelJournal(encoded.bytes);
  if (!decoded.ok) throw new Error(decoded.reason);
  expect(decoded.journal.surface).toEqual(SURFACE);

  const replayMemory = new ArrayBuffer(1024);
  const target = fakeKernel(replayMemory, 512);
  for (const call of decoded.journal.calls)
    applyKernelJournalCall(target as unknown as RawWasmWgpuKernel, () => replayMemory, call);
  expect(target.log).toEqual(source.log.slice(0, -1));
  expect(source.log.at(-1)).toBe('create_buffer:1:1:none:late');
  expect(target.log).toContain('joints:2:Float32Array:0.25,4');
});

it('drops the journal past its budget and refuses to encode', () => {
  const memory = new ArrayBuffer(1024);
  const source = fakeKernel(memory, 0);
  const journaled = journalWasmWgpuKernel(
    source as unknown as RawWasmWgpuKernel,
    () => memory,
    400,
    SURFACE,
  );
  drive(journaled.raw, memory, 1);
  expect(journaled.retainedBytes()).toBeGreaterThan(0);
  for (let frame = 2; frame < 8; frame++) drive(journaled.raw, memory, frame);
  expect(journaled.retainedBytes()).toBe(0);
  expect(journaled.encode()).toEqual({
    ok: false,
    reason: 'the kernel journal exceeded its budget of 400 bytes',
  });
  // The kernel itself keeps receiving every call.
  expect(source.log.filter((entry) => entry.startsWith('submit:')).length).toBe(7);
});

it('refuses a journal that saw a value which cannot leave the page', () => {
  const memory = new ArrayBuffer(1024);
  const source = fakeKernel(memory, 0);
  const journaled = journalWasmWgpuKernel(
    source as unknown as RawWasmWgpuKernel,
    () => memory,
    1 << 20,
    SURFACE,
  );
  journaled.raw.copy_external_image_to_texture?.(3, { video: true }, 2, 2);
  drive(journaled.raw, memory, 1);
  expect(source.log[0]).toBe('external:3');
  expect(journaled.encode()).toEqual({
    ok: false,
    reason: 'copy_external_image_to_texture received a value that cannot be journaled',
  });
});

it('reports a truncated journal instead of throwing', () => {
  const memory = new ArrayBuffer(1024);
  const journaled = journalWasmWgpuKernel(
    fakeKernel(memory, 0) as unknown as RawWasmWgpuKernel,
    () => memory,
    1 << 20,
    SURFACE,
  );
  drive(journaled.raw, memory, 1);
  const encoded = journaled.encode();
  if (!encoded.ok) throw new Error(encoded.reason);
  expect(decodeKernelJournal(encoded.bytes.subarray(0, encoded.bytes.byteLength - 5))).toEqual({
    ok: false,
    reason: 'the kernel journal is truncated',
  });
  expect(isKernelJournal(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(false);
});

it('leaves a destroy the kernel rejected out of the journal', () => {
  const memory = new ArrayBuffer(1024);
  const live = new Set<number>();
  const source = {
    ...fakeKernel(memory, 0),
    destroy_buffer(id: number) {
      if (!live.delete(id)) throw new Error('kernel-handle-stale-generation');
    },
  };
  const journaled = journalWasmWgpuKernel(
    source as unknown as RawWasmWgpuKernel,
    () => memory,
    1 << 20,
    SURFACE,
  );
  live.add(journaled.raw.create_buffer(8, 0x48, null, null));
  journaled.raw.destroy_buffer(1);
  const afterFirst = journaled.retainedBytes();
  expect(() => journaled.raw.destroy_buffer(1)).toThrow('kernel-handle-stale-generation');
  expect(journaled.retainedBytes()).toBe(afterFirst);
  drive(journaled.raw, memory, 1);

  const encoded = journaled.encode();
  if (!encoded.ok) throw new Error(encoded.reason);
  const decoded = decodeKernelJournal(encoded.bytes);
  if (!decoded.ok) throw new Error(decoded.reason);
  expect(decoded.journal.calls.filter((call) => call.name === 'destroy_buffer')).toHaveLength(1);
});

it('encodes a journal whose numeric values land on a buffer growth', () => {
  // Numbers dominate these calls, so the encoder's buffer grows while one is being written.
  const calls = Array.from({ length: 20_000 }, (_, index) => ({
    name: 'x',
    args: [index, index + 0.5, true],
  }));
  const decoded = decodeKernelJournal(encodeKernelJournal(SURFACE, calls));
  if (!decoded.ok) throw new Error(decoded.reason);
  expect(decoded.journal.calls).toHaveLength(calls.length);
  expect(decoded.journal.calls.at(-1)).toEqual(calls.at(-1));
});

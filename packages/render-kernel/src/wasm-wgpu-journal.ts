// A journal of the calls that build a kernel's state and frames, for capture where no WebGPU
// device exists to record.
//
// RHI Debug records the WebGPU calls an executor makes. On a WebGL2 host without WebGPU there
// is neither such a device nor room for a WebGPU twin (`wasm-wgpu-mirror.ts`). The journal keeps
// what a twin would have received, from kernel creation on, within a byte budget. Re-executing
// it on a WebGPU kernel elsewhere (Node on Dawn) under the recorder yields the tape. Because the
// whole frame sequence is re-executed, temporal history matches; past the budget the journal
// is dropped and a capture is refused, never approximated.

import type { RawWasmWgpuKernel, WasmWgpuKernelModule } from './wasm-wgpu-kernel';
import { createSurfaceStandIn, MIRRORED_KERNEL_CALLS } from './wasm-wgpu-mirror';

type Loose = (...args: unknown[]) => unknown;
type Methods = Record<string, Loose | undefined>;

/** One journaled value: plain data only, so a journal can leave the page. */
export type KernelJournalValue =
  | number
  | boolean
  | string
  | null
  | readonly string[]
  | { readonly array: 'u8' | 'u32' | 'f32'; readonly bytes: Uint8Array };

export interface KernelJournalCall {
  readonly name: string;
  readonly args: readonly KernelJournalValue[];
  /** Bytes the caller staged in linear memory for this call: delta, cull matrix or frame words. */
  readonly staged?: Uint8Array;
}

const MAGIC = 0x4a4b5846; // 'FXKJ' little-endian
const VERSION = 1;

/** Whether `bytes` is an encoded kernel journal rather than an RHI Debug tape. */
export function isKernelJournal(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) === MAGIC
  );
}

function journalValue(value: unknown): KernelJournalValue | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string')
    return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
    return value as string[];
  if (ArrayBuffer.isView(value)) {
    const array =
      value instanceof Float32Array ? 'f32' : value instanceof Uint32Array ? 'u32' : 'u8';
    if (array === 'u8' && !(value instanceof Uint8Array)) return undefined;
    return {
      array,
      bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice(),
    };
  }
  // A canvas, image, video or GPU object cannot be re-executed elsewhere.
  return undefined;
}

function valueBytes(value: KernelJournalValue): number {
  if (typeof value === 'string') return value.length * 2 + 8;
  if (value === null || typeof value !== 'object') return 8;
  if ('array' in value) return value.bytes.byteLength + 8;
  return value.reduce((sum, entry) => sum + entry.length * 2 + 8, 8);
}

export interface JournaledWasmWgpuKernel {
  /** The kernel to drive; its state-changing calls are journaled. */
  readonly raw: RawWasmWgpuKernel;
  /**
   * The journal up to and including the last submitted frame, or the reason there is none:
   * the budget was exceeded or a call carried a value that cannot leave the page.
   */
  encode():
    | { readonly ok: true; readonly bytes: Uint8Array }
    | { readonly ok: false; readonly reason: string };
  /** Bytes the journal holds now; zero once it was dropped. */
  retainedBytes(): number;
}

/**
 * Journals `primary`'s state-changing calls from now on, keeping at most `budgetBytes`. Start it
 * before the kernel receives its first call: a journal that misses a creation cannot be
 * re-executed.
 */
export function journalWasmWgpuKernel(
  primary: RawWasmWgpuKernel,
  memory: () => ArrayBuffer,
  budgetBytes: number,
  surface: { readonly width: number; readonly height: number; readonly format: string },
): JournaledWasmWgpuKernel {
  const first = primary as unknown as Methods;
  let calls: KernelJournalCall[] = [];
  let retained = 0;
  let dropped: string | undefined;
  /** Calls up to the last submitted frame; a capture never ends inside a frame. */
  let complete = 0;
  const drop = (reason: string): void => {
    dropped = reason;
    calls = [];
    retained = 0;
    complete = 0;
  };
  const record = (name: string, args: readonly unknown[], staged?: Uint8Array): void => {
    if (dropped !== undefined) return;
    const values: KernelJournalValue[] = [];
    let bytes = 16 + name.length * 2 + (staged?.byteLength ?? 0);
    for (const arg of args) {
      const value = journalValue(arg);
      if (value === undefined) {
        drop(`${name} received a value that cannot be journaled`);
        return;
      }
      values.push(value);
      bytes += valueBytes(value);
    }
    if (retained + bytes > budgetBytes) {
      drop(`the kernel journal exceeded its budget of ${budgetBytes} bytes`);
      return;
    }
    retained += bytes;
    calls.push(staged === undefined ? { name, args: values } : { name, args: values, staged });
  };
  const stagedCopy = (pointer: number, byteLength: number): Uint8Array =>
    new Uint8Array(memory(), pointer, byteLength).slice();
  const special: Methods = {
    commit_scene_delta_len(byteLength) {
      const length = byteLength as number;
      record(
        'commit_scene_delta_len',
        [length],
        stagedCopy(primary.ensure_delta_buffer(length), length),
      );
      return primary.commit_scene_delta_len(length);
    },
    cull(...args) {
      record('cull', args, stagedCopy(primary.cull_vp_ptr(), 64));
      return (first.cull as Loose).apply(primary, args);
    },
    submit_frame_words(wordLength, uniformData) {
      const words = wordLength as number;
      record(
        'submit_frame_words',
        [words, uniformData],
        stagedCopy(primary.ensure_cmd_buffer(words), words * 4),
      );
      const status = primary.submit_frame_words(words, uniformData as Uint8Array);
      complete = calls.length;
      return status;
    },
    resize_surface(width, height) {
      record('resize_surface', [width, height]);
      primary.resize_surface?.(width as number, height as number);
    },
    begin_frame(...args) {
      record('begin_frame', args);
      (first.begin_frame as Loose).apply(primary, args);
    },
  };
  const raw = new Proxy(primary, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof key !== 'string' || typeof value !== 'function') return value;
      const own = special[key];
      if (own !== undefined) return own;
      if (!MIRRORED_KERNEL_CALLS.has(key)) return (value as Loose).bind(target);
      return (...args: unknown[]): unknown => {
        // Journal before the call: it may grow linear memory and detach a view argument.
        const callsBefore = calls.length;
        const retainedBefore = retained;
        record(key, args);
        try {
          return (value as Loose).apply(target, args);
        } catch (cause) {
          // The kernel validates a destroy or a buffer write before it changes anything, so a
          // rejected one left no state behind and re-executing it would only fail again.
          if (
            (key.startsWith('destroy_') || key === 'write_buffer') &&
            calls.length === callsBefore + 1
          ) {
            calls.length = callsBefore;
            retained = retainedBefore;
          }
          throw cause;
        }
      };
    },
  });
  return {
    raw,
    retainedBytes: () => retained,
    encode() {
      if (dropped !== undefined) return { ok: false, reason: dropped };
      if (complete === 0) return { ok: false, reason: 'no frame was submitted yet' };
      return { ok: true, bytes: encodeKernelJournal(surface, calls.slice(0, complete)) };
    },
  };
}

export interface KernelJournal {
  readonly surface: { readonly width: number; readonly height: number; readonly format: string };
  readonly calls: readonly KernelJournalCall[];
}

class Writer {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  private length = 0;
  private reserve(count: number): number {
    if (this.length + count > this.bytes.byteLength) {
      let capacity = this.bytes.byteLength * 2;
      while (capacity < this.length + count) capacity *= 2;
      const next = new Uint8Array(capacity);
      next.set(this.bytes.subarray(0, this.length));
      this.bytes = next;
      this.view = new DataView(next.buffer);
    }
    const at = this.length;
    this.length += count;
    return at;
  }
  // Reserve before reading `this.view`: growing replaces it.
  u8(value: number): void {
    const at = this.reserve(1);
    this.view.setUint8(at, value);
  }
  u32(value: number): void {
    const at = this.reserve(4);
    this.view.setUint32(at, value, true);
  }
  f64(value: number): void {
    const at = this.reserve(8);
    this.view.setFloat64(at, value, true);
  }
  blob(value: Uint8Array): void {
    this.u32(value.byteLength);
    // Reserve first: growing replaces `this.bytes`.
    const at = this.reserve(value.byteLength);
    this.bytes.set(value, at);
  }
  text(value: string): void {
    this.blob(new TextEncoder().encode(value));
  }
  finish(): Uint8Array {
    return this.bytes.slice(0, this.length);
  }
}

const ARRAY_KINDS = ['u8', 'u32', 'f32'] as const;

export function encodeKernelJournal(
  surface: KernelJournal['surface'],
  calls: readonly KernelJournalCall[],
): Uint8Array {
  const out = new Writer();
  out.u32(MAGIC);
  out.u32(VERSION);
  out.u32(surface.width);
  out.u32(surface.height);
  out.text(surface.format);
  out.u32(calls.length);
  for (const call of calls) {
    out.text(call.name);
    out.u8(call.args.length);
    for (const arg of call.args) {
      if (arg === null) out.u8(0);
      else if (typeof arg === 'number') {
        out.u8(1);
        out.f64(arg);
      } else if (typeof arg === 'boolean') out.u8(arg ? 3 : 2);
      else if (typeof arg === 'string') {
        out.u8(4);
        out.text(arg);
      } else if ('array' in arg) {
        out.u8(5 + ARRAY_KINDS.indexOf(arg.array));
        out.blob(arg.bytes);
      } else {
        out.u8(8);
        out.u32(arg.length);
        for (const entry of arg) out.text(entry);
      }
    }
    if (call.staged === undefined) out.u8(0);
    else {
      out.u8(1);
      out.blob(call.staged);
    }
  }
  return out.finish();
}

export function decodeKernelJournal(
  bytes: Uint8Array,
):
  | { readonly ok: true; readonly journal: KernelJournal }
  | { readonly ok: false; readonly reason: string } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const need = (count: number): number => {
    if (at + count > bytes.byteLength) throw new RangeError('truncated');
    const start = at;
    at += count;
    return start;
  };
  const u8 = (): number => view.getUint8(need(1));
  const u32 = (): number => view.getUint32(need(4), true);
  const blob = (): Uint8Array => {
    const length = u32();
    const start = need(length);
    return bytes.slice(start, start + length);
  };
  const text = (): string => new TextDecoder().decode(blob());
  try {
    if (u32() !== MAGIC) return { ok: false, reason: 'not a kernel journal' };
    const version = u32();
    if (version !== VERSION)
      return { ok: false, reason: `kernel journal version ${version} is not supported` };
    const surface = { width: u32(), height: u32(), format: text() };
    const count = u32();
    const calls: KernelJournalCall[] = [];
    for (let index = 0; index < count; index++) {
      const name = text();
      const args: KernelJournalValue[] = [];
      for (let remaining = u8(); remaining > 0; remaining--) {
        const tag = u8();
        if (tag === 0) args.push(null);
        else if (tag === 1) args.push(view.getFloat64(need(8), true));
        else if (tag === 2 || tag === 3) args.push(tag === 3);
        else if (tag === 4) args.push(text());
        else if (tag >= 5 && tag <= 7)
          args.push({ array: ARRAY_KINDS[tag - 5] as 'u8' | 'u32' | 'f32', bytes: blob() });
        else if (tag === 8) {
          const entries: string[] = [];
          for (let left = u32(); left > 0; left--) entries.push(text());
          args.push(entries);
        } else return { ok: false, reason: `unknown value tag ${tag}` };
      }
      calls.push(u8() === 1 ? { name, args, staged: blob() } : { name, args });
    }
    return { ok: true, journal: { surface, calls } };
  } catch {
    return { ok: false, reason: 'the kernel journal is truncated' };
  }
}

function liveValue(value: KernelJournalValue): unknown {
  if (value === null || typeof value !== 'object' || !('array' in value)) return value;
  const { bytes } = value;
  // A fresh buffer keeps the element alignment the typed array needs.
  const copy = bytes.slice();
  if (value.array === 'u32') return new Uint32Array(copy.buffer, 0, copy.byteLength / 4);
  if (value.array === 'f32') return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
  return copy;
}

/**
 * Applies one journaled call to `target`, a WebGPU kernel created for re-execution. The caller
 * binds the surface stand-in (`set_host_surface_texture`) and decides where a capture starts.
 */
export function applyKernelJournalCall(
  target: RawWasmWgpuKernel,
  memory: () => ArrayBuffer,
  call: KernelJournalCall,
): void {
  const methods = target as unknown as Methods;
  const args = call.args.map(liveValue);
  const stage = (pointer: number): void => {
    if (call.staged !== undefined) new Uint8Array(memory()).set(call.staged, pointer);
  };
  if (call.name === 'commit_scene_delta_len') {
    stage(target.ensure_delta_buffer(args[0] as number));
    target.commit_scene_delta_len(args[0] as number);
    return;
  }
  if (call.name === 'cull') {
    stage(target.cull_vp_ptr());
    (methods.cull as Loose).apply(target, args);
    return;
  }
  if (call.name === 'submit_frame_words') {
    stage(target.ensure_cmd_buffer(args[0] as number));
    target.submit_frame_words(args[0] as number, args[1] as Uint8Array);
    return;
  }
  // The re-executing kernel has no canvas; its caller resizes the stand-in texture.
  if (call.name === 'resize_surface') return;
  const method = methods[call.name];
  if (method === undefined) throw new Error(`the kernel has no ${call.name}`);
  method.apply(target, args);
}

/**
 * Re-executes a journal on a fresh headless WebGPU kernel of `mod`. `deviceCreated` receives
 * the device before the kernel creates a resource, which is where a recorder attaches.
 * `beforeFinalFrame` runs after the second to last frame was submitted and before any call of
 * the last one; `afterFinalFrame` after the last frame was submitted. The kernel is freed
 * before this returns.
 */
export async function reexecuteKernelJournal(
  mod: WasmWgpuKernelModule,
  journal: KernelJournal,
  hooks: {
    deviceCreated(device: GPUDevice): void | Promise<void>;
    beforeFinalFrame(): void | Promise<void>;
    afterFinalFrame(): void | Promise<void>;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (mod.createWasmWgpuKernelForCanvas === undefined)
    return { ok: false, reason: 'this render-wasm payload cannot create a device-owning kernel' };
  const submits: number[] = [];
  journal.calls.forEach((call, index) => {
    if (call.name === 'submit_frame_words') submits.push(index);
  });
  if (submits.length === 0) return { ok: false, reason: 'the kernel journal holds no frame' };
  const finalFrameStart = submits.length === 1 ? 0 : (submits[submits.length - 2] as number) + 1;
  let kernel: RawWasmWgpuKernel;
  try {
    kernel = await mod.createWasmWgpuKernelForCanvas(
      null,
      'webgpu',
      () => {},
      (device) => hooks.deviceCreated(device),
      false,
    );
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
  const memory = (): ArrayBuffer => mod.kernelWasmMemory().buffer;
  let target: GPUTexture | undefined;
  try {
    const device = kernel.native_device?.() as GPUDevice | undefined;
    if (device === undefined || kernel.set_host_surface_texture === undefined)
      return { ok: false, reason: 'the re-executing kernel has no WebGPU device' };
    const bind = (width: number, height: number): void => {
      const next = createSurfaceStandIn(device, journal.surface.format, width, height);
      kernel.set_host_surface_texture?.(next);
      target?.destroy();
      target = next;
    };
    bind(journal.surface.width, journal.surface.height);
    for (let index = 0; index < journal.calls.length; index++) {
      if (index === finalFrameStart) await hooks.beforeFinalFrame();
      const call = journal.calls[index] as KernelJournalCall;
      if (call.name === 'resize_surface') bind(call.args[0] as number, call.args[1] as number);
      applyKernelJournalCall(kernel, memory, call);
    }
    await hooks.afterFinalFrame();
    return { ok: true };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    kernel.free();
    target?.destroy();
  }
}

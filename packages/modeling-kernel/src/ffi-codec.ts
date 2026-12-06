import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

/** Shared UTF-8 encoder/decoder instances for modeling-kernel FFI codecs. */
export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

/** Align a byte count or linear-memory offset up to a 4-byte boundary (unsigned 32-bit). */
export function align4(n: number): number {
  return ((n + 3) & ~3) >>> 0;
}

/** Align a byte count or linear-memory offset up to an 8-byte boundary (unsigned 32-bit). */
export function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

/** JSON reviver restoring non-finite numeric sentinels emitted by Rust JSON payloads. */
export function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

/** JSON serializer encoding non-finite numbers as sentinel strings understood by Rust decoders. */
export function stringifyWithNonFinite(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'number' && !Number.isFinite(v)) {
      if (Number.isNaN(v)) return 'NaN';
      return v > 0 ? 'Infinity' : '-Infinity';
    }
    return v;
  });
}

/** Resolve the loaded exports without allocating a success Result or initializing WASM. */
export function requireLoadedWasm(
  field = 'backend',
  reason = 'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
): ModelingKernelWasmExports | KernelError {
  const wasm = getModelingKernelWasm();
  return wasm ?? new KernelError('kernel-capability-unavailable', field, reason);
}

/** Ensure the bundled modeling-kernel WASM is loaded and return its exports. */
export function requireWasm(op?: string): ModelingKernelWasmExports | KernelError {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return new KernelError('kernel-capability-unavailable', 'backend', String(cause));
  }
  if (op !== undefined) {
    return requireLoadedWasm('wasm', `call initModelingKernelWasm() before using ${op}`);
  }
  return requireLoadedWasm();
}

/** Reserve at least `bytes` in the native scratch buffer, aligned to 8 bytes. */
export function allocScratch(wasm: ModelingKernelWasmExports, bytes: number): number {
  return align8(wasm.mk_scratch_ensure(bytes + 16));
}

/** Copy `data` into WASM linear memory at `ptr` (no-op when `data` is empty). */
export function writeBytes(wasm: ModelingKernelWasmExports, ptr: number, data: Uint8Array): void {
  if (data.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  }
}

/** Stage `data` into the 8-byte-aligned native scratch area; returns 0 for empty input. */
export function stageBytes(wasm: ModelingKernelWasmExports, data: Uint8Array): number {
  if (data.byteLength === 0) return 0;
  const src = data.buffer === wasm.memory.buffer ? data.slice() : data;
  const ptr = align8(wasm.mk_scratch_ensure(src.byteLength + 16));
  new Uint8Array(wasm.memory.buffer, ptr, src.byteLength).set(src);
  return ptr;
}

const EMPTY_BLOB = new Uint8Array(0);

function borrowLastBlob(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return len > 0 ? new Uint8Array(wasm.memory.buffer, ptr, len) : EMPTY_BLOB;
}

/** Copy the kernel's last output blob into storage owned by the caller. */
export function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  return borrowLastBlob(wasm).slice();
}

/** Decode the kernel's last output blob as UTF-8 text. */
export function readLastBlobText(wasm: ModelingKernelWasmExports): string {
  return textDecoder.decode(borrowLastBlob(wasm));
}

/** Decode the kernel's last output blob as JSON with non-finite number revival. */
export function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  return JSON.parse(readLastBlobText(wasm), reviveNumber) as T;
}

/** Decode a `[u32 jsonLen][utf8 json][binary payload]` response blob. */
export function readJsonAndPayload<T>(wasm: ModelingKernelWasmExports): {
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const raw = borrowLastBlob(wasm);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as T;
  const payload = raw.slice(4 + jsonLen);
  return { meta, payload };
}

/** Little-endian binary encoder used to build FFI request packets. */
export class BinWriter {
  private buf: Uint8Array;
  private dv: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(Math.max(16, initialCapacity));
    this.dv = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let next = this.buf.byteLength;
    while (next < needed) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.dv = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos] = v & 0xff;
    this.pos += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.dv.setUint16(this.pos, v >>> 0, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.dv.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  u64(v: bigint): void {
    this.ensure(8);
    this.dv.setBigUint64(this.pos, v, true);
    this.pos += 8;
  }

  f64(v: number): void {
    this.ensure(8);
    this.dv.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  p2(p: readonly [number, number]): void {
    this.f64(p[0]);
    this.f64(p[1]);
  }

  p3(p: readonly [number, number, number]): void {
    this.f64(p[0]);
    this.f64(p[1]);
    this.f64(p[2]);
  }

  vec3(v: readonly [number, number, number]): void {
    this.f64(v[0]);
    this.f64(v[1]);
    this.f64(v[2]);
  }

  frame(f: {
    readonly o: readonly [number, number, number];
    readonly x: readonly [number, number, number];
    readonly y: readonly [number, number, number];
    readonly z: readonly [number, number, number];
  }): void {
    this.p3(f.o);
    this.p3(f.x);
    this.p3(f.y);
    this.p3(f.z);
  }

  bytes(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    this.ensure(data.byteLength);
    this.buf.set(data, this.pos);
    this.pos += data.byteLength;
  }

  bytesWithU32Len(data: Uint8Array): void {
    this.u32(data.byteLength);
    this.bytes(data);
  }

  f32Array(a: Float32Array): void {
    this.bytes(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  }

  f64Array(a: Float64Array): void {
    this.bytes(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  }

  u32Array(a: Uint32Array): void {
    this.bytes(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  }

  i32Array(vals: ArrayLike<number>): void {
    if (vals instanceof Int32Array) {
      this.bytes(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
      return;
    }
    const n = vals.length;
    if (n === 0) return;
    this.ensure(n * 4);
    for (let i = 0; i < n; i++) {
      this.dv.setInt32(this.pos, (vals[i] as number) | 0, true);
      this.pos += 4;
    }
  }

  str(s: string): void {
    const encoded = textEncoder.encode(s);
    this.u32(encoded.byteLength);
    this.bytes(encoded);
  }

  optStr(s: string | undefined): void {
    if (s === undefined) {
      this.u8(0);
    } else {
      this.u8(1);
      this.str(s);
    }
  }

  pad8(): void {
    const rem = this.pos & 7;
    if (rem === 0) return;
    const pad = 8 - rem;
    this.ensure(pad);
    this.buf.fill(0, this.pos, this.pos + pad);
    this.pos += pad;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** Little-endian binary decoder used to read FFI response packets. */
export class BinReader {
  private readonly bytes: Uint8Array;
  private readonly dv: DataView;
  private pos: number;

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = offset;
  }

  u8(): number {
    const v = this.dv.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  u32(): number {
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    const v = this.dv.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  f64(): number {
    const v = this.dv.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  p2(): [number, number] {
    return [this.f64(), this.f64()];
  }

  p3(): [number, number, number] {
    return [this.f64(), this.f64(), this.f64()];
  }

  frame(): {
    readonly o: [number, number, number];
    readonly x: [number, number, number];
    readonly y: [number, number, number];
    readonly z: [number, number, number];
  } {
    return { o: this.p3(), x: this.p3(), y: this.p3(), z: this.p3() };
  }

  slice(len: number): Uint8Array {
    const sub = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return sub;
  }

  skip(n: number): void {
    this.pos += n;
  }

  skipPad8(): void {
    const rem = this.pos & 7;
    if (rem !== 0) this.pos += 8 - rem;
  }
}

/** Decode a JSON response only after the kernel accepts the request. */
export function jsonBlobResult<T>(
  wasm: ModelingKernelWasmExports,
  status: number,
): KernelResult<T> {
  return status < 0 ? err(readKernelError(wasm)) : ok(readLastBlobJson<T>(wasm));
}

export type DomainOutcome<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** Status 1 carries a domain diagnostic. A negative status carries the C ABI error. */
export function domainBlobResult<T, E>(
  wasm: ModelingKernelWasmExports,
  status: number,
  decode: (bytes: Uint8Array) => T,
  decodeError: (wasm: ModelingKernelWasmExports) => E,
): KernelResult<DomainOutcome<T, E>> {
  if (status < 0) return err(readKernelError(wasm));
  return status === 1
    ? ok({ ok: false, error: decodeError(wasm) })
    : ok({ ok: true, value: decode(readLastBlobBytes(wasm)) });
}

export function concatPackets(parts: readonly Uint8Array[]): Uint8Array {
  let bytes = 0;
  for (let i = 0; i < parts.length; i++) bytes += (parts[i] as Uint8Array).byteLength;
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as Uint8Array;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Encode a length-prefixed string padded to an 8-byte boundary. */
export function encodeUtf8String(value: string): Uint8Array {
  const bytes = textEncoder.encode(value);
  const out = new Uint8Array(align8(4 + bytes.byteLength));
  new DataView(out.buffer).setUint32(0, bytes.byteLength, true);
  out.set(bytes, 4);
  return out;
}

export function readU64Le(bytes: Uint8Array, offset = 0): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, true);
}

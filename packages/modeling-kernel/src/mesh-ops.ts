import type { RustEditMesh } from './edit-mesh';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Stable op IDs shared between `packages/modeling-kernel-wasm/src/mesh_ops.rs` and TS callers. */
export const RUST_MESH_OP_IDS = {
  PING: 0,
  WELD_EDGES: 1,
  SUPPORT_LOOPS: 2,
  CAGE: 3,
  LAYER: 4,
  PATH_EXTRUDE: 5,
  STRANDS: 6,
  SNAP_TO_LIMIT: 7,
  HOLE: 8,
  KNIFE: 9,
  SHEET: 10,
  PIPE_NETWORK: 11,
} as const;

export type RustMeshOpId = (typeof RUST_MESH_OP_IDS)[keyof typeof RUST_MESH_OP_IDS];

/** Growable little-endian binary writer matching Rust `ops::packet::BinReader`. */
export class PacketWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(Math.max(32, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  u8(value: number): this {
    this.ensure(1);
    this.buf[this.pos++] = value & 0xff;
    return this;
  }

  bool(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  u32(value: number): this {
    this.ensure(4);
    this.view.setUint32(this.pos, value >>> 0, true);
    this.pos += 4;
    return this;
  }

  i32(value: number): this {
    this.ensure(4);
    this.view.setInt32(this.pos, value | 0, true);
    this.pos += 4;
    return this;
  }

  f64(value: number): this {
    this.ensure(8);
    this.view.setFloat64(this.pos, value, true);
    this.pos += 8;
    return this;
  }

  vec2(value: readonly [number, number]): this {
    return this.f64(value[0]).f64(value[1]);
  }

  vec3(value: readonly [number, number, number]): this {
    return this.f64(value[0]).f64(value[1]).f64(value[2]);
  }

  string(value: string): this {
    const encoded = textEncoder.encode(value);
    this.u32(encoded.length);
    this.ensure(encoded.length);
    this.buf.set(encoded, this.pos);
    this.pos += encoded.length;
    return this;
  }

  optString(value: string | undefined): this {
    if (value === undefined) return this.bool(false);
    return this.bool(true).string(value);
  }

  optF64(value: number | undefined): this {
    if (value === undefined) return this.bool(false);
    return this.bool(true).f64(value);
  }

  optI32(value: number | undefined): this {
    if (value === undefined) return this.bool(false);
    return this.bool(true).i32(value);
  }

  optU32(value: number | undefined): this {
    if (value === undefined) return this.bool(false);
    return this.bool(true).u32(value);
  }

  optVec3(value: readonly [number, number, number] | undefined): this {
    if (value === undefined) return this.bool(false);
    return this.bool(true).vec3(value);
  }

  vecI32(values: ArrayLike<number>): this {
    this.u32(values.length);
    this.ensure(values.length * 4);
    for (let i = 0; i < values.length; i++) {
      this.view.setInt32(this.pos, (values[i] ?? 0) | 0, true);
      this.pos += 4;
    }
    return this;
  }

  vecU32(values: ArrayLike<number>): this {
    this.u32(values.length);
    this.ensure(values.length * 4);
    for (let i = 0; i < values.length; i++) {
      this.view.setUint32(this.pos, (values[i] ?? 0) >>> 0, true);
      this.pos += 4;
    }
    return this;
  }

  vecF64(values: ArrayLike<number>): this {
    this.u32(values.length);
    this.ensure(values.length * 8);
    for (let i = 0; i < values.length; i++) {
      this.view.setFloat64(this.pos, values[i] ?? 0, true);
      this.pos += 8;
    }
    return this;
  }

  bytes(data: Uint8Array): this {
    this.u32(data.length);
    this.ensure(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
    return this;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

export interface RustMeshOpDiagnosticPacket {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface RustMeshOpErrorPacket {
  readonly code: string;
  readonly expected: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly hint?: string | null;
}

export interface RustMeshOpNewNames {
  readonly tags?: readonly string[];
  readonly labels?: readonly string[];
  readonly roles?: readonly string[];
  readonly materials?: readonly string[];
}

export interface RustMeshOpOkPacket {
  readonly ok: true;
  readonly roles: Readonly<Record<string, number>>;
  readonly diagnostics: readonly RustMeshOpDiagnosticPacket[];
  readonly repair?: Readonly<Record<string, unknown>>;
  readonly extra?: unknown;
  readonly newNames?: RustMeshOpNewNames;
}

export interface RustMeshOpErrPacket {
  readonly ok: false;
  readonly error: RustMeshOpErrorPacket;
}

export type RustMeshOpPacketResponse = RustMeshOpOkPacket | RustMeshOpErrPacket;

/** Execute a packet-dispatched Rust mesh operator on `mesh` and decode its JSON outcome. */
export function rustExecMeshOpPacket(
  mesh: RustEditMesh,
  opId: RustMeshOpId | number,
  payload: Uint8Array,
): KernelResult<RustMeshOpPacketResponse> {
  const wasm = mesh.wasm;
  let ptr = 0;
  if (payload.byteLength > 0) {
    ptr = wasm.mk_scratch_ensure(payload.byteLength);
    new Uint8Array(wasm.memory.buffer, ptr, payload.byteLength).set(payload);
  }
  const status = wasm.mk_mesh_op_exec(mesh.rawHandle, opId >>> 0, ptr, payload.byteLength);
  mesh.syncAfterExternalWrite();
  if (status < 0) return err(readKernelError(wasm));
  const blobPtr = wasm.mk_last_blob_ptr();
  const blobLen = wasm.mk_last_blob_len();
  const json = textDecoder.decode(new Uint8Array(wasm.memory.buffer, blobPtr, blobLen));
  try {
    return ok(JSON.parse(json) as RustMeshOpPacketResponse);
  } catch (cause) {
    return err(
      new KernelError(
        'kernel-invalid-value',
        'mesh_op_packet',
        `failed to parse Rust mesh op packet JSON: ${String(cause)}`,
      ),
    );
  }
}

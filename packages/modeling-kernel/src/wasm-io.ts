import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import {
  ATTRIBUTE_FORMATS,
  type AttributeFormat,
  type AttributeKey,
  CANONICAL_ATTRIBUTE_KEYS,
  formatArrayCtor,
  type OutputMode,
  PRIMITIVE_TOPOLOGIES,
  type PrimitiveTopology,
  type RawAttributeChannels,
  type RawMeshData,
  type RawSubmesh,
  type VertexLayoutDeclaration,
} from './layout';
import { err, type KernelResult, ok, readKernelError } from './result';

type ScratchInput = Int32Array | Uint8Array;
type NumericView = ArrayBufferView & ArrayLike<number>;

/** Snapshot an ABI output before any later call can reuse scratch or grow memory. */
export function copyScratch<T extends ScratchArray | Uint16Array | BigUint64Array>(
  wasm: ModelingKernelWasmExports,
  View: new (buffer: ArrayBufferLike, offset: number, count: number) => T,
  offset: number,
  count: number,
): T {
  return new View(wasm.memory.buffer, offset, count).slice() as T;
}

/** Test the caller's full byte span before a reservation can move the native scratch Vec. */
export function overlapsScratch(
  offset: number,
  length: number,
  base: number,
  bytes: number,
): boolean {
  return offset < base + bytes && offset + length > base;
}

export type ScratchArray = Int32Array | Uint32Array | Float32Array | Float64Array | Uint8Array;

/** Borrow live arena views and stage each distinct external input once before calling Rust. */
export function stageReadOnlyChannels(
  wasm: ModelingKernelWasmExports,
  fields: readonly ScratchArray[],
  tailBytes: number,
) {
  const scratch = wasm.mk_scratch_ensure(0);
  const memory = wasm.memory.buffer;
  const spans = new Map<ScratchArray, [number, number]>();
  let maxBytes = tailBytes + 7;
  for (const field of fields) {
    if (spans.has(field)) continue;
    spans.set(field, [field.byteOffset, field.length]);
    maxBytes += (field.byteLength + 7) & ~7;
  }
  const toCopy: { bytes: Uint8Array; span: [number, number] }[] = [];
  let size = 0;
  for (const [field, span] of spans) {
    if (
      field.buffer === memory &&
      !overlapsScratch(field.byteOffset, field.byteLength, scratch, maxBytes)
    )
      continue;
    const bytes = new Uint8Array(field.buffer, field.byteOffset, field.byteLength);
    // Growing the scratch Vec can invalidate its old contents even when the WASM buffer survives.
    toCopy.push({ bytes: field.buffer === memory ? bytes.slice() : bytes, span });
    span[0] = size;
    size += (bytes.byteLength + 7) & ~7;
  }
  const base = ((wasm.mk_scratch_ensure(size + tailBytes + 7) + 7) & ~7) >>> 0;
  const target = new Uint8Array(wasm.memory.buffer);
  for (const { bytes, span } of toCopy) {
    span[0] += base;
    target.set(bytes, span[0]);
  }
  return { span: (field: ScratchArray) => spans.get(field) as [number, number], tail: base + size };
}

/** Stage one selection or bytecode before crossing the FFI. The returned view carries its original count. */
export function stageInput<T extends ScratchInput>(
  wasm: ModelingKernelWasmExports,
  View: {
    readonly BYTES_PER_ELEMENT: number;
    new (memory: ArrayBufferLike, offset: number, length: number): T;
    new (values: ArrayLike<number>): T;
  },
  values: ArrayLike<number>,
  prefix = 0,
  trailer = 0,
  minimum = View.BYTES_PER_ELEMENT,
): T {
  const count = values.length;
  const bytes = prefix + Math.max(minimum, count * View.BYTES_PER_ELEMENT) + trailer;
  const borrowed =
    ArrayBuffer.isView(values) && values.buffer === wasm.memory.buffer
      ? (values as NumericView)
      : undefined;
  const offset = borrowed?.byteOffset ?? 0;
  let source = values;
  if (borrowed && count) {
    // A caller can pass the scratch area itself. Growing its Rust Vec moves that area,
    // whereas a live mesh or image keeps its address across WebAssembly memory growth.
    const prior = wasm.mk_scratch_ensure(0);
    if (overlapsScratch(offset, borrowed.byteLength, prior, bytes)) source = new View(borrowed);
  }
  const ptr = wasm.mk_scratch_ensure(bytes) + prefix;
  const target = new View(wasm.memory.buffer, ptr, count);
  if (borrowed && source.length !== count) {
    const SourceView = borrowed.constructor as {
      new (memory: ArrayBufferLike, offset: number, count: number): NumericView;
    };
    source = new SourceView(wasm.memory.buffer, offset, count);
  }
  target.set(source);
  return target;
}

export function readBuiltMesh(
  wasm: ModelingKernelWasmExports,
  handle: bigint,
  owner: 'builder' | 'mesh',
  outputMode: OutputMode,
  materialSlotNames?: readonly string[],
): KernelResult<RawMeshData> {
  const editMesh = owner === 'mesh';
  const readMeta = editMesh ? wasm.mk_mesh_built_meta : wasm.mk_builder_built_meta;
  const metaPtr = wasm.mk_scratch_ensure(64);
  if (readMeta(handle, metaPtr) !== 0) {
    return err(readKernelError(wasm));
  }
  const metaU32 = new Uint32Array(wasm.memory.buffer, metaPtr, 16);
  const metaF32 = new Float32Array(wasm.memory.buffer, metaPtr + 40, 6);
  const vertexCount = metaU32[0] as number;
  const arrayStride = metaU32[1] as number;
  const layoutMask = metaU32[2] as number;
  const interleavedPtr = metaU32[3] as number;
  const interleavedByteLen = metaU32[4] as number;
  const indexKind = metaU32[5] as number;
  const indexPtr = metaU32[6] as number;
  const indexCount = metaU32[7] as number;
  const channelCount = metaU32[8] as number;
  const submeshCount = metaU32[9] as number;
  const aabb = metaF32.slice();

  // Copy final owned outputs out of WASM linear memory once (safe against future memory.grow).
  let interleaved: Float32Array | undefined;
  if (interleavedByteLen > 0) {
    const bytes = copyScratch(wasm, Uint8Array, interleavedPtr, interleavedByteLen);
    interleaved = new Float32Array(bytes.buffer);
  }

  let indices: Uint16Array | Uint32Array | undefined;
  if (indexKind === 1) {
    indices = copyScratch(wasm, Uint16Array, indexPtr, indexCount);
  } else if (indexKind === 2) {
    indices = copyScratch(wasm, Uint32Array, indexPtr, indexCount);
  }

  // Metadata queries overwrite the header scratch without growing WASM memory.
  let channels: RawAttributeChannels | undefined;
  if (channelCount > 0) {
    channels = {};
    const readChannel = editMesh
      ? wasm.mk_mesh_built_channel_meta
      : wasm.mk_builder_built_channel_meta;

    for (let i = 0; i < channelCount; i++) {
      readChannel(handle, i, metaPtr);
      const key = CANONICAL_ATTRIBUTE_KEYS[metaU32[0] as number] as AttributeKey;
      const fmt = ATTRIBUTE_FORMATS[metaU32[1] as number] as AttributeFormat;
      const ptr = metaU32[2] as number;
      const byteLen = metaU32[3] as number;
      const Ctor = formatArrayCtor(fmt);
      const copied = copyScratch(wasm, Uint8Array, ptr, byteLen);
      channels[key] = new Ctor(copied.buffer);
    }
  }

  const layoutLength = editMesh ? wasm.mk_mesh_built_layout_len : wasm.mk_builder_built_layout_len;
  const layoutLen = layoutLength(handle);
  const layout: VertexLayoutDeclaration[] = [];
  const readLayout = editMesh
    ? wasm.mk_mesh_built_layout_entry
    : wasm.mk_builder_built_layout_entry;

  for (let i = 0; i < layoutLen; i++) {
    readLayout(handle, i, metaPtr);
    layout.push({
      key: CANONICAL_ATTRIBUTE_KEYS[metaU32[0] as number] as AttributeKey,
      format: ATTRIBUTE_FORMATS[metaU32[1] as number] as AttributeFormat,
    });
  }

  const submeshes: RawSubmesh[] = [];
  const readSubmesh = editMesh
    ? wasm.mk_mesh_built_submesh_meta
    : wasm.mk_builder_built_submesh_meta;

  for (let i = 0; i < submeshCount; i++) {
    readSubmesh(handle, i, metaPtr);
    submeshes.push(
      Object.freeze({
        indexOffset: metaU32[0] as number,
        indexCount: metaU32[1] as number,
        vertexCount: metaU32[2] as number,
        topology: PRIMITIVE_TOPOLOGIES[metaU32[3] as number] as PrimitiveTopology,
        materialSlot: metaU32[4] as number,
      }),
    );
  }

  return ok(
    Object.freeze({
      backend: 'rust' as const,
      outputMode,
      vertexCount,
      arrayStride,
      layoutMask,
      layout: Object.freeze(layout),
      ...(interleaved === undefined ? {} : { interleaved }),
      ...(channels === undefined ? {} : { channels }),
      ...(indices === undefined ? {} : { indices }),
      submeshes: Object.freeze(submeshes),
      materialSlotNames: Object.freeze(
        materialSlotNames === undefined ? ['Default'] : [...materialSlotNames],
      ),
      aabb,
    }),
  );
}

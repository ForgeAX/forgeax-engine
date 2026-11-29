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
    const bytes = new Uint8Array(wasm.memory.buffer, interleavedPtr, interleavedByteLen).slice();
    interleaved = new Float32Array(bytes.buffer);
  }

  let indices: Uint16Array | Uint32Array | undefined;
  if (indexKind === 1) {
    indices = new Uint16Array(wasm.memory.buffer, indexPtr, indexCount).slice();
  } else if (indexKind === 2) {
    indices = new Uint32Array(wasm.memory.buffer, indexPtr, indexCount).slice();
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
      const copied = new Uint8Array(wasm.memory.buffer, ptr, byteLen).slice();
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

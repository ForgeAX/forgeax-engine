import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import {
  decodeFxbr,
  encodeFxbr,
  type RustBrepErrorPayload,
  type RustBrepShape,
  rustBrepAttachHandle,
  rustBrepGetCachedHandle,
} from './brep';
import { readLastBlobBytes, readLastBlobText, readU64Le, stageBytes } from './ffi-codec';
import { type KernelError, readKernelError } from './result';

export function readLastBlobDomainError(wasm: ModelingKernelWasmExports): RustBrepErrorPayload {
  return JSON.parse(readLastBlobText(wasm)) as RustBrepErrorPayload;
}

export function ensureShapeHandle(
  wasm: ModelingKernelWasmExports,
  shape: RustBrepShape,
): bigint | KernelError {
  const cached = rustBrepGetCachedHandle(shape);
  if (cached !== undefined) return cached;
  const fxbr = encodeFxbr(shape);
  const ptr = stageBytes(wasm, fxbr);
  const status = wasm.mk_brep_import_fxbr_unchecked(ptr, fxbr.byteLength);
  if (status < 0) return readKernelError(wasm);
  const handle = readU64Le(readLastBlobBytes(wasm));
  rustBrepAttachHandle(shape, handle);
  return handle;
}

export function decodeShapeEnvelope(blob: Uint8Array): RustBrepShape {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const shape = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  return shape;
}

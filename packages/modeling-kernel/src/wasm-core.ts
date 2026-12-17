import type {
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { KernelError } from './result';
import {
  detectModelingKernelWasmTier,
  getLoadedModelingKernelTier,
  liveModelingKernelArenaHandles,
  wasmSingletonState,
} from './wasm-state';

/**
 * WebAssembly 32-bit `u32` pointer/length returns arrive in JS as signed `i32`, becoming negative
 * once linear memory exceeds 2 GiB. Normalize pointer/length queries at the single FFI boundary.
 */
export function normalizeUnsignedPointerExports(
  raw: WebAssembly.Exports,
): ModelingKernelWasmExports {
  const base = raw as unknown as ModelingKernelWasmExports;
  return {
    ...base,
    mk_scratch_ensure: (minLen: number) => base.mk_scratch_ensure(minLen) >>> 0,
    mk_last_blob_ptr: () => base.mk_last_blob_ptr() >>> 0,
    mk_last_blob_len: () => base.mk_last_blob_len() >>> 0,
    mk_last_error_field_ptr: () => base.mk_last_error_field_ptr() >>> 0,
    mk_last_error_field_len: () => base.mk_last_error_field_len() >>> 0,
    mk_last_error_reason_ptr: () => base.mk_last_error_reason_ptr() >>> 0,
    mk_last_error_reason_len: () => base.mk_last_error_reason_len() >>> 0,
    mk_last_i32s_ptr: () => base.mk_last_i32s_ptr() >>> 0,
    mk_last_i32s_len: () => base.mk_last_i32s_len() >>> 0,
  };
}

/** Verify that upgrading an active `poly` instance to `full` will not orphan live arena handles. */
export function assertCanUpgradePolyToFull(): void {
  const state = wasmSingletonState();
  if (state.cachedExports === undefined) return;
  if (getLoadedModelingKernelTier() !== 'poly') return;
  const live = liveModelingKernelArenaHandles(state.cachedExports);
  if (live > 0) {
    throw new KernelError(
      'kernel-precondition',
      'tier',
      `Cannot upgrade modeling-kernel WASM from 'poly' to 'full' while ${live} arena handle(s) remain allocated; dispose active handles first or load the full modeling-kernel WASM tier upfront.`,
    );
  }
}

export function installWasmExports(
  raw: WebAssembly.Exports,
  explicit: boolean,
): ModelingKernelWasmExports {
  const state = wasmSingletonState();
  const exports = normalizeUnsignedPointerExports(raw);
  const nextTier: ModelingKernelWasmTier = detectModelingKernelWasmTier(exports);
  if (
    state.cachedExports !== undefined &&
    getLoadedModelingKernelTier() === 'poly' &&
    nextTier === 'full'
  ) {
    assertCanUpgradePolyToFull();
  }
  state.cachedExports = exports;
  state.cachedTier = nextTier;
  state.bundledLoad = undefined;
  state.bundledLoadTier = undefined;
  if (explicit) state.explicitInitialization = true;
  return exports;
}

export async function instantiateWasmFromSource(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
  explicit: boolean,
): Promise<ModelingKernelWasmExports> {
  const resolved = await source;
  if (typeof Response !== 'undefined' && resolved instanceof Response) {
    const result = await WebAssembly.instantiateStreaming(resolved, {});
    return installWasmExports(result.instance.exports, explicit);
  }
  const result = await WebAssembly.instantiate(resolved as BufferSource, {});
  return installWasmExports(result.instance.exports, explicit);
}

import type {
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { KernelError } from './result';
import {
  detectModelingKernelWasmTier,
  getLoadedModelingKernelTier,
  liveModelingKernelArenaHandles,
  probeModelingKernelProtocolInfo,
  wasmSingletonState,
} from './wasm-state';

const REQUIRED_CORE_EXPORTS = [
  'mk_scratch_ensure',
  'mk_last_blob_ptr',
  'mk_last_blob_len',
  'mk_last_error_field_ptr',
  'mk_last_error_field_len',
  'mk_last_error_reason_ptr',
  'mk_last_error_reason_len',
  'mk_last_i32s_ptr',
  'mk_last_i32s_len',
  'mk_live_meshes',
  'mk_live_builders',
  'mk_live_images',
  'mk_live_surfaces',
  'mk_protocol_invoke',
] as const;

/** Validate that a WebAssembly module implements the modeling-kernel core ABI and FXM1 protocol. */
export function validateKernelWasmExports(raw: WebAssembly.Exports): void {
  const record = raw as Record<string, unknown>;
  const missing: string[] = [];
  if (!(record.memory instanceof WebAssembly.Memory)) {
    missing.push('memory');
  }
  for (const name of REQUIRED_CORE_EXPORTS) {
    if (typeof record[name] !== 'function') {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new KernelError(
      'kernel-invalid-value',
      'wasm',
      `WebAssembly module is missing required modeling-kernel ABI export(s): ${missing.join(', ')}.`,
    );
  }
  const info = probeModelingKernelProtocolInfo(raw as Partial<ModelingKernelWasmExports>);
  if (info === undefined || info.protocol !== 'FXM1') {
    throw new KernelError(
      'kernel-invalid-value',
      'wasm',
      'WebAssembly module failed the modeling-kernel FXM1 protocol info probe.',
    );
  }
}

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

/** Verify that replacing the currently active WASM instance will not orphan live arena handles. */
export function assertCanReplaceWasmExports(operation: 'upgrade' | 'replace' = 'replace'): void {
  const state = wasmSingletonState();
  if (state.cachedExports === undefined) return;
  const live = liveModelingKernelArenaHandles(state.cachedExports);
  if (live > 0) {
    const currentTier = getLoadedModelingKernelTier() ?? 'poly';
    const field = operation === 'upgrade' ? 'tier' : 'handles';
    const detail =
      operation === 'upgrade'
        ? `Cannot upgrade modeling-kernel WASM from '${currentTier}' to 'full' while ${live} arena handle(s) remain allocated; dispose active handles first or load the full modeling-kernel WASM tier upfront.`
        : `Cannot replace modeling-kernel WASM while ${live} arena handle(s) remain allocated; dispose active handles first.`;
    throw new KernelError('kernel-precondition', field, detail);
  }
}

/** Verify that upgrading a non-`full` (`poly` or `partial`) instance to `full` will not orphan live arena handles. */
export function assertCanUpgradePolyToFull(): void {
  const state = wasmSingletonState();
  if (state.cachedExports === undefined) return;
  if (getLoadedModelingKernelTier() === 'full') return;
  assertCanReplaceWasmExports('upgrade');
}

export function installWasmExports(
  raw: WebAssembly.Exports,
  explicit: boolean,
): ModelingKernelWasmExports {
  validateKernelWasmExports(raw);
  const state = wasmSingletonState();
  const exports = normalizeUnsignedPointerExports(raw);
  const nextTier: ModelingKernelWasmTier = detectModelingKernelWasmTier(exports);
  if (state.cachedExports !== undefined) {
    const currentTier = getLoadedModelingKernelTier();
    if (!explicit && currentTier === 'full' && nextTier !== 'full') {
      return state.cachedExports;
    }
    assertCanReplaceWasmExports(
      currentTier !== 'full' && nextTier === 'full' ? 'upgrade' : 'replace',
    );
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

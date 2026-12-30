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

const REQUIRED_KERNEL_EXPORTS = [
  'mk_scratch_ensure',
  'mk_last_blob_ptr',
  'mk_last_blob_len',
  'mk_last_error_code',
  'mk_last_error_field_ptr',
  'mk_last_error_field_len',
  'mk_last_error_reason_ptr',
  'mk_last_error_reason_len',
  'mk_last_error_detail_ptr',
  'mk_last_error_detail_len',
  'mk_last_error_hint_ptr',
  'mk_last_error_hint_len',
  'mk_last_op_report_ptr',
  'mk_last_op_report_len',
  'mk_last_error_site_ptr',
  'mk_last_i32s_ptr',
  'mk_last_i32s_len',
  'mk_live_meshes',
  'mk_live_builders',
  'mk_live_images',
  'mk_live_surfaces',
  'mk_protocol_invoke',
  'mk_solid_live_count',
  'mk_solid_scope_push',
  'mk_solid_scope_select',
  'mk_solid_scope_pop',
  'mk_solid_drop',
  'mk_solid_box',
  'mk_solid_csg',
  'mk_solid_csg_mat',
  'mk_solid_bevel',
  'mk_solid_bevel_mat',
  'mk_solid_shell',
  'mk_solid_inspect',
  'mk_solid_materials',
  'mk_solid_project_box_uv',
  'mk_solid_export_render',
  'mk_solid_export_render_ext',
  'mk_mesh_built_slot_name',
  'mk_mesh_built_diag_len',
  'mk_mesh_built_diag',
] as const;

/** Validate that a WebAssembly module implements the unified modeling-kernel ABI and FXM1 protocol. */
export function validateKernelWasmExports(raw: WebAssembly.Exports): void {
  const record = raw as Record<string, unknown>;
  const missing: string[] = [];
  if (!(record.memory instanceof WebAssembly.Memory)) {
    missing.push('memory');
  }
  for (const name of REQUIRED_KERNEL_EXPORTS) {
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
 * once linear memory exceeds 2 GiB. Normalize pointer/length/scope queries at the single FFI boundary.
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
    mk_last_error_detail_ptr: () => base.mk_last_error_detail_ptr() >>> 0,
    mk_last_error_detail_len: () => base.mk_last_error_detail_len() >>> 0,
    mk_last_error_hint_ptr: () => base.mk_last_error_hint_ptr() >>> 0,
    mk_last_error_hint_len: () => base.mk_last_error_hint_len() >>> 0,
    mk_last_op_report_ptr: () => base.mk_last_op_report_ptr() >>> 0,
    mk_last_op_report_len: () => base.mk_last_op_report_len() >>> 0,
    mk_last_error_site_ptr: () => base.mk_last_error_site_ptr() >>> 0,
    mk_last_i32s_ptr: () => base.mk_last_i32s_ptr() >>> 0,
    mk_last_i32s_len: () => base.mk_last_i32s_len() >>> 0,
    mk_solid_scope_push: () => base.mk_solid_scope_push() >>> 0,
    mk_solid_scope_select: (scopeId: number) => base.mk_solid_scope_select(scopeId) >>> 0,
    mk_solid_scope_pop: (token: number, keepPtr: number, keepCount: number) =>
      base.mk_solid_scope_pop(token, keepPtr, keepCount) >>> 0,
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

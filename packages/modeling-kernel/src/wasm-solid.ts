import type {
  ModelingKernelCoreWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { errorCodeFromId, KernelError } from './result';
import { assertCanReplaceSolidWasmExports, installSolidWasmExports } from './wasm-core';
import {
  getLoadedModelingKernelTier,
  isModelingKernelExplicitlyInitialized,
  registerModelingKernelWasmEnsurer,
  unloadModelingKernelSolidWasm,
  unloadModelingKernelWasm,
  wasmSingletonState,
} from './wasm-state';

export type { ModelingKernelCoreWasmExports, ModelingKernelWasmTier };
export {
  getLoadedModelingKernelTier,
  isModelingKernelExplicitlyInitialized,
  registerModelingKernelWasmEnsurer,
  unloadModelingKernelSolidWasm,
  unloadModelingKernelWasm,
};

/** 9 semantic direction bitmask + sharp-edge filter for `mk_solid_*` ops (Y-up, +Z front). */
export const SOLID_DIR = {
  TOP: 1 << 0,
  BOTTOM: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  FRONT: 1 << 4,
  BACK: 1 << 5,
  SIDES: 1 << 6,
  VERTICAL: 1 << 7,
  ALL: 1 << 8,
  SHARP_ONLY: 1 << 9,
} as const;

export const SOLID_FLAG_CONSUME = 1 << 0;
export const SOLID_FLAG_TRS_PIVOT = 1 << 1;

/** Return the active `runtime-core` solid exports (coexists cleanly with `poly`/`full` exports). */
export function getModelingKernelSolidWasm(): ModelingKernelCoreWasmExports | undefined {
  return wasmSingletonState().solidCachedExports;
}

/** Return active solid exports, invoking any registered Node solid ensurer when uninitialized. */
export function ensureModelingKernelSolidWasm(): ModelingKernelCoreWasmExports | undefined {
  const state = wasmSingletonState();
  if (state.solidCachedExports !== undefined) return state.solidCachedExports;
  return state.solidDefaultEnsurer?.();
}

/** Instantiate the lean `runtime-core` WASM tier synchronously from caller-supplied bytes. */
export function initModelingKernelSolidWasmSync(
  bytes: BufferSource,
): ModelingKernelCoreWasmExports {
  assertCanReplaceSolidWasmExports();
  const mod = new WebAssembly.Module(bytes);
  return installSolidWasmExports(new WebAssembly.Instance(mod, {}).exports, true);
}

export function initBundledModelingKernelSolidWasmSync(
  bytes: BufferSource,
): ModelingKernelCoreWasmExports {
  const existing = getModelingKernelSolidWasm();
  if (existing !== undefined) return existing;
  const mod = new WebAssembly.Module(bytes);
  return installSolidWasmExports(new WebAssembly.Instance(mod, {}).exports, false);
}

/** Async instantiation of the lean `runtime-core` WASM tier from bytes or a `Response`. */
export async function initModelingKernelSolidWasm(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
): Promise<ModelingKernelCoreWasmExports> {
  assertCanReplaceSolidWasmExports();
  const resolved = await source;
  if (typeof Response !== 'undefined' && resolved instanceof Response) {
    const result = await WebAssembly.instantiateStreaming(resolved, {});
    return installSolidWasmExports(result.instance.exports, true);
  }
  const result = await WebAssembly.instantiate(resolved as BufferSource, {});
  return installSolidWasmExports(result.instance.exports, true);
}

/** Load the externalized `modeling_kernel_core.wasm` tier on demand (0 B when unused). */
export function loadModelingKernelSolid(): Promise<ModelingKernelCoreWasmExports> {
  const state = wasmSingletonState();
  const active = getModelingKernelSolidWasm();
  if (active !== undefined) {
    return Promise.resolve(active);
  }
  if (state.solidBundledLoad !== undefined) {
    return state.solidBundledLoad;
  }
  const pending = fetch(modelingKernelSolidWasmUrl())
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Could not load the solid modeling kernel (HTTP ${response.status})`);
      }
      return response.arrayBuffer();
    })
    .then((bytes) =>
      WebAssembly.instantiate(bytes, {}).then((res) =>
        installSolidWasmExports(res.instance.exports, false),
      ),
    )
    .catch((error: unknown) => {
      if (state.solidBundledLoad === pending) {
        state.solidBundledLoad = undefined;
      }
      throw error;
    });
  state.solidBundledLoad = pending;
  return pending;
}

/** Resolve the bundled `modeling_kernel_core.wasm` URL relative to this module. */
export function modelingKernelSolidWasmUrl(): URL {
  if (import.meta.url.endsWith('/src/wasm-solid.ts')) {
    return new URL('../dist/modeling_kernel_core.wasm', import.meta.url);
  }
  return new URL('./modeling_kernel_core.wasm', import.meta.url);
}

let siteTextDecoder: TextDecoder | undefined;

/** Read structured `KernelError` plus the 4-i32 `last_error_site` slot from a `runtime-core` instance. */
export function readSolidKernelError(
  wasm: ModelingKernelCoreWasmExports,
  fallback = 'unknown solid kernel error',
): KernelError {
  const code = errorCodeFromId(wasm.mk_last_error_code());
  const fPtr = wasm.mk_last_error_field_ptr();
  const fLen = wasm.mk_last_error_field_len();
  const rPtr = wasm.mk_last_error_reason_ptr();
  const rLen = wasm.mk_last_error_reason_len();
  const sPtr = wasm.mk_last_error_site_ptr();
  const mem = new Uint8Array(wasm.memory.buffer);
  siteTextDecoder ??= new TextDecoder();
  const field = fLen > 0 ? siteTextDecoder.decode(mem.subarray(fPtr, fPtr + fLen)) : 'solid';
  const reason = rLen > 0 ? siteTextDecoder.decode(mem.subarray(rPtr, rPtr + rLen)) : fallback;
  const site = new Int32Array(wasm.memory.buffer, sPtr, 4);
  return new KernelError(code, field, reason, {
    opId: site[0] as number,
    batchIndex: site[1] as number,
    subCode: site[2] as number,
    aux: site[3] as number,
  });
}

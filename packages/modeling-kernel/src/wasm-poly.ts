import type {
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { attachModelingKernelDescriptor } from './plugin-descriptor';
import {
  assertCanReplaceWasmExports,
  installWasmExports,
  instantiateWasmFromSource,
} from './wasm-core';
import {
  getLoadedModelingKernelTier,
  getModelingKernelWasm,
  isModelingKernelExplicitlyInitialized,
  registerModelingKernelWasmEnsurer,
  unloadModelingKernelWasm,
  wasmSingletonState,
} from './wasm-state';

export {
  type KernelErrorCode,
  readSolidKernelError,
  readSolidOpDiagnostics,
  SOLID_DIR,
  SOLID_EXPORT_FLAG_HAS_BEVEL_BORROW,
  SOLID_EXPORT_FLAG_HAS_SHARP_ANGLE,
  SOLID_EXPORT_FLAG_SPLIT_SEAMS,
  SOLID_FLAG_CONSUME,
  SOLID_FLAG_TRS_PIVOT,
  type SolidKernelDiagnostic,
} from './solid-abi';
export type { ModelingKernelPolyWasmExports, ModelingKernelWasmTier };
export {
  getLoadedModelingKernelTier,
  isModelingKernelExplicitlyInitialized,
  registerModelingKernelWasmEnsurer,
  unloadModelingKernelWasm,
};

/** Return the initialized singleton exports typed to the `runtime-poly` ABI surface. */
export function getModelingKernelPolyWasm(): ModelingKernelPolyWasmExports | undefined {
  return getModelingKernelWasm();
}

/** Instantiate the `runtime-poly` WASM tier synchronously from caller-supplied bytes. */
export function initModelingKernelPolyWasmSync(bytes: BufferSource): ModelingKernelPolyWasmExports {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined && getLoadedModelingKernelTier() === 'full') {
    state.explicitInitialization = true;
    return state.cachedExports;
  }
  assertCanReplaceWasmExports('replace');
  const mod = new WebAssembly.Module(bytes);
  return installWasmExports(new WebAssembly.Instance(mod, {}).exports, true);
}

export function initBundledModelingKernelPolyWasmSync(
  bytes: BufferSource,
): ModelingKernelPolyWasmExports {
  const existing = getModelingKernelWasm();
  if (existing !== undefined) return existing;
  const mod = new WebAssembly.Module(bytes);
  return installWasmExports(new WebAssembly.Instance(mod, {}).exports, false);
}

/** Async instantiation of the `runtime-poly` WASM tier from bytes or a `Response`. */
export async function initModelingKernelPolyWasm(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
): Promise<ModelingKernelPolyWasmExports> {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined && getLoadedModelingKernelTier() === 'full') {
    state.explicitInitialization = true;
    return state.cachedExports;
  }
  assertCanReplaceWasmExports('replace');
  return instantiateWasmFromSource(source, true);
}

/** Return the loaded `poly` (or superset `full`) exports if already initialized. */
export function ensureModelingKernelPolyWasm(): ModelingKernelPolyWasmExports | undefined {
  return wasmSingletonState().cachedExports;
}

/**
 * Prepare the lightweight `runtime-poly` WASM tier (~0.65 MB gzip).
 * If `full` or `poly` is already loaded, resolves immediately as a zero-cost no-op.
 */
export function loadModelingKernelPoly(): Promise<ModelingKernelPolyWasmExports> {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined) {
    return Promise.resolve(state.cachedExports);
  }
  if (state.bundledLoad !== undefined) {
    return state.bundledLoad;
  }
  state.bundledLoadTier = 'poly';
  const pending = instantiateWasmFromSource(
    fetch(modelingKernelPolyWasmUrl()).then((response) => {
      if (!response.ok) {
        throw new Error(`Could not load the poly modeling kernel (HTTP ${response.status})`);
      }
      return response.arrayBuffer();
    }),
    false,
  ).catch((error: unknown) => {
    if (state.bundledLoad === pending) {
      state.bundledLoad = undefined;
      state.bundledLoadTier = undefined;
    }
    throw error;
  });
  state.bundledLoad = pending;
  return pending;
}

/** Resolve the bundled `modeling_kernel_poly.wasm` URL relative to this module. */
export function modelingKernelPolyWasmUrl(): URL {
  if (import.meta.url.endsWith('/src/wasm-poly.ts')) {
    return new URL('../dist/modeling_kernel_poly.wasm', import.meta.url);
  }
  return new URL('./modeling_kernel_poly.wasm', import.meta.url);
}

/** Descriptor plugin for the lightweight `runtime-poly` Rust/WASM modeling kernel tier. */
export function modelingKernelPolyPlugin() {
  return attachModelingKernelDescriptor(
    {
      id: 'forgeax.modeling-kernel.poly',
      displayName: 'Modeling Kernel Poly WASM',
      realm: 'shared',
      fallbackGroup: 'forgeax.modeling-kernel',
      priority: 1,
      origin: 'engine',
      summary: 'Lightweight runtime-poly Rust/WASM modeling kernel tier.',
    },
    {
      name: 'modeling-kernel-poly',
      apply() {
        // Poly WASM initializes lazily via loadModelingKernelPoly().
      },
    },
  );
}

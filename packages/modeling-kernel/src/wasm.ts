import type {
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { attachModelingKernelDescriptor } from './plugin-descriptor';
import {
  assertCanReplaceWasmExports,
  assertCanUpgradePolyToFull,
  installWasmExports,
  instantiateWasmFromSource,
} from './wasm-core';
import {
  ensureModelingKernelWasm,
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
export type { ModelingKernelPolyWasmExports, ModelingKernelWasmExports, ModelingKernelWasmTier };
export {
  ensureModelingKernelWasm,
  getLoadedModelingKernelTier,
  getModelingKernelWasm,
  isModelingKernelExplicitlyInitialized,
  registerModelingKernelWasmEnsurer,
  unloadModelingKernelWasm,
};

/** Instantiate from caller-supplied WASM bytes (works in Browser, Worker, Node, and mini-games). */
export function initModelingKernelWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  assertCanReplaceWasmExports('replace');
  const mod = new WebAssembly.Module(bytes);
  return installWasmExports(new WebAssembly.Instance(mod, {}).exports, true);
}

export function initBundledModelingKernelWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  const existing = getModelingKernelWasm();
  if (existing !== undefined) return existing;
  const mod = new WebAssembly.Module(bytes);
  return installWasmExports(new WebAssembly.Instance(mod, {}).exports, false);
}

/** Load or upgrade the singleton to the bundled `full` tier synchronously (used by Node host). */
export function upgradeOrInitBundledFullWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  const existing = getModelingKernelWasm();
  if (existing !== undefined && getLoadedModelingKernelTier() === 'full') return existing;
  assertCanUpgradePolyToFull();
  const mod = new WebAssembly.Module(bytes);
  return installWasmExports(new WebAssembly.Instance(mod, {}).exports, false);
}

/** Async instantiation from bytes or a `Response` (preferred in browsers for large modules). */
export async function initModelingKernelWasm(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
): Promise<ModelingKernelWasmExports> {
  assertCanReplaceWasmExports('replace');
  return instantiateWasmFromSource(source, true);
}

/**
 * Prepare the bundled `full` modeling kernel before running synchronous operations.
 * Transparently upgrades a previously loaded `poly` instance when zero arena handles are live.
 */
export function loadModelingKernel(): Promise<ModelingKernelWasmExports> {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined && getLoadedModelingKernelTier() === 'full') {
    return Promise.resolve(state.cachedExports);
  }
  try {
    assertCanUpgradePolyToFull();
  } catch (error) {
    return Promise.reject(error);
  }
  if (state.bundledLoad !== undefined && state.bundledLoadTier === 'full') {
    return state.bundledLoad;
  }
  state.bundledLoadTier = 'full';
  const pending = instantiateWasmFromSource(
    fetch(modelingKernelWasmUrl()).then((response) => {
      if (!response.ok) {
        throw new Error(`Could not load the modeling kernel (HTTP ${response.status})`);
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

/** Resolve the bundled `modeling_kernel.wasm` (full tier) URL relative to this module. */
export function modelingKernelWasmUrl(): URL {
  if (import.meta.url.endsWith('/src/wasm.ts') || import.meta.url.endsWith('/src/index.ts')) {
    return new URL('../dist/modeling_kernel.wasm', import.meta.url);
  }
  return new URL('./modeling_kernel.wasm', import.meta.url);
}

/** Descriptor plugin for the full Rust/WASM modeling kernel tier. */
export function modelingKernelWasmPlugin() {
  return attachModelingKernelDescriptor(
    {
      id: 'forgeax.modeling-kernel.wasm',
      displayName: 'Modeling Kernel Full WASM',
      realm: 'shared',
      fallbackGroup: 'forgeax.modeling-kernel',
      priority: 10,
      origin: 'engine',
      summary: 'Full-tier Rust/WASM procedural modeling and baking kernel.',
    },
    {
      name: 'modeling-kernel-wasm',
      apply() {
        // WASM initializes lazily via loadModelingKernel() / ensureModelingKernelWasm().
      },
    },
  );
}

import type {
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { KernelError } from './result';

export type {
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';

export interface ModelingKernelWasmSingleton {
  cachedExports: ModelingKernelWasmExports | undefined;
  cachedTier: ModelingKernelWasmTier | undefined;
  explicitInitialization: boolean;
  bundledLoad: Promise<ModelingKernelWasmExports> | undefined;
  bundledLoadTier: ModelingKernelWasmTier | undefined;
  defaultEnsurer?: (() => ModelingKernelWasmExports | undefined) | undefined;
  defaultEnsurerTier?: ModelingKernelWasmTier | undefined;
}

const WASM_STATE_KEY = Symbol.for('@forgeax/modeling-kernel.wasmState');

export function wasmSingletonState(): ModelingKernelWasmSingleton {
  const host = globalThis as Record<PropertyKey, unknown>;
  let current = host[WASM_STATE_KEY] as ModelingKernelWasmSingleton | undefined;
  if (current === undefined) {
    current = {
      cachedExports: undefined,
      cachedTier: undefined,
      explicitInitialization: false,
      bundledLoad: undefined,
      bundledLoadTier: undefined,
    };
    host[WASM_STATE_KEY] = current;
  }
  return current;
}

/** Register a host-specific lazy synchronous WASM initializer (used by Node entrypoints). */
export function registerModelingKernelWasmEnsurer(
  ensurer: () => ModelingKernelWasmExports | undefined,
  tier: ModelingKernelWasmTier,
): void {
  const state = wasmSingletonState();
  if (tier === 'full' || state.defaultEnsurer === undefined) {
    state.defaultEnsurer = ensurer;
    state.defaultEnsurerTier = tier;
  }
}

/** Detect whether an instantiated WASM exports object carries the full CAD/bake ABI or runtime-poly ABI. */
export function detectModelingKernelWasmTier(
  exports: Partial<ModelingKernelWasmExports>,
): ModelingKernelWasmTier {
  return typeof exports.mk_mesh_bake_maps === 'function' ? 'full' : 'poly';
}

/** Count live handle allocations currently residing in the loaded WASM instance's linear memory arenas. */
export function liveModelingKernelArenaHandles(exports: ModelingKernelPolyWasmExports): number {
  const full = exports as Partial<ModelingKernelWasmExports>;
  const correspondences =
    typeof full.mk_live_correspondences === 'function' ? full.mk_live_correspondences() : 0;
  return (
    exports.mk_live_meshes() +
    exports.mk_live_builders() +
    exports.mk_live_images() +
    exports.mk_live_surfaces() +
    correspondences
  );
}

/** Return the initialized singleton WASM exports, or undefined if not yet loaded. */
export function getModelingKernelWasm(): ModelingKernelWasmExports | undefined {
  return wasmSingletonState().cachedExports;
}

/** Return active WASM exports, invoking any registered Node host ensurer when uninitialized. */
export function ensureModelingKernelWasm(): ModelingKernelWasmExports | undefined {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined) return state.cachedExports;
  return state.defaultEnsurer?.();
}

/** Return the loaded WASM tier ('poly' | 'full'), or undefined when no WASM module is loaded. */
export function getLoadedModelingKernelTier(): ModelingKernelWasmTier | undefined {
  const state = wasmSingletonState();
  if (state.cachedExports === undefined) return undefined;
  return state.cachedTier ?? detectModelingKernelWasmTier(state.cachedExports);
}

/** Legacy automatic dispatch uses explicit initialization while operators migrate. */
export function isModelingKernelExplicitlyInitialized(): boolean {
  return wasmSingletonState().explicitInitialization;
}

/** Resolve the loaded exports without allocating a success Result or initializing WASM. */
export function requireLoadedWasm(
  field = 'backend',
  reason = 'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
): ModelingKernelWasmExports | KernelError {
  const wasm = getModelingKernelWasm();
  return wasm ?? new KernelError('kernel-capability-unavailable', field, reason);
}

/** Ensure the active modeling-kernel WASM is loaded and return its exports. */
export function requireWasm(op?: string): ModelingKernelWasmExports | KernelError {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return new KernelError('kernel-capability-unavailable', 'backend', String(cause));
  }
  if (op !== undefined) {
    return requireLoadedWasm('wasm', `call initModelingKernelWasm() before using ${op}`);
  }
  return requireLoadedWasm();
}

/** Ensure the loaded modeling-kernel WASM supports the `bake` C-ABI tier (`full`). */
export function requireFullBakeWasm(fnName: string): ModelingKernelWasmExports | KernelError {
  const wasm = requireWasm(fnName);
  if (wasm instanceof KernelError) return wasm;
  if (typeof (wasm as Partial<ModelingKernelWasmExports>).mk_mesh_bake_maps !== 'function') {
    return new KernelError(
      'kernel-capability-unavailable',
      fnName,
      `Bake capability '${fnName}' requires the full modeling-kernel WASM tier; currently loaded tier is 'poly'.`,
    );
  }
  return wasm;
}

/** Create a Uint8Array view over active WASM linear memory. */
export function wasmMemoryU8(
  wasm: Pick<ModelingKernelPolyWasmExports, 'memory'>,
  ptr = 0,
  length?: number,
): Uint8Array {
  return length === undefined
    ? new Uint8Array(wasm.memory.buffer, ptr)
    : new Uint8Array(wasm.memory.buffer, ptr, length);
}

/** Create a Float32Array view over active WASM linear memory. */
export function wasmMemoryF32(
  wasm: Pick<ModelingKernelPolyWasmExports, 'memory'>,
  ptr: number,
  length: number,
): Float32Array {
  return new Float32Array(wasm.memory.buffer, ptr, length);
}

/** Create a Float64Array view over active WASM linear memory. */
export function wasmMemoryF64(
  wasm: Pick<ModelingKernelPolyWasmExports, 'memory'>,
  ptr: number,
  length: number,
): Float64Array {
  return new Float64Array(wasm.memory.buffer, ptr, length);
}

/** Create an Int32Array view over active WASM linear memory. */
export function wasmMemoryI32(
  wasm: Pick<ModelingKernelPolyWasmExports, 'memory'>,
  ptr: number,
  length: number,
): Int32Array {
  return new Int32Array(wasm.memory.buffer, ptr, length);
}

/** Create a Uint32Array view over active WASM linear memory. */
export function wasmMemoryU32(
  wasm: Pick<ModelingKernelPolyWasmExports, 'memory'>,
  ptr: number,
  length: number,
): Uint32Array {
  return new Uint32Array(wasm.memory.buffer, ptr, length);
}

/**
 * Unload the singleton modeling-kernel WASM instance once all arena handles are disposed.
 * Throws a `KernelError('kernel-precondition')` if live arena handles remain allocated.
 */
export function unloadModelingKernelWasm(): void {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined) {
    const live = liveModelingKernelArenaHandles(state.cachedExports);
    if (live > 0) {
      throw new KernelError(
        'kernel-precondition',
        'handles',
        `Cannot unload modeling-kernel WASM while ${live} arena handle(s) remain allocated.`,
      );
    }
  }
  state.cachedExports = undefined;
  state.cachedTier = undefined;
  state.explicitInitialization = false;
  state.bundledLoad = undefined;
  state.bundledLoadTier = undefined;
}

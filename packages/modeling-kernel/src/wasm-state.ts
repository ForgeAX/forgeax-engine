import type {
  ModelingKernelCoreWasmExports,
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
import { KernelError } from './result';

export type {
  ModelingKernelCoreWasmExports,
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
  solidCachedExports: ModelingKernelCoreWasmExports | undefined;
  solidExplicitInitialization: boolean;
  solidBundledLoad: Promise<ModelingKernelCoreWasmExports> | undefined;
  solidDefaultEnsurer?: (() => ModelingKernelCoreWasmExports | undefined) | undefined;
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
      solidCachedExports: undefined,
      solidExplicitInitialization: false,
      solidBundledLoad: undefined,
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
  if (tier === 'core') {
    state.solidDefaultEnsurer = ensurer as unknown as () =>
      | ModelingKernelCoreWasmExports
      | undefined;
    return;
  }
  if (tier === 'full' || state.defaultEnsurer === undefined) {
    state.defaultEnsurer = ensurer;
    state.defaultEnsurerTier = tier;
  }
}

const INFO_METHOD_BYTES = new Uint8Array([0x69, 0x6e, 0x66, 0x6f]); // "info"
const INFO_UTF8_DEC = new TextDecoder();

interface ParsedProtocolInfoProbe {
  readonly protocol?: unknown;
  readonly features?: unknown;
  readonly compiledFeatures?: unknown;
  readonly liveHandles?: unknown;
  readonly rpcRoutes?: unknown;
}

/** Query `"info"` from a WASM exports object when it exposes the FXM1 protocol ABI. */
export function probeModelingKernelProtocolInfo(
  exports: Partial<ModelingKernelWasmExports>,
): ParsedProtocolInfoProbe | undefined {
  if (
    !(exports.memory instanceof WebAssembly.Memory) ||
    typeof exports.mk_scratch_ensure !== 'function' ||
    typeof exports.mk_protocol_invoke !== 'function' ||
    typeof exports.mk_last_blob_ptr !== 'function' ||
    typeof exports.mk_last_blob_len !== 'function'
  ) {
    return undefined;
  }
  const base = exports.mk_scratch_ensure(INFO_METHOD_BYTES.byteLength) >>> 0;
  new Uint8Array(exports.memory.buffer, base, INFO_METHOD_BYTES.byteLength).set(INFO_METHOD_BYTES);
  const rc = exports.mk_protocol_invoke(base, INFO_METHOD_BYTES.byteLength, 0, 0);
  if (rc !== 0) {
    return undefined;
  }
  const outPtr = exports.mk_last_blob_ptr() >>> 0;
  const outLen = exports.mk_last_blob_len() >>> 0;
  if (outLen === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(
      INFO_UTF8_DEC.decode(new Uint8Array(exports.memory.buffer, outPtr, outLen)),
    );
    return parsed && typeof parsed === 'object' ? (parsed as ParsedProtocolInfoProbe) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detect whether an instantiated WASM exports object carries the bundled `full` feature set,
 * the lightweight `runtime-poly` set, or a custom `partial` feature combination.
 */
export function detectModelingKernelWasmTier(
  exports: Partial<ModelingKernelWasmExports & ModelingKernelCoreWasmExports>,
): ModelingKernelWasmTier {
  if (
    typeof exports.mk_solid_live_count === 'function' &&
    typeof exports.mk_protocol_invoke !== 'function'
  ) {
    return 'core';
  }
  const hasBakeAbi = typeof exports.mk_mesh_bake_maps === 'function';
  const info = probeModelingKernelProtocolInfo(exports);
  if (info !== undefined && info.protocol === 'FXM1') {
    const features = typeof info.features === 'number' ? info.features : 0;
    const hasFullBit = (features & (1 << 2)) !== 0;
    if (hasFullBit && hasBakeAbi) {
      return 'full';
    }
    if (Array.isArray(info.compiledFeatures)) {
      const onlyPoly =
        info.compiledFeatures.length === 1 && info.compiledFeatures[0] === 'runtime-poly';
      return onlyPoly && !hasBakeAbi ? 'poly' : 'partial';
    }
    return hasBakeAbi ? 'partial' : 'poly';
  }
  return hasBakeAbi ? 'full' : 'poly';
}

/**
 * Query authoritative total live handle count owned by `ProtocolRuntime`
 * (`meshes`, `nurbs_locators`, `tri_bvhs`, `part_sets`, `bake_sessions`).
 * Falls back to `mk_live_meshes()` only for minimal mock exports lacking `mk_protocol_invoke`.
 */
function liveProtocolArenaHandles(exports: ModelingKernelPolyWasmExports): number {
  const parsed = probeModelingKernelProtocolInfo(exports);
  if (parsed === undefined) {
    return exports.mk_live_meshes();
  }
  if (typeof parsed.liveHandles === 'number' && Number.isFinite(parsed.liveHandles)) {
    return parsed.liveHandles;
  }
  return exports.mk_live_meshes();
}

/** Count live handle allocations currently residing in the loaded WASM instance's linear memory arenas. */
export function liveModelingKernelArenaHandles(
  exports: ModelingKernelPolyWasmExports | ModelingKernelCoreWasmExports,
): number {
  const maybe = exports as Partial<ModelingKernelWasmExports & ModelingKernelCoreWasmExports>;
  if (
    typeof maybe.mk_live_meshes !== 'function' &&
    typeof maybe.mk_solid_live_count === 'function'
  ) {
    return maybe.mk_solid_live_count();
  }
  const poly = exports as ModelingKernelPolyWasmExports;
  const full = exports as Partial<ModelingKernelWasmExports>;
  const correspondences =
    typeof full.mk_live_correspondences === 'function' ? full.mk_live_correspondences() : 0;
  return (
    liveProtocolArenaHandles(poly) +
    poly.mk_live_builders() +
    poly.mk_live_images() +
    poly.mk_live_surfaces() +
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

/** Return the loaded WASM tier ('poly' | 'full' | 'partial' | 'core'), or undefined when unloaded. */
export function getLoadedModelingKernelTier(): ModelingKernelWasmTier | undefined {
  const state = wasmSingletonState();
  if (state.cachedExports !== undefined) {
    return state.cachedTier ?? detectModelingKernelWasmTier(state.cachedExports);
  }
  if (state.solidCachedExports !== undefined) {
    return 'core';
  }
  return undefined;
}

/** Legacy automatic dispatch uses explicit initialization while operators migrate. */
export function isModelingKernelExplicitlyInitialized(): boolean {
  const state = wasmSingletonState();
  return state.explicitInitialization || state.solidExplicitInitialization;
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
    const tier = getLoadedModelingKernelTier() ?? 'unloaded';
    return new KernelError(
      'kernel-capability-unavailable',
      fnName,
      `Bake capability '${fnName}' requires the full modeling-kernel WASM tier; currently loaded tier is '${tier}'.`,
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
 * Unload the singleton `runtime-core` solid WASM instance once all solid handles are disposed.
 * Throws a `KernelError('kernel-precondition')` if live solid handles remain allocated.
 */
export function unloadModelingKernelSolidWasm(): void {
  const state = wasmSingletonState();
  if (state.solidCachedExports !== undefined) {
    const live = state.solidCachedExports.mk_solid_live_count();
    if (live > 0) {
      throw new KernelError(
        'kernel-precondition',
        'handles',
        `Cannot unload solid modeling-kernel WASM while ${live} arena handle(s) remain allocated.`,
      );
    }
  }
  state.solidCachedExports = undefined;
  state.solidExplicitInitialization = false;
  state.solidBundledLoad = undefined;
}

/**
 * Unload the singleton modeling-kernel WASM instances (legacy/full and solid core) once all
 * arena handles across both slots are disposed.
 * Throws a `KernelError('kernel-precondition')` if live arena handles remain allocated.
 */
export function unloadModelingKernelWasm(): void {
  const state = wasmSingletonState();
  let live = 0;
  if (state.cachedExports !== undefined) {
    live += liveModelingKernelArenaHandles(state.cachedExports);
  }
  if (state.solidCachedExports !== undefined) {
    live += state.solidCachedExports.mk_solid_live_count();
  }
  if (live > 0) {
    throw new KernelError(
      'kernel-precondition',
      'handles',
      `Cannot unload modeling-kernel WASM while ${live} arena handle(s) remain allocated.`,
    );
  }
  state.cachedExports = undefined;
  state.cachedTier = undefined;
  state.explicitInitialization = false;
  state.bundledLoad = undefined;
  state.bundledLoadTier = undefined;
  state.solidCachedExports = undefined;
  state.solidExplicitInitialization = false;
  state.solidBundledLoad = undefined;
}

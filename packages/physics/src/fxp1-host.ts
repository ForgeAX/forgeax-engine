// Zero-Node native C-ABI host discovery & ablation configuration for FXP1 Native Physics.
// Works seamlessly across Layer 2 V8 Host (globalThis.__forgeaxNative) and Node-API addons.

export type PhysicsBackendMode = 'auto' | 'wasm' | 'native';
export type PhysicsBatchMode = 'fxp1' | 'fine-grained';
export type PhysicsNativeSimdMode = 'auto' | 'scalar' | 'simd4' | 'simd8';

export interface NativePhysicsWorldConfig {
  readonly gravity: readonly [number, number, number];
  readonly dt: number;
  readonly solverIterations: number;
  readonly deterministic: boolean;
  readonly simdMode: PhysicsNativeSimdMode;
  readonly softSimdQuads: boolean;
  readonly parallelThreads: number;
  readonly parallelBodyThreshold: number;
}

export interface NativePhysicsCapabilities {
  readonly backend: 'native-rust' | 'wasm-rapier';
  readonly dim: 2 | 3;
  readonly arch?: string;
  readonly os?: string;
  readonly simdEnabled: boolean;
  readonly simdIsa?: string;
  readonly simdWidth: number;
  readonly softSimdQuads: boolean;
  readonly avx2Supported?: boolean;
  readonly parallelCompiled: boolean;
  readonly parallelEnabled: boolean;
  readonly poolThreads: number;
  readonly parallelThreshold: number;
  readonly deterministic: boolean;
  readonly lastStepUsedParallel: boolean;
  readonly fxp1Version: number;
  readonly totalFfiExecCalls: number;
  readonly totalFfiQueryCalls: number;
}

export interface Fxp1StepCounters {
  stepTotalMs: number;
  broadPhaseMs: number;
  narrowPhaseMs: number;
  islandMs: number;
  solverMs: number;
  ccdMs: number;
  userSyncMs: number;
  usedParallel: boolean;
}

export interface Fxp1FfiCallCounters {
  execCalls: number;
  queryCalls: number;
  snapshotCalls: number;
  restoreCalls: number;
  readonly totalCalls: number;
}

export function createFfiCallCounters(): Fxp1FfiCallCounters {
  return {
    execCalls: 0,
    queryCalls: 0,
    snapshotCalls: 0,
    restoreCalls: 0,
    get totalCalls() {
      return this.execCalls + this.queryCalls + this.snapshotCalls + this.restoreCalls;
    },
  };
}

export function resetFfiCallCounters(counters: Fxp1FfiCallCounters): void {
  counters.execCalls = 0;
  counters.queryCalls = 0;
  counters.snapshotCalls = 0;
  counters.restoreCalls = 0;
}

export interface NativePhysicsCAbiHost {
  physicsCreateWorld(dim: number, configJson: string): bigint;
  physicsDisposeWorld(world: bigint): void;
  physicsExecBatchFxp1(world: bigint, cmdBytes: Uint8Array): Uint8Array;
  physicsQueryFxp1(world: bigint, queryBytes: Uint8Array): Uint8Array;
  physicsSnapshot(world: bigint): Uint8Array;
  physicsRestore(world: bigint, bytes: Uint8Array): boolean;
  physicsCapabilitiesJson(world: bigint): string;
}

interface RawPhysicsBindingCandidate {
  readonly physicsCreateWorld?: (dim: number, configJson: string) => bigint | number;
  readonly physicsDisposeWorld?: (world: bigint | number) => void;
  readonly physicsExecBatchFxp1?: (world: bigint | number, cmdBytes: Uint8Array) => Uint8Array;
  readonly physicsQueryFxp1?: (world: bigint | number, queryBytes: Uint8Array) => Uint8Array;
  readonly physicsSnapshot?: (world: bigint | number) => Uint8Array;
  readonly physicsRestore?: (world: bigint | number, bytes: Uint8Array) => boolean;
  readonly physicsCapabilitiesJson?: (world: bigint | number) => string;
  readonly physics_create_world?: (dim: number, configJson: string) => bigint | number;
  readonly physics_dispose_world?: (world: bigint | number) => void;
  readonly physics_exec_batch_fxp1?: (world: bigint | number, cmdBytes: Uint8Array) => Uint8Array;
  readonly physics_query_fxp1?: (world: bigint | number, queryBytes: Uint8Array) => Uint8Array;
  readonly physics_snapshot?: (world: bigint | number) => Uint8Array;
  readonly physics_restore?: (world: bigint | number, bytes: Uint8Array) => boolean;
  readonly physics_capabilities_json?: (world: bigint | number) => string;
}

export const NATIVE_PHYSICS_HOST_SYMBOL = Symbol.for('@forgeax/engine-physics.nativePhysicsHost');
export const PHYSICS_BACKEND_PREF_SYMBOL = Symbol.for('@forgeax/engine-physics.backendPreference');

function adaptRawCandidate(raw: RawPhysicsBindingCandidate): NativePhysicsCAbiHost | undefined {
  const createFn = raw.physicsCreateWorld ?? raw.physics_create_world;
  const disposeFn = raw.physicsDisposeWorld ?? raw.physics_dispose_world;
  const execFn = raw.physicsExecBatchFxp1 ?? raw.physics_exec_batch_fxp1;
  const queryFn = raw.physicsQueryFxp1 ?? raw.physics_query_fxp1;
  const snapFn = raw.physicsSnapshot ?? raw.physics_snapshot;
  const restoreFn = raw.physicsRestore ?? raw.physics_restore;
  const capsFn = raw.physicsCapabilitiesJson ?? raw.physics_capabilities_json;
  if (
    typeof createFn !== 'function' ||
    typeof disposeFn !== 'function' ||
    typeof execFn !== 'function' ||
    typeof queryFn !== 'function' ||
    typeof snapFn !== 'function' ||
    typeof restoreFn !== 'function' ||
    typeof capsFn !== 'function'
  ) {
    return undefined;
  }
  return {
    physicsCreateWorld(dim, configJson) {
      const h = createFn.call(raw, dim >>> 0, configJson);
      return typeof h === 'bigint' ? h : BigInt(h);
    },
    physicsDisposeWorld(world) {
      disposeFn.call(raw, world);
    },
    physicsExecBatchFxp1(world, cmdBytes) {
      return execFn.call(raw, world, cmdBytes);
    },
    physicsQueryFxp1(world, queryBytes) {
      return queryFn.call(raw, world, queryBytes);
    },
    physicsSnapshot(world) {
      return snapFn.call(raw, world);
    },
    physicsRestore(world, bytes) {
      return Boolean(restoreFn.call(raw, world, bytes));
    },
    physicsCapabilitiesJson(world) {
      return capsFn.call(raw, world);
    },
  };
}

let cachedRawRef: unknown;
let cachedAdaptedHost: NativePhysicsCAbiHost | undefined;

export function registerNativePhysicsHost(
  host: NativePhysicsCAbiHost | RawPhysicsBindingCandidate | undefined,
): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (host === undefined) {
    delete g[NATIVE_PHYSICS_HOST_SYMBOL];
  } else {
    g[NATIVE_PHYSICS_HOST_SYMBOL] = host;
  }
  cachedRawRef = undefined;
  cachedAdaptedHost = undefined;
}

export function getNativePhysicsHost(): NativePhysicsCAbiHost | undefined {
  const g = globalThis as Record<PropertyKey, unknown>;
  const raw = (g[NATIVE_PHYSICS_HOST_SYMBOL] ?? g.__forgeaxNative) as
    | RawPhysicsBindingCandidate
    | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  if (cachedRawRef !== raw) {
    cachedRawRef = raw;
    cachedAdaptedHost = adaptRawCandidate(raw);
  }
  return cachedAdaptedHost;
}

export function hasNativePhysicsHost(): boolean {
  return getNativePhysicsHost() !== undefined;
}

export function setPhysicsBackendPreference(mode: PhysicsBackendMode): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  g[PHYSICS_BACKEND_PREF_SYMBOL] = mode;
}

export function getPhysicsBackendPreference(): PhysicsBackendMode {
  const g = globalThis as Record<PropertyKey, unknown>;
  const mode = g[PHYSICS_BACKEND_PREF_SYMBOL];
  return mode === 'wasm' || mode === 'native' ? mode : 'auto';
}

export function shouldUseNativeFxp1Backend(explicitMode?: PhysicsBackendMode): boolean {
  const mode = explicitMode ?? getPhysicsBackendPreference();
  if (mode === 'wasm') return false;
  if (mode === 'native') return hasNativePhysicsHost();
  return hasNativePhysicsHost();
}

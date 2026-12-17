import type { NativePhysicsStepTiming, PhysicsWorld, PhysicsWorld2D } from '@forgeax/engine-physics';
import {
  type Fxp1StepCounters,
  getFxp1Rapier2DModule,
  getFxp1Rapier3DModule,
  getPhysicsBackendPreference,
  hasNativePhysicsHost,
  type NativePhysicsCAbiHost,
  registerNativePhysicsHost,
  setPhysicsBackendPreference,
} from '@forgeax/engine-physics/rapier';
import {
  createRapier2DPhysicsWorld,
  loadRapier2D,
  type Rapier2DModule,
} from '@forgeax/engine-physics-rapier2d';
import {
  createRapier3DPhysicsWorld,
  loadRapier3D,
  type Rapier3DModule,
  type RapierPhysicsWorld3D,
} from '@forgeax/engine-physics-rapier3d';
import type {
  BackendProfileKind,
  Fxp1WorldConfig,
  PercentilesMs,
  PhysicsCapabilitiesProbe,
  StageBreakdownStats,
} from '../types.ts';
import { type NativePhysicsCAbiBinding, resolveNativePhysicsCAbi } from './fxp1-codec.ts';

export const DEFAULT_BENCH_SEED = 0x5eed1234;
export const DEFAULT_DT_SECONDS = 1 / 60;
export const DEFAULT_SOLVER_ITERATIONS = 4;

export interface NativeWorld3DInstance {
  readonly world: PhysicsWorld;
  readonly capabilities: () => PhysicsCapabilitiesProbe;
  readonly rawSnapshot?: () => Uint8Array;
  readonly rawRestore?: (bytes: Uint8Array) => boolean;
  readonly setBatchMode?: (batched: boolean) => void;
}

export interface BackendModuleLoaders {
  readonly wasmScalar3D?: () => Promise<Rapier3DModule>;
  readonly wasmSimd3D?: () => Promise<Rapier3DModule>;
  readonly wasm2D?: () => Promise<Rapier2DModule>;
  readonly nativeWorld3DFactory?: (config: Fxp1WorldConfig) => Promise<NativeWorld3DInstance | null>;
  readonly nativeHost?: unknown;
  readonly osTag?: string;
  readonly archTag?: string;
}

export interface StepStageSample {
  readonly totalMs: number;
  readonly syncMs: number;
  readonly broadMs: number;
  readonly narrowMs: number;
  readonly solverMs: number;
  readonly ccdMs: number;
  readonly writebackMs: number;
  readonly ecsOtherMs: number;
  readonly queryMs: number;
  readonly ffiCalls: number;
  readonly usedParallel: boolean;
}

export interface Physics3DSession {
  readonly available: true;
  readonly profile: BackendProfileKind;
  readonly config: Fxp1WorldConfig;
  readonly physicsWorld: PhysicsWorld;
  readonly rapierModule?: Rapier3DModule;
  readonly nativeCAbi?: NativePhysicsCAbiBinding;
  readonly hasLiveFfiCounter?: boolean;
  readonly capabilities: () => PhysicsCapabilitiesProbe;
  readonly consumeLastNativeTiming: () => NativePhysicsStepTiming | undefined;
  readonly recordFfiCalls: (delta: number) => void;
  readonly takeFfiCallDelta: () => number;
  readonly dispose: () => void;
}

export interface UnavailablePhysicsSession {
  readonly available: false;
  readonly profile: BackendProfileKind;
  readonly reason: string;
  readonly capabilities: PhysicsCapabilitiesProbe;
}

export function createSeededRng(seed = DEFAULT_BENCH_SEED): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function readHeapUsedKb(): number {
  const hook = (globalThis as { __forgeaxHeapUsedBytes?: () => number }).__forgeaxHeapUsedBytes;
  if (typeof hook === 'function') {
    return hook() / 1024;
  }
  const perfMem = (
    globalThis.performance as Performance & { memory?: { usedJSHeapSize?: number } }
  )?.memory;
  if (typeof perfMem?.usedJSHeapSize === 'number') {
    return perfMem.usedJSHeapSize / 1024;
  }
  return 0;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

export function computePercentilesMs(samples: readonly number[]): PercentilesMs {
  if (samples.length === 0) {
    return { p50: 0, p95: 0, p99: 0, mean: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const pick = (q: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
    return round4(sorted[idx] ?? 0);
  };
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    mean: round4(sum / sorted.length),
  };
}

export function summarizeStageSamples(samples: readonly StepStageSample[]): StageBreakdownStats {
  return {
    total: computePercentilesMs(samples.map((s) => s.totalMs)),
    sync: computePercentilesMs(samples.map((s) => s.syncMs)),
    broad: computePercentilesMs(samples.map((s) => s.broadMs)),
    narrow: computePercentilesMs(samples.map((s) => s.narrowMs)),
    solver: computePercentilesMs(samples.map((s) => s.solverMs)),
    ccd: computePercentilesMs(samples.map((s) => s.ccdMs)),
    writeback: computePercentilesMs(samples.map((s) => s.writebackMs)),
    ecsOther: computePercentilesMs(samples.map((s) => s.ecsOtherMs)),
    query: computePercentilesMs(samples.map((s) => s.queryMs)),
  };
}

const SIMD_WASM_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 8, 1, 6, 0, 65, 0, 253, 17,
  11,
]);

export function supportsWasmSimd128(): boolean {
  try {
    return typeof WebAssembly !== 'undefined' && WebAssembly.validate(SIMD_WASM_PROBE);
  } catch {
    return false;
  }
}

export function configForProfile(
  profile: BackendProfileKind,
  overrides?: Partial<Fxp1WorldConfig>,
): Fxp1WorldConfig {
  const base: Fxp1WorldConfig = {
    gravity: [0, -9.81, 0],
    dt: DEFAULT_DT_SECONDS,
    solverIterations: DEFAULT_SOLVER_ITERATIONS,
    deterministic: false,
    simdMode: 'auto',
    softSimdQuads: true,
    parallelThreads: 1,
    parallelBodyThreshold: 96,
  };
  switch (profile) {
    case 'wasm-scalar':
    case 'native-scalar-1t':
      return { ...base, simdMode: 'scalar', softSimdQuads: false, parallelThreads: 1, ...overrides };
    case 'wasm-simd128':
    case 'native-simd4-1t':
    case 'native-simd-1t-fine':
    case 'native-simd-1t-fxp1':
      return { ...base, simdMode: 'simd4', softSimdQuads: true, parallelThreads: 1, ...overrides };
    case 'native-simd8-1t':
      return { ...base, simdMode: 'simd8', softSimdQuads: true, parallelThreads: 1, ...overrides };
    case 'native-simd-2t':
      return { ...base, simdMode: 'auto', softSimdQuads: true, parallelThreads: 2, ...overrides };
    case 'native-simd-4t':
      return { ...base, simdMode: 'auto', softSimdQuads: true, parallelThreads: 4, ...overrides };
    case 'native-simd-8t':
      return { ...base, simdMode: 'auto', softSimdQuads: true, parallelThreads: 8, ...overrides };
  }
}

function makeUnavailableProbe(
  os: string,
  arch: string,
  deterministic: boolean,
): PhysicsCapabilitiesProbe {
  return {
    backend: 'unavailable',
    dim: 3,
    arch,
    os,
    simdEnabled: false,
    simdIsa: 'none',
    simdWidth: 0,
    softSimdQuads: false,
    avx2Supported: false,
    parallelCompiled: false,
    parallelEnabled: false,
    poolThreads: 0,
    parallelThreshold: 96,
    deterministic,
    lastStepUsedParallel: false,
    totalFfiExecCalls: 0,
    totalFfiQueryCalls: 0,
    wasmArtifactsLoaded: 0,
    webAssemblyAvailable: typeof WebAssembly !== 'undefined',
  };
}

function timingFromStepCounters(c: Fxp1StepCounters, dt: number): NativePhysicsStepTiming {
  return {
    nativeStepIndex: 0,
    fixedStep: 0,
    deltaSeconds: dt,
    timingMs: {
      step: c.stepTotalMs,
      userChanges: c.userSyncMs,
      islandConstruction: c.islandMs,
      broadPhase: c.broadPhaseMs,
      narrowPhase: c.narrowPhaseMs,
      collisionDetection: c.broadPhaseMs + c.narrowPhaseMs,
      solver: c.solverMs,
      velocityAssembly: 0,
      velocityResolution: c.solverMs,
      velocityUpdate: 0,
      velocityWriteback: 0,
      ccd: c.ccdMs,
      ccdToiComputation: 0,
      ccdBroadPhase: 0,
      ccdNarrowPhase: 0,
      ccdSolver: c.ccdMs,
    },
  };
}

function mapNativeCapabilities(
  pw: RapierPhysicsWorld3D,
  os: string,
  arch: string,
): PhysicsCapabilitiesProbe {
  const c = pw.getNativeCapabilities();
  const defaultIsa = arch === 'arm64' || arch === 'aarch64' ? 'neon' : 'sse2';
  return {
    backend: 'native-rust',
    dim: 3,
    arch: c.arch ?? arch,
    os: c.os ?? os,
    simdEnabled: c.simdEnabled,
    simdIsa: c.simdIsa ?? (c.simdEnabled ? defaultIsa : 'scalar'),
    simdWidth: c.simdWidth,
    softSimdQuads: c.softSimdQuads,
    avx2Supported: c.avx2Supported ?? false,
    parallelCompiled: c.parallelCompiled,
    parallelEnabled: c.parallelEnabled,
    poolThreads: c.poolThreads,
    parallelThreshold: c.parallelThreshold,
    deterministic: c.deterministic,
    lastStepUsedParallel: pw.lastStepCounters?.usedParallel ?? c.lastStepUsedParallel,
    totalFfiExecCalls: c.totalFfiExecCalls,
    totalFfiQueryCalls: c.totalFfiQueryCalls,
    wasmArtifactsLoaded: 0,
    webAssemblyAvailable: typeof WebAssembly !== 'undefined',
  };
}

function wrapWasmSession(
  profile: 'wasm-scalar' | 'wasm-simd128',
  mod: Rapier3DModule,
  config: Fxp1WorldConfig,
  os: string,
  arch: string,
): Physics3DSession {
  const pw = createRapier3DPhysicsWorld(mod, {
    solverIterations: config.solverIterations,
    profileNativeStepTimings: true,
  });
  let lastTiming: NativePhysicsStepTiming | undefined;
  const unsub = pw.observeNativeStepTiming?.((timing) => {
    lastTiming = timing;
  });
  let ffiTotal = 0;
  let ffiWindow = 0;

  return {
    available: true,
    profile,
    config,
    physicsWorld: pw,
    rapierModule: mod,
    capabilities: () => ({
      backend: profile,
      dim: 3,
      arch,
      os,
      simdEnabled: profile === 'wasm-simd128',
      simdIsa: profile === 'wasm-simd128' ? 'wasm-simd128' : 'scalar',
      simdWidth: profile === 'wasm-simd128' ? 4 : 1,
      softSimdQuads: profile === 'wasm-simd128',
      avx2Supported: false,
      parallelCompiled: false,
      parallelEnabled: false,
      poolThreads: 1,
      parallelThreshold: 0,
      deterministic: true,
      lastStepUsedParallel: false,
      totalFfiExecCalls: ffiTotal,
      totalFfiQueryCalls: 0,
      wasmArtifactsLoaded: 1,
      webAssemblyAvailable: typeof WebAssembly !== 'undefined',
    }),
    consumeLastNativeTiming: () => {
      const t = lastTiming;
      lastTiming = undefined;
      return t;
    },
    recordFfiCalls: (delta) => {
      ffiTotal += delta;
      ffiWindow += delta;
    },
    takeFfiCallDelta: () => {
      const d = ffiWindow;
      ffiWindow = 0;
      return d;
    },
    dispose: () => {
      unsub?.();
      pw.dispose();
    },
  };
}

function wrapLiveFxp1Session(
  profile: BackendProfileKind,
  config: Fxp1WorldConfig,
  nativeHost: unknown,
  os: string,
  arch: string,
): Physics3DSession {
  const mod = getFxp1Rapier3DModule() as unknown as Rapier3DModule;
  const pw = createRapier3DPhysicsWorld(mod, {
    solverIterations: config.solverIterations,
    profileNativeStepTimings: true,
    batchMode: profile === 'native-simd-1t-fine' ? 'fine-grained' : 'fxp1',
    deterministic: config.deterministic,
    simdMode: config.simdMode,
    softSimdQuads: config.softSimdQuads,
    parallelThreads: config.parallelThreads,
    parallelBodyThreshold: config.parallelBodyThreshold,
  });
  let lastTiming: NativePhysicsStepTiming | undefined;
  const unsub = pw.observeNativeStepTiming?.((t) => {
    lastTiming = t;
  });
  const cAbi = resolveNativePhysicsCAbi(nativeHost);
  return {
    available: true,
    profile,
    config,
    physicsWorld: pw,
    rapierModule: mod,
    hasLiveFfiCounter: true,
    ...(cAbi ? { nativeCAbi: cAbi } : {}),
    capabilities: () => mapNativeCapabilities(pw, os, arch),
    consumeLastNativeTiming: () => {
      const t = lastTiming;
      lastTiming = undefined;
      if (t !== undefined) return t;
      return pw.lastStepCounters ? timingFromStepCounters(pw.lastStepCounters, config.dt) : undefined;
    },
    recordFfiCalls: () => {},
    takeFfiCallDelta: () => {
      const count = pw.ffiCallCount;
      pw.resetFfiCallCount();
      return count;
    },
    dispose: () => {
      unsub?.();
      pw.dispose();
    },
  };
}

async function createNative3DSession(
  profile: BackendProfileKind,
  config: Fxp1WorldConfig,
  loaders: BackendModuleLoaders | undefined,
  os: string,
  arch: string,
): Promise<Physics3DSession | UnavailablePhysicsSession> {
  if (loaders?.nativeWorld3DFactory) {
    const built = await loaders.nativeWorld3DFactory(config);
    if (built) {
      built.setBatchMode?.(profile !== 'native-simd-1t-fine');
      let lastTiming: NativePhysicsStepTiming | undefined;
      const unsub = built.world.observeNativeStepTiming?.((t) => {
        lastTiming = t;
      });
      let ffiWindow = 0;
      const cAbi = resolveNativePhysicsCAbi(loaders.nativeHost);
      return {
        available: true,
        profile,
        config,
        physicsWorld: built.world,
        ...(cAbi ? { nativeCAbi: cAbi } : {}),
        capabilities: built.capabilities,
        consumeLastNativeTiming: () => {
          const t = lastTiming;
          lastTiming = undefined;
          return t;
        },
        recordFfiCalls: (delta) => {
          ffiWindow += delta;
        },
        takeFfiCallDelta: () => {
          const d = ffiWindow;
          ffiWindow = 0;
          return d;
        },
        dispose: () => {
          unsub?.();
          built.world.dispose();
        },
      };
    }
  }
  if (loaders?.nativeHost !== undefined) {
    registerNativePhysicsHost(loaders.nativeHost as NativePhysicsCAbiHost);
  }
  if (hasNativePhysicsHost()) {
    if (profile === 'native-simd8-1t') {
      const probe = wrapLiveFxp1Session(profile, config, loaders?.nativeHost, os, arch);
      if (probe.capabilities().simdWidth < 8) {
        probe.dispose();
        return {
          available: false,
          profile,
          reason: 'AVX2 simd8 binary tier not active on current CPU/build',
          capabilities: makeUnavailableProbe(os, arch, config.deterministic),
        };
      }
      return probe;
    }
    return wrapLiveFxp1Session(profile, config, loaders?.nativeHost, os, arch);
  }
  return {
    available: false,
    profile,
    reason: 'Native Rust physics C-ABI (FXP1) not bound in current host',
    capabilities: makeUnavailableProbe(os, arch, config.deterministic),
  };
}

async function loadExplicitWasmRapier3D(): Promise<ReturnType<typeof loadRapier3D>> {
  const prev = getPhysicsBackendPreference();
  setPhysicsBackendPreference('wasm');
  try {
    return await loadRapier3D();
  } finally {
    setPhysicsBackendPreference(prev);
  }
}

export async function createPhysics3DSession(
  profile: BackendProfileKind,
  overrides?: Partial<Fxp1WorldConfig>,
  loaders?: BackendModuleLoaders,
): Promise<Physics3DSession | UnavailablePhysicsSession> {
  const os = loaders?.osTag ?? 'browser';
  const arch = loaders?.archTag ?? 'unknown';
  const config = configForProfile(profile, overrides);

  if (profile === 'wasm-scalar' || profile === 'wasm-simd128') {
    if (typeof WebAssembly === 'undefined') {
      return {
        available: false,
        profile,
        reason: 'WebAssembly disabled (--jitless runtime)',
        capabilities: makeUnavailableProbe(os, arch, config.deterministic),
      };
    }
    if (profile === 'wasm-simd128' && !supportsWasmSimd128()) {
      return {
        available: false,
        profile,
        reason: 'WASM SIMD128 unsupported by current VM',
        capabilities: makeUnavailableProbe(os, arch, config.deterministic),
      };
    }
    const loader = profile === 'wasm-scalar' ? loaders?.wasmScalar3D : loaders?.wasmSimd3D;
    if (loader) {
      const mod = await loader();
      return wrapWasmSession(profile, mod, config, os, arch);
    }
    if (profile === 'wasm-scalar' && supportsWasmSimd128() && !loaders?.wasmScalar3D) {
      return {
        available: false,
        profile,
        reason: 'Explicit scalar WASM module loader not supplied in browser default bundle',
        capabilities: makeUnavailableProbe(os, arch, config.deterministic),
      };
    }
    const loaded = await loadExplicitWasmRapier3D();
    if ('code' in loaded) {
      return {
        available: false,
        profile,
        reason: `loadRapier3D failed: ${String(loaded.code)}`,
        capabilities: makeUnavailableProbe(os, arch, config.deterministic),
      };
    }
    return wrapWasmSession(profile, loaded, config, os, arch);
  }

  return createNative3DSession(profile, config, loaders, os, arch);
}

export async function createDefaultVerification3DSession(
  loaders?: BackendModuleLoaders,
): Promise<Physics3DSession> {
  const nativeTry = await createPhysics3DSession('native-simd4-1t', undefined, loaders);
  if (nativeTry.available) return nativeTry;
  const simdTry = await createPhysics3DSession('wasm-simd128', undefined, loaders);
  if (simdTry.available) return simdTry;
  const scalarTry = await createPhysics3DSession('wasm-scalar', undefined, loaders);
  if (scalarTry.available) return scalarTry;
  throw new Error(`No physics 3D backend available: ${scalarTry.reason}`);
}

export async function createDefault2DWorld(
  loaders?: BackendModuleLoaders,
): Promise<{ physics2D: PhysicsWorld2D; module2D: Rapier2DModule }> {
  if (loaders?.nativeHost !== undefined) {
    registerNativePhysicsHost(loaders.nativeHost as NativePhysicsCAbiHost);
  }
  if (hasNativePhysicsHost()) {
    const mod = getFxp1Rapier2DModule() as unknown as Rapier2DModule;
    return {
      physics2D: createRapier2DPhysicsWorld(mod, { solverIterations: DEFAULT_SOLVER_ITERATIONS }),
      module2D: mod,
    };
  }
  const mod = loaders?.wasm2D ? await loaders.wasm2D() : await loadRapier2D();
  if ('code' in mod) {
    throw new Error(`Failed to load 2D physics backend: ${String(mod.code)}`);
  }
  return {
    physics2D: createRapier2DPhysicsWorld(mod, { solverIterations: DEFAULT_SOLVER_ITERATIONS }),
    module2D: mod,
  };
}

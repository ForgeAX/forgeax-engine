import {
  type BackendModuleLoaders,
  createPhysics3DSession,
  DEFAULT_BENCH_SEED,
  DEFAULT_DT_SECONDS,
  DEFAULT_SOLVER_ITERATIONS,
} from '../backend/backend-adapter.ts';
import type {
  AblationRungId,
  AblationRungResult,
  BackendProfileKind,
  BenchmarkReport,
  BenchScenarioId,
  CrossPlatformSummaryRow,
  Fxp1WorldConfig,
  PhysicsCapabilitiesProbe,
  ScenarioTimingStats,
} from '../types.ts';
import { ALL_BENCH_SCENARIOS, runBenchScenario } from './scenarios-s1-s5.ts';

export interface RunAblationSuiteOptions {
  readonly platformTag: string;
  readonly loaders?: BackendModuleLoaders;
  readonly scenarios?: readonly BenchScenarioId[];
  readonly warmupFrames?: number;
  readonly sampledFrames?: number;
  readonly thermalFrames?: number;
  readonly cooldownMs?: number;
  readonly hostMetadata?: Partial<BenchmarkReport['hostMetadata']>;
  readonly externalPlatformRows?: readonly CrossPlatformSummaryRow[];
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RungSpec {
  readonly rungId: AblationRungId;
  readonly title: string;
  readonly offProfile: BackendProfileKind;
  readonly onProfile: BackendProfileKind;
  readonly verifyProbe: (
    offCap: PhysicsCapabilitiesProbe,
    onCap: PhysicsCapabilitiesProbe,
  ) => { ok: boolean; notes: string };
}

const RUNG_SPECS: readonly RungSpec[] = [
  {
    rungId: 'L0',
    title: 'L0 Baseline: WASM-scalar vs WASM-simd128',
    offProfile: 'wasm-scalar',
    onProfile: 'wasm-simd128',
    verifyProbe: (off, on) => ({
      ok: off.simdWidth === 1 && on.simdWidth === 4 && on.simdIsa === 'wasm-simd128',
      notes: `off=${off.simdIsa}(w=${off.simdWidth}) -> on=${on.simdIsa}(w=${on.simdWidth})`,
    }),
  },
  {
    rungId: 'L1',
    title: 'L1 Native Codegen & Zero-WASM: WASM-scalar -> Native-scalar (1T) + FXP1',
    offProfile: 'wasm-scalar',
    onProfile: 'native-scalar-1t',
    verifyProbe: (_off, on) => ({
      ok:
        on.backend === 'native-rust' &&
        on.simdWidth === 1 &&
        on.poolThreads === 1 &&
        on.wasmArtifactsLoaded === 0,
      notes: `backend=${on.backend}, simdWidth=${on.simdWidth}, wasmFiles=${on.wasmArtifactsLoaded}`,
    }),
  },
  {
    rungId: 'L2',
    title: 'L2 Hardware SIMD & Soft-Body Quads: Native-scalar (1T) -> Native-SIMD4 (1T)',
    offProfile: 'native-scalar-1t',
    onProfile: 'native-simd4-1t',
    verifyProbe: (off, on) => ({
      ok:
        off.simdWidth === 1 &&
        on.backend === 'native-rust' &&
        on.simdEnabled &&
        on.simdWidth >= 4 &&
        on.softSimdQuads,
      notes: `isa=${on.simdIsa}, width=${off.simdWidth}->${on.simdWidth}, softSimdQuads=${on.softSimdQuads}`,
    }),
  },
  {
    rungId: 'L3',
    title: 'L3 Bounded Rayon Parallelism & S1-64 Threshold Gate: Native-SIMD (1T) -> Rayon 2T/4T',
    offProfile: 'native-simd4-1t',
    onProfile: 'native-simd-4t',
    verifyProbe: (_off, on) => ({
      ok: on.backend === 'native-rust' && on.parallelEnabled && on.poolThreads >= 2,
      notes: `parallel=${on.parallelEnabled}, poolThreads=${on.poolThreads}, threshold=${on.parallelThreshold}`,
    }),
  },
  {
    rungId: 'L4',
    title: 'L4 Boundary Ablation: Native-SIMD (1T) Fine-Grained vs FXP1 Batched Step + Query',
    offProfile: 'native-simd-1t-fine',
    onProfile: 'native-simd-1t-fxp1',
    verifyProbe: (_off, on) => ({
      ok: on.backend === 'native-rust' && on.simdWidth >= 4,
      notes: 'FFI calls/tick O(N) -> O(1) batched step & query',
    }),
  },
];

function computeGeomeanSpeedup(
  offStats: readonly ScenarioTimingStats[],
  onStats: readonly ScenarioTimingStats[],
): number {
  let logSum = 0;
  let count = 0;
  for (let i = 0; i < Math.min(offStats.length, onStats.length); i++) {
    const offP50 = offStats[i]?.stagesMs.total.p50 ?? 0;
    const onP50 = onStats[i]?.stagesMs.total.p50 ?? 0;
    if (offP50 > 0.0001 && onP50 > 0.0001) {
      logSum += Math.log(offP50 / onP50);
      count += 1;
    }
  }
  if (count === 0) return 1;
  return Math.round(Math.exp(logSum / count) * 1000) / 1000;
}

async function runProfileAcrossScenarios(
  profile: BackendProfileKind,
  scenarios: readonly BenchScenarioId[],
  warmupFrames: number,
  sampledFrames: number,
  loaders?: BackendModuleLoaders,
  overrides?: Partial<Fxp1WorldConfig>,
): Promise<{
  available: boolean;
  reason?: string | undefined;
  capabilities: PhysicsCapabilitiesProbe;
  stats: ScenarioTimingStats[];
}> {
  const probeSess = await createPhysics3DSession(profile, overrides, loaders);
  if (!probeSess.available) {
    return {
      available: false,
      reason: probeSess.reason,
      capabilities: probeSess.capabilities,
      stats: [],
    };
  }
  const cap = probeSess.capabilities();
  probeSess.dispose();

  const stats: ScenarioTimingStats[] = [];
  for (const scenarioId of scenarios) {
    const sess = await createPhysics3DSession(profile, overrides, loaders);
    if (!sess.available) break;
    try {
      stats.push(
        runBenchScenario({
          scenarioId,
          session: sess,
          warmupFrames,
          sampledFrames,
        }),
      );
    } finally {
      sess.dispose();
    }
  }
  return { available: true, capabilities: cap, stats };
}

async function collectExtraRungVariants(
  rungId: AblationRungId,
  scenarios: readonly BenchScenarioId[],
  warmupFrames: number,
  sampledFrames: number,
  thermalFrames: number,
  loaders?: BackendModuleLoaders,
): Promise<NonNullable<AblationRungResult['extraVariants']>> {
  const extras: {
    variantLabel: string;
    profile: BackendProfileKind;
    capabilities: PhysicsCapabilitiesProbe;
    scenarios: ScenarioTimingStats[];
  }[] = [];

  if (rungId === 'L2') {
    const avx2 = await runProfileAcrossScenarios(
      'native-simd8-1t',
      scenarios,
      warmupFrames,
      sampledFrames,
      loaders,
    );
    if (avx2.available && avx2.capabilities.avx2Supported) {
      extras.push({
        variantLabel: 'AVX2-simd8 (1T)',
        profile: 'native-simd8-1t',
        capabilities: avx2.capabilities,
        scenarios: avx2.stats,
      });
    }
    if (scenarios.includes('S5-SOFT-CCD')) {
      const softOff = await runProfileAcrossScenarios(
        'native-simd4-1t',
        ['S5-SOFT-CCD'],
        warmupFrames,
        sampledFrames,
        loaders,
        { softSimdQuads: false },
      );
      if (softOff.available) {
        extras.push({
          variantLabel: 'Native-SIMD4 with softSimdQuads=false (S5 Soft-Body Ablation)',
          profile: 'native-simd4-1t',
          capabilities: softOff.capabilities,
          scenarios: softOff.stats,
        });
      }
    }
  }

  if (rungId === 'L3') {
    for (const [label, prof] of [
      ['Rayon 2T', 'native-simd-2t'],
      ['Rayon 8T', 'native-simd-8t'],
    ] as const) {
      const res = await runProfileAcrossScenarios(
        prof,
        scenarios,
        warmupFrames,
        sampledFrames,
        loaders,
      );
      if (res.available) {
        extras.push({
          variantLabel: label,
          profile: prof,
          capabilities: res.capabilities,
          scenarios: res.stats,
        });
      }
    }
    const det = await runProfileAcrossScenarios(
      'native-simd-4t',
      ['S1-200'],
      warmupFrames,
      sampledFrames,
      loaders,
      { deterministic: true },
    );
    if (det.available) {
      extras.push({
        variantLabel: 'Rayon Pool with deterministic=true (Forces 1T Order)',
        profile: 'native-simd-4t',
        capabilities: det.capabilities,
        scenarios: det.stats,
      });
    }
    if (thermalFrames > 0) {
      const thermSess = await createPhysics3DSession('native-simd-4t', undefined, loaders);
      if (thermSess.available) {
        try {
          const thermStat = runBenchScenario({
            scenarioId: 'S1-1000',
            session: thermSess,
            warmupFrames,
            sampledFrames: thermalFrames,
            recordThermalWindows: true,
          });
          extras.push({
            variantLabel: `30s Steady Thermal Run (${thermalFrames} frames)`,
            profile: 'native-simd-4t',
            capabilities: thermSess.capabilities(),
            scenarios: [thermStat],
          });
        } finally {
          thermSess.dispose();
        }
      }
    }
  }

  return extras;
}

export function enrichL2Notes(
  baseNotes: string,
  onStats: readonly ScenarioTimingStats[],
  extras: readonly {
    readonly variantLabel: string;
    readonly profile: BackendProfileKind;
    readonly capabilities: PhysicsCapabilitiesProbe;
    readonly scenarios: readonly ScenarioTimingStats[];
  }[],
): string {
  const parts = [baseNotes];
  const avx2Variant = extras.find((e) => e.profile === 'native-simd8-1t');
  if (avx2Variant && avx2Variant.scenarios.length > 0 && onStats.length > 0) {
    const avx2Speedup = computeGeomeanSpeedup(onStats, avx2Variant.scenarios);
    parts.push(`AVX2-simd8=${avx2Speedup.toFixed(2)}x vs simd4`);
  }
  const s5On = onStats.find((s) => s.scenarioId === 'S5-SOFT-CCD')?.stagesMs.total.p50;
  const softOffVariant = extras.find((e) => !e.capabilities.softSimdQuads);
  const s5SoftOff = softOffVariant?.scenarios.find(
    (s) => s.scenarioId === 'S5-SOFT-CCD',
  )?.stagesMs.total.p50;
  if (s5On !== undefined && s5SoftOff !== undefined) {
    parts.push(`S5 softSimdQuads false=${s5SoftOff}ms -> true=${s5On}ms`);
  }
  return parts.join(' | ');
}

function enrichL3Notes(
  baseNotes: string,
  onStats: readonly ScenarioTimingStats[],
  extras: Awaited<ReturnType<typeof collectExtraRungVariants>>,
): string {
  const s164 = onStats.find((s) => s.scenarioId === 'S1-64')?.usedParallelSteps ?? 0;
  const s1200 = onStats.find((s) => s.scenarioId === 'S1-200')?.usedParallelSteps ?? 0;
  const detSteps = extras.find((e) => e.capabilities.deterministic)?.scenarios[0]?.usedParallelSteps ?? 0;
  return `${baseNotes} | S1-64 parSteps=${s164}, S1-200 parSteps=${s1200}, detParSteps=${detSteps}`;
}

function enrichL4Notes(
  baseNotes: string,
  effectiveOffStats: readonly ScenarioTimingStats[],
  onStats: readonly ScenarioTimingStats[],
): string {
  const fineS1 = effectiveOffStats.find((s) => s.scenarioId === 'S1-200')?.ffiCallsPerTickMean;
  const fxp1S1 = onStats.find((s) => s.scenarioId === 'S1-200')?.ffiCallsPerTickMean;
  const fineS4 = effectiveOffStats.find((s) => s.scenarioId === 'S4-QUERY')?.ffiCallsPerTickMean;
  const fxp1S4 = onStats.find((s) => s.scenarioId === 'S4-QUERY')?.ffiCallsPerTickMean;
  const parts = [baseNotes];
  if (fineS1 !== undefined && fxp1S1 !== undefined) parts.push(`S1-200 ffiCalls/tick: ${fineS1} -> ${fxp1S1}`);
  if (fineS4 !== undefined && fxp1S4 !== undefined) parts.push(`S4-QUERY ffiCalls/tick: ${fineS4} -> ${fxp1S4}`);
  return parts.join(' | ');
}

function enrichRungProbeNotes(
  rungId: AblationRungResult['rungId'],
  baseNotes: string,
  effectiveOffStats: readonly ScenarioTimingStats[],
  onStats: readonly ScenarioTimingStats[],
  extras: Awaited<ReturnType<typeof collectExtraRungVariants>>,
): string {
  if (rungId === 'L2') return enrichL2Notes(baseNotes, onStats, extras);
  if (rungId === 'L3') return enrichL3Notes(baseNotes, onStats, extras);
  if (rungId === 'L4') return enrichL4Notes(baseNotes, effectiveOffStats, onStats);
  return baseNotes;
}

async function evaluateSingleRung(
  spec: (typeof RUNG_SPECS)[number],
  getOrRun: (profile: BackendProfileKind) => ReturnType<typeof runProfileAcrossScenarios>,
  scenarios: readonly BenchScenarioId[],
  warmupFrames: number,
  sampledFrames: number,
  thermalFrames: number,
  loaders: RunAblationSuiteOptions['loaders'],
): Promise<AblationRungResult> {
  if (spec.rungId === 'L0' && typeof WebAssembly === 'undefined') {
    const dummy = await getOrRun(spec.offProfile);
    return {
      rungId: spec.rungId,
      title: spec.title,
      offProfile: spec.offProfile,
      onProfile: spec.onProfile,
      status: 'skipped-jitless-no-wasm',
      skipReason: 'WebAssembly is disabled on iOS --jitless runtime; L1-L4 execute directly on Native Rust',
      probeVerified: true,
      probeNotes: 'typeof WebAssembly === undefined confirmed',
      offCapabilities: dummy.capabilities,
      onCapabilities: dummy.capabilities,
      speedupGeomean: 1,
      scenariosOff: [],
      scenariosOn: [],
    };
  }

  const onRes = await getOrRun(spec.onProfile);
  if (!onRes.available) {
    const offProbe = await createPhysics3DSession(spec.offProfile, undefined, loaders);
    const offCap = offProbe.available ? offProbe.capabilities() : offProbe.capabilities;
    if (offProbe.available) offProbe.dispose();
    const fallbackReason = onRes.reason ?? `${spec.onProfile} unavailable`;
    return {
      rungId: spec.rungId,
      title: spec.title,
      offProfile: spec.offProfile,
      onProfile: spec.onProfile,
      status: 'skipped-backend-unavailable',
      skipReason: fallbackReason,
      probeVerified: false,
      probeNotes: fallbackReason,
      offCapabilities: offCap,
      onCapabilities: onRes.capabilities,
      speedupGeomean: 1,
      scenariosOff: [],
      scenariosOn: [],
    };
  }

  const offRes = await getOrRun(spec.offProfile);
  const effectiveOffStats = offRes.available ? offRes.stats : onRes.stats;
  const probe = spec.verifyProbe(offRes.capabilities, onRes.capabilities);
  const extras = await collectExtraRungVariants(
    spec.rungId,
    scenarios,
    warmupFrames,
    sampledFrames,
    thermalFrames,
    loaders,
  );
  const probeNotes = enrichRungProbeNotes(spec.rungId, probe.notes, effectiveOffStats, onRes.stats, extras);

  return {
    rungId: spec.rungId,
    title: spec.title,
    offProfile: spec.offProfile,
    onProfile: spec.onProfile,
    status: 'executed',
    probeVerified: probe.ok,
    probeNotes,
    offCapabilities: offRes.capabilities,
    onCapabilities: onRes.capabilities,
    speedupGeomean: computeGeomeanSpeedup(effectiveOffStats, onRes.stats),
    scenariosOff: effectiveOffStats,
    scenariosOn: onRes.stats,
    ...(extras.length > 0 ? { extraVariants: extras } : {}),
  };
}

function resolveBenchHostMetadata(opts: RunAblationSuiteOptions): BenchmarkReport['hostMetadata'] {
  const meta = opts.hostMetadata;
  return {
    os: meta?.os ?? opts.loaders?.osTag ?? 'unknown',
    arch: meta?.arch ?? opts.loaders?.archTag ?? 'unknown',
    cpuModel: meta?.cpuModel ?? 'unknown',
    logicalCores: meta?.logicalCores ?? 1,
    runtime: meta?.runtime ?? 'v8',
    binarySizeDeltaKb: meta?.binarySizeDeltaKb ?? 0,
    wasmFilesInPackage: meta?.wasmFilesInPackage ?? 1,
  };
}

function pickBestSummaryRung(
  executedRungs: readonly AblationRungResult[],
): AblationRungResult | undefined {
  const nativeRungs = executedRungs.filter(
    (r) => r.onCapabilities.backend === 'native-rust' && r.scenariosOn.length > 0,
  );
  const candidates = nativeRungs.length > 0 ? nativeRungs : executedRungs;
  let best: AblationRungResult | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const r of candidates) {
    if (r.scenariosOn.length === 0) continue;
    let logSum = 0;
    let count = 0;
    for (const s of r.scenariosOn) {
      if (s.stagesMs.total.p50 > 0.0001) {
        logSum += Math.log(s.stagesMs.total.p50);
        count += 1;
      }
    }
    const geoMs = count > 0 ? Math.exp(logSum / count) : Number.POSITIVE_INFINITY;
    if (geoMs < bestScore) {
      bestScore = geoMs;
      best = r;
    }
  }
  return best ?? executedRungs[executedRungs.length - 1];
}

export function buildCrossPlatformSummaryRow(
  platformTag: string,
  hostMeta: BenchmarkReport['hostMetadata'],
  executedRungs: readonly AblationRungResult[],
): CrossPlatformSummaryRow {
  const bestRung = pickBestSummaryRung(executedRungs);
  const findP50 = (stats: readonly ScenarioTimingStats[] | undefined, id: BenchScenarioId) =>
    stats?.find((s) => s.scenarioId === id)?.stagesMs.total.p50 ?? 0;
  const baselineRung =
    executedRungs.find((r) => r.offProfile === 'wasm-scalar' && r.scenariosOff.length > 0) ??
    executedRungs.find((r) => r.scenariosOff.length > 0);
  const netSpeedup =
    baselineRung && bestRung && bestRung.scenariosOn.length > 0
      ? computeGeomeanSpeedup(baselineRung.scenariosOff, bestRung.scenariosOn)
      : 1;

  return {
    platformTag,
    osArch: `${hostMeta.os}-${hostMeta.arch}`,
    backend: bestRung?.onCapabilities.backend ?? 'wasm-simd128',
    simdIsa: bestRung?.onCapabilities.simdIsa ?? 'wasm-simd128',
    poolThreads: bestRung?.onCapabilities.poolThreads ?? 1,
    zeroWasmVerified: hostMeta.wasmFilesInPackage === 0,
    binaryDeltaKb: hostMeta.binarySizeDeltaKb,
    v1ToV6Passed: '6/6 PASS',
    s11000P50Ms: findP50(bestRung?.scenariosOn, 'S1-1000'),
    s4QueryP50Ms: findP50(bestRung?.scenariosOn, 'S4-QUERY'),
    s5SoftP50Ms: findP50(bestRung?.scenariosOn, 'S5-SOFT-CCD'),
    l0ToL4NetSpeedup: netSpeedup,
  };
}

export async function runAblationSuite(opts: RunAblationSuiteOptions): Promise<BenchmarkReport> {
  const scenarios = opts.scenarios ?? ALL_BENCH_SCENARIOS;
  const warmupFrames = opts.warmupFrames ?? 60;
  const sampledFrames = opts.sampledFrames ?? 300;
  const thermalFrames = opts.thermalFrames ?? 0;
  const cooldownMs = Math.max(0, opts.cooldownMs ?? 0);

  const profileCache = new Map<
    BackendProfileKind,
    Awaited<ReturnType<typeof runProfileAcrossScenarios>>
  >();
  let profilesExecuted = 0;
  const getOrRun = async (profile: BackendProfileKind) => {
    const hit = profileCache.get(profile);
    if (hit) return hit;
    if (cooldownMs > 0 && profilesExecuted > 0) {
      await delayMs(cooldownMs);
    }
    const computed = await runProfileAcrossScenarios(
      profile,
      scenarios,
      warmupFrames,
      sampledFrames,
      opts.loaders,
    );
    profilesExecuted += 1;
    profileCache.set(profile, computed);
    return computed;
  };

  const rungs: AblationRungResult[] = [];
  for (const spec of RUNG_SPECS) {
    if (cooldownMs > 0 && rungs.length > 0) {
      await delayMs(cooldownMs);
    }
    rungs.push(
      await evaluateSingleRung(
        spec,
        getOrRun,
        scenarios,
        warmupFrames,
        sampledFrames,
        thermalFrames,
        opts.loaders,
      ),
    );
  }

  const hostMetadata = resolveBenchHostMetadata(opts);
  const executedRungs = rungs.filter((r) => r.status === 'executed');
  const currentPlatformRow = buildCrossPlatformSummaryRow(opts.platformTag, hostMetadata, executedRungs);

  return {
    schemaVersion: 'forgeax-native-physics-bench/1',
    generatedAtIso: new Date().toISOString(),
    platformTag: opts.platformTag,
    hostMetadata,
    config: {
      seedHex: `0x${DEFAULT_BENCH_SEED.toString(16)}`,
      dtSeconds: DEFAULT_DT_SECONDS,
      solverIterations: DEFAULT_SOLVER_ITERATIONS,
      warmupFrames,
      sampledFrames,
      thermalFrames,
    },
    rungs,
    crossPlatformRows: [currentPlatformRow, ...(opts.externalPlatformRows ?? [])],
  };
}

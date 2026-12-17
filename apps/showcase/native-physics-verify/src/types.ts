export type VerificationCaseId = 'V1' | 'V2' | 'V3' | 'V4' | 'V5' | 'V6';

export type AblationRungId = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type BenchScenarioId =
  | 'S1-64'
  | 'S1-200'
  | 'S1-1000'
  | 'S1-3000'
  | 'S2-1024'
  | 'S3-1000'
  | 'S4-QUERY'
  | 'S5-SOFT-CCD';

export type BackendProfileKind =
  | 'wasm-scalar'
  | 'wasm-simd128'
  | 'native-scalar-1t'
  | 'native-simd4-1t'
  | 'native-simd8-1t'
  | 'native-simd-2t'
  | 'native-simd-4t'
  | 'native-simd-8t'
  | 'native-simd-1t-fine'
  | 'native-simd-1t-fxp1';

export interface Fxp1WorldConfig {
  readonly gravity: readonly [number, number, number];
  readonly dt: number;
  readonly solverIterations: number;
  readonly deterministic: boolean;
  readonly simdMode: 'auto' | 'scalar' | 'simd4' | 'simd8';
  readonly softSimdQuads: boolean;
  readonly parallelThreads: number;
  readonly parallelBodyThreshold: number;
}

export interface PhysicsCapabilitiesProbe {
  readonly backend: 'native-rust' | 'wasm-scalar' | 'wasm-simd128' | 'unavailable';
  readonly dim: 2 | 3;
  readonly arch: string;
  readonly os: string;
  readonly simdEnabled: boolean;
  readonly simdIsa: string;
  readonly simdWidth: number;
  readonly softSimdQuads: boolean;
  readonly avx2Supported: boolean;
  readonly parallelCompiled: boolean;
  readonly parallelEnabled: boolean;
  readonly poolThreads: number;
  readonly parallelThreshold: number;
  readonly deterministic: boolean;
  readonly lastStepUsedParallel: boolean;
  readonly totalFfiExecCalls: number;
  readonly totalFfiQueryCalls: number;
  readonly wasmArtifactsLoaded: number;
  readonly webAssemblyAvailable: boolean;
}

export interface CaseCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly observed: string;
  readonly expected: string;
}

export interface CaseCameraPose {
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fovRadians?: number;
}

export interface CaseResult {
  readonly id: VerificationCaseId;
  readonly title: string;
  readonly passed: boolean;
  readonly totalFrames: number;
  readonly keyframeTick: number;
  readonly durationMs: number;
  readonly nanCount: number;
  readonly tunnelingCount: number;
  readonly debugLineFloatCount: number;
  readonly screenshotRelPath?: string;
  readonly screenshotBase64Png?: string;
  readonly metrics: Readonly<Record<string, number | string | boolean>>;
  readonly checks: readonly CaseCheck[];
}

export interface ParityComparisonResult {
  readonly label: string;
  readonly baselineProfile: BackendProfileKind;
  readonly candidateProfile: BackendProfileKind;
  readonly executed: boolean;
  readonly skipReason?: string;
  readonly deterministic: boolean;
  readonly steps: number;
  readonly bodyCount: number;
  readonly maxPositionDeviationM: number;
  readonly rmsPositionDeviationM: number;
  readonly snapshotRollbackMaxErrorM: number;
  readonly trajectoryThresholdM: number;
  readonly rollbackThresholdM: number;
  readonly passed: boolean;
}

export interface VerificationReport {
  readonly schemaVersion: 'forgeax-native-physics-verify/1';
  readonly generatedAtIso: string;
  readonly platformTag: string;
  readonly backendSummary: PhysicsCapabilitiesProbe;
  readonly allCasesPassed: boolean;
  readonly cases: readonly CaseResult[];
  readonly parity: readonly ParityComparisonResult[];
}

export interface PercentilesMs {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly mean: number;
}

export interface StageBreakdownStats {
  readonly total: PercentilesMs;
  readonly sync: PercentilesMs;
  readonly broad: PercentilesMs;
  readonly narrow: PercentilesMs;
  readonly solver: PercentilesMs;
  readonly ccd: PercentilesMs;
  readonly writeback: PercentilesMs;
  readonly ecsOther?: PercentilesMs;
  readonly query: PercentilesMs;
}

export interface ThermalSamplePoint {
  readonly frame: number;
  readonly elapsedSec: number;
  readonly windowP50Ms: number;
  readonly windowP99Ms: number;
}

export interface ScenarioTimingStats {
  readonly scenarioId: BenchScenarioId;
  readonly profile: BackendProfileKind;
  readonly warmupFrames: number;
  readonly sampledFrames: number;
  readonly bodyCountPeak: number;
  readonly stagesMs: StageBreakdownStats;
  readonly ffiCallsPerTickMean: number;
  readonly heapDeltaKb: number;
  readonly gcPauseEventsEstimate: number;
  readonly usedParallelSteps: number;
  readonly nanOrTunnelViolations: number;
  readonly thermalCurve?: readonly ThermalSamplePoint[];
}

export interface AblationRungResult {
  readonly rungId: AblationRungId;
  readonly title: string;
  readonly offProfile: BackendProfileKind;
  readonly onProfile: BackendProfileKind;
  readonly status: 'executed' | 'skipped-backend-unavailable' | 'skipped-jitless-no-wasm';
  readonly skipReason?: string;
  readonly probeVerified: boolean;
  readonly probeNotes: string;
  readonly offCapabilities: PhysicsCapabilitiesProbe;
  readonly onCapabilities: PhysicsCapabilitiesProbe;
  readonly speedupGeomean: number;
  readonly scenariosOff: readonly ScenarioTimingStats[];
  readonly scenariosOn: readonly ScenarioTimingStats[];
  readonly extraVariants?: readonly {
    readonly variantLabel: string;
    readonly profile: BackendProfileKind;
    readonly capabilities: PhysicsCapabilitiesProbe;
    readonly scenarios: readonly ScenarioTimingStats[];
  }[];
}

export interface CrossPlatformSummaryRow {
  readonly platformTag: string;
  readonly osArch: string;
  readonly backend: string;
  readonly simdIsa: string;
  readonly poolThreads: number;
  readonly zeroWasmVerified: boolean;
  readonly binaryDeltaKb: number;
  readonly v1ToV6Passed: string;
  readonly s11000P50Ms: number;
  readonly s4QueryP50Ms: number;
  readonly s5SoftP50Ms: number;
  readonly l0ToL4NetSpeedup: number;
}

export interface BenchmarkReport {
  readonly schemaVersion: 'forgeax-native-physics-bench/1';
  readonly generatedAtIso: string;
  readonly platformTag: string;
  readonly hostMetadata: {
    readonly os: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCores: number;
    readonly runtime: string;
    readonly binarySizeDeltaKb: number;
    readonly wasmFilesInPackage: number;
  };
  readonly config: {
    readonly seedHex: string;
    readonly dtSeconds: number;
    readonly solverIterations: number;
    readonly warmupFrames: number;
    readonly sampledFrames: number;
    readonly thermalFrames: number;
  };
  readonly rungs: readonly AblationRungResult[];
  readonly crossPlatformRows: readonly CrossPlatformSummaryRow[];
}

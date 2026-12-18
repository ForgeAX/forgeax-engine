import type { BlitzUi, UiResources, UiSafeAreaInsets, UiWasmHost } from '@forgeax/engine-ui-blitz';
import type { EngineRenderMode } from './gpu-raster-host.ts';

export type { EngineRenderMode, UiSafeAreaInsets };

export type BenchCategory = 'catalog' | 'scenario';

export type CatalogClusterId = 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6' | 'C7' | 'C8';

export type ScenarioZoneId = 'ZA' | 'ZB' | 'ZC' | 'ZD' | 'ZE';

export type BenchGroupId = CatalogClusterId | ScenarioZoneId;

export type Severity = 'critical' | 'high' | 'medium' | 'info';

export interface AttrToggle {
  readonly id: string;
  readonly label: string;
  readonly defaultOn?: boolean;
  readonly apply: (doc: Document, active: boolean, ui?: BlitzUi) => void;
}

export interface StressContext {
  readonly document: Document;
  readonly ui: BlitzUi;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly frameIndex: number;
  readonly timeMs: number;
  readonly metrics: Record<string, number>;
}

export interface AssertionResult {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly severity: Severity;
  readonly detail: string;
}

export interface BenchCase {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly category: BenchCategory;
  readonly group: BenchGroupId;
  readonly tags: readonly string[];
  readonly inputTypes?: readonly string[];
  readonly attributes?: readonly string[];
  readonly portableCheck?: boolean;
  readonly width: number;
  readonly height: number;
  readonly html: string;
  readonly toggles?: readonly AttrToggle[];
  readonly stressFrames?: number;
  readonly setup?: (doc: Document, ui?: BlitzUi) => void | Promise<void>;
  readonly step?: (ctx: StressContext) => void | Promise<void>;
  readonly verify?: (
    ctx: StressContext,
  ) => readonly AssertionResult[] | Promise<readonly AssertionResult[]>;
}

export interface GeometrySnapshot {
  readonly key: string;
  readonly tag: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
}

export interface GeometryDiffItem {
  readonly key: string;
  readonly tag: string;
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
  readonly dScrollW: number;
  readonly dScrollH: number;
  readonly maxDelta: number;
  readonly browser: GeometrySnapshot;
  readonly blitz: GeometrySnapshot;
}

export interface HitDiffItem {
  readonly x: number;
  readonly y: number;
  readonly browserTarget: string;
  readonly blitzTarget: string;
}

export interface PixelHotspot {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly diffPercent: number;
  readonly maxDelta: number;
}

export interface PixelSanityReport {
  readonly nonTransparentPixels: number;
  readonly uniqueColorSampleCount: number;
  readonly meanLuma: number;
  readonly isBlankOrSolid: boolean;
}

export interface PixelDiffStats {
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
  readonly diffPixels: number;
  readonly diffPercent: number;
  readonly exactMatchPercent?: number;
  readonly closeMatchPercent?: number;
  readonly similarityPercent?: number;
  readonly maxChannelDelta: number;
  readonly meanAbsDelta: number;
  readonly rmse: number;
  readonly psnrDb: number;
  readonly hotspots: readonly PixelHotspot[];
  readonly heatmapRgba?: Uint8ClampedArray;
  readonly noiseRgba?: Uint8ClampedArray;
}

export interface FrameTimingStats {
  readonly samplesMs: readonly number[];
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly dirtyFrames: number;
  readonly idleNullFrames: number;
}

export interface GpuTelemetry {
  readonly attempted: boolean;
  readonly succeeded: boolean;
  readonly executedOnGpu?: boolean;
  readonly gpuRasterMs?: number;
  readonly adapterLabel?: string;
  readonly passCount: number;
  readonly imageCount: number;
  readonly commandBytes: number;
  readonly imageBytes: number;
  readonly error?: string;
}

export interface PaintProfileSnapshot {
  readonly resolveUs: number;
  readonly paintSceneUs: number;
  readonly uploadedImageBytes: number;
  readonly imageCount: number;
  readonly dirtyPaints: number;
  readonly paintAttempts: number | null;
}

export interface AtlasDefectTarget {
  readonly pageId: string;
  readonly specimenId: string;
  readonly expectedUnsupported?: boolean;
}

export interface CaseRunReport {
  readonly caseId: string;
  readonly title: string;
  readonly category: BenchCategory;
  readonly group: BenchGroupId;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly portableErrors: readonly string[];
  readonly runtimeErrors: readonly string[];
  readonly blitzBackend: string;
  readonly compositorActive: boolean;
  readonly timing: FrameTimingStats;
  readonly gpu: GpuTelemetry;
  readonly paintProfile: PaintProfileSnapshot | null;
  readonly metrics: Readonly<Record<string, number>>;
  readonly assertions: readonly AssertionResult[];
  readonly geometryDiffs: readonly GeometryDiffItem[];
  readonly hitDiffs: readonly HitDiffItem[];
  readonly hitTotalProbes: number;
  readonly pixelDiff: PixelDiffStats | null;
  readonly blitzParityDiff: PixelDiffStats | null;
  readonly pixelSanity: PixelSanityReport | null;
  readonly blitzPixels: Uint8Array | null;
  readonly browserPixels?: Uint8ClampedArray | null;
  readonly atlasTarget?: AtlasDefectTarget;
}

export interface ProfileAnomaly {
  readonly id: string;
  readonly severity: Severity;
  readonly title: string;
  readonly detail: string;
}

export interface CoverageAudit {
  readonly expectedNative: readonly string[];
  readonly coveredNative: readonly string[];
  readonly missingNative: readonly string[];
  readonly expectedDocument: readonly string[];
  readonly coveredDocument: readonly string[];
  readonly missingDocument: readonly string[];
  readonly expectedInputTypes: readonly string[];
  readonly coveredInputTypes: readonly string[];
  readonly missingInputTypes: readonly string[];
  readonly probeElements: readonly string[];
  readonly totalCoveredElements: number;
  readonly anomalies: readonly ProfileAnomaly[];
}

export type DefectCategory =
  | 'profile'
  | 'portable'
  | 'runtime'
  | 'assertion'
  | 'geometry'
  | 'hit-test'
  | 'pixel'
  | 'gpu'
  | 'perf';

export interface RadarDefect {
  readonly id: string;
  readonly caseId: string;
  readonly caseTitle: string;
  readonly category: DefectCategory;
  readonly severity: Severity;
  readonly summary: string;
  readonly detail: string;
  readonly atlasTarget?: AtlasDefectTarget;
}

export interface ExtraFontAsset {
  readonly family: string;
  readonly bytes: Uint8Array;
  readonly weight?: number;
}

export interface BlitzRunEnvironment {
  readonly wasm: UiWasmHost;
  readonly font: Uint8Array;
  readonly fontFamily?: string;
  readonly extraFonts?: readonly ExtraFontAsset[];
  readonly pixelRatio?: number;
  readonly activeToggles?: ReadonlySet<string>;
  readonly runStress?: boolean;
  readonly includeGpu?: boolean;
  readonly includeSelfParity?: boolean;
  readonly resources?: UiResources;
  readonly renderMode?: EngineRenderMode;
  readonly safeAreaInsets?: UiSafeAreaInsets;
  readonly reducedMotion?: boolean;
}

/** Schema version identifier for modularity MRI reports. */
export const MODULARITY_MRI_SCHEMA_VERSION = 'forgeax-modularity-mri/1' as const;

/** Target platform modeled by `forgeax project analyze`. */
export type AnalyzeTarget = 'browser' | 'wechat' | 'native';

/** Emitted artifact classification for byte accounting. */
export type MriCategory = 'js' | 'wasm' | 'asset' | 'shader' | 'font' | 'html' | 'other';

/** Top module byte contribution inside one emitted chunk. */
export interface MriModuleContribution {
  readonly id: string;
  readonly rawBytes: number;
}

/** Byte breakdown for one emitted file in the analyzed output directory. */
export interface MriFileEntry {
  readonly path: string;
  readonly category: MriCategory;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly isEntry?: boolean;
  readonly topModules?: readonly MriModuleContribution[];
}

/** Parsed WebAssembly binary section contribution. */
export interface MriWasmSection {
  readonly id: number;
  readonly name: string;
  readonly rawBytes: number;
  readonly sharePct: number;
}

/** WebAssembly artifact breakdown including debug `name` custom section bytes. */
export interface MriWasmFileReport {
  readonly path: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly debugNameBytes: number;
  readonly sections: readonly MriWasmSection[];
}

/** Shortest static/dynamic import chain explaining why a package or capability was pulled in. */
export interface MriPullChain {
  readonly target: string;
  readonly entry: string;
  readonly hops: readonly string[];
  readonly dynamic: boolean;
}

/** Classification of an attributed module owner. */
export type MriPackageKind = 'engine' | 'npm' | 'project' | 'virtual';

/** Package-level attribution entry (includes unused installed `@forgeax/engine-*` packages). */
export interface MriPackageEntry {
  readonly name: string;
  readonly kind: MriPackageKind;
  readonly used: boolean;
  readonly moduleCount: number;
  readonly rawBytes: number;
  readonly gzipBytesEst: number;
  readonly chunks: readonly string[];
  readonly pullChain?: MriPullChain;
}

/** Fine-grained capability attribution entry. */
export interface MriCapabilityEntry {
  readonly id: string;
  readonly displayName: string;
  readonly group: string;
  readonly status: 'bundled' | 'pruned';
  readonly fileCount: number;
  readonly rawBytes: number;
  readonly pullChain?: MriPullChain;
}

/** High-level architecture domain lane for engine packages and plugins. */
export type MriPluginDomain =
  | 'kernel'
  | 'render'
  | 'simulation'
  | 'assets'
  | 'platform'
  | 'diagnostics';

/** Execution realm declared on a plugin descriptor. */
export type MriPluginRealm = 'world' | 'render' | 'host' | 'shared';

/** Microkernel layering tier declared on a plugin descriptor (default `'domain'`). */
export type MriPluginTier = 'kernel' | 'domain';

/** Build-graph status assigned to a discovered plugin descriptor. */
export type MriPluginBuildStatus =
  | 'kernel'
  | 'bundled-eager'
  | 'bundled-lazy'
  | 'pruned'
  | 'unsupported';

/** Target profile identifiers modeled in the platform capability matrix. */
export type MriTargetProfileId =
  | 'browser-webgpu'
  | 'browser-webgl2'
  | 'wechat'
  | 'native-desktop'
  | 'openxr';

/** One discovered plugin descriptor cross-referenced against the project build graph. */
export interface MriPluginCatalogEntry {
  readonly id: string;
  readonly displayName: string;
  readonly packageName: string;
  readonly domain: MriPluginDomain;
  readonly realm: MriPluginRealm;
  readonly tier?: MriPluginTier;
  readonly sourcePath: string;
  readonly capabilities: readonly string[];
  readonly dependsOn: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly children?: readonly string[];
  readonly summary?: string;
  readonly status: MriPluginBuildStatus;
  readonly rawBytes: number;
  readonly chunks: readonly string[];
  readonly pullChain?: MriPullChain;
  readonly unsupportedCapabilities?: readonly string[];
  readonly isBundle?: boolean;
}

/** Architecture hygiene and plugin classification totals. */
export interface MriArchitectureCoverage {
  readonly totalPackages: number;
  readonly sideEffectsFalseCount: number;
  readonly addonDependencyEdges: number;
  readonly packagesWithDescriptors: number;
  readonly totalPlugins: number;
  readonly bundledEagerCount: number;
  readonly bundledLazyCount: number;
  readonly prunedCount: number;
  readonly unsupportedCount: number;
  readonly kernelCount: number;
  readonly kernelBytes: number;
  readonly pluginBytes: number;
  readonly byDomain: Readonly<Record<MriPluginDomain, number>>;
}

/** Eligibility summary for one target platform profile in the capability matrix. */
export interface MriTargetMatrixRow {
  readonly target: MriTargetProfileId;
  readonly label: string;
  readonly capabilities: readonly string[];
  readonly totalPlugins: number;
  readonly eligibleCount: number;
  readonly prunedCount: number;
  readonly notablePruned: readonly string[];
  readonly prunedPluginIds: readonly string[];
}

/** Engine-wide kernel, plugin catalog, coverage, and target matrix topology report. */
export interface MriArchitectureReport {
  readonly kernelPackages: readonly string[];
  readonly plugins: readonly MriPluginCatalogEntry[];
  readonly coverage: MriArchitectureCoverage;
  readonly targetMatrix: readonly MriTargetMatrixRow[];
}

/** One URL requested more than once during the runtime boot probe. */
export interface MriRepeatedUrlEntry {
  readonly url: string;
  readonly count: number;
  readonly unitBytes: number;
  readonly totalRawBytes: number;
  readonly repeatedRawBytes: number;
}

/** Optional runtime boot telemetry collected under headless Chromium (`--runtime`). */
export interface MriRuntimeReport {
  readonly bootWireRawBytes: number;
  readonly bootWireGzipBytes: number;
  readonly requestCount: number;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly repeatedUrls?: readonly MriRepeatedUrlEntry[];
  readonly pluginTree?: unknown;
  readonly renderPasses?: readonly string[];
}

/** Per-category byte totals inside `ModularityMriReport.summary`. */
export interface MriCategorySummary {
  readonly files: number;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

/** Intentional multi-backend runtime peers shipped under one `fallbackGroup`. */
export interface MriFallbackPeerGroup {
  readonly fallbackGroup: string;
  readonly stem: string;
  readonly peers: readonly { readonly path: string; readonly rawBytes: number }[];
  readonly reason: 'fallback-peer';
}

/** Top-level aggregate counts and totals for one MRI report. */
export interface MriSummary {
  readonly totalFiles: number;
  readonly totalRawBytes: number;
  readonly totalGzipBytes: number;
  readonly byCategory: Readonly<Record<MriCategory, MriCategorySummary>>;
  readonly enginePackagesTotal: number;
  readonly enginePackagesUsed: number;
  readonly enginePackagesUnused: number;
  readonly capabilitiesBundled: number;
  readonly capabilitiesPruned: number;
  readonly duplicateModuleWarnings: readonly string[];
  readonly fallbackPeers?: readonly MriFallbackPeerGroup[];
}

/** Project metadata recorded in the MRI report. */
export interface MriProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}

/** Single-source JSON contract emitted by `forgeax project analyze` and `project.analyze`. */
export interface ModularityMriReport {
  readonly schemaVersion: typeof MODULARITY_MRI_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly project: MriProjectInfo;
  readonly target: AnalyzeTarget;
  readonly summary: MriSummary;
  readonly files: readonly MriFileEntry[];
  readonly wasm: readonly MriWasmFileReport[];
  readonly packages: readonly MriPackageEntry[];
  readonly capabilities: readonly MriCapabilityEntry[];
  readonly runtime?: MriRuntimeReport;
  readonly architecture?: MriArchitectureReport;
}

/** Options accepted by `analyzeProject` and `forgeax project analyze`. */
export interface AnalyzeProjectOptions {
  readonly root?: string;
  readonly target?: AnalyzeTarget;
  readonly base?: string;
  readonly outDir?: string;
  readonly html?: string;
  readonly runtime?: boolean;
  readonly keepOutDir?: boolean;
  readonly json?: boolean;
}

/** Budget gate thresholds evaluated against a {@link ModularityMriReport}. */
export interface ModularityBudgetSpec {
  readonly maxRawBytes?: number;
  readonly maxGzipBytes?: number;
  readonly forbidPackages?: readonly string[];
  readonly forbidCapabilities?: readonly string[];
  readonly noDuplicateWarnings?: boolean;
}

/** Structured result returned by {@link checkModularityBudget}. */
export interface ModularityBudgetResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

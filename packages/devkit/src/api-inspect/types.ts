export interface ApiInspectOptions {
  readonly root?: string;
  readonly query?: string;
  readonly facade?: string;
  readonly search?: string;
  readonly wgsl?: string | boolean;
  readonly limit?: number;
  readonly values?: boolean;
  readonly docs?: boolean;
  readonly expand?: boolean;
  readonly json?: boolean;
}

export interface FacadeEntry {
  readonly facade: string;
  readonly importPath: string;
  readonly typesPath: string;
  readonly runtimePath?: string;
}

export interface IndexedMemberSpan {
  readonly start: number;
  readonly end: number;
  readonly extraSpans?: readonly (readonly [start: number, end: number])[];
  readonly nonPublic?: true;
  readonly typeofTarget?: string;
  readonly members?: Readonly<Record<string, IndexedMemberSpan>>;
}

export interface IndexedLocalDecl {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly extraSpans?: readonly (readonly [start: number, end: number])[];
  readonly members?: Readonly<Record<string, IndexedMemberSpan>>;
}

/** `[targetFileId, exportName]` (if `exportName` omitted, equals local alias). */
export type CompactImportRef = readonly [targetFileId: number, exportName?: string];

/** `[fileId, kind, localName?, nsTargetFileId?]` — omit `localName` when equal to export name. */
export type CompactFacadeSymbol =
  | readonly [fileId: number, kind: string]
  | readonly [fileId: number, kind: string, localName: string]
  | readonly [fileId: number, kind: string, localName: string, nsTargetFileId: number];

export interface IndexedAugmentationMember {
  readonly moduleSpecifier: string;
  readonly symbol: string;
  readonly member: string;
  readonly fileId: number;
  readonly start: number;
  readonly end: number;
  readonly memberStart: number;
  readonly memberEnd: number;
}

export interface IndexedFileRecord {
  readonly mtimeMs: number;
  readonly size: number;
  readonly locals?: Readonly<Record<string, IndexedLocalDecl>>;
  readonly imports?: Readonly<Record<string, CompactImportRef>>;
  readonly nsImports?: Readonly<Record<string, number>>;
  readonly reExports?: readonly number[];
  readonly namedReExports?: Readonly<Record<string, CompactImportRef>>;
  readonly nsExports?: Readonly<Record<string, number>>;
  readonly augmentations?: readonly IndexedAugmentationMember[];
}

export interface IndexedAugmentationHit {
  readonly symbol: string;
  readonly moduleSpecifier: string;
  readonly facade: string;
  readonly fileId: number;
  readonly start: number;
  readonly end: number;
  readonly memberStart: number;
  readonly memberEnd: number;
}

export interface IndexedFacadeRecord {
  readonly importPath: string;
  readonly typesPath: string;
  readonly runtimePath?: string;
  readonly symbols: Readonly<Record<string, CompactFacadeSymbol>>;
  readonly augmentationMembers?: Readonly<Record<string, readonly IndexedAugmentationHit[]>>;
}

export type CachedComponentFields = Readonly<Record<string, { readonly default?: unknown }>>;

export interface ApiInspectDiskIndex {
  readonly schemaVersion: 6;
  readonly enginePkgRealpath: string;
  readonly engineVersion: string;
  readonly enginePkgStat?: { readonly mtimeMs: number; readonly size: number };
  readonly facadeContentDigest: string;
  readonly fileTable: readonly string[];
  /** Compact `[mtimeMs, size]` array parallel to `fileTable` for mutable-checkout freshness checks. */
  readonly fileStats?: readonly (readonly [mtimeMs: number, size: number])[];
  readonly facadeOrder: readonly string[];
  readonly facadeStats: Readonly<
    Record<string, { readonly mtimeMs: number; readonly size: number }>
  >;
  readonly facades: Readonly<Record<string, IndexedFacadeRecord>>;
  /**
   * Public member names keyed by `${fileId}:${localName}` for symbols exported by facades,
   * enabling `--search` and member-suggestion queries without loading sharded file buckets.
   */
  readonly publicMembers?: Readonly<Record<string, readonly string[]>>;
  /** Pre-extracted WGSL contracts cached alongside the API index to avoid disk walks on `--search`/`--wgsl`. */
  readonly wgslContracts?: readonly WgslContractEntry[];
  /** When sharded on disk, number of `IndexedFileRecord` entries per `.b<N>.json` bucket file. */
  readonly fileBucketSize?: number;
  /** Number of sibling `.b<N>.json` bucket files written beside the hot index. */
  readonly fileBucketCount?: number;
  /** Eager file records (present in memory/shared cache; omitted in sharded project hot index). */
  readonly files?: readonly IndexedFileRecord[];
  /**
   * Lazily populated cache of ECS Component field defaults keyed by
   * `${facade}::${symbolName}` so warm queries never dynamically import
   * multi-megabyte runtime `.mjs` bundles just to format `= <default>`.
   */
  readonly componentDefaults?: Readonly<Record<string, CachedComponentFields>>;
}

export interface ResolvedSymbol {
  readonly name: string;
  readonly kind: string;
  readonly facade: string;
  readonly importPath: string;
  readonly alsoExportedFrom?: readonly string[];
  readonly declaration: string;
  readonly member?: string;
  readonly moduleSpecifier?: string;
  readonly relatedTypes?: readonly string[];
  readonly runtimeValue?: unknown;
}

export interface SearchMatch {
  readonly facade: string;
  readonly importPath: string;
  readonly name: string;
  readonly kind: string;
  readonly owner?: string;
  readonly member?: string;
  readonly moduleSpecifier?: string;
}

export interface WgslContractEntry {
  readonly name: string;
  readonly kind: 'struct' | 'fn';
  readonly modulePath: string;
  readonly file: string;
  readonly declaration: string;
}

export const DEFAULT_LIMIT = 40;
export const MAX_DECL_CHARS = 16_000;
export const MAX_RELATED_TYPES = 24;
export const BATCH_MAX_RELATED_TYPES = 4;
export const BATCH_MAX_RELATED_DECL_CHARS = 3_200;
export const BATCH_CONCISE_TARGET_CHARS = 8_800;
export const BATCH_JSON_TARGET_CHARS = 9_600;
export const SINGLE_CONCISE_TARGET_CHARS = 7_000;
export const SINGLE_SECONDARY_CAP_CHARS = 4_800;

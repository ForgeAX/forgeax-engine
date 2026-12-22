export interface ApiInspectOptions {
  readonly root?: string;
  readonly query?: string;
  readonly facade?: string;
  readonly search?: string;
  readonly wgsl?: string;
  readonly limit?: number;
  readonly values?: boolean;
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
  readonly typeofTarget?: string;
  readonly members?: Readonly<Record<string, IndexedMemberSpan>>;
}

export interface IndexedLocalDecl {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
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

export interface ApiInspectDiskIndex {
  readonly schemaVersion: 2;
  readonly enginePkgRealpath: string;
  readonly engineVersion: string;
  readonly fileTable: readonly string[];
  readonly facadeOrder: readonly string[];
  readonly facadeStats: Readonly<
    Record<string, { readonly mtimeMs: number; readonly size: number }>
  >;
  readonly facades: Readonly<Record<string, IndexedFacadeRecord>>;
  readonly files: readonly IndexedFileRecord[];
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

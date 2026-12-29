import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** True when `candidate` stays equal to or inside `root` (no parent traversal or cross-root jump). */
export function isPathWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when a pack source resides inside an installed `node_modules/` package tree. */
export function isImmutablePackagePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  return normalized.includes('/node_modules/');
}

/** Normalize a relative path from `root` to `candidate` with forward slashes. */
export function toPosixRelative(root: string, candidate: string): string {
  return relative(root, candidate).split(sep).join('/');
}

import type { ImportSubAsset, PackErrorCode, PackIndexEntry } from '@forgeax/engine-types';
import {
  findReferenceCycle,
  isValidAssetGuidString,
  PACK_ERROR_HINTS,
} from '@forgeax/engine-types';
import type { CatalogProducerMeta } from './catalog-projection.js';
import { PackError } from './errors.js';
import { isTextureContentDeclaration, PackageId } from './guid.js';
import {
  type AnyScriptablePackDefinition,
  type DirectPackAssetProjection,
  type PackAuthoringError,
  type PackParameterInheritanceSubject,
  type ParsedPackJson,
  parsePackSourceJson,
  projectDirectPackJson,
  projectScriptablePackMeta,
  projectScriptablePackRuntimeOutputs,
  type ResolvedPackParameterInheritance,
  resolvePackParameterInheritance,
  type ScriptablePackSourceMeta,
} from './pack-authoring.js';
import { validateProducerContract, validateProducerOutputs } from './producer-contract.js';
import { resolveAssetSource } from './resolve-asset-source.js';
import { validateMeta } from './schema-compiled.js';
import type { ScriptablePackSourceClosureEntry } from './scriptable-pack.js';
import {
  inventoryScriptablePackSource,
  type LoadScriptablePackOptions,
  loadScriptablePack,
  SCRIPTABLE_PACK_MODULE_TIMEOUT_MS,
  type ScriptablePackModuleExecutorPool,
  scriptablePackBuildTimeoutMs,
} from './scriptable-pack-node.js';
import {
  createScriptablePackSourceSnapshot,
  type ScriptablePackSourceSnapshot,
} from './scriptable-pack-source-snapshot.js';

// Minimal Result<T, E> — structurally compatible with @forgeax/engine-types Result
// but defined locally to avoid a heavy runtime dep in this build-time package.
export type ScanResult<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

function ok<T>(value: T): ScanResult<T, never> {
  return { ok: true, value };
}

function packErr<E>(error: E): ScanResult<never, E> {
  return { ok: false, error };
}

/** Host-owned source paths that should not enter the Pack catalog. */
export interface ScanOptions {
  readonly ignorePath?: (path: string) => boolean;
  readonly scriptablePack?: ScriptablePackScanOptions;
  /** Explicit editor admission: omit malformed source declarations and report their original failure. */
  readonly onSourceFailure?: (sourcePath: string, error: PackError) => void;
  /** Optional session-scoped incremental scan cache reusing unchanged per-pack entries. */
  readonly scanCache?: PackScanCache;
  /** Optional caller-owned persistent worker pool; borrowed without disposing. */
  readonly executors?: ScriptablePackModuleExecutorPool;
}

interface PackScanStatEntry {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

type CachedScanEntry =
  | {
      readonly format: 'pack.json';
      readonly sourcePath: string;
      readonly immutable: boolean;
      readonly statEntry: PackScanStatEntry;
      readonly declaration: Extract<ScanSourceDeclaration, { readonly format: 'pack.json' }>;
    }
  | {
      readonly format: 'meta.json';
      readonly sourcePath: string;
      readonly immutable: boolean;
      readonly statEntry: PackScanStatEntry;
      readonly expectedSourcePath: string;
      readonly declaration: Extract<ScanSourceDeclaration, { readonly format: 'meta.json' }>;
    }
  | {
      readonly format: 'pack.ts';
      readonly sourcePath: string;
      readonly immutable: boolean;
      readonly packageBindingKey: string;
      readonly closureStats: readonly PackScanStatEntry[];
      readonly declaration: ScriptablePackSourceDeclaration;
    };

/**
 * Session-scoped incremental scan cache. Immutable `node_modules/` packs are
 * retained in memory for the lifetime of the cache; mutable project packs are
 * reused whenever every `(path, mtimeMs, size)` entry in their closure is
 * unchanged and has not been explicitly invalidated.
 */
export interface PackScanCache {
  /** Invalidate packs whose source path or closure touches any path in `paths` (or all if omitted). */
  invalidate(paths?: Iterable<string>): void;
  /** Clear all cached pack entries. */
  clear(): void;
  /** Number of cached pack entries currently retained. */
  readonly size: number;
}

interface InternalPackScanCache extends PackScanCache {
  readonly entries: Map<string, CachedScanEntry>;
}

const PACK_SCAN_CACHE_INTERNAL = Symbol('forgeax.packScanCache.internal');

type InternalPackScanCacheHandle = PackScanCache & {
  readonly [PACK_SCAN_CACHE_INTERNAL]?: InternalPackScanCache;
};

/** Create a session-scoped incremental scan cache for `scanInventory` / `buildCatalogProjection`. */
export function createPackScanCache(): PackScanCache {
  const entries = new Map<string, CachedScanEntry>();
  const internal: InternalPackScanCache = {
    entries,
    get size() {
      return entries.size;
    },
    invalidate(paths) {
      if (paths === undefined) {
        entries.clear();
        return;
      }
      const dirty = new Set<string>();
      for (const path of paths) {
        dirty.add(path);
        dirty.add(resolve(path));
      }
      if (dirty.size === 0) return;
      for (const [key, entry] of entries) {
        if (dirty.has(key) || dirty.has(resolve(key))) {
          entries.delete(key);
          continue;
        }
        if (entry.format === 'meta.json') {
          if (dirty.has(entry.expectedSourcePath) || dirty.has(resolve(entry.expectedSourcePath))) {
            entries.delete(key);
          }
          continue;
        }
        if (entry.format === 'pack.ts') {
          if (
            entry.closureStats.some((item) => dirty.has(item.path) || dirty.has(resolve(item.path)))
          ) {
            entries.delete(key);
          }
        }
      }
    },
    clear() {
      entries.clear();
    },
  };
  return Object.assign(
    {
      invalidate: (paths?: Iterable<string>) => internal.invalidate(paths),
      clear: () => internal.clear(),
      get size() {
        return internal.size;
      },
    },
    { [PACK_SCAN_CACHE_INTERNAL]: internal },
  );
}

function unwrapScanCache(cache: PackScanCache | undefined): InternalPackScanCache | undefined {
  return (cache as InternalPackScanCacheHandle | undefined)?.[PACK_SCAN_CACHE_INTERNAL];
}

async function statEntryOf(path: string): Promise<PackScanStatEntry | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    return { path, mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}

async function statEntryMatches(entry: PackScanStatEntry): Promise<boolean> {
  const current = await statEntryOf(entry.path);
  return current !== undefined && current.mtimeMs === entry.mtimeMs && current.size === entry.size;
}

async function closureStatsOf(
  sourcePath: string,
  closure: readonly ScriptablePackSourceClosureEntry[],
): Promise<readonly PackScanStatEntry[] | undefined> {
  const paths = new Set<string>([resolve(sourcePath)]);
  try {
    paths.add(await realpath(sourcePath));
  } catch {
    // Keep resolved path when symlink resolution is unavailable.
  }
  for (const item of closure) paths.add(item.path);
  const stats = await Promise.all([...paths].map(statEntryOf));
  if (stats.some((item) => item === undefined)) return undefined;
  return stats as PackScanStatEntry[];
}

async function closureStatsUnchanged(stats: readonly PackScanStatEntry[]): Promise<boolean> {
  const results = await Promise.all(stats.map(statEntryMatches));
  return results.every(Boolean);
}

function packageBindingKeyOf(binding: LoadScriptablePackOptions['packageBinding']): string {
  return binding === undefined ? '' : `${binding.name}\0${resolve(binding.root)}`;
}

/** One bounded executor policy shared by ScriptablePack inventory and production. */
export interface ScriptablePackScanOptions extends LoadScriptablePackOptions {}

/** Stable default policy shared by inventory and production owners. */
export const STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS = Object.freeze({
  // Scriptable Packs execute in an isolated worker. A cold worker must compile
  // the authored source closure before it can return metadata. Keep the bound
  // finite while allowing a heavy character/scene closure to complete on a
  // busy host.
  timeoutMs: SCRIPTABLE_PACK_MODULE_TIMEOUT_MS,
  get buildTimeoutMs() {
    return scriptablePackBuildTimeoutMs();
  },
}) satisfies ScriptablePackScanOptions;

export interface InventoryDeclaration
  extends Pick<
    PackIndexEntry,
    'guid' | 'kind' | 'sourcePath' | 'sourceKey' | 'sourceIndex' | 'name'
  > {
  readonly sourceRevision: string;
}

export interface ScanInventory {
  readonly paths: readonly string[];
  readonly inventory: readonly InventoryDeclaration[];
  /** Complete parsed source declarations captured by the validated scan pass. */
  readonly declarations: ReadonlyMap<string, ScanSourceDeclaration>;
  /** Validated v3 instance chains keyed by instance source path. */
  readonly instances: ReadonlyMap<string, PackInstanceResolution>;
}

export interface PackInstanceResolution extends ResolvedPackParameterInheritance {
  readonly sourceRevision: string;
  /** The ScriptablePack source that executes the instance. */
  readonly root: ScriptablePackSourceDeclaration;
}

export interface ScriptablePackInventoryDeclaration {
  readonly sourcePath: string;
  readonly sourceRevision: string;
  readonly meta: ScriptablePackSourceMeta;
  readonly definition: Readonly<AnyScriptablePackDefinition>;
  readonly sourceClosure: readonly ScriptablePackSourceClosureEntry[];
}

export interface MetaInventoryDocument extends Omit<CatalogProducerMeta, 'importer' | 'provider'> {
  readonly kind: 'external-asset-package';
  readonly name?: string;
  readonly importer: string;
  readonly source?: string;
  readonly importSettings: Readonly<Record<string, unknown>>;
  readonly paramSchema?: readonly Readonly<Record<string, unknown>>[];
  readonly subAssets: readonly ImportSubAsset[];
}

/**
 * Asset rows a pack.json document declares itself. A v3 instance declares none:
 * its ScriptablePack parent builds those outputs.
 */
export function declaredPackAssets(document: ParsedPackJson): readonly DirectPackAssetProjection[] {
  switch (document.format) {
    case 'instance':
      return [];
    case 'direct':
      return projectDirectPackJson(document).assets;
  }
}

/**
 * Asset GUIDs a source declaration declares before any build. A ScriptablePack
 * source declares none: its outputs exist only after a build generation.
 */
export function declaredSourceGuids(declaration: ScanSourceDeclaration): readonly string[] {
  switch (declaration.format) {
    case 'meta.json':
      return declaration.value.subAssets.map((asset) => asset.guid);
    case 'pack.json':
      return declaredPackAssets(declaration.value).map((asset) => asset.guid);
    case 'pack.ts':
      return [];
  }
}

export type ScanSourceDeclaration =
  | {
      readonly format: 'meta.json';
      readonly sourcePath: string;
      readonly sourceRevision: string;
      readonly value: MetaInventoryDocument;
    }
  | {
      readonly format: 'pack.json';
      readonly sourcePath: string;
      readonly sourceRevision: string;
      readonly sourceText: string;
      readonly value: ParsedPackJson;
    }
  | {
      readonly format: 'pack.ts';
      readonly sourcePath: string;
      readonly sourceRevision: string;
      readonly value: ScriptablePackSourceMeta;
      readonly definition: AnyScriptablePackDefinition;
      readonly sourceClosure: readonly ScriptablePackSourceClosureEntry[];
    };

/** Canonical package-id text of any declaration; parsed v3 sources carry `PackageId` bytes. */
export function declarationPackageId(
  declaration: ScanSourceDeclaration | undefined,
): string | undefined {
  const packageId = declaration?.value.packageId;
  return packageId === undefined || typeof packageId === 'string'
    ? packageId
    : PackageId.format(packageId);
}

export function declaredRuntimePackGuids(
  declarations: Iterable<ScanSourceDeclaration>,
): readonly string[] {
  return [...declarations].flatMap((declaration) =>
    declaration.format === 'pack.ts'
      ? projectScriptablePackRuntimeOutputs(declaration.definition).map(({ guid }) => guid)
      : [],
  );
}

export type ScriptablePackSourceDeclaration = Extract<
  ScanSourceDeclaration,
  { readonly format: 'pack.ts' }
>;

async function resolvePackInstances(
  declarations: ReadonlyMap<string, ScanSourceDeclaration>,
  scan: PackScan,
): Promise<ScanResult<ReadonlyMap<string, PackInstanceResolution>, PackError>> {
  const subjects = new Map<string, PackParameterInheritanceSubject>();
  const roots = new Map<string, ScriptablePackSourceDeclaration>();
  for (const declaration of declarations.values()) {
    if (declaration.format === 'pack.ts') {
      const { packageId } = declaration.definition;
      const key = PackageId.format(packageId);
      subjects.set(key, {
        format: 'source',
        packageId,
        parameters: 'parameters' in declaration.definition ? declaration.definition.parameters : [],
      });
      roots.set(key, declaration);
    } else if (declaration.format === 'pack.json')
      subjects.set(PackageId.format(declaration.value.packageId), declaration.value);
  }
  const instances = new Map<string, PackInstanceResolution>();
  for (const declaration of declarations.values()) {
    if (declaration.format !== 'pack.json' || declaration.value.format !== 'instance') continue;
    const resolved = await resolvePackParameterInheritance(declaration.value, (packageId) =>
      subjects.get(PackageId.format(packageId)),
    );
    if (!resolved.ok) {
      const error = makePackError('pack-malformed-pack', {
        path: declaration.sourcePath,
        reason: resolved.error.code,
        ajvErrors: [{ instancePath: '/parent', message: resolved.error.hint }],
      });
      if (scan.omitFailedSource(declaration.sourcePath, error)) continue;
      return packErr(error);
    }
    const root = roots.get(PackageId.format(resolved.value.rootPackageId));
    if (root === undefined) throw new TypeError('resolved instance root is missing');
    instances.set(declaration.sourcePath, {
      ...resolved.value,
      sourceRevision: declaration.sourceRevision,
      root,
    });
  }
  return ok(instances);
}

/**
 * Directory names that are skipped during recursive traversal unless
 * explicitly provided as a root in the `roots` parameter (whitelist override).
 * Requirements §3.4 + §5 blacklist.
 *
 * Re-exported as `SCANNER_BLACKLIST` for cross-package reuse: the
 * `forgeax asset import --check` traversal (M4 / w21 +
 * plan-strategy section 2.8 path b) walks the same set of source-orphan
 * candidates as the scanner, so we share the single SSOT here.
 */
const BLACKLIST = new Set([
  'node_modules',
  '__tests__',
  '.forgeax-harness',
  '.forgeax',
  '.git',
  'dist',
  '.forgeax-asset-cache',
  'forgeax-engine-assets',
  'coverage',
]);

export const SCANNER_BLACKLIST: ReadonlySet<string> = BLACKLIST;

type MalformedFileCode = Extract<PackErrorCode, 'pack-malformed-pack' | 'pack-malformed-meta'>;

/** @internal Decode authored JSON with the Scanner diagnostic vocabulary. */
export async function readAuthorJson(
  path: string,
  code: MalformedFileCode,
  snapshot?: Pick<ScriptablePackSourceSnapshot, 'readText'>,
): Promise<ScanResult<{ readonly raw: string; readonly parsed: unknown }, PackError>> {
  let raw: string;
  let parsed: unknown;
  try {
    raw = await (snapshot === undefined ? readFile(path, 'utf8') : snapshot.readText(path));
    parsed = JSON.parse(raw);
  } catch {
    return packErr(
      makePackError(code, {
        path,
        ajvErrors: [{ instancePath: '', message: 'JSON parse failed' }],
      }),
    );
  }
  if (code === 'pack-malformed-meta' && !validateMeta(parsed))
    return packErr(
      makePackError(code, {
        path,
        ajvErrors: (validateMeta.errors ?? []).map((error) => ({
          instancePath: error.instancePath ?? '',
          message: error.message ?? 'unknown ajv error',
          ...(error.keyword === undefined ? {} : { keyword: error.keyword }),
          ...(error.schemaPath === undefined ? {} : { schemaPath: error.schemaPath }),
          ...(error.params === undefined ? {} : { params: error.params }),
        })),
      }),
    );
  return ok({ raw, parsed });
}

function makePackError(
  code: PackErrorCode,
  detail: ConstructorParameters<typeof PackError>[0]['detail'],
  cause?: ConstructorParameters<typeof PackError>[0]['cause'],
): PackError {
  return new PackError({
    code,
    expected: `pack error: ${code}`,
    hint: PACK_ERROR_HINTS[code],
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * For keyed scene assets, return the lowercased GUID each nested instance
 * source resolves to via `asset.refs[]` (or directly carries). The yielded GUIDs feed
 * scanner step-6's scene dependency cycle DFS.
 */
function* extractInstanceSourceGuids(asset: {
  kind?: unknown;
  payload?: unknown;
  refs: readonly string[];
}): Generator<string> {
  if (asset.kind !== 'scene') return;
  const payload = asset.payload as { entities?: unknown } | undefined;
  if (
    !payload ||
    payload.entities === null ||
    typeof payload.entities !== 'object' ||
    Array.isArray(payload.entities)
  )
    return;
  for (const rawEntity of Object.values(payload.entities as Record<string, unknown>)) {
    if (rawEntity === null || typeof rawEntity !== 'object' || Array.isArray(rawEntity)) continue;
    const instance = (rawEntity as { instance?: unknown }).instance;
    if (instance === null || typeof instance !== 'object' || Array.isArray(instance)) continue;
    const source = (instance as { source?: unknown }).source;
    const resolved =
      typeof source === 'number' && Number.isInteger(source)
        ? asset.refs[source]
        : typeof source === 'string'
          ? source
          : undefined;
    if (typeof resolved !== 'string') continue;
    yield resolved.toLowerCase();
  }
}

function isPackSourcePath(path: string): boolean {
  return path.endsWith('.pack.json') || path.endsWith('.pack.ts');
}

/** Enumerate declaration membership without loading or evaluating authored modules. */
export async function listPackSourcePaths(
  roots: readonly string[],
  opts: Pick<ScanOptions, 'ignorePath'> = {},
): Promise<readonly string[]> {
  return (await enumeratePackSourcePaths(roots, opts)).paths.sort();
}

export async function enumeratePackSourcePaths(
  roots: readonly string[],
  options: Pick<ScanOptions, 'ignorePath'> & {
    /** The source-only listing scans validated directory roots in page order. */
    readonly sourceLimit?: number;
    /** Evidence lookup may still report healthy sources from a partial tree. */
    readonly skipUnreadable?: boolean;
  } = {},
): Promise<{ paths: string[]; hasMore: boolean }> {
  const paths: string[] = [];
  const explicitRoots = new Set(roots);
  const limit = options.sourceLimit;
  const visitedDirectories = new Set<string>();
  let visited = 0;
  let hasMore = false;
  const includesSource = (path: string): boolean =>
    isPackSourcePath(path) || (limit === undefined && path.endsWith('.meta.json'));

  async function visit(directory: string): Promise<void> {
    if (limit !== undefined) {
      if (hasMore || visitedDirectories.has(directory)) return;
      visitedDirectories.add(directory);
    }
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === 'ENOENT' || options.skipUnreadable) return [];
        throw cause;
      },
    );
    if (limit !== undefined) entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (limit !== undefined && (++visited > 10_000 || paths.length > limit)) {
        hasMore = true;
        return;
      }
      const path = join(directory, entry.name);
      if (options.ignorePath?.(path)) continue;
      if (entry.isDirectory()) {
        if (!BLACKLIST.has(entry.name) || (limit === undefined && explicitRoots.has(path)))
          await visit(path);
      } else if (entry.isFile() && includesSource(entry.name)) paths.push(path);
    }
  }

  for (const root of roots) {
    if (limit === undefined && !options.skipUnreadable) {
      const info = await stat(root).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === 'ENOENT') return undefined;
        throw cause;
      });
      if (info?.isFile()) {
        if (!options.ignorePath?.(root) && includesSource(root)) paths.push(root);
        continue;
      }
    }
    await visit(root);
  }
  return { paths, hasMore: hasMore || (limit !== undefined && paths.length > limit) };
}

type PackageKind = 'meta' | 'direct' | 'instance' | 'scriptable';

function packErrorAt(
  code: MalformedFileCode,
  path: string,
  instancePath: string,
  message: string,
): PackError {
  return makePackError(code, { path, ajvErrors: [{ instancePath, message }] });
}

function makeRevisionConflictError(error: PackAuthoringError, fallbackPath?: string): PackError {
  const path = String(error.detail.sourcePath ?? fallbackPath ?? '');
  const reason = typeof error.detail.reason === 'string' ? error.detail.reason : error.code;
  return new PackError({
    code: 'pack-source-revision-conflict',
    expected: error.expected,
    hint: error.hint,
    detail: {
      code: 'pack-source-revision-conflict',
      path,
      reason,
    },
    cause: error,
  });
}

function isRevisionConflictError(value: unknown): value is PackAuthoringError {
  return (
    value !== null &&
    typeof value === 'object' &&
    'code' in value &&
    value.code === 'pack-source-revision-conflict'
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function makeSyntaxLoadError(sourcePath: string, error: PackAuthoringError): PackError {
  const filePath = nonEmptyString(error.detail.filePath) ?? sourcePath;
  const line = typeof error.detail.line === 'number' ? error.detail.line : undefined;
  const column = typeof error.detail.column === 'number' ? error.detail.column : undefined;
  const diagnostic = nonEmptyString(error.detail.diagnostic) ?? error.hint;
  const diagnosticMessage = nonEmptyString(error.detail.diagnosticMessage);
  return new PackError({
    code: 'pack-source-syntax-error',
    expected: error.expected,
    hint: error.hint,
    detail: {
      code: 'pack-source-syntax-error',
      path: sourcePath,
      filePath,
      sourcePath,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      diagnostic,
      ...(diagnosticMessage !== undefined ? { diagnosticMessage } : {}),
    },
    cause: error,
  });
}

function scriptableLoadError(sourcePath: string, error: PackAuthoringError): PackError {
  if (error.code === 'pack-source-revision-conflict')
    return makeRevisionConflictError(error, sourcePath);
  if (error.code === 'pack-source-mutation-unsupported')
    return new PackError({
      code: error.code,
      expected: error.expected,
      hint: error.hint,
      detail: {
        code: error.code,
        sourcePath: String(error.detail.sourcePath ?? sourcePath),
        reason: typeof error.detail.reason === 'string' ? error.detail.reason : error.hint,
      },
      cause: error,
    });
  if (error.code === 'pack-module-not-found')
    return new PackError({
      code: error.code,
      expected: error.expected,
      hint: error.hint,
      detail: {
        code: error.code,
        sourcePath: String(error.detail.sourcePath),
        specifier: String(error.detail.specifier),
      },
      cause: error,
    });
  if (error.code === 'pack-source-syntax-error') return makeSyntaxLoadError(sourcePath, error);
  const diagnostic = nonEmptyString(error.detail.diagnostic) ?? error.hint;
  const reason = typeof error.detail.reason === 'string' ? error.detail.reason : undefined;
  return new PackError({
    code: 'pack-source-load-failed',
    expected: error.expected,
    hint: error.hint,
    detail: {
      code: 'pack-source-load-failed',
      path: sourcePath,
      sourcePath,
      ...(reason !== undefined ? { reason } : {}),
      diagnostic,
    },
    cause: error,
  });
}

async function loadScriptableSource(
  sourcePath: string,
  sourceSnapshot: ScriptablePackSourceSnapshot,
  loaderOptions: LoadScriptablePackOptions,
): Promise<ScanResult<ScriptablePackSourceDeclaration, PackError>> {
  let source: string;
  try {
    source = await sourceSnapshot.readText(sourcePath);
  } catch (cause) {
    if (isRevisionConflictError(cause))
      return packErr(makeRevisionConflictError(cause, sourcePath));
    return packErr(
      new PackError({
        code: 'pack-source-load-failed',
        expected: 'a readable Pack source file',
        hint: `ensure ${sourcePath} is readable, then retry`,
        detail: {
          code: 'pack-source-load-failed',
          path: sourcePath,
          sourcePath,
          reason: 'source-read',
          diagnostic: cause instanceof Error ? cause.message : String(cause),
        },
      }),
    );
  }
  const loaded = await loadScriptablePack(sourcePath, loaderOptions);
  if (!loaded.ok) return packErr(scriptableLoadError(sourcePath, loaded.error));
  let sourceClosure: readonly ScriptablePackSourceClosureEntry[];
  try {
    sourceClosure = await inventoryScriptablePackSource(
      sourcePath,
      source,
      undefined,
      sourceSnapshot,
    );
  } catch (cause) {
    if (isRevisionConflictError(cause))
      return packErr(makeRevisionConflictError(cause, sourcePath));
    return packErr(
      new PackError({
        code: 'pack-source-load-failed',
        expected: 'a readable Pack source import closure',
        hint: `ensure all imports of ${sourcePath} are readable, then retry`,
        detail: {
          code: 'pack-source-load-failed',
          path: sourcePath,
          sourcePath,
          reason: 'closure-read',
          diagnostic: cause instanceof Error ? cause.message : String(cause),
        },
      }),
    );
  }
  return ok({
    format: 'pack.ts' as const,
    sourcePath,
    sourceRevision: await sourceSnapshot.digest(sourcePath),
    value: projectScriptablePackMeta(loaded.value, sourcePath),
    definition: loaded.value,
    sourceClosure,
  });
}

/**
 * One validated scan: the normalized identity rows every declaration registers into.
 * One normalized GUID map covers pack assets and meta subAssets. The source
 * kind stays in the path/detail evidence; identity is the normalized GUID.
 */
class PackScan {
  readonly assets = new Map<
    string,
    { path: string; refs: readonly string[]; contentTexture?: boolean }
  >();
  readonly packages = new Map<string, { path: string; kind: PackageKind }>();
  readonly failedPaths = new Set<string>();
  readonly inventory: InventoryDeclaration[] = [];
  readonly pendingCacheEntries: CachedScanEntry[] = [];

  constructor(
    readonly opts: ScanOptions,
    readonly sourceSnapshot: ScriptablePackSourceSnapshot,
    readonly declarations: Map<string, ScanSourceDeclaration>,
    readonly metadataOnly: boolean,
    readonly scanCache: InternalPackScanCache | undefined,
    readonly snapshotPrePopulated: boolean,
  ) {}

  omitFailedSource(path: string, error: PackError): boolean {
    if (!this.opts.onSourceFailure) return false;
    this.opts.onSourceFailure(path, error);
    this.failedPaths.add(path);
    return true;
  }

  registerPackage(
    packageId: string | undefined,
    path: string,
    kind: PackageKind,
  ): PackError | undefined {
    if (packageId === undefined) return undefined;
    const normalized = packageId.toLowerCase();
    const existing = this.packages.get(normalized);
    if (existing !== undefined)
      return makePackError('pack-guid-collision', {
        paths: [existing.path, path],
        guid: normalized,
      });
    this.packages.set(normalized, { path, kind });
    return undefined;
  }

  registerAsset(
    guid: string,
    path: string,
    refs: readonly string[] = [],
    contentTexture = false,
  ): PackError | undefined {
    const normalized = guid.toLowerCase();
    const existing = this.assets.get(normalized);
    // A content-identified texture names the same bytes decoded the same way
    // wherever it is declared; the first declaration owns it.
    if (existing?.contentTexture === true && contentTexture) return undefined;
    if (existing !== undefined)
      return makePackError('pack-guid-collision', {
        paths: [existing.path, path],
        guid: normalized,
      });
    this.assets.set(normalized, { path, refs, ...(contentTexture ? { contentTexture } : {}) });
    return undefined;
  }

  /** Steps 2 + 3 for one .pack.json; undefined means registered or omitted. */
  async scanPackJson(packPath: string): Promise<PackError | undefined> {
    const cached = !this.snapshotPrePopulated ? this.scanCache?.entries.get(packPath) : undefined;
    if (
      cached?.format === 'pack.json' &&
      (cached.immutable || (await statEntryMatches(cached.statEntry)))
    ) {
      return this.commitPackJson(cached.declaration);
    }
    const statBefore = this.scanCache !== undefined ? await statEntryOf(packPath) : undefined;
    const loaded = await readAuthorJson(packPath, 'pack-malformed-pack', this.sourceSnapshot);
    if (!loaded.ok) return this.omitFailedSource(packPath, loaded.error) ? undefined : loaded.error;
    const { raw, parsed } = loaded.value;
    const authoring = parsePackSourceJson(parsed);
    if (!authoring.ok) {
      const error = packErrorAt('pack-malformed-pack', packPath, '', authoring.error.hint);
      return this.omitFailedSource(packPath, error) ? undefined : error;
    }
    const sourceRevision = await this.sourceSnapshot.digest(packPath);
    const declaration = {
      format: 'pack.json' as const,
      sourcePath: packPath,
      sourceRevision,
      sourceText: raw,
      value: authoring.value,
    };
    const error = this.commitPackJson(declaration);
    if (error !== undefined) return error;
    if (this.scanCache !== undefined && statBefore !== undefined) {
      this.pendingCacheEntries.push({
        format: 'pack.json',
        sourcePath: packPath,
        immutable: isImmutablePackagePath(packPath),
        statEntry: statBefore,
        declaration,
      });
    }
    return undefined;
  }

  private commitPackJson(
    declaration: Extract<ScanSourceDeclaration, { readonly format: 'pack.json' }>,
  ): PackError | undefined {
    const { sourcePath: packPath, sourceRevision, value } = declaration;
    const packageCollision = this.registerPackage(
      PackageId.format(value.packageId),
      packPath,
      value.format,
    );
    if (packageCollision !== undefined) return packageCollision;
    const assets = declaredPackAssets(value);
    for (const asset of assets) {
      const collision = this.registerAsset(asset.guid, packPath, [
        ...asset.refs.map((ref) => ref.toLowerCase()),
        ...extractInstanceSourceGuids(asset),
      ]);
      if (collision !== undefined) return collision;
    }
    this.declarations.set(packPath, declaration);
    this.recordInventory(packPath, sourceRevision, assets);
    return undefined;
  }

  private recordInventory(
    sourcePath: string,
    sourceRevision: string,
    assets: readonly (ImportSubAsset | DirectPackAssetProjection)[],
  ): void {
    if (this.metadataOnly) return;
    for (const [index, asset] of assets.entries()) {
      const { guid, kind, sourceKey } = asset;
      const name = asset.name ?? sourceKey;
      if ('sourceIndex' in asset) {
        this.inventory.push({
          guid,
          kind,
          sourcePath,
          sourceIndex: asset.sourceIndex,
          sourceRevision,
          ...(sourceKey === undefined ? {} : { sourceKey }),
          ...(name === undefined ? {} : { name }),
        });
      } else {
        this.inventory.push({
          guid,
          kind,
          sourcePath,
          sourceRevision,
          sourceKey: asset.sourceKey,
          sourceIndex: index,
          name: asset.name ?? asset.sourceKey,
        });
      }
    }
  }

  /**
   * Steps 2 + 3 + 5 for one .meta.json. Meta source paths are local to their
   * sidecar: an omitted source names the companion file and an explicit source
   * is resolved relative to the sidecar.
   */
  async scanMetaJson(metaPath: string): Promise<PackError | undefined> {
    const cached = !this.snapshotPrePopulated ? this.scanCache?.entries.get(metaPath) : undefined;
    if (
      cached?.format === 'meta.json' &&
      (cached.immutable || (await statEntryMatches(cached.statEntry)))
    ) {
      const registered = this.registerMetaWithRevision(
        metaPath,
        cached.declaration.value,
        cached.declaration.sourceRevision,
      );
      if (registered !== undefined) return registered;
      if (!cached.immutable) {
        try {
          await stat(cached.expectedSourcePath);
        } catch {
          this.scanCache?.entries.delete(metaPath);
          return makePackError('pack-orphan-meta', {
            metaPath,
            expectedFile: cached.expectedSourcePath,
          });
        }
      }
      return undefined;
    }
    const statBefore = this.scanCache !== undefined ? await statEntryOf(metaPath) : undefined;
    const loaded = await readAuthorJson(metaPath, 'pack-malformed-meta', this.sourceSnapshot);
    if (!loaded.ok) return this.omitFailedSource(metaPath, loaded.error) ? undefined : loaded.error;
    const { parsed } = loaded.value;
    const metaContract = validateProducerContract(parsed);
    if (!metaContract.ok) {
      const error = packErrorAt('pack-malformed-meta', metaPath, '', metaContract.error.code);
      return this.omitFailedSource(metaPath, error) ? undefined : error;
    }
    // Step 3: validate GUIDs in meta subAssets
    const metaObj = parsed as unknown as MetaInventoryDocument;
    const registered = await this.registerMeta(metaPath, metaObj);
    if (registered !== undefined) return registered;
    // Step 5: orphan .meta.json check — the source file declared in meta.source must exist.
    const expectedSourcePath = resolveAssetSource(metaPath, metaObj.source);
    try {
      await stat(expectedSourcePath);
    } catch {
      return makePackError('pack-orphan-meta', { metaPath, expectedFile: expectedSourcePath });
    }
    const declaration = this.declarations.get(metaPath);
    if (
      this.scanCache !== undefined &&
      statBefore !== undefined &&
      declaration?.format === 'meta.json'
    ) {
      this.pendingCacheEntries.push({
        format: 'meta.json',
        sourcePath: metaPath,
        immutable: isImmutablePackagePath(metaPath),
        statEntry: statBefore,
        expectedSourcePath,
        declaration,
      });
    }
    return undefined;
  }

  async registerMeta(
    metaPath: string,
    metaObj: MetaInventoryDocument,
  ): Promise<PackError | undefined> {
    const sourceRevision = await this.sourceSnapshot.digest(metaPath);
    return this.registerMetaWithRevision(metaPath, metaObj, sourceRevision);
  }

  private registerMetaWithRevision(
    metaPath: string,
    metaObj: MetaInventoryDocument,
    sourceRevision: string,
  ): PackError | undefined {
    const packageCollision = this.registerPackage(metaObj.packageId, metaPath, 'meta');
    if (packageCollision !== undefined) return packageCollision;
    this.recordInventory(metaPath, sourceRevision, metaObj.subAssets);
    this.declarations.set(metaPath, {
      format: 'meta.json',
      sourcePath: metaPath,
      sourceRevision,
      value: metaObj,
    });
    for (const sub of metaObj.subAssets) {
      if (!isValidAssetGuidString(sub.guid))
        return makePackError('pack-guid-malformed', {
          raw: sub.guid,
          reason: 'expected 36-char RFC 4122 dash-form UUID in subAssets[].guid',
        });
      const collision = this.registerAsset(
        sub.guid,
        metaPath,
        [],
        isTextureContentDeclaration(sub),
      );
      if (collision !== undefined) return collision;
    }
    if (metaObj.subAssets.length <= 1) return undefined;
    const topologyContract = validateProducerOutputs(metaObj.subAssets);
    if (!topologyContract.ok)
      return packErrorAt(
        'pack-malformed-meta',
        metaPath,
        '/subAssets',
        topologyContract.error.code,
      );
    return undefined;
  }

  /**
   * Metadata reads release their isolated workers before returning. Parallelize
   * only those reads; inventories retaining build leases and caller executors
   * remain serial. Commit declarations in source order, not completion order.
   */
  async scanScriptableSources(scriptablePaths: readonly string[]): Promise<PackError | undefined> {
    const sharedExecutors = this.opts.executors ?? this.opts.scriptablePack?.executors;
    const loaderOptions: LoadScriptablePackOptions = {
      ...(this.opts.scriptablePack ?? {}),
      ...(sharedExecutors === undefined ? {} : { executors: sharedExecutors }),
      sourceSnapshot: this.sourceSnapshot,
      ...(this.metadataOnly ? { metadataOnly: true } : {}),
    };
    const cacheEligible =
      this.scanCache !== undefined &&
      !this.snapshotPrePopulated &&
      loaderOptions.metadataOnly === true &&
      loaderOptions.executor === undefined;
    const bindingKey = packageBindingKeyOf(loaderOptions.packageBinding);
    const { cachedByPath, dirtyPaths } = await this.partitionCachedScriptableSources(
      scriptablePaths,
      bindingKey,
      cacheEligible,
    );
    const loadedDirty = await this.loadDirtyScriptableBatches(dirtyPaths, loaderOptions);
    if (!loadedDirty.ok) return loadedDirty.error;
    return this.commitScriptableDeclarations(
      scriptablePaths,
      cachedByPath,
      loadedDirty.value,
      bindingKey,
      cacheEligible,
    );
  }

  private async partitionCachedScriptableSources(
    scriptablePaths: readonly string[],
    bindingKey: string,
    cacheEligible: boolean,
  ): Promise<{
    readonly cachedByPath: Map<string, ScriptablePackSourceDeclaration>;
    readonly dirtyPaths: string[];
  }> {
    const cachedByPath = new Map<string, ScriptablePackSourceDeclaration>();
    const dirtyPaths: string[] = [];
    const scanCache = cacheEligible ? this.scanCache : undefined;
    if (scanCache === undefined) {
      dirtyPaths.push(...scriptablePaths);
      return { cachedByPath, dirtyPaths };
    }
    const checks = await Promise.all(
      scriptablePaths.map(async (sourcePath) => {
        const cached = scanCache.entries.get(sourcePath);
        if (cached?.format !== 'pack.ts' || cached.packageBindingKey !== bindingKey) {
          return undefined;
        }
        return cached.immutable || (await closureStatsUnchanged(cached.closureStats))
          ? cached.declaration
          : undefined;
      }),
    );
    for (const [index, sourcePath] of scriptablePaths.entries()) {
      const hit = checks[index];
      if (hit !== undefined) cachedByPath.set(sourcePath, hit);
      else dirtyPaths.push(sourcePath);
    }
    return { cachedByPath, dirtyPaths };
  }

  private async loadDirtyScriptableBatches(
    dirtyPaths: readonly string[],
    loaderOptions: LoadScriptablePackOptions,
  ): Promise<ScanResult<Map<string, ScriptablePackSourceDeclaration>, PackError>> {
    const loadedDirty = new Map<string, ScriptablePackSourceDeclaration>();
    const batchSize =
      loaderOptions.metadataOnly === true && loaderOptions.executor === undefined ? 4 : 1;
    for (let start = 0; start < dirtyPaths.length; start += batchSize) {
      // Even a failed read must settle every started sibling before returning,
      // and a non-omitted failure stops before launching the next batch.
      const batch = dirtyPaths.slice(start, start + batchSize);
      const completed = await Promise.allSettled(
        batch.map((sourcePath) =>
          loadScriptableSource(sourcePath, this.sourceSnapshot, loaderOptions),
        ),
      );
      for (const [index, item] of completed.entries()) {
        if (item.status === 'rejected') throw item.reason;
        const sourcePath = batch[index];
        if (sourcePath === undefined) continue;
        if (!item.value.ok) {
          if (this.omitFailedSource(sourcePath, item.value.error)) continue;
          return packErr(item.value.error);
        }
        loadedDirty.set(sourcePath, item.value.value);
      }
    }
    return ok(loadedDirty);
  }

  private async commitScriptableDeclarations(
    scriptablePaths: readonly string[],
    cachedByPath: ReadonlyMap<string, ScriptablePackSourceDeclaration>,
    loadedDirty: ReadonlyMap<string, ScriptablePackSourceDeclaration>,
    bindingKey: string,
    cacheEligible: boolean,
  ): Promise<PackError | undefined> {
    // Commit declarations in deterministic source order.
    for (const sourcePath of scriptablePaths) {
      const declaration = cachedByPath.get(sourcePath) ?? loadedDirty.get(sourcePath);
      if (declaration === undefined) continue;
      if (cacheEligible && this.scanCache !== undefined && !cachedByPath.has(sourcePath)) {
        const closureStats = await closureStatsOf(sourcePath, declaration.sourceClosure);
        if (closureStats !== undefined) {
          this.pendingCacheEntries.push({
            format: 'pack.ts',
            sourcePath,
            immutable: isImmutablePackagePath(sourcePath),
            packageBindingKey: bindingKey,
            closureStats,
            declaration,
          });
        }
      }
      const packageCollision = this.registerPackage(
        PackageId.format(declaration.definition.packageId),
        declaration.sourcePath,
        'scriptable',
      );
      if (packageCollision !== undefined) return packageCollision;
      this.declarations.set(declaration.sourcePath, declaration);
    }
    return undefined;
  }

  async sourceSnapshotError(): Promise<PackError | undefined> {
    const current = await this.sourceSnapshot.verify();
    if (current.ok) return undefined;
    return makeRevisionConflictError(current.error);
  }
}

/**
 * Scan one or more root directories for `.meta.json`, `.pack.json`, and `.pack.ts` files.
 * Runs a 7-step fail-fast validation chain (w17 + M7-T01):
 *   Step 1 - collect all .meta.json + .pack.json paths (blacklist skipped)
 *   Step 2 - schema validation (ajv strict)
 *   Step 3 - GUID string format validation
 *   Step 4 - GUID collision detection
 *   Step 5 - orphan .meta.json detection
 *   Step 6 - cyclic reference detection (hand-written DFS)
 *   Step 7 - complete pack and source closure validation
 *
 * Returns `Ok(paths)` or `Err(PackError)` on the first violation.
 *
 * NOTE: source files without a .meta.json are logged but not fatal (requirements §5).
 */
async function scanValidated(
  roots: readonly string[],
  opts: ScanOptions = {},
  metadataOnly = false,
): Promise<ScanResult<ScanInventory, PackError>> {
  // Step 1: collect all authored package declarations. ScriptablePack runtime
  // validation belongs to its trusted module loader; scanner only inventories
  // the source path so CLI/Vite share one discovery set.
  const sourceSnapshot =
    opts.scriptablePack?.sourceSnapshot ?? createScriptablePackSourceSnapshot();
  const snapshotPrePopulated = sourceSnapshot.inputs.size > 0;
  const scanCache = unwrapScanCache(opts.scanCache);
  const rawPaths = await listPackSourcePaths(roots, opts);
  const declarations = new Map<string, ScanSourceDeclaration>();
  const scan = new PackScan(
    opts,
    sourceSnapshot,
    declarations,
    metadataOnly,
    scanCache,
    snapshotPrePopulated,
  );
  for (const packPath of rawPaths.filter((p) => p.endsWith('.pack.json'))) {
    const failure = await scan.scanPackJson(packPath);
    if (failure !== undefined) return packErr(failure);
  }
  const directCount = scan.inventory.length;
  for (const metaPath of rawPaths.filter((p) => p.endsWith('.meta.json'))) {
    const failure = await scan.scanMetaJson(metaPath);
    if (failure !== undefined) return packErr(failure);
  }
  const scriptable = await scan.scanScriptableSources(
    rawPaths.filter((p) => p.endsWith('.pack.ts')),
  );
  if (scriptable !== undefined) return packErr(scriptable);
  const instances = await resolvePackInstances(declarations, scan);
  if (!instances.ok) return instances;
  for (const failed of scan.failedPaths) declarations.delete(failed);
  // Step 6: cyclic reference detection via hand-written DFS (no graphlib dep)
  const cycle = findReferenceCycle(scan.assets.keys(), (guid) => scan.assets.get(guid)?.refs);
  if (cycle !== undefined)
    return packErr(
      makePackError('pack-cyclic-reference', {
        code: 'pack-cyclic-reference',
        kind: 'mount-asset',
        cycle,
      }),
    );
  const stale = await scan.sourceSnapshotError();
  if (stale !== undefined) return packErr(stale);
  if (scanCache !== undefined) {
    for (const entry of scan.pendingCacheEntries) scanCache.entries.set(entry.sourcePath, entry);
  }
  const paths = rawPaths.filter((path) => !scan.failedPaths.has(path));
  const { inventory } = scan;
  // Validation visits direct Packs before sidecars. Each run already follows path order.
  if (directCount > 0 && directCount < inventory.length)
    inventory.sort((a, b) =>
      a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0,
    );
  return ok({ paths, inventory, declarations, instances: instances.value });
}

/** Scan one complete Pack inventory while preserving the public path-only API. */
export async function scan(
  roots: readonly string[],
  opts: ScanOptions = {},
): Promise<ScanResult<string[], PackError>> {
  const scanned = await scanValidated(roots, opts, true);
  return scanned.ok ? ok([...scanned.value.paths]) : scanned;
}

/** Return the validated source inventory without interpreting producer output kinds. */
export function scanInventory(
  roots: readonly string[],
  opts: ScanOptions = {},
): Promise<ScanResult<ScanInventory, PackError>> {
  return scanValidated(roots, opts);
}

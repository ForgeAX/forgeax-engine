import { isAbsolute, relative } from 'node:path';
import type { PackIndexEntry, ProviderProvenance } from '@forgeax/engine-types';
import { projectExternalCatalogEntries, projectPackageCatalog } from './catalog-projection.js';
import { deriveAssetName } from './deriveAssetName.js';
import type { PackError } from './errors.js';
import { projectDirectPackJson } from './pack-authoring.js';
import { resolveAssetSource } from './resolve-asset-source.js';
import { RUNTIME_PACK_SUFFIX } from './runtime-publication.js';
import {
  type MetaInventoryDocument,
  type PackInstanceResolution,
  type ScanOptions,
  type ScanSourceDeclaration,
  scanInventory,
} from './scanner.js';

type CatalogImportMeta = Readonly<
  Omit<ReturnType<typeof projectImportSource>, 'sourceRevision'> & {
    sourceRevision?: string;
    buildPack?: boolean;
  }
>;

export type CatalogBuildErrorCode =
  | 'catalog-meta-schema-invalid'
  | 'catalog-scan-failed'
  | 'catalog-raw-source-unsupported'
  | 'catalog-scriptable-pack-invalid'
  | 'catalog-host-kind-conflict'
  | 'pack-source-revision-conflict'
  | 'pack-source-mutation-unsupported'
  | 'pack-source-syntax-error'
  | 'pack-source-load-failed';

export interface CatalogBuildError {
  readonly code: CatalogBuildErrorCode;
  readonly path: string;
  readonly message: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly hint?: string;
  readonly subjects?: readonly string[];
  readonly cause?: PackError;
}

export type CatalogAuthority = 'authoritative' | 'degraded';

export interface CatalogBuildResult {
  readonly entries: readonly PackIndexEntry[];
  readonly authority: CatalogAuthority;
  readonly diagnostics: readonly CatalogBuildError[];
  readonly declarations: ReadonlyMap<string, CatalogImportMeta>;
  readonly sourceDeclarations: ReadonlyMap<string, ScanSourceDeclaration>;
  readonly packInstances: ReadonlyMap<string, PackInstanceResolution>;
}

export type CatalogProducerVisibility = (
  input: Pick<MetaInventoryDocument, 'importer' | 'importSettings' | 'subAssets'>,
) => boolean | Promise<boolean>;

export interface CatalogImporterPolicy {
  readonly disposition: 'publish' | 'exclude' | 'missing';
  readonly expected: string;
  readonly hint: string;
}

export interface CatalogBuildProjectionOptions {
  readonly base?: string;
  readonly scanOptions?: ScanOptions;
  readonly importerPolicy: (importer: string) => CatalogImporterPolicy;
  readonly visibility?: CatalogProducerVisibility;
  /**
   * Project physical source paths into a stable host-owned logical identity.
   * Scanner/declaration maps retain physical paths for I/O; only Catalog rows
   * use this projection so symlink farms cannot change publication identity.
   */
  readonly sourceIdentityFor?: (sourcePath: string) => string;
}

function sourcePathFor(cwd: string, path: string): string {
  return relative(cwd, path).replace(/\\/g, '/');
}

/**
 * Project one physical source path into the catalog's browser-safe logical
 * locator. Physical paths remain the scanner/declaration keys; only catalog
 * rows use this projection.
 */
export function catalogSourcePathFor(
  cwd: string,
  path: string,
  sourceIdentityFor: CatalogBuildProjectionOptions['sourceIdentityFor'],
): string {
  const projected = sourceIdentityFor?.(path);
  // A host may intentionally leave paths outside its logical roots untouched.
  // Keep the catalog's existing cwd-relative URL contract for that fallback;
  // an absolute physical path is a valid dependency identity, but not a
  // browser-served catalog locator.
  const catalogPath =
    projected === undefined || isAbsolute(projected) ? sourcePathFor(cwd, path) : projected;
  return catalogPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function metaPathForGuid(
  declarations: ReadonlyMap<string, CatalogImportMeta>,
  guid: string,
): string | undefined {
  const lower = guid.toLowerCase();
  for (const [path, declaration] of declarations) {
    if (declaration.subAssets.some((asset) => asset.guid.toLowerCase() === lower)) return path;
  }
  return undefined;
}

function unsupportedPolicyError(
  path: string,
  importer: string,
  policy: CatalogImporterPolicy,
): CatalogBuildError {
  return {
    code: 'catalog-raw-source-unsupported',
    path,
    message: `sidecar provider ${JSON.stringify(importer)} cannot publish a Catalog product`,
    expected: policy.expected,
    actual: importer,
    hint: policy.hint,
    subjects: [path],
  };
}

/** Resolve one captured Meta declaration into the input consumed by an importer. */
export function projectImportSource(
  sourceDeclaration: Extract<ScanSourceDeclaration, { readonly format: 'meta.json' }>,
  sourcePath = sourceDeclaration.sourcePath,
  subAssets = sourceDeclaration.value.subAssets,
) {
  const meta = sourceDeclaration.value;
  return {
    importer: meta.importer,
    source: resolveAssetSource(sourcePath, meta.source),
    sourceRevision: sourceDeclaration.sourceRevision,
    ...(meta.packageId === undefined ? {} : { packageId: meta.packageId }),
    ...(meta.provenance === undefined ? {} : { provenance: meta.provenance }),
    ...(meta.revision === undefined ? {} : { revision: meta.revision }),
    ...(meta.diagnostics === undefined ? {} : { diagnostics: meta.diagnostics }),
    importSettings: meta.importSettings,
    ...(meta.sourceOverrides === undefined ? {} : { sourceOverrides: meta.sourceOverrides }),
    subAssets,
  };
}

function projectMeta(
  rawPath: string,
  cwd: string,
  base: string,
  importerPolicy: (importer: string) => CatalogImporterPolicy,
  sourceDeclaration: Extract<ScanSourceDeclaration, { readonly format: 'meta.json' }>,
  sourceIdentityFor: CatalogBuildProjectionOptions['sourceIdentityFor'],
): {
  readonly entries: PackIndexEntry[];
  readonly declaration?: CatalogImportMeta;
  readonly error?: CatalogBuildError;
} {
  const meta = sourceDeclaration.value;
  const policy = importerPolicy(meta.importer);
  if (policy.disposition !== 'publish')
    return { entries: [], error: unsupportedPolicyError(rawPath, meta.importer, policy) };
  const declaration = projectImportSource(sourceDeclaration, rawPath);
  const resolved = declaration.source;
  const sourcePath = catalogSourcePathFor(cwd, resolved, sourceIdentityFor);
  const packageUrl = `${base}/__forgeax-ddc/${meta.subAssets[0]?.guid?.toLowerCase() ?? 'pack'}${RUNTIME_PACK_SUFFIX}`;
  return {
    declaration,
    entries: projectExternalCatalogEntries(meta, sourcePath, packageUrl, meta.subAssets, (output) =>
      deriveAssetName(resolved, meta.subAssets.length, output.name),
    ),
  };
}

async function projectSource(
  path: string,
  cwd: string,
  base: string,
  importerPolicy: (importer: string) => CatalogImporterPolicy,
  visibility: CatalogBuildProjectionOptions['visibility'],
  sourceDeclaration: ScanSourceDeclaration,
  declarations: Map<string, CatalogImportMeta>,
  sourceIdentityFor: CatalogBuildProjectionOptions['sourceIdentityFor'],
): Promise<{ readonly entries: PackIndexEntry[]; readonly error?: CatalogBuildError }> {
  if (sourceDeclaration.format === 'pack.ts') {
    // A source declaration is an authoring identity and parameter contract,
    // not a materialized output set. Dynamic build owns publication after its
    // fixed-point worklist converges; Catalog scanning must not invent rows.
    return { entries: [] };
  }
  if (sourceDeclaration.format === 'meta.json') {
    const policy = importerPolicy(sourceDeclaration.value.importer);
    if (
      policy.disposition === 'publish' &&
      (await visibility?.({
        importer: sourceDeclaration.value.importer,
        importSettings: sourceDeclaration.value.importSettings,
        subAssets: sourceDeclaration.value.subAssets,
      })) === false
    )
      return { entries: [] };
    const projected = projectMeta(
      path,
      cwd,
      base,
      importerPolicy,
      sourceDeclaration,
      sourceIdentityFor,
    );
    if (projected.declaration !== undefined) declarations.set(path, projected.declaration);
    return projected;
  }
  const parsed = sourceDeclaration.value;
  const sourcePath = catalogSourcePathFor(cwd, path, sourceIdentityFor);
  if (parsed.format !== 'direct') return { entries: [] };
  const projected = projectDirectPackJson(parsed);
  const provenance = { provider: 'pack', version: '3.0.0' } satisfies ProviderProvenance;
  return {
    entries: projectPackageCatalog(
      projected.assets.map((asset, sourceIndex) => ({
        guid: asset.guid,
        kind: asset.kind,
        sourcePath,
        sourceIndex,
        sourceKey: asset.sourceKey,
        refs: asset.refs,
        execution: 'direct' as const,
        packageId: projected.packageId,
        provenance,
        name: deriveAssetName(path, projected.assets.length, asset.name),
      })),
      `${base}/${sourcePath}`,
    ),
  };
}

function warnErrors(errors: readonly CatalogBuildError[]): void {
  for (const error of errors)
    console.warn(`[forgeax-pack] catalog error ${error.code} @ ${error.path}: ${error.message}`);
}

export function emptyCatalogProjection(
  diagnostics: readonly CatalogBuildError[] = [],
): CatalogBuildResult {
  return {
    entries: [],
    authority: diagnostics.length === 0 ? 'authoritative' : 'degraded',
    diagnostics,
    declarations: new Map(),
    sourceDeclarations: new Map(),
    packInstances: new Map(),
  };
}

function catalogScanError(scannedError: PackError, roots: readonly string[]): CatalogBuildError {
  const message =
    scannedError.detail === undefined
      ? scannedError.message
      : `${scannedError.message}; detail=${JSON.stringify(scannedError.detail)}`;
  const detail = scannedError.detail;
  if (scannedError.code === 'pack-source-revision-conflict') {
    const path = 'path' in detail && typeof detail.path === 'string' ? detail.path : '<scan>';
    return {
      code: 'pack-source-revision-conflict',
      path,
      message,
      expected: scannedError.expected,
      actual: message,
      hint: scannedError.hint,
      subjects: [...roots],
      cause: scannedError,
    };
  }
  if (scannedError.code === 'pack-source-mutation-unsupported') {
    const path =
      'sourcePath' in detail && typeof detail.sourcePath === 'string'
        ? detail.sourcePath
        : '<scan>';
    return {
      code: 'pack-source-mutation-unsupported',
      path,
      message,
      expected: scannedError.expected,
      actual: message,
      hint: scannedError.hint,
      subjects: [...roots],
      cause: scannedError,
    };
  }
  if (scannedError.code === 'pack-source-syntax-error') {
    const path =
      'filePath' in detail && typeof detail.filePath === 'string'
        ? detail.filePath
        : 'sourcePath' in detail && typeof detail.sourcePath === 'string'
          ? detail.sourcePath
          : '<scan>';
    return {
      code: 'pack-source-syntax-error',
      path,
      message,
      expected: scannedError.expected,
      actual: message,
      hint: scannedError.hint,
      subjects: [...roots],
      cause: scannedError,
    };
  }
  if (scannedError.code === 'pack-source-load-failed') {
    const path =
      'sourcePath' in detail && typeof detail.sourcePath === 'string'
        ? detail.sourcePath
        : '<scan>';
    return {
      code: 'pack-source-load-failed',
      path,
      message,
      expected: scannedError.expected,
      actual: message,
      hint: scannedError.hint,
      subjects: [...roots],
      cause: scannedError,
    };
  }
  return {
    code: 'catalog-scan-failed',
    path: '<scan>',
    message,
    expected: 'one inventory scan across all Catalog roots to pass Pack scanning',
    actual: message,
    hint: 'repair the roots before treating any Catalog rows as authoritative',
    subjects: [...roots],
    cause: scannedError,
  };
}

export async function buildCatalogProjection(
  roots: readonly string[],
  options: CatalogBuildProjectionOptions,
): Promise<CatalogBuildResult> {
  const startedAt = performance.now();
  const timing = (stage: string): void => {
    if (process.env.FORGEAX_WORKSPACE_TIMING !== '1') return;
    console.error(
      '[forgeax.catalog-build.timing]',
      JSON.stringify({ stage, totalMs: Math.round(performance.now() - startedAt) }),
    );
  };
  if (roots.length === 0) return emptyCatalogProjection();
  const cwd = process.cwd();
  const base = (options.base ?? '/').replace(/\/$/, '');
  const scanned = await scanInventory(roots, options.scanOptions);
  timing('scan-inventory');
  if (!scanned.ok) {
    const error = catalogScanError(scanned.error, roots);
    warnErrors([error]);
    return emptyCatalogProjection([error]);
  }
  const { paths, declarations: sourceDeclarations } = scanned.value;
  const entries: PackIndexEntry[] = [];
  const errors: CatalogBuildError[] = [];
  const declarations = new Map<string, CatalogImportMeta>();
  const published = new Set<string>();
  for (const path of paths) {
    const sourceDeclaration = sourceDeclarations.get(path);
    if (sourceDeclaration === undefined) continue;
    const projected = await projectSource(
      path,
      cwd,
      base,
      options.importerPolicy,
      options.visibility,
      sourceDeclaration,
      declarations,
      options.sourceIdentityFor,
    );
    // Content-identified textures are declared by every package that uses
    // the same bytes the same way; the first declaration owns the row.
    for (const entry of projected.entries) {
      const guid = entry.guid.toLowerCase();
      if (published.has(guid)) continue;
      published.add(guid);
      entries.push(entry);
    }
    if (projected.error !== undefined) errors.push(projected.error);
  }
  timing('project-catalog');
  warnErrors(errors);
  return {
    entries,
    authority: errors.length === 0 ? 'authoritative' : 'degraded',
    diagnostics: errors,
    declarations,
    sourceDeclarations,
    packInstances: scanned.value.instances,
  };
}

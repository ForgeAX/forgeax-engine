// @forgeax/engine-import - import runner (feat-20260603-asset-import-loader-injection M2 / w15).
//
// The build-time orchestration that turns one parsed `*.meta.json` sidecar
// into the logical Pack v2 package. It is the consumer side of
// the ImporterRegistry: it reads `meta.importer`, looks up the registered
// Importer, calls `importer.import(ctx)`, enforces the GUID import-stable iron
// law against the produced asset source values apply, then folds the produced PODs into
// logical `assets[]` rows. Artifact bytes stay with their owning asset;
// final paths and integrity belong to M3.
//
// Error model (charter P3, ImportErrorCode 5 closed members):
//   - importer-not-registered  : registry.get(meta.importer) === undefined
//   - source-read-failed       : ctx.readSource() failed
//   - import-internal-error    : importer conversion or CookProduct finalization threw (never bare-throws out)
//   - guid-mismatch            : produced a GUID not declared in subAssets[]
//   - import-produced-no-assets: produced [], or omitted a declared GUID
//
// The reserved key `importer: 'shader'` is skipped (plan-strategy D-4 /
// research Finding 10): shader sidecars are consumed by the orthogonal
// `@forgeax/engine-vite-plugin-shader` transform pipeline, never by asset
// import. `runImport` returns `{ ok: true, value: { skipped: 'shader' } }`
// for them so the caller can account for the sidecar without writing a DDC.

import { checkMaterialProgramSetDigest, validateCookedMaterialRecord } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import type {
  AssetRelation,
  CatalogDiagnostic,
  CookProduct,
  ImportContext,
  ImportDiagnostic,
  ImportError as ImportErrorType,
  ImportedArtifactBody,
  ImportedAsset,
  ImportProduct,
  ImportSubAsset,
  MaterialAsset,
  MaterialValue,
  ProviderProvenance,
  ResourceRevision,
  SourceOverrideMap,
} from '@forgeax/engine-types';
import {
  canonicalizeSourceOverrides,
  err,
  ImportError,
  isMaterialTextureParameterType,
  MATERIAL_TEXTURE_SLOTS,
  validateSourceOverrideMap,
} from '@forgeax/engine-types';
import {
  createImportProduct,
  finalizeImportProducts,
  flattenAssetArtifacts,
  type TerminalImportProduct,
} from './import-product.js';
import type { ImporterRegistry } from './importer-registry.js';
import { validateMeshLodContract } from './mesh-lod.js';
import { defined, errorMessage, isRecord } from './pack-value.js';
import { projectNativeMaterial } from './scriptable-pack-output-producers.js';

export { normaliseForPack } from './pack-value.js';

/** Reserved `meta.importer` key consumed by vite-plugin-shader, not the import runner. */
export const SHADER_RESERVED_IMPORTER_KEY = 'shader';

/**
 * Classify an importer throw as a build-time module-LOAD failure (the importer
 * module / native addon could not be imported) vs a conversion THROW (the
 * loaded importer ran and threw). feat-20260629 D-5: both keep the
 * `import-internal-error` code, but a load failure surfaces `.detail.loadError`
 * so AI users distinguish "my importer is not loadable / not built" from "my
 * importer ran and crashed" without parsing `.message`.
 *
 * Node signals a module-load failure via `err.code` (`MODULE_NOT_FOUND` for
 * CJS `require`, `ERR_MODULE_NOT_FOUND` for ESM `import()`, `ERR_DLOPEN_FAILED`
 * for a broken native `.node` addon) or a recognizable message. Native FBX-style
 * bindings throw a plain Error whose message names the missing addon.
 */
function isModuleLoadFailure(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return (
    code === 'MODULE_NOT_FOUND' ||
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'ERR_DLOPEN_FAILED' ||
    e.message.includes('Cannot find module') ||
    e.message.includes('native addon') ||
    e.message.includes('.node')
  );
}

/** Result envelope returned by {@link runImport} (mirrors the engine `Result<T,E>` shape). */
export type RunImportResult =
  | { readonly ok: true; readonly value: RunImportOk }
  | { readonly ok: false; readonly error: ImportErrorType };

/** Terminal producer data for explicit Pack projection, or a reserved shader declaration. */
export type RunImportOk =
  | { readonly skipped: 'shader' }
  | { readonly product: TerminalImportProduct; readonly cookProducts: readonly CookProduct[] };

/** The logical Pack v2 document consumed by the shared finalizer. */
export interface DdcPack {
  readonly schemaVersion: '2.0.0';
  readonly kind: 'internal-text-package';
  readonly packageId?: string;
  readonly provenance?: ProviderProvenance;
  readonly revision?: ResourceRevision;
  readonly diagnostics?: readonly CatalogDiagnostic[];
  readonly assets: ReadonlyArray<{
    readonly guid: string;
    readonly kind: string;
    readonly name?: string;
    readonly sourceKey?: string;
    readonly sourceIndex?: number;
    readonly relations?: readonly AssetRelation[];
    readonly payload: Record<string, unknown>;
    readonly refs: readonly string[];
    readonly artifacts: Readonly<Record<string, ImportedArtifactBody>>;
  }>;
}

/** Minimal parsed-meta shape the runner reads (a superset of the sidecar). */
export interface RunImportMeta {
  readonly importer: string;
  readonly source: string;
  /** Scanner-owned source declaration revision; avoids reopening validated Meta. */
  readonly sourceRevision?: string;
  readonly packageId?: string;
  readonly provenance?: ProviderProvenance;
  readonly revision?: ResourceRevision;
  readonly diagnostics?: readonly CatalogDiagnostic[];
  readonly importSettings?: Readonly<Record<string, unknown>>;
  readonly sourceOverrides?: SourceOverrideMap;
  readonly subAssets: ReadonlyArray<
    ImportSubAsset & {
      readonly relations?: readonly AssetRelation[];
    }
  >;
}

/** Filesystem + decode capabilities the runner needs to drive an importer.
 *
 * `readSource` reads the primary source bytes addressed by `meta.source`.
 * `readSibling` reads a co-located file (e.g. an external `.bin` / `.png`
 * referenced from a `.gltf` via relative URI). Optional today so existing
 * callers stay green; importers that depend on it (gltfImporter texture
 * external-uri path) gate on its presence and surface a structured
 * `'source-read-failed'` ImportError when the host did not wire it.
 *
 * `decodeImage` is the M3 D-1 seam: gltfImporter funnels all three image
 * sources (bufferView / data-uri / external-uri) through one callback so
 * `@forgeax/engine-gltf` carries no `from '@forgeax/engine-image'` edge
 * (the grep gate `packages/gltf/scripts/check-no-image-import.mjs` enforces
 * this). The concrete decode lives in `@forgeax/engine-image/image-importer`;
 * the build-time orchestrator binds the callback when constructing this
 * `ImportRunnerFs`.
 */
export interface ImportRunnerFs {
  /**
   * Map a physical read path to the host's stable logical source identity.
   *
   * Hosts may expose the same source through different filesystem coordinates
   * (for example a symlink farm in a browser Vite root).  The identity is used
   * only for dependency/revision facts; `readSource` and `readSibling` still
   * receive the physical path supplied by the importer.
   */
  sourceIdentityFor?(sourcePath: string): string;
  readSource(
    sourcePath: string,
  ): Promise<
    | { readonly ok: true; readonly value: Uint8Array }
    | { readonly ok: false; readonly error: unknown }
  >;
  readSibling?(
    sourcePath: string,
    uri: string,
  ): Promise<
    | { readonly ok: true; readonly value: Uint8Array }
    | { readonly ok: false; readonly error: unknown }
  >;
  decodeImage?: ImportContext['decodeImage'];
}

/**
 * Resolve an `images[].uri` (or any sibling reference) against the directory
 * of `meta.source`. Pure path arithmetic — no I/O. Used as the default
 * `readSibling` fallback when the host did not wire one explicitly.
 */
function joinSiblingPath(sourcePath: string, uri: string): string {
  const slash = Math.max(sourcePath.lastIndexOf('/'), sourcePath.lastIndexOf('\\'));
  const dir = slash >= 0 ? sourcePath.slice(0, slash + 1) : '';
  return `${dir}${uri}`;
}

function normalizeDependencyPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

const dependencyIdentity = (fs: ImportRunnerFs, sourcePath: string) =>
  normalizeDependencyPath(fs.sourceIdentityFor?.(sourcePath) ?? sourcePath);

const NOT_FOUND_TOKENS = new Set(['ENOENT', 'NotFoundError']);
const PERMISSION_TOKENS = new Set([
  'EACCES',
  'EPERM',
  'PermissionDeniedError',
  'NotAllowedError',
  'SecurityError',
]);
const TRANSIENT_TOKENS = new Set([
  'EAGAIN',
  'EBUSY',
  'EINTR',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'ABORT_ERR',
  'AbortError',
  'TimeoutError',
]);

function sourceReadFailureReason(error: unknown): string {
  if (!isRecord(error)) return typeof error === 'string' ? error : 'unknown';
  const token =
    typeof error.code === 'string'
      ? error.code
      : typeof error.name === 'string'
        ? error.name
        : undefined;
  if (token !== undefined) {
    if (NOT_FOUND_TOKENS.has(token)) return 'not-found';
    if (PERMISSION_TOKENS.has(token)) return 'permission-denied';
    if (TRANSIENT_TOKENS.has(token)) return 'transient';
  }
  const detail = isRecord(error.detail) ? error.detail.reason : undefined;
  if (typeof detail === 'string' && detail.length > 0) return detail;
  return typeof error.message === 'string' && error.message.length > 0 ? error.message : 'unknown';
}

/**
 * Validate producer identity before source work or DDC product finalization.
 * Multi-output declarations cannot recover identity from sourceIndex, array
 * order, or a path, so every row must carry one unique semantic sourceKey.
 * Single-output declarations may omit the key for legacy source compatibility;
 * producers that expose a semantic output should still declare it so Catalog
 * evidence remains stable when the output later gains siblings.
 */
function validateOutputSourceKeys(meta: RunImportMeta): ImportErrorType | undefined {
  if (meta.subAssets.length <= 1) return undefined;
  const diagnostics: ImportDiagnostic[] = [];
  const seen = new Map<string, number>();
  const sourceRange = { start: 0, end: 0, line: 1, column: 1 };
  for (const [index, { sourceKey }] of meta.subAssets.entries()) {
    const base = {
      severity: 'error' as const,
      sourcePath: `${meta.source}#subAssets[${index}]`,
      sourceRange,
    };
    if (typeof sourceKey !== 'string' || sourceKey.trim().length === 0) {
      diagnostics.push({
        ...base,
        code: 'source-key-required',
        rule: 'import-output-source-key',
        expected: 'a non-empty producer-owned sourceKey',
        actual:
          typeof sourceKey === 'string'
            ? JSON.stringify(sourceKey)
            : sourceKey === undefined
              ? 'missing'
              : typeof sourceKey,
        hint: 'publish a stable semantic sourceKey; sourceIndex is only a locator',
      });
      continue;
    }
    const prior = seen.get(sourceKey);
    if (prior !== undefined) {
      diagnostics.push({
        ...base,
        code: 'duplicate-source-key',
        rule: 'import-output-source-key-unique',
        expected: 'sourceKey to be unique within one imported package',
        actual: `${JSON.stringify(sourceKey)} duplicates subAssets[${prior}]`,
        hint: 'rename the duplicate semantic output before writing Meta',
      });
      continue;
    }
    seen.set(sourceKey, index);
  }
  return diagnostics.length === 0
    ? undefined
    : new ImportError({
        code: 'source-validation-failed',
        expected: 'every writable imported output to declare a unique non-empty sourceKey',
        detail: { diagnostics },
      });
}

type ImportStep<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ImportErrorType };

function sourceOverrideFailure(
  error: Extract<ReturnType<typeof validateSourceOverrideMap>, { ok: false }>['error'],
  declaredSourceKeys: readonly string[],
): ImportErrorType {
  const failure = new ImportError({
    code: error.code,
    expected: error.expected,
    detail: { sourceKey: error.actual, declaredSourceKeys, reason: error.hint },
  });
  if (error.actual !== undefined) Object.assign(failure, { actual: error.actual });
  return failure;
}

/** Admit the importer's untyped return as a structured ImportProduct; malformed shapes throw. */
function admitImporterResult(imported: unknown, meta: RunImportMeta): ImportStep<ImportProduct> {
  if (!isRecord(imported) || !('ok' in imported))
    throw new Error(
      'importer returned a legacy or malformed result; expected ImportResult<ImportProduct>',
    );
  const {
    ok: succeeded,
    value,
    error,
  } = imported as {
    readonly ok: boolean;
    readonly value?: ImportProduct;
    readonly error?: ImportErrorType;
  };
  if (!succeeded) {
    if (error === undefined) throw new Error('importer returned an invalid failure result');
    return err(
      error instanceof ImportError
        ? error
        : ImportError.internal(`importer "${meta.importer}" to return a structured ImportError`, {
            reason: String(error),
          }),
    );
  }
  if (
    value === undefined ||
    !Array.isArray(value.assets) ||
    !Array.isArray(value.sourceDependencies) ||
    'artifacts' in value
  )
    throw new Error(
      value === undefined
        ? 'importer returned an invalid success result'
        : 'importer returned an invalid ImportProduct',
    );
  for (const asset of value.assets)
    if (!isRecord(asset) || !isRecord(asset.artifacts))
      throw new Error('importer returned an asset without local artifacts');
  return { ok: true, value };
}

function importerThrowFailure(e: unknown, meta: RunImportMeta): ImportErrorType {
  if (e instanceof ImportError) return e;
  const message = errorMessage(e);
  // D-5: a module-LOAD failure rides `.detail.loadError`; a conversion THROW
  // rides `.detail.reason`. Same `import-internal-error` code (no new closed
  // union member); AI users branch on the `.detail` shape.
  return isModuleLoadFailure(e)
    ? ImportError.internal(
        `importer module "${meta.importer}" to load (module + native addon present)`,
        { loadError: message },
      )
    : ImportError.internal(`importer "${meta.importer}" to convert the source without throwing`, {
        reason: message,
      });
}

type ProducedAsset = ImportProduct['assets'][number];

function meshLodFailure(asset: ProducedAsset, meta: RunImportMeta): ImportErrorType | undefined {
  const raw: unknown = asset.payload;
  if (asset.kind !== 'mesh' || !isRecord(raw) || raw.lods === undefined) return undefined;
  const payload = raw as {
    readonly lods: readonly {
      readonly mesh?: unknown;
      readonly meshGuid?: unknown;
      readonly screenSize?: unknown;
    }[];
    readonly lodHysteresis?: unknown;
  };
  const lods = payload.lods.map((level) => ({
    meshGuid:
      typeof level.meshGuid === 'string'
        ? level.meshGuid
        : typeof level.mesh === 'string'
          ? level.mesh
          : JSON.stringify(level.mesh),
    screenSize: level.screenSize,
  }));
  const validated = validateMeshLodContract({
    lods: lods as readonly { meshGuid: string; screenSize: number }[],
    ...defined({ lodHysteresis: payload.lodHysteresis as number | undefined }),
  });
  if (validated.ok) return undefined;
  return new ImportError({
    code: validated.error.code,
    expected: 'MeshAsset LOD facts to satisfy the shared contract',
    detail: {
      meshLodSourceKey: meta.subAssets.find((d) => d.guid === asset.guid)?.sourceKey,
      reason: validated.error.reason,
      ...(validated.error.code === 'mesh-lod-topology-change'
        ? {
            previousIndices: validated.error.previousIndices,
            nextIndices: validated.error.nextIndices,
          }
        : {}),
    },
  });
}

// GUID import-stable iron law: the produced GUID set must be a superset of
// the declared set, and must not contain any GUID the meta never declared.
function producedGuidFailure(
  produced: readonly ProducedAsset[],
  meta: RunImportMeta,
): ImportErrorType | undefined {
  const declared = new Set(meta.subAssets.map((s) => s.guid));
  const producedGuids = new Set(produced.map((a) => a.guid));
  const unexpectedGuids = [...producedGuids].filter((g) => !declared.has(g));
  if (unexpectedGuids.length > 0)
    return new ImportError({
      code: 'guid-mismatch',
      expected: 'every produced GUID to be declared in meta.subAssets[]',
      detail: { unexpectedGuids },
    });
  const missingGuids = [...declared].filter((g) => !producedGuids.has(g));
  if (produced.length > 0 && missingGuids.length === 0) return undefined;
  return new ImportError({
    code: 'import-produced-no-assets',
    expected:
      produced.length === 0
        ? 'the importer to produce at least one ImportedAsset'
        : 'the produced GUID set to be a superset of meta.subAssets[]',
    detail: { missingGuids },
  });
}

function materialCookError(guid: string, reason: string): never {
  throw ImportError.internal(
    `the material cooker to publish a complete imported material ${guid}`,
    { reason },
    'repair the material source or registered cooker and rebuild the source package',
  );
}

/** Importer values use refs indices; the shared material cooker consumes GUIDs. */
function materialSourceForCook(asset: ImportedAsset<unknown>): MaterialAsset {
  if (!isRecord(asset.payload))
    return materialCookError(asset.guid, 'material payload is not an object');
  const source = asset.payload as unknown as MaterialAsset;
  if (source.kind !== 'material')
    return materialCookError(asset.guid, 'material payload kind disagrees with its output');
  const resolveRef = (input: unknown): string => {
    const guid =
      typeof input === 'number'
        ? Number.isInteger(input) && input >= 0
          ? asset.refs[input]?.guid
          : undefined
        : input instanceof Uint8Array && input.byteLength === 16
          ? AssetGuid.format(input as import('@forgeax/engine-types').AssetGuid)
          : input;
    if (typeof guid !== 'string' || !AssetGuid.parse(guid).ok)
      return materialCookError(
        asset.guid,
        'material reference does not resolve through its own refs',
      );
    return guid;
  };
  const textures = new Set(
    source.parameters === undefined
      ? MATERIAL_TEXTURE_SLOTS
      : source.parameters.filter((p) => isMaterialTextureParameterType(p.type)).map((p) => p.name),
  );
  const mapValue = (input: unknown, textureField: boolean): MaterialValue | null => {
    if (isRecord(input) && 'texture' in input) {
      return {
        ...input,
        texture: resolveRef(input.texture),
        ...(input.sampler === undefined ? {} : { sampler: resolveRef(input.sampler) }),
      } as MaterialValue;
    }
    return textureField && input !== null && input !== undefined
      ? (resolveRef(input) as unknown as MaterialValue)
      : (input as MaterialValue | null);
  };
  const legacyParent = (source as { readonly parent?: unknown }).parent;
  if (legacyParent !== undefined)
    return materialCookError(
      asset.guid,
      'material-parent-unsupported: material parent inheritance is not supported; compose a flat MaterialAsset instead',
    );
  return {
    ...source,
    kind: 'material',
    ...defined({
      values:
        source.values &&
        Object.fromEntries(
          Object.entries(source.values).map(([name, input]) => [
            name,
            mapValue(input, textures.has(name)),
          ]),
        ),
      parameters: source.parameters?.map((parameter) =>
        parameter.default === undefined || !isMaterialTextureParameterType(parameter.type)
          ? parameter
          : { ...parameter, default: mapValue(parameter.default, true) },
      ) as NonNullable<MaterialAsset['parameters']> | undefined,
    }),
  } as MaterialAsset;
}

function checkExistingMaterialCook(guid: string, cooked: unknown): void {
  const checked = validateCookedMaterialRecord(cooked);
  if (!checked.ok || !checkMaterialProgramSetDigest(checked.value).ok)
    materialCookError(guid, 'invalid existing material cook record');
  if (checked.value.guid.toLowerCase() !== guid.toLowerCase())
    materialCookError(guid, 'existing material cook record belongs to another GUID');
}

function startMaterialDrafts(
  materialAssets: readonly ImportedAsset[],
  table: Readonly<Record<string, MaterialAsset>>,
  declarations: ReadonlyMap<string, { readonly sourceKey?: string }>,
  meta: RunImportMeta,
  registry: Pick<NativeCookerRegistry, 'get' | 'runDraft'>,
) {
  const drafts = new Map<string, ReturnType<NativeCookerRegistry['runDraft']>>();
  for (const asset of materialAssets) {
    const source = table[asset.guid];
    const sourceKey = declarations.get(asset.guid)?.sourceKey;
    if (source === undefined || 'cooked' in source || sourceKey === undefined) continue;
    drafts.set(
      asset.guid,
      registry.runDraft('material', {
        guid: asset.guid,
        source,
        table,
        sourcePath: meta.source,
        sourceKey,
        refs: asset.refs.map((ref) => ref.guid),
      }),
    );
  }
  return drafts;
}

async function cookImportedMaterials(
  product: ImportProduct,
  meta: RunImportMeta,
  registry: Pick<NativeCookerRegistry, 'get' | 'runDraft'> | undefined,
): Promise<{ product: ImportProduct; fingerprints: readonly string[] }> {
  if (registry?.get('material') === undefined) return { product, fingerprints: [] };
  const materialAssets = product.assets.filter((asset) => asset.kind === 'material');
  const table = Object.fromEntries(
    materialAssets.map((asset) => [asset.guid, materialSourceForCook(asset)]),
  );
  const declarations = new Map(meta.subAssets.map((asset) => [asset.guid, asset]));
  const drafts = startMaterialDrafts(materialAssets, table, declarations, meta, registry);
  const assets: ImportedAsset[] = [];
  const dependencies = new Set(product.sourceDependencies);
  const fingerprints: string[] = [];
  for (const asset of product.assets) {
    if (asset.kind !== 'material') {
      assets.push(asset);
      continue;
    }
    const source = table[asset.guid];
    if (source === undefined) return materialCookError(asset.guid, 'missing material source');
    if ('cooked' in source) {
      checkExistingMaterialCook(asset.guid, source.cooked);
      assets.push(asset);
      continue;
    }
    const sourceKey = declarations.get(asset.guid)?.sourceKey;
    if (sourceKey === undefined)
      return materialCookError(asset.guid, 'declare the material sourceKey in Meta before cooking');
    const draft = await drafts.get(asset.guid);
    if (draft === undefined) return materialCookError(asset.guid, 'material cook was not started');
    if (!draft.ok) return materialCookError(asset.guid, JSON.stringify(draft.error));
    const projected = await projectNativeMaterial(asset.guid, sourceKey, draft.value, asset.refs);
    if (!projected.ok) return materialCookError(asset.guid, JSON.stringify(projected.error));
    const record = validateCookedMaterialRecord(
      (projected.value.payload as { cooked?: unknown }).cooked,
    );
    if (!record.ok || record.value.guid.toLowerCase() !== asset.guid.toLowerCase())
      return materialCookError(
        asset.guid,
        'material cooker did not publish a valid record for this GUID',
      );
    const artifacts = { ...asset.artifacts };
    for (const [path, artifact] of Object.entries(draft.value.artifacts)) {
      if (path in artifacts)
        return materialCookError(
          asset.guid,
          `material cooker collided with importer artifact ${path}`,
        );
      artifacts[path] = artifact;
    }
    assets.push({
      ...asset,
      payload: projected.value.payload as MaterialAsset,
      refs: projected.value.refs,
      artifacts,
    });
    for (const path of draft.value.sourceDependencies ?? []) dependencies.add(path);
    fingerprints.push(`${asset.guid}=${draft.value.inputFingerprint}`);
  }
  return {
    product: { ...product, assets, sourceDependencies: [...dependencies] },
    fingerprints: fingerprints.sort(),
  };
}

function materialCookFailure(error: unknown): ImportErrorType {
  return error instanceof ImportError
    ? error
    : ImportError.internal(
        'the registered material cooker to finish before source publication',
        { reason: errorMessage(error) },
        'repair the imported material or its cooker and rebuild the source package',
      );
}

/**
 * Run the importer for one parsed meta sidecar and produce its DDC.
 *
 * @param meta the parsed `*.meta.json` (importer + source + subAssets[]).
 * @param registry the wired {@link ImporterRegistry}.
 * @param fs the source-read capability (injected so the runner stays
 *   testable without touching real disk).
 */
export async function runImport(
  meta: RunImportMeta,
  registry: ImporterRegistry,
  fs: ImportRunnerFs,
  cookers?: Pick<NativeCookerRegistry, 'get' | 'runDraft'>,
): Promise<RunImportResult> {
  // Reserved shader key: orthogonal vite-plugin-shader pipeline owns these.
  if (meta.importer === SHADER_RESERVED_IMPORTER_KEY)
    return { ok: true, value: { skipped: 'shader' } };

  const sourceKeyError = validateOutputSourceKeys(meta);
  if (sourceKeyError !== undefined) return err(sourceKeyError);

  const declaredSourceKeys = meta.subAssets.flatMap((s) =>
    s.sourceKey === undefined ? [] : [s.sourceKey],
  );
  const sourceOverridesResult = validateSourceOverrideMap(meta.sourceOverrides, declaredSourceKeys);
  if (!sourceOverridesResult.ok)
    return err(sourceOverrideFailure(sourceOverridesResult.error, declaredSourceKeys));

  const importer = registry.get(meta.importer);
  if (importer === undefined)
    return err(
      new ImportError({
        code: 'importer-not-registered',
        expected: `an importer registered for meta.importer "${meta.importer}"`,
        detail: { importer: meta.importer, registeredImporters: registry.registeredImporters() },
      }),
    );

  const dependencies = new Set<string>();
  const readSource = async (sourcePath: string) => {
    dependencies.add(dependencyIdentity(fs, sourcePath));
    try {
      return await fs.readSource(sourcePath);
    } catch (error) {
      return { ok: false as const, error };
    }
  };
  const readSibling = async (uri: string): Promise<ImportStep<Uint8Array>> => {
    const siblingPath = joinSiblingPath(meta.source, uri);
    let inner: Awaited<ReturnType<ImportRunnerFs['readSource']>>;
    try {
      if (fs.readSibling) {
        dependencies.add(dependencyIdentity(fs, siblingPath));
        inner = await fs.readSibling(meta.source, uri);
      } else inner = await readSource(siblingPath);
    } catch (error) {
      inner = { ok: false, error };
    }
    return inner.ok
      ? { ok: true, value: inner.value }
      : err(
          ImportError.readFailed(
            `readable sibling file "${uri}" co-located with meta.source "${meta.source}"`,
            uri,
            sourceReadFailureReason(inner.error),
          ),
        );
  };

  const decodeImage: ImportContext['decodeImage'] =
    fs.decodeImage ??
    (async () => {
      throw new Error(
        'ImportRunnerFs.decodeImage was not provided; gltfImporter texture extraction requires the host (vite-plugin-pack / cli-gltf / test) to bind decodeImage when constructing the ImportRunnerFs',
      );
    });
  const ctx: ImportContext = {
    source: meta.source,
    readSource: () => readSource(meta.source),
    readSibling,
    decodeImage,
    subAssets: meta.subAssets.map(({ guid, sourceIndex, sourceKey, kind }) => ({
      guid,
      sourceIndex,
      kind,
      ...defined({ sourceKey }),
    })),
    importSettings: meta.importSettings ?? {},
    ...defined({ sourceOverrides: canonicalizeSourceOverrides(sourceOverridesResult.value) }),
  };

  // Probe the source once up-front so a missing/unreadable source surfaces as
  // source-read-failed rather than as an opaque import-internal-error inside
  // the importer (charter P3 precise attribution).
  const sourceProbe = await readSource(meta.source);
  if (!sourceProbe.ok)
    return err(
      ImportError.readFailed(
        `readable source file at meta.source "${meta.source}"`,
        meta.source,
        sourceReadFailureReason(sourceProbe.error),
      ),
    );

  let product: ImportProduct;
  try {
    const admitted = admitImporterResult(await importer.import(ctx), meta);
    if (!admitted.ok) return admitted;
    product = admitted.value;
  } catch (e) {
    return err(importerThrowFailure(e, meta));
  }

  // LOD is a producer-authored MeshAsset fact. Validate it once at the
  // import boundary so malformed coverage never reaches DDC or runtime.
  for (const asset of product.assets) {
    const lodError = meshLodFailure(asset, meta);
    if (lodError !== undefined) return err(lodError);
  }
  const guidError = producedGuidFailure(product.assets, meta);
  if (guidError !== undefined) return err(guidError);

  let materialCookFingerprints: readonly string[];
  try {
    const cooked = await cookImportedMaterials(product, meta, cookers);
    product = cooked.product;
    materialCookFingerprints = cooked.fingerprints;
    if (materialCookFingerprints.length > 0)
      for (const path of product.sourceDependencies) dependencies.add(dependencyIdentity(fs, path));
  } catch (error) {
    return err(materialCookFailure(error));
  }

  const productWithDependencies = { ...product, sourceDependencies: [...dependencies] };
  const inputFingerprint = `source:${[...dependencies].sort().join('|')}${materialCookFingerprints.length === 0 ? '' : `|native:${materialCookFingerprints.join('|')}`}`;
  let cookProducts: readonly CookProduct[];
  try {
    cookProducts = await finalizeImportProducts(productWithDependencies, inputFingerprint);
  } catch (e) {
    return err(
      ImportError.internal(
        `importer "${meta.importer}" finalization to produce complete CookProduct digests`,
        { reason: `finalization/digest: ${errorMessage(e)}` },
      ),
    );
  }
  const terminalProduct = createImportProduct({
    ...productWithDependencies,
    refs: productWithDependencies.assets.flatMap((asset) => asset.refs),
    artifacts: flattenAssetArtifacts(productWithDependencies.assets),
    receipts: cookProducts.map((p) => p.receipt),
    diagnostics: meta.diagnostics ?? [],
    sourceRevision: inputFingerprint,
  });
  if (!terminalProduct.ok)
    return err(
      ImportError.internal(
        'the import product to retain complete terminal producer facts',
        { reason: terminalProduct.error.detail.field },
        'preserve source identity and producer evidence when returning the import product',
      ),
    );
  return { ok: true, value: { product: terminalProduct.value, cookProducts } };
}

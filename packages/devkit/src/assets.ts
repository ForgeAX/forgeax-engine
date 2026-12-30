import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { decodeDocumentText } from '@forgeax/engine-codec';
import { runCliFbx } from '@forgeax/engine-fbx/cli-fbx';
import { bakeFont } from '@forgeax/engine-font/cli-font';
import { runCliGltf } from '@forgeax/engine-gltf/cli-gltf';
import {
  createSceneAssetOutputProducer,
  createScriptablePackProductCache,
  createStandardAssetOutputProducerRegistry,
  directPackCookInput,
  type ScriptablePackBuildProductCache,
} from '@forgeax/engine-import';
import { importMeshFile } from '@forgeax/engine-mesh-io';
import { decodeCatalogWire } from '@forgeax/engine-pack';
import { createFileSystemPackAuthoringGateway } from '@forgeax/engine-pack/build';
import { inspectOfflineAsset } from '@forgeax/engine-pack/cli-asset';
import { defaultBuildCacheRoot } from '@forgeax/engine-pack/ddc';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import {
  type ScanInventory,
  type ScanOptions,
  type ScriptablePackSourceDeclaration,
  scanInventory,
} from '@forgeax/engine-pack/scanner';
import { validateMeta } from '@forgeax/engine-pack/schema';
import {
  executePackBuild,
  type PackOutputMap,
  projectDirectPackJson,
  projectScriptablePackSceneComponents,
  resolvePackParameterValues,
} from '@forgeax/engine-pack/source';
import {
  createLazyScriptablePackDefinition,
  createPersistentScriptablePackMetadataCache,
  createScriptablePackModuleExecutorPool,
  createScriptablePackSourceSnapshot,
  type ScriptablePackModuleExecutorPool,
  type ScriptablePackPackageBinding,
  type ScriptablePackSourceSnapshot,
} from '@forgeax/engine-pack/source-node';
import {
  createMaterialPackCooker,
  createTextureGeneratorPackCooker,
} from '@forgeax/engine-shader-compiler';
import { err, isValidAssetGuidString, ok, type SceneAsset } from '@forgeax/engine-types';
import { createParticleCodeNativeCookerFromRoots } from '@forgeax/engine-vfx-compiler';
import { createDefaultCloudCookers } from './cloud-cookers.js';
import { verifyDist } from './dist.js';
import { readEngineBuildCache } from './engine-authoring.js';
import { enginePackageRuntimeIdentity, projectEngineSourceOptions } from './engine-binding.js';
import { isFilesystemPathWithin, writeFileAtomic } from './filesystem-path.js';
import { DEFAULT_IMPORTERS } from './importers.js';
import { commandError, readProjectFacts } from './project.js';
import {
  projectSourceFailure,
  projectSourceRoots,
  scanProjectSources,
} from './project-source-scan.js';
import type {
  AssetAddOptions,
  AssetInspectOptions,
  AssetListOptions,
  AssetResolveOptions,
  CommandError,
  CommandResult,
  ProjectCommandOptions,
  ProjectFacts,
} from './types.js';
import { completeCommand, rejectCommand } from './types.js';

const sourceFormats = DEFAULT_IMPORTERS.flatMap((importer) =>
  (importer.capabilities?.sourceFormats ?? []).map((format) => ({
    ...format,
    importer: importer.key,
  })),
);
function sourceFormat(path: string) {
  const lower = path.toLowerCase();
  return sourceFormats.find((format) =>
    format.extensions.some((extension) => lower.endsWith(extension)),
  );
}
const meshExtensions = new Set(['.obj', '.stl', '.svg']);
const explicitProducers = {
  '.gltf': addGltf,
  '.glb': addGltf,
  '.fbx': (path: string, dryRun: boolean) => addModel(path, dryRun, 'FBX'),
  '.ttf': addFont,
  '.otf': addFont,
};
function addGltf(path: string, dryRun: boolean) {
  return addModel(path, dryRun, 'glTF');
}

function produceAsset(path: string, options: AssetAddOptions) {
  const extension = extname(path).toLowerCase();
  if (meshExtensions.has(extension)) return importMeshFile(path, options.dryRun === true);
  const format = sourceFormat(path);
  if (format !== undefined) return addSource(path, options.dryRun === true, format);
  const produce = Object.hasOwn(explicitProducers, extension)
    ? explicitProducers[extension as keyof typeof explicitProducers]
    : undefined;
  return produce?.(path, options.dryRun === true);
}

const ASSET_LIST_DEFAULT_LIMIT = 100;
const ASSET_LIST_MAX_LIMIT = 256;

/** Owner failures cross the command boundary as the CommandError fields only (e.g. Pack `actual` stays behind). */
const ownerFailure = ({ code, expected, hint, detail }: CommandError): CommandResult<never> =>
  rejectCommand({ code, expected, hint, detail });
const fail = (
  code: string,
  expected: string,
  hint: string,
  detail: Record<string, unknown> = {},
): CommandResult<never> => rejectCommand({ code, expected, hint, detail });

async function sourcesAt(path: string): Promise<string[]> {
  const info = await stat(path);
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const output: string[] = [];
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist')
      continue;
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) output.push(...(await sourcesAt(child)));
    else if (entry.isFile() && !entry.name.endsWith('.meta.json')) output.push(child);
  }
  return output;
}

async function addSource(
  sourcePath: string,
  dryRun: boolean,
  format: NonNullable<ReturnType<typeof sourceFormat>>,
): Promise<CommandResult<unknown>> {
  const metaPath = `${sourcePath}.meta.json`;
  const source = basename(sourcePath);
  let existing: unknown;
  try {
    existing = JSON.parse(await readFile(metaPath, 'utf8')) as unknown;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT')
      return fail(
        'asset-meta-unreadable',
        'an absent or readable JSON sidecar',
        'Repair the existing sidecar before adding the source again.',
        { source: sourcePath, metaPath },
      );
  }
  if (existing !== undefined) {
    if (!validateMeta(existing))
      return fail(
        'asset-meta-conflict',
        'the existing sidecar to satisfy the Meta schema',
        'Repair the reported sidecar fields without replacing authored identity.',
        { source: sourcePath, metaPath, diagnostics: validateMeta.errors ?? [] },
      );
    const value = existing as {
      importer?: unknown;
      source?: unknown;
      subAssets?: readonly { guid?: unknown; kind?: unknown; sourceIndex?: unknown }[];
    };
    const row = value.subAssets?.[0];
    if (
      value.importer !== format.importer ||
      value.source !== source ||
      value.subAssets?.length !== 1 ||
      typeof row?.guid !== 'string' ||
      !isValidAssetGuidString(row.guid) ||
      row.sourceIndex !== 0 ||
      row.kind !== format.kind
    )
      return fail(
        'asset-meta-conflict',
        `the existing sidecar to describe this ${format.importer} source and one ${format.kind} identity`,
        'Resolve the sidecar conflict explicitly; DevKit will not replace authored identity.',
        { source: sourcePath, metaPath },
      );
    return { ok: true, value: { source: sourcePath, metaPath, guid: row.guid, reused: true } };
  }
  const guid = AssetGuid.format(AssetGuid.random());
  const meta = {
    schemaVersion: '1.0.0',
    kind: 'external-asset-package',
    importer: format.importer,
    source,
    importSettings: format.importSettings,
    subAssets: [{ guid, sourceIndex: 0, kind: format.kind, sourceKey: format.sourceKey }],
  } as const;
  if (!dryRun) await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { flag: 'wx' });
  return { ok: true, value: { source: sourcePath, metaPath, guid, reused: false, dryRun } };
}

function existingPath(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function addModel(
  sourcePath: string,
  dryRun: boolean,
  format: 'glTF' | 'FBX',
): Promise<CommandResult<unknown>> {
  if (dryRun) {
    const exists = await existingPath(`${sourcePath}.meta.json`);
    return completeCommand({
      source: sourcePath,
      metaPath: `${sourcePath}.meta.json`,
      reused: exists,
      dryRun: true,
    });
  }
  const stdout: string[] = [];
  const stderr: string[] = [];
  const run = format === 'glTF' ? runCliGltf : runCliFbx;
  const exitCode = await run(['import', sourcePath], {
    stdoutWrite: (line) => stdout.push(line),
    stderrWrite: (line) => stderr.push(line),
  });
  if (exitCode !== 0) {
    try {
      return rejectCommand(JSON.parse(stderr.at(-1) ?? '') as CommandError);
    } catch {
      return fail(
        'asset-add-failed',
        `the ${format} producer to create or reuse a valid sidecar`,
        `Inspect the ${format} source and its external references.`,
        { source: sourcePath, diagnostic: stderr.join('\n') },
      );
    }
  }
  return { ok: true, value: { source: sourcePath, metaPath: `${sourcePath}.meta.json` } };
}

async function addFont(sourcePath: string, dryRun: boolean): Promise<CommandResult<unknown>> {
  const output = dirname(sourcePath);
  const stem = basename(sourcePath).replace(/\.[^.]+$/, '');
  const atlasPath = resolve(output, `${stem}.atlas.png`);
  const metaPath = resolve(output, `${stem}.meta.json`);
  if (dryRun) {
    const existing = await Promise.all([existingPath(atlasPath), existingPath(metaPath)]);
    return completeCommand({
      source: sourcePath,
      atlasPath,
      metaPath,
      reused: existing.every(Boolean),
      dryRun: true,
    });
  }
  try {
    await bakeFont(sourcePath, output);
  } catch (cause) {
    if (isRecord(cause) && typeof cause.code === 'string')
      return rejectCommand(cause as unknown as CommandError);
    return fail(
      'asset-font-bake-failed',
      'the font producer to create an atlas and sidecar',
      cause instanceof Error ? cause.message : 'Inspect the font source and retry.',
      { source: sourcePath },
    );
  }
  return { ok: true, value: { source: sourcePath, atlasPath, metaPath } };
}

export async function assetAddCommand(options: AssetAddOptions): Promise<CommandResult<unknown>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const target = resolve(facts.value.root, options.path);
  try {
    const assets: unknown[] = [];
    for (const source of await sourcesAt(target)) {
      const produced = produceAsset(source, options);
      if (produced === undefined) continue;
      const result = await produced;
      if (!result.ok) {
        const { code, expected, hint, detail } = result.error;
        return fail(code, expected, hint, detail ?? {});
      }
      assets.push(result.value);
    }
    if (assets.length === 0)
      return fail(
        'source-package-importer-missing',
        `a supported source: ${[...sourceFormats.flatMap((format) => format.extensions), ...meshExtensions, ...Object.keys(explicitProducers)].join(', ')}`,
        'Use a supported built-in importer or add an explicit producer before adding this source.',
        { target },
      );
    return { ok: true, value: { root: facts.value.root, assets, dryRun: options.dryRun === true } };
  } catch (cause) {
    return rejectCommand(commandError(cause, 'asset-add-failed'));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function packIndexFailure(
  root: string,
  code: 'asset-index-invalid' | 'asset-index-unreadable',
  detail: Record<string, unknown>,
): CommandResult<never> {
  return fail(
    code,
    'dist/pack-index.json to contain readable published asset rows',
    code === 'asset-index-unreadable'
      ? 'Rebuild the project to regenerate dist/pack-index.json, then retry.'
      : 'Repair the generated Pack index or rebuild the project before querying assets.',
    { root, ...detail },
  );
}

/**
 * Decode a generated Pack index document. Builds may store `dist/pack-index.json`
 * as UTF-8 JSON or as one zstd frame; every reader goes through this decoder.
 */
async function decodeCatalogDocument(bytes: Uint8Array) {
  const text = await decodeDocumentText(bytes);
  return text.ok ? decodeCatalogWire(JSON.parse(text.value)) : text;
}

export async function readProjectCatalog(root: string): Promise<CommandResult<readonly unknown[]>> {
  const indexPath = resolve(root, 'dist', 'pack-index.json');
  let raw: Uint8Array;
  try {
    raw = await readFile(indexPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return ok([]);
    return packIndexFailure(root, 'asset-index-unreadable', {
      indexPath,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
  }
  try {
    const decoded = await decodeCatalogDocument(raw);
    return decoded.ok
      ? decoded
      : packIndexFailure(root, 'asset-index-invalid', {
          indexPath,
          code: decoded.error.code,
          detail: decoded.error.detail,
        });
  } catch (cause) {
    return packIndexFailure(root, 'asset-index-invalid', {
      indexPath,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

async function packGateway(
  facts: Extract<Awaited<ReturnType<typeof readProjectFacts>>, { readonly ok: true }>['value'],
  inventory?: NonNullable<Parameters<typeof createFileSystemPackAuthoringGateway>[0]['inventory']>,
  inspectCatalogSubjects = false,
) {
  const catalog = await readProjectCatalog(facts.root);
  if (!catalog.ok) return catalog;
  return {
    ok: true as const,
    value: createFileSystemPackAuthoringGateway({
      gameRoot: facts.root,
      scanRoots: facts.assetRoots,
      inspectCatalogSubjects,
      catalog: () => catalog.value,
      ...(inventory === undefined ? {} : { inventory }),
    }),
  };
}

function describeDetail(detail: unknown): string[] {
  if (!isRecord(detail)) return [];
  const facts = Object.entries(detail)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([name, value]) => `${name}=${String(value)}`);
  const nested = describeDetail(detail.cause ?? detail.causeDetail);
  return [...facts, ...nested];
}

function messageOf(cause: unknown): string {
  if (isRecord(cause)) {
    const parts = [cause.code, cause.expected, cause.hint, cause.message].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    const facts = describeDetail(cause.detail ?? cause.cause);
    if (parts.length > 0 || facts.length > 0)
      return [...new Set(parts), ...(facts.length > 0 ? [`(${facts.join(', ')})`] : [])].join(': ');
  }
  return cause instanceof Error ? cause.message : String(cause);
}

interface AssetCheckFailure {
  pack: string;
  key: string;
  kind: string;
  message: string;
}

const assetsRequire = createRequire(import.meta.url);

async function checkMetadataCacheNamespace(projectRoot: string): Promise<string> {
  const hash = createHash('sha256').update('pack-metadata-cache:v1\0');
  const devkitId = await enginePackageRuntimeIdentity(
    dirname(assetsRequire.resolve('@forgeax/engine-devkit/package.json')),
  ).catch(() => 'unknown-devkit');
  hash.update(devkitId).update('\0').update(projectRoot).update('\0');
  for (const name of ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'bun.lock']) {
    try {
      hash
        .update(name)
        .update('\0')
        .update(await readFile(resolve(projectRoot, name)))
        .update('\0');
    } catch {
      // Optional lockfiles may be absent.
    }
  }
  return hash.digest('hex');
}

async function checkScriptableScenePack(
  declaration: ScriptablePackSourceDeclaration,
  pack: string,
  host: {
    readonly sourceSnapshot: ScriptablePackSourceSnapshot;
    readonly executors: ScriptablePackModuleExecutorPool;
    readonly packageBinding?: ScriptablePackPackageBinding;
    readonly productCache?: ScriptablePackBuildProductCache;
  },
): Promise<{
  readonly checked: number;
  readonly skipped: boolean;
  readonly failures: AssetCheckFailure[];
}> {
  if (declaration.definition.plugins === true) return { checked: 0, skipped: true, failures: [] };
  const definition = createLazyScriptablePackDefinition({
    sourcePath: declaration.sourcePath,
    definition: declaration.definition,
    sourceClosure: declaration.sourceClosure,
    sourceSnapshot: host.sourceSnapshot,
    executors: host.executors,
    ...(host.packageBinding === undefined ? {} : { packageBinding: host.packageBinding }),
  });
  const values =
    'parameters' in definition ? resolvePackParameterValues(definition, {}) : undefined;
  if (values !== undefined && !values.ok) {
    return {
      checked: 0,
      skipped: false,
      failures: [{ pack, key: '<parameters>', kind: 'pack', message: messageOf(values.error) }],
    };
  }
  let outputs: PackOutputMap | undefined;
  if (host.productCache !== undefined) {
    const cached = await host.productCache.read(
      {
        definition,
        sourcePath: declaration.sourcePath,
        sourceClosure: declaration.sourceClosure,
        publicationGeneration: 1,
      },
      async () => undefined,
    );
    if (cached !== undefined) {
      outputs = Object.fromEntries(
        cached.stagedOutputs.map((output) => [output.sourceKey, output.asset]),
      ) as PackOutputMap;
    }
  }
  if (outputs === undefined) {
    let blocked = false;
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      async readByGuid() {
        blocked = true;
        return err({ code: 'project-check-read-deferred' });
      },
      ...(values === undefined ? {} : { values: values.value }),
    });
    if (blocked) return { checked: 0, skipped: true, failures: [] };
    if (!built.ok) {
      return {
        checked: 0,
        skipped: false,
        failures: [{ pack, key: '<build>', kind: 'pack', message: messageOf(built.error) }],
      };
    }
    outputs = built.value;
  }
  const sceneProducer = createSceneAssetOutputProducer(
    projectScriptablePackSceneComponents(definition.sceneComponents),
  );
  const failures: AssetCheckFailure[] = [];
  let checked = 0;
  for (const [sourceKey, output] of Object.entries(outputs)) {
    if (output.kind !== 'scene' || !('entities' in output)) continue;
    const guid = AssetGuid.format(AssetGuid.derive(definition.packageId, sourceKey));
    const produced = await sceneProducer.produce({
      guid,
      sourceKey,
      asset: output as SceneAsset,
    });
    if (!produced.ok) {
      failures.push({ pack, key: sourceKey, kind: 'scene', message: messageOf(produced.error) });
    } else {
      checked++;
    }
  }
  return { checked, skipped: checked === 0 && failures.length === 0, failures };
}

async function runScriptableSceneChecks(
  projectRoot: string,
  inventory: ScanInventory,
  sortedPaths: readonly string[],
  options: {
    readonly sourceSnapshot?: ScriptablePackSourceSnapshot;
    readonly productCache?: ScriptablePackBuildProductCache;
  },
): Promise<Map<string, Awaited<ReturnType<typeof checkScriptableScenePack>>>> {
  const scriptableEntries: Array<{
    readonly declaration: ScriptablePackSourceDeclaration;
    readonly pack: string;
  }> = [];
  for (const path of sortedPaths) {
    const declaration = inventory.declarations.get(path);
    if (declaration?.format === 'pack.ts' && declaration.definition.plugins !== true) {
      scriptableEntries.push({ declaration, pack: relative(projectRoot, path) });
    }
  }
  const resultsByPath = new Map<string, Awaited<ReturnType<typeof checkScriptableScenePack>>>();
  if (scriptableEntries.length === 0) return resultsByPath;
  const engineOptions = await projectEngineSourceOptions(projectRoot);
  const batchSize = Math.min(4, scriptableEntries.length);
  const executors = createScriptablePackModuleExecutorPool({
    maxWorkers: batchSize,
    maxTasksPerWorker: 16,
  });
  try {
    const scriptableHost = {
      sourceSnapshot: options.sourceSnapshot ?? createScriptablePackSourceSnapshot(),
      executors,
      ...(engineOptions.packageBinding === undefined
        ? {}
        : { packageBinding: engineOptions.packageBinding }),
      ...(options.productCache === undefined ? {} : { productCache: options.productCache }),
    };
    for (let start = 0; start < scriptableEntries.length; start += batchSize) {
      const batch = scriptableEntries.slice(start, start + batchSize);
      const results = await Promise.all(
        batch.map(
          async (entry) =>
            [
              entry.declaration.sourcePath,
              await checkScriptableScenePack(entry.declaration, entry.pack, scriptableHost),
            ] as const,
        ),
      );
      for (const [sourcePath, report] of results) resultsByPath.set(sourcePath, report);
    }
  } finally {
    await executors.dispose();
  }
  return resultsByPath;
}

const DIRECT_PACK_CHECK_CACHE_SCHEMA_VERSION = 1 as const;

interface DirectPackCheckCacheDoc {
  readonly schemaVersion: typeof DIRECT_PACK_CHECK_CACHE_SCHEMA_VERSION;
  readonly passedKeys: readonly string[];
}

async function readDirectPackCheckCache(cacheFile: string): Promise<Set<string>> {
  try {
    const parsed = JSON.parse(
      await readFile(cacheFile, 'utf8'),
    ) as Partial<DirectPackCheckCacheDoc>;
    if (
      parsed?.schemaVersion === DIRECT_PACK_CHECK_CACHE_SCHEMA_VERSION &&
      Array.isArray(parsed.passedKeys)
    ) {
      return new Set(parsed.passedKeys.filter((k): k is string => typeof k === 'string'));
    }
  } catch {
    // Missing or unreadable cache; start fresh.
  }
  return new Set();
}

async function writeDirectPackCheckCache(
  cacheFile: string,
  keys: ReadonlySet<string>,
): Promise<void> {
  try {
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFileAtomic(
      cacheFile,
      JSON.stringify({
        schemaVersion: DIRECT_PACK_CHECK_CACHE_SCHEMA_VERSION,
        passedKeys: [...keys].slice(-4096),
      } satisfies DirectPackCheckCacheDoc),
    );
  } catch {
    // Best-effort cache write.
  }
}

function resolveDirectPackCooker(
  kind: string,
  cookers: Map<string, NativeCooker>,
  factories: ReadonlyMap<string, () => NativeCooker>,
): NativeCooker | undefined {
  const existing = cookers.get(kind);
  if (existing !== undefined) return existing;
  const created = factories.get(kind)?.();
  if (created !== undefined) cookers.set(kind, created);
  return created;
}

async function computeDirectPackCacheKey(
  cooker: NativeCooker,
  cookerIdentities: Map<string, string>,
  pack: string,
  sourceRevision: string,
  asset: { readonly sourceKey: string; readonly kind: string },
  cookInput: unknown,
): Promise<string | undefined> {
  let cookerId = cookerIdentities.get(cooker.key);
  if (cookerId === undefined) {
    cookerId = cooker.cacheIdentity ? await cooker.cacheIdentity() : '';
    cookerIdentities.set(cooker.key, cookerId);
  }
  if (cookerId.length === 0) return undefined;
  return createHash('sha256')
    .update(
      JSON.stringify([
        cooker.key,
        cookerId,
        pack,
        sourceRevision,
        asset.sourceKey,
        asset.kind,
        cookInput,
      ]),
    )
    .digest('hex');
}

async function checkDirectPackDeclaration(args: {
  readonly path: string;
  readonly pack: string;
  readonly sourceRevision: string;
  readonly value: Parameters<typeof projectDirectPackJson>[0];
  readonly cookers: Map<string, NativeCooker>;
  readonly factories: ReadonlyMap<string, () => NativeCooker>;
  readonly cookerIdentities: Map<string, string>;
  readonly directCache: Set<string> | undefined;
}): Promise<{
  readonly checked: number;
  readonly failures: AssetCheckFailure[];
  readonly cacheDirty: boolean;
}> {
  const { path, pack, sourceRevision, value, cookers, factories, cookerIdentities, directCache } =
    args;
  const failures: AssetCheckFailure[] = [];
  let checked = 0;
  let cacheDirty = false;
  for (const asset of projectDirectPackJson(value).assets) {
    try {
      const cooker = resolveDirectPackCooker(asset.kind, cookers, factories);
      if (cooker === undefined) continue;
      const cookInput = directPackCookInput(asset, path);
      const cacheKey =
        directCache === undefined
          ? undefined
          : await computeDirectPackCacheKey(
              cooker,
              cookerIdentities,
              pack,
              sourceRevision,
              asset,
              cookInput,
            );
      if (cacheKey !== undefined && directCache?.has(cacheKey)) {
        checked++;
        continue;
      }
      await cooker.cook(cookInput);
      if (cacheKey !== undefined && directCache !== undefined) {
        directCache.add(cacheKey);
        cacheDirty = true;
      }
      checked++;
    } catch (cause) {
      failures.push({
        pack,
        key: asset.sourceKey,
        kind: asset.kind,
        message: messageOf(cause),
      });
    }
  }
  return { checked, failures, cacheDirty };
}

/** Dry-cook direct declarations and validate ScriptablePack scene outputs offline. */
export async function checkProjectAssets(
  projectRoot: string,
  roots: readonly string[],
  inventory: ScanInventory,
  options: {
    readonly sourceSnapshot?: ScriptablePackSourceSnapshot;
    readonly productCache?: ScriptablePackBuildProductCache;
    readonly buildCacheRoot?: string;
  } = {},
) {
  const cookers = new Map<string, NativeCooker>(
    createDefaultCloudCookers(undefined, roots).map((cooker) => [cooker.key, cooker]),
  );
  const factories = new Map<string, () => NativeCooker>([
    ['material', () => createMaterialPackCooker(roots)],
    ['texture-generator', () => createTextureGeneratorPackCooker(roots)],
    ['particle-effect', () => createParticleCodeNativeCookerFromRoots(roots)],
  ]);
  const cookerIdentities = new Map<string, string>();
  const directCacheFile =
    options.buildCacheRoot === undefined
      ? undefined
      : resolve(options.buildCacheRoot, 'direct-pack-dry-cook-v1.json');
  const directCache =
    directCacheFile === undefined ? undefined : await readDirectPackCheckCache(directCacheFile);
  let directCacheDirty = false;
  const skipped: string[] = [];
  const failures: AssetCheckFailure[] = [];
  let checked = 0;
  const sortedPaths = [...inventory.declarations.keys()]
    .sort()
    .filter((path) => roots.some((root) => isFilesystemPathWithin(root, path)));
  const scriptableResults = await runScriptableSceneChecks(
    projectRoot,
    inventory,
    sortedPaths,
    options,
  );
  for (const path of sortedPaths) {
    const declaration = inventory.declarations.get(path);
    const pack = relative(projectRoot, path);
    if (declaration?.format === 'pack.ts') {
      if (declaration.definition.plugins === true) {
        skipped.push(pack);
        continue;
      }
      const report = scriptableResults.get(declaration.sourcePath);
      if (report !== undefined) {
        checked += report.checked;
        failures.push(...report.failures);
        if (report.skipped) skipped.push(pack);
      }
      continue;
    }
    if (declaration?.format !== 'pack.json' || declaration.value.format !== 'direct') continue;
    const directReport = await checkDirectPackDeclaration({
      path,
      pack,
      sourceRevision: declaration.sourceRevision,
      value: declaration.value,
      cookers,
      factories,
      cookerIdentities,
      directCache,
    });
    checked += directReport.checked;
    failures.push(...directReport.failures);
    if (directReport.cacheDirty) directCacheDirty = true;
  }
  if (directCacheDirty && directCacheFile !== undefined && directCache !== undefined) {
    await writeDirectPackCheckCache(directCacheFile, directCache);
  }
  return { checked, skipped, failures };
}

export async function checkProjectSources(facts: ProjectFacts) {
  try {
    const realProjectRoot = await realpath(facts.root);
    const buildCacheRoot = defaultBuildCacheRoot(facts.root, process.env.FORGEAX_BUILD_CACHE_DIR);
    const persistentMetadata = createPersistentScriptablePackMetadataCache({
      filePath: resolve(buildCacheRoot, 'pack-metadata-v1.json'),
      namespace: await checkMetadataCacheNamespace(realProjectRoot),
    });
    const sourceSnapshot = createScriptablePackSourceSnapshot({
      metadataCache: persistentMetadata,
    });
    const sourceRoots = projectSourceRoots(facts);
    const scanned = await scanProjectSources(facts, sourceRoots, { sourceSnapshot });
    persistentMetadata.flush();
    if (!scanned.ok) return rejectCommand(projectSourceFailure(scanned.error));
    const roots = facts.assetRoots.map((root) => resolve(facts.root, root));
    const hasScriptableScenePacks = [...scanned.value.declarations.values()].some(
      (declaration) =>
        declaration.format === 'pack.ts' &&
        declaration.definition.plugins !== true &&
        roots.some((root) => isFilesystemPathWithin(root, declaration.sourcePath)),
    );
    let productCache: ScriptablePackBuildProductCache | undefined;
    if (hasScriptableScenePacks) {
      const outputVersions = createStandardAssetOutputProducerRegistry(
        [...scanned.value.declarations.values()].flatMap((declaration) =>
          declaration.format === 'pack.ts'
            ? projectScriptablePackSceneComponents(declaration.definition.sceneComponents)
            : [],
        ),
      ).versions();
      const buildCacheSeedRoot = await readEngineBuildCache(facts.root);
      const existingSourceRoots = (
        await Promise.all(
          sourceRoots.map(async (root) =>
            (await stat(root).catch(() => undefined)) ? root : undefined,
          ),
        )
      ).filter((root): root is string => root !== undefined);
      productCache = await createScriptablePackProductCache({
        root: buildCacheRoot,
        ...(buildCacheSeedRoot === undefined ? {} : { seedRoot: buildCacheSeedRoot }),
        identityRoot: facts.root,
        outputVersions,
        cookers: [
          createMaterialPackCooker(existingSourceRoots),
          createTextureGeneratorPackCooker(existingSourceRoots),
          createParticleCodeNativeCookerFromRoots(existingSourceRoots),
          ...createDefaultCloudCookers(undefined, existingSourceRoots),
        ],
      });
    }
    const { checked, skipped, failures } = await checkProjectAssets(
      facts.root,
      roots,
      scanned.value,
      {
        sourceSnapshot,
        buildCacheRoot,
        ...(productCache === undefined ? {} : { productCache }),
      },
    );
    if (failures.length > 0)
      return fail(
        'project-assets-invalid',
        'every authored asset and scene Pack to pass offline validation',
        'Fix the listed assets (see detail.failures) and rerun project check; dev start would fail on the same rows.',
        { checked, failures },
      );
    const { checkProjectInlineWgsl } = await import('./inline-wgsl-check.js');
    const inlineWgsl = await checkProjectInlineWgsl(facts);
    if (inlineWgsl.failures.length > 0)
      return fail(
        'project-inline-wgsl-invalid',
        'every inline surfaceWgsl and GpuTextures.bakePbr WGSL snippet to pass offline Naga validation',
        inlineWgsl.failures
          .slice(0, 3)
          .map((f) => `${f.file}:${f.line} (${f.kind}): ${f.hint}`)
          .join(' | '),
        {
          checked: inlineWgsl.checked,
          skippedDynamic: inlineWgsl.skippedDynamic,
          failures: inlineWgsl.failures,
        },
      );
    const gateway = await packGateway(facts, async () => ok(scanned.value));
    if (!gateway.ok) return gateway;
    const verified = await gateway.value.execute({
      operation: 'asset.verify',
      requestId: randomUUID(),
    });
    return verified.ok
      ? ok({
          packSources: scanned.value.declarations.size,
          assets: { checked, skipped },
          inlineWgsl: {
            checked: inlineWgsl.checked,
            skippedDynamic: inlineWgsl.skippedDynamic,
          },
        })
      : ownerFailure(verified.error);
  } catch (cause) {
    return rejectCommand(projectSourceFailure(cause));
  }
}

async function packSourceList(options: ProjectCommandOptions) {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const { root, assetRoots } = facts.value;
  const roots = assetRoots.length === 0 ? [root] : assetRoots.map((path) => resolve(root, path));
  const failures: Parameters<NonNullable<ScanOptions['onSourceFailure']>>[] = [];
  const scanOptions = { scriptablePack: { metadataOnly: true } } as const;
  let scanned: ReturnType<typeof scanInventory> | undefined;
  const inventory = async (onSourceFailure?: ScanOptions['onSourceFailure']) => {
    scanned ??= scanInventory(roots, {
      ...scanOptions,
      onSourceFailure: (...failure) => failures.push(failure),
    });
    const result = await scanned;
    if (onSourceFailure) {
      for (const failure of failures) onSourceFailure(...failure);
    } else if (failures.length > 0) return scanInventory(roots, scanOptions);
    return result;
  };
  const gateway = await packGateway(facts.value, inventory);
  if (!gateway.ok) return gateway;
  const listing = await gateway.value.execute({ operation: 'asset.list', requestId: randomUUID() });
  if (!listing.ok) return listing;
  return {
    ok: true as const,
    value: { root, gateway: gateway.value, listing: listing.value },
  };
}

export async function assetListCommand(
  options: AssetListOptions = {},
): Promise<CommandResult<unknown>> {
  const limit = options.limit ?? ASSET_LIST_DEFAULT_LIMIT;
  const cursor = options.cursor === undefined ? 0 : Number(options.cursor);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > ASSET_LIST_MAX_LIMIT ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0
  )
    return fail(
      'cli-parse-error',
      '--limit 1..256 and --cursor a non-negative integer',
      'Use a bounded limit and pass the returned nextCursor for the next page.',
      { limit: options.limit ?? null, cursor: options.cursor ?? null },
    );
  const source = await packSourceList(options);
  if (!source.ok) return ownerFailure(source.error);
  const listing = source.value.listing;
  const sources = listing.sources ?? [];
  const assets = (listing.assets ?? []).filter(
    (asset) => options.type === undefined || asset.kind === options.type,
  );
  const total = Math.max(assets.length, sources.length);
  const page = {
    cursor,
    limit,
    total,
    ...(cursor + limit < total ? { nextCursor: String(cursor + limit) } : {}),
  };
  const items = assets.slice(cursor, cursor + limit);
  return ok(
    sources.length === 0 && listing.diagnostics === undefined
      ? { items, page }
      : {
          ...listing,
          assets: items,
          sources: sources.slice(cursor, cursor + limit),
          page: { ...page, sourceTotal: sources.length },
        },
  );
}

export async function assetVerifyCommand(
  options: ProjectCommandOptions = {},
): Promise<CommandResult<unknown>> {
  const source = await packSourceList(options);
  if (!source.ok) return ownerFailure(source.error);
  const { root, gateway, listing } = source.value;
  // A ready Catalog row alone does not prove its published bytes.
  if (listing.assets?.some((asset) => asset.status === 'ready') === true) {
    const verifiedDist = await verifyDist(resolve(root, 'dist'));
    if (!verifiedDist.ok) return verifiedDist;
  }
  const result = await gateway.execute({ operation: 'asset.verify', requestId: randomUUID() });
  return result.ok ? ok(result.value) : ownerFailure(result.error);
}

async function inspectCatalogAsset(options: AssetInspectOptions, catalog: string) {
  const project = resolve(options.root ?? process.cwd());
  const inspected = await inspectOfflineAsset({
    guid: options.subject,
    project,
    catalog: resolve(project, catalog),
  });
  if (inspected.ok) return { ok: true as const, value: inspected.value };
  const { code, expected, hint, detail } = inspected.error;
  return rejectCommand({ code, expected, hint, detail: isRecord(detail) ? detail : {} });
}

async function inspectAssetParameters(
  options: AssetInspectOptions,
): Promise<CommandResult<unknown>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const gateway = createFileSystemPackAuthoringGateway({ gameRoot: facts.value.root });
  try {
    const inspected = await gateway.execute({
      operation: 'asset.inspect',
      requestId: randomUUID(),
      subject: options.subject,
      parametersOnly: true,
    });
    return inspected.ok ? { ok: true, value: inspected.value } : ownerFailure(inspected.error);
  } finally {
    gateway.dispose?.();
  }
}

export async function assetInspectCommand(
  options: AssetInspectOptions,
): Promise<CommandResult<unknown>> {
  if (options.catalog !== undefined) return inspectCatalogAsset(options, options.catalog);
  if (options.parametersOnly) return inspectAssetParameters(options);
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const gateway = await packGateway(facts.value, undefined, true);
  if (!gateway.ok) return gateway;
  const inspected = await gateway.value.execute({
    operation: 'asset.inspect',
    requestId: randomUUID(),
    subject: options.subject,
    ...(options.sourceKey === undefined ? {} : { sourceKey: options.sourceKey }),
  });
  return inspected.ok
    ? ok(inspected.value.catalogSubject ?? inspected.value)
    : ownerFailure(inspected.error);
}

/** CLI convenience adapter for the Pack-owned asset.resolve operation. */
export async function assetResolveCommand(
  options: AssetResolveOptions = {},
): Promise<CommandResult<unknown>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const gateway = await packGateway(facts.value);
  if (!gateway.ok) return gateway;
  const result = await gateway.value.execute({
    operation: 'asset.resolve',
    requestId: options.requestId ?? randomUUID(),
    ...(options.subject === undefined ? {} : { subject: options.subject }),
    ...(options.packageId === undefined ? {} : { packageId: options.packageId }),
    ...(options.sourceKey === undefined ? {} : { sourceKey: options.sourceKey }),
    ...(options.require === undefined ? {} : { require: options.require }),
  });
  return result.ok ? { ok: true, value: result.value } : ownerFailure(result.error);
}

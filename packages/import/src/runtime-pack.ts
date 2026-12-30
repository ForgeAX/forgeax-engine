import { isStandaloneStaticMesh, withMeshAabb } from '@forgeax/engine-geometry';
import {
  copyPackData,
  copyPackOutputData,
  createPackageResponse,
  createRuntimePackPublication,
  decodePackBlob,
  encodePackData,
  type FixedPackPublication,
  findPublicationSibling,
  fixedPublicationDependencies,
  loadPackProgram,
  matchesFixedDependency,
  type PackBinary,
  type PackBlob,
  type PackProgram,
  type PackProgramHost,
  type PackProgramImport,
  type PackProgramSource,
  packProgramModuleIdentity,
  parsePackV2,
  projectPackageCatalog,
  type RuntimePackPublication,
  validateArtifactPath,
  validateFixedPackPublication,
} from '@forgeax/engine-pack/runtime';
import {
  AssetGuid,
  type DirectPackJson,
  definePackageId,
  executePackBuild,
  isScriptablePackAssetKind,
  isValidPackSourceKey,
  lowerPluginToolContract,
  PackageId,
  type PackInstanceJson,
  type PackOutputMap,
  type PluginAssetSource,
  type PluginModuleReference,
  parsePackSourceJson,
  projectDirectPackJson,
  projectScriptablePackMeta,
  projectScriptablePackSceneComponents,
  type ResolvedPackParameterInheritance,
  resolvePackParameterValues,
  type ScriptablePackRuntime,
  type ScriptablePackSceneComponentInput,
  type ScriptablePackSourceMeta,
  validatePackDefinition,
  validatePluginAssetSource,
} from '@forgeax/engine-pack/source';
import { isEngineMaterial } from '@forgeax/engine-shader/internal/material-identity';
import type { ToolCommandContract } from '@forgeax/engine-tool-runtime';
import {
  type Asset,
  AssetError,
  type AssetPublicationEnvelope,
  type AssetPublicationOutput,
  type CatalogDelta,
  type CatalogEntry,
  type CatalogRevisionPoint,
  encodeBase64,
  err,
  findReferenceCycle,
  ImportError,
  type ImportedArtifactBody,
  type MeshAsset,
  ok,
  type PackageFetcher,
  type PluginBuildTarget,
  type Result,
  type TaskContext,
  type TaskExecutor,
  type TaskHandle,
  type TaskModule,
  taskAbortError,
} from '@forgeax/engine-types';
import { projectImportedAssetPayload } from './import-product.js';
import { normaliseForPack } from './import-runner.js';
import { buildArtifactDescriptor, defined, isRecord, need } from './pack-value.js';
import { type RuntimePackCacheStore, RuntimePackPersistentCache } from './runtime-pack-cache.js';
import {
  runtimeGeneratorDefinition as generatorDefinition,
  parseRuntimePackContent,
  parseRuntimePackInstance,
  parseRuntimePackSnapshot,
} from './runtime-pack-content.js';
import {
  sha256BytesDigest as bytesDigest,
  createScriptablePackFingerprinter,
  scriptablePackFingerprint as fingerprint,
  scriptablePackFingerprintAsync as fingerprintAsync,
} from './scriptable-pack-fingerprint.js';
import {
  createAssetOutputProducerRegistry,
  meshAssetDataProducer,
  meshAssetOutputProducer,
  producePluginAsset,
} from './scriptable-pack-output-producers.js';

export type { RuntimePackCacheStore } from './runtime-pack-cache.js';

/** The immutable production inputs retained by a pinned dependency, never a runtime registry. */
export type RuntimePackRecipe = (
  | { readonly content: RuntimePackContent; readonly instance?: PackInstanceJson }
  | { readonly fixed: FixedPackPublication }
) & {
  readonly dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>;
  readonly outputs: readonly AssetPublicationOutput[];
  readonly assets: ReadonlyMap<string, Asset | (() => Promise<Asset>)>;
};
export interface RuntimePackPinnedAsset {
  readonly asset: Asset | (() => Promise<Asset>);
  readonly digest: string;
  readonly generation: number;
  readonly row: CatalogEntry;
  readonly recipe?: RuntimePackRecipe;
}
type RuntimePackSavedRecipe = (
  | {
      readonly content: string;
      readonly instance?: PackInstanceJson;
      readonly outputs: readonly AssetPublicationOutput[];
    }
  | { readonly fixed: FixedPackPublication; readonly outputs?: readonly AssetPublicationOutput[] }
) & { readonly dependencies: Readonly<Record<string, string>> };

function matchesPinnedPublication(
  row: CatalogEntry,
  pin: Pick<RuntimePackPinnedAsset, 'row' | 'generation' | 'digest'>,
  guid = row.guid,
  digest = pin.digest,
): boolean {
  const pub = row.publication;
  return (
    pub !== undefined &&
    pub.generation === pin.generation &&
    pub.digest === pin.row.publication?.digest &&
    pub.outputSetDigest === pin.row.publication?.outputSetDigest &&
    pub.outputs.find((output) => output.guid === guid)?.digest === digest
  );
}
function savedRecipeOutputs(recipe: RuntimePackSavedRecipe | undefined) {
  return (
    recipe?.outputs ??
    (recipe && 'fixed' in recipe ? recipe.fixed.rows[0]?.publication?.outputs : undefined) ??
    []
  );
}
function savedOutput(recipe: RuntimePackSavedRecipe | undefined, guid: string) {
  return savedRecipeOutputs(recipe).find((output) => output.guid === guid);
}
/** Only consumer references are flattened; historical computation recipes remain separate. */
function collectRuntimePackDependencies(
  dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
  roots: Iterable<string> = dependencies.keys(),
): ReadonlyMap<string, RuntimePackPinnedAsset> {
  const pins = new Map<string, RuntimePackPinnedAsset>();
  const visited = new Map<RuntimePackRecipe, Set<string>>();
  const collect = (
    guid: string,
    pin: RuntimePackPinnedAsset | undefined,
    siblingOutput?: AssetPublicationOutput,
  ) => {
    if (!pin?.recipe) throw new TypeError(`missing reference source ${guid}`);
    const prior = pins.get(guid);
    if (prior && !matchesPinnedPublication(prior.row, pin))
      throw new TypeError(`reference closure has conflicting versions ${guid}`);
    if (!prior) pins.set(guid, pin);
    const recipe = pin.recipe;
    const seen = visited.get(recipe) ?? new Set<string>();
    if (seen.has(guid)) return;
    seen.add(guid);
    visited.set(recipe, seen);
    const output = siblingOutput ?? recipe.outputs.find((o) => o.guid === guid);
    if (!output) throw new TypeError(`missing reference output ${guid}`);
    for (const ref of output.refs) {
      const sibling = recipe.outputs.find((o) => o.guid === ref);
      const asset = recipe.assets.get(ref);
      if (sibling && !asset) throw new TypeError(`missing sibling snapshot ${ref}`);
      collect(
        ref,
        sibling && asset
          ? {
              ...pin,
              asset,
              digest: sibling.digest,
              row: { ...pin.row, guid: ref, kind: sibling.kind, sourceKey: sibling.sourceKey },
            }
          : recipe.dependencies.get(ref),
        sibling,
      );
    }
  };
  for (const guid of roots) collect(guid, dependencies.get(guid));
  return pins;
}
function sourceSnapshot(
  recipeRoots: readonly string[],
  closure: RuntimePackSnapshot['closure'],
  packs: readonly { content: RuntimePackContent }[] = [],
  instances: readonly PackInstanceJson[] = [],
): RuntimePackSnapshot {
  return {
    schemaVersion: 'runtime-pack-source/3',
    packs: packs.map(({ content }) => content),
    instances,
    ...(recipeRoots.length ? { recipeRoots } : {}),
    ...(closure && Object.keys(closure.recipes).length ? { closure } : {}),
  };
}
function saveRuntimePackSnapshot(
  packs: readonly {
    readonly content: RuntimePackContent;
    readonly dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>;
  }[],
  instances: readonly PackInstanceJson[],
  roots: readonly RuntimePackRecipe[] = [],
): RuntimePackSnapshot {
  if (roots.length === 0 && packs.every((pack) => pack.dependencies.size === 0))
    return sourceSnapshot([], undefined, packs, instances);
  const ids = new Map<RuntimePackContent, string>();
  const contentId = (content: RuntimePackContent): string => {
    const id = ids.get(content) ?? fingerprint(content);
    ids.set(content, id);
    return id;
  };
  const originals = new Set(packs.map((pack) => contentId(pack.content)));
  const contents: Record<string, RuntimePackContent> = {};
  const recipes: Record<string, RuntimePackSavedRecipe> = {};
  const bindings: Record<string, Readonly<Record<string, string>>> = {};
  const recipeIds = new Map<RuntimePackRecipe, string | null>();
  const saveDependencies = (pins: ReadonlyMap<string, RuntimePackPinnedAsset>) => {
    const saved: Record<string, string> = {};
    for (const [guid, pin] of pins) {
      if (!pin.recipe)
        throw new TypeError(`dependency ${guid}@${pin.digest} has no durable producer source`);
      saved[guid] = visitRecipe(pin.recipe);
    }
    return saved;
  };
  const visitRecipe = (recipe: RuntimePackRecipe): string => {
    const prior = recipeIds.get(recipe);
    if (prior === null) throw new TypeError('cyclic dependency source');
    if (prior !== undefined) return prior;
    recipeIds.set(recipe, null);
    let saved: RuntimePackSavedRecipe;
    if ('fixed' in recipe) {
      saved = { fixed: recipe.fixed, dependencies: saveDependencies(recipe.dependencies) };
    } else {
      const content = contentId(recipe.content);
      if (!originals.has(content)) contents[content] = recipe.content;
      saved = {
        content,
        outputs: recipe.outputs,
        ...defined({ instance: recipe.instance }),
        dependencies: saveDependencies(recipe.dependencies),
      };
    }
    const id = fingerprint(saved);
    recipes[id] = saved;
    recipeIds.set(recipe, id);
    return id;
  };
  for (const pack of packs) bindings[contentId(pack.content)] = saveDependencies(pack.dependencies);
  return sourceSnapshot(roots.map(visitRecipe), { contents, recipes, bindings }, packs, instances);
}
function sourceSnapshotFingerprint(source: {
  readonly content: RuntimePackContent;
  readonly dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>;
}): string {
  return fingerprint(saveRuntimePackSnapshot([source], []));
}
function sameSourceData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) {
    if (
      !ArrayBuffer.isView(left) ||
      !ArrayBuffer.isView(right) ||
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) ||
      left.byteLength !== right.byteLength
    )
      return false;
    const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
    const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
    return a.every((byte, i) => byte === b[i]);
  }
  if (!isRecord(left) && !Array.isArray(left)) return false;
  if (typeof right !== 'object' || right === null || Array.isArray(left) !== Array.isArray(right))
    return false;
  const entries = Object.entries(left);
  return (
    entries.length === Object.keys(right).length &&
    entries.every(
      ([k, v]) =>
        Object.hasOwn(right, k) && sameSourceData(v, (right as Record<string, unknown>)[k]),
    )
  );
}
function mergeSourceNodes<T>(
  target: Record<string, T>,
  source: Readonly<Record<string, T>> | undefined,
): void {
  for (const [id, value] of Object.entries(source ?? {})) {
    if (Object.hasOwn(target, id) && !sameSourceData(target[id], value))
      throw new TypeError(`conflicting source node ${id}`);
    Object.defineProperty(target, id, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}
/** Package fixed dependencies into the same closure DAG used by authored recipes. */
export async function createFixedRuntimePackSnapshot(
  input: FixedPackPublication,
  sources: ReadonlyMap<string, RuntimePackSnapshot> = new Map(),
): Promise<RuntimePackSnapshot> {
  const fixed = copyPackData(input) as FixedPackPublication;
  const capturedSources = new Map(
    [...sources].map(([guid, source]) => [guid, parseRuntimePackSnapshot(source)]),
  );
  validateFixedPackPublication(fixed).unwrap();
  const contents: Record<string, RuntimePackContent> = {};
  const recipes: Record<string, RuntimePackSavedRecipe> = {};
  const dependencies: Record<string, string> = {};
  const publication = need(fixed.rows[0]?.publication, 'missing fixed publication');
  const refs = fixedPublicationDependencies(publication);
  if (capturedSources.size !== refs.size)
    throw new TypeError('fixed source closure differs from runtime refs');
  for (const guid of refs.keys()) {
    const source = need(capturedSources.get(guid), `missing fixed source ${guid}`);
    for (const content of source.packs)
      mergeSourceNodes(contents, { [await fingerprintAsync(content)]: content });
    mergeSourceNodes(contents, source.closure?.contents);
    mergeSourceNodes(recipes, source.closure?.recipes);
    const matching = (source.recipeRoots ?? []).filter((id) =>
      savedRecipeOutputs(source.closure?.recipes[id]).some((output) => output.guid === guid),
    );
    if (matching.length !== 1) throw new TypeError(`ambiguous fixed source ${guid}`);
    dependencies[guid] = matching[0] as string;
  }
  const recipe: RuntimePackSavedRecipe = { fixed, dependencies };
  const id = await fingerprintAsync(recipe);
  recipes[id] = recipe;
  return encodePackData(sourceSnapshot([id], { contents, recipes, bindings: {} }));
}

/** The verified artifact is the execution authority; JS originals need no duplicate copy. */
export interface RuntimePackProgram {
  readonly artifact: PackProgram;
  /** Optional author text archive. Runtime validation does not prove TS compilation equivalence. */
  readonly source?: PackProgramSource;
}
export interface RuntimeScriptablePackSource extends ScriptablePackSourceMeta {
  readonly program: string;
  readonly sceneComponents?: readonly ScriptablePackSceneComponentInput[];
}
/** Durable author content. No realm, GPU handles, Fiber, or disposable cache entries. */
export interface RuntimePackContent {
  readonly source: DirectPackJson | RuntimeScriptablePackSource;
  readonly programs?: Readonly<Record<string, RuntimePackProgram>>;
  readonly blobs?: Readonly<Record<string, PackBlob>>;
  /** Content versions of the complete declared asset closure. */
  readonly dependencies?: Readonly<Record<string, string>>;
}
export interface RuntimePackSnapshot {
  readonly schemaVersion: 'runtime-pack-source/2' | 'runtime-pack-source/3';
  readonly binary?: PackBinary;
  readonly packs: readonly RuntimePackContent[];
  readonly instances: readonly PackInstanceJson[];
  /** Fixed output selections use the same recipes as historical dependencies. */
  readonly recipeRoots?: readonly string[];
  /** Only reachable fixed dependency versions; generator recipes retain inputs, not full variants. */
  readonly closure?: {
    readonly contents: Readonly<Record<string, RuntimePackContent>>;
    readonly recipes: Readonly<Record<string, RuntimePackSavedRecipe>>;
    readonly bindings: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
}
export interface RuntimePackPublicationState {
  readonly packageId?: string;
  readonly status: 'admitted' | 'withdrawn';
  readonly content: RuntimePackContent | FixedPackPublication;
  readonly publication?: RuntimePackPublication;
  readonly rows: readonly CatalogEntry[];
}
/** Operation result is publication evidence; source bytes are exported explicitly. */
export interface RuntimePackPublicationReceipt {
  readonly packageId?: string;
  readonly status: RuntimePackPublicationState['status'];
  readonly publication?: AssetPublicationEnvelope;
  readonly rows: readonly CatalogEntry[];
}
function publicationReceipt(state: RuntimePackPublicationState): RuntimePackPublicationReceipt {
  return structuredClone({
    status: state.status,
    rows: state.rows,
    ...defined({ packageId: state.packageId, publication: state.publication?.publication }),
  });
}

class RuntimePackCommitInterrupted extends Error {}

export interface RuntimePackExecution {
  readonly instance: PackInstanceJson;
  readonly request: number;
  readonly status: 'pending' | 'current' | 'failed' | 'cancelled' | 'withdrawn';
  readonly lastKnownGood?: {
    readonly values: PackInstanceJson['values'];
    readonly generation: number;
  };
  readonly error?: RuntimePackError;
}
export interface RuntimePackError {
  readonly code:
    | 'runtime-pack-invalid'
    | 'runtime-pack-conflict'
    | 'runtime-pack-dependency-unavailable'
    | 'runtime-pack-execution-failed'
    | 'runtime-pack-cancelled';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly packageId: string; readonly cause: unknown };
}
export interface RuntimePackCacheEntry {
  readonly inputFingerprint: string;
  readonly digest: string;
  readonly content: RuntimePackContent;
}
export interface RuntimePackProducerOptions {
  /** Selects fixed plugin execution attachments; generator replay retains its normal semantics. */
  readonly target?: PluginBuildTarget;
  readonly scopeId: string;
  readonly baseUrl?: string;
  readonly imports?: Readonly<Record<string, PackProgramImport>>;
  readonly programHost?: PackProgramHost;
  /** Executes portable generators in the realm's existing Task Worker pool. */
  readonly tasks?: TaskExecutor;
  readonly assetSource?: {
    /** The source owner exports the requested immutable version, including original programs and bytes. */
    exportSource?(
      versions: ReadonlyMap<string, string>,
      signal?: AbortSignal,
    ): Promise<RuntimePackSnapshot>;
    /** Retain owner-verified versions directly; export remains the portable source boundary. */
    retain?(
      versions: ReadonlyMap<string, string>,
      signal?: AbortSignal,
    ): Promise<ReadonlyMap<string, RuntimePackPinnedAsset>>;
    /** Current consumer-visible version. Required only when generated outputs retain this GUID. */
    currentRow?(guid: string): CatalogEntry | undefined;
  };
  /** Verify every artifact's decoded integrity and actual domain payloads before visibility. */
  readonly validate: (
    publication: RuntimePackPublicationState,
    fetcher: PackageFetcher,
    dependencies: ReadonlyMap<
      string,
      { readonly asset: Asset | (() => Promise<Asset>); readonly row: CatalogEntry }
    >,
  ) => Promise<Result<ReadonlyMap<string, Asset | (() => Promise<Asset>)>, unknown>>;
  /** The consumer may need to refresh its private preparation after a Catalog change. */
  readonly isPreparationCurrent?: (publication: RuntimePackPublicationState) => boolean;
  /** The realm owner updates its existing program projection before Catalog notification. */
  readonly onCommit?: (publication: RuntimePackPublicationState) => void;
  readonly cache?: Map<string, RuntimePackCacheEntry> | RuntimePackCacheStore;
}
function failure(
  code: RuntimePackError['code'],
  packageId: string,
  cause: unknown,
): RuntimePackError {
  return {
    code,
    expected: 'one validated Pack and its fixed program/dependency closure',
    hint: 'inspect the failed candidate and repair its producer inputs before retrying',
    detail: {
      packageId,
      cause:
        cause instanceof Error ? { ...cause, name: cause.name, message: cause.message } : cause,
    },
  };
}
const cancelErr = (id: string, cause: unknown) => err(failure('runtime-pack-cancelled', id, cause));
const conflictErr = (id: string, cause: unknown) =>
  err(failure('runtime-pack-conflict', id, cause));
const invalidErr = (id: string, cause: unknown) => err(failure('runtime-pack-invalid', id, cause));
const restoreErr = (signal: AbortSignal | undefined, cause: unknown) =>
  err(
    failure(
      signal?.aborted ? 'runtime-pack-cancelled' : 'runtime-pack-dependency-unavailable',
      '',
      cause,
    ),
  );
function assertHostImports(
  imports: Readonly<Record<string, string>> | undefined,
  hostImports: RuntimePackProducerOptions['imports'],
): void {
  for (const [specifier, identity] of Object.entries(imports ?? {}))
    if (hostImports?.[specifier]?.identity !== identity)
      throw new TypeError(`host dependency mismatch ${specifier}`);
}
function matchesCurrentEvidence(
  evidence: NonNullable<AssetPublicationEnvelope['externalEvidence']>[number],
  currentRow: CatalogEntry | undefined,
): boolean {
  const publication = currentRow?.publication;
  const output = publication?.outputs.find((entry) => entry.guid === evidence.guid);
  return (
    (evidence.generation === undefined || publication?.generation === evidence.generation) &&
    (evidence.digest === undefined || output?.digest === evidence.digest)
  );
}
function runtimeArtifactDescriptor(
  path: string,
  bytes: Uint8Array,
  mediaType: string,
  digest: string,
  assetCodec?: ImportedArtifactBody['assetCodec'],
) {
  return buildArtifactDescriptor(path, bytes, mediaType, digest, {
    contentEncoding: 'identity',
    assetCodec,
  }) as unknown as Record<string, unknown>;
}
const json = <T>(value: T): T =>
  JSON.parse(
    JSON.stringify(value, (_key, child) =>
      child instanceof Uint8Array ? encodeBase64(child) : child,
    ),
  ) as T;
const sameExternalEvidence = (row: CatalogEntry, pinned: CatalogEntry) =>
  row.publication?.externalEvidence === pinned.publication?.externalEvidence ||
  JSON.stringify(row.publication?.externalEvidence) ===
    JSON.stringify(pinned.publication?.externalEvidence);
function assertOutputSet(
  actual: readonly AssetPublicationOutput[],
  expected: readonly AssetPublicationOutput[],
): void {
  const norm = (o: readonly AssetPublicationOutput[]) =>
    [...o].sort((a, b) => a.guid.localeCompare(b.guid));
  if (fingerprint(norm(actual)) !== fingerprint(norm(expected)))
    throw new TypeError('restored dependency output set differs');
}
type RuntimeBody = {
  readonly bytes: Uint8Array | (() => Promise<Uint8Array>);
  readonly mediaType: string;
};
type RuntimePackAcceptedPublication = {
  readonly state: RuntimePackPublicationState;
  readonly bodies: ReadonlyMap<string, RuntimeBody>;
};
type RuntimePackCandidate = RuntimePackAcceptedPublication & {
  readonly decoded: ReadonlyMap<string, Asset | (() => Promise<Asset>)>;
};
type RuntimePackAdmittedSource = {
  readonly content: RuntimePackContent;
  readonly digest: string;
  readonly dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>;
};
type CommittedOutput = {
  readonly owner: string;
  readonly row: CatalogEntry;
  pin?: RuntimePackPinnedAsset;
};
type RuntimePackFixedRecipe = Extract<RuntimePackRecipe, { fixed: FixedPackPublication }>;
type RuntimePackRestoreSource = {
  content: RuntimePackContent;
  dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>;
  admitted?: RuntimePackAdmittedSource;
};
type RuntimePackRestoreBuild = {
  source: RuntimePackRestoreSource;
  instance?: PackInstanceJson | undefined;
  outputs?: readonly AssetPublicationOutput[] | undefined;
  candidate?: RuntimePackCandidate | undefined;
};
const bodyBytes = (body: RuntimeBody) =>
  typeof body.bytes === 'function' ? body.bytes() : body.bytes;
async function bodyResponse(body: RuntimeBody | undefined, signal?: AbortSignal | null) {
  if (signal?.aborted) throw signal.reason;
  return body === undefined
    ? createPackageResponse(new Uint8Array(), { status: 404 })
    : createPackageResponse(await bodyBytes(body), { mediaType: body.mediaType });
}
const bodyFetcher =
  (bodies: ReadonlyMap<string, RuntimeBody>): PackageFetcher =>
  (input, init) =>
    bodyResponse(bodies.get(input), init?.signal);
const isGenerator = (source: RuntimePackContent['source']): source is RuntimeScriptablePackSource =>
  'kind' in source && source.kind === 'scriptable-pack-source';
function externalReferenceRoots(assets: readonly Pick<AssetPublicationOutput, 'guid' | 'refs'>[]) {
  const own = new Set(assets.map((a) => a.guid));
  const external = new Set<string>();
  for (const { refs } of assets) for (const guid of refs) if (!own.has(guid)) external.add(guid);
  return external;
}
const publicationKey = (content: RuntimePackPublicationState['content']) =>
  'source' in content ? content.source.packageId : fingerprint(content);
function pluginProgram(
  programs: RuntimePackContent['programs'],
  module: PluginModuleReference,
): string | undefined {
  const entry = module.specifier.replace(/^\.\//, '');
  const matches = Object.entries(programs ?? {}).filter(
    ([, value]) =>
      (value.source?.entry ?? value.artifact.entry) === entry &&
      value.artifact.export === (module.export ?? 'default'),
  );
  if (matches.length > 1) throw new TypeError(`ambiguous plugin module ${module.specifier}`);
  return matches[0]?.[0];
}

/** Derived native tool contracts; the inline source remains the only durable declaration. */
export function projectRuntimePackTools(
  content: RuntimePackContent,
): ReadonlyMap<string, ToolCommandContract> {
  const tools = new Map<string, ToolCommandContract>();
  if (!('assets' in content.source)) return tools;
  const packageId = definePackageId(content.source.packageId);
  for (const [sourceKey, asset] of Object.entries(content.source.assets)) {
    if (asset.kind !== 'plugin') continue;
    const source = validatePluginAssetSource({ ...asset.payload, kind: 'plugin' }).unwrap();
    const contract = source.toolContract ?? { schemaVersion: '1.0.0', commands: [] };
    if ('specifier' in contract)
      throw new TypeError('runtime tool contracts must be prepared as inline declaration data');
    const lowered = lowerPluginToolContract(contract, (reference) =>
      need(
        pluginProgram(content.programs, reference),
        `missing tool executor program ${reference.specifier}`,
      ),
    ).unwrap();
    tools.set(AssetGuid.format(AssetGuid.derive(packageId, sourceKey)), lowered);
  }
  return tools;
}

/** Assemble an already produced output using the caller's byte ownership and hash policy. */
export async function stageRuntimePackOutput(
  asset: Pick<DirectPackJson['assets'][string], 'kind' | 'payload' | 'refs'> & {
    readonly guid: string;
    readonly artifacts?: Readonly<Record<string, ImportedArtifactBody>>;
  },
  blobs: Record<string, PackBlob>,
  adoptMeshBody = false,
  hash: (bytes: Uint8Array<ArrayBuffer>) => string | Promise<string> = bytesDigest,
): Promise<DirectPackJson['assets'][string]> {
  const artifacts: Record<string, Record<string, unknown>> = {};
  for (const [key, artifact] of Object.entries(asset.artifacts ?? {})) {
    const path = `${asset.guid}/${key}`;
    const body = artifact.bytes;
    // The built-in Mesh encoder creates a private body from the isolated output.
    const bytes =
      adoptMeshBody &&
      artifact.assetCodec?.name === 'mesh-binary' &&
      body.buffer instanceof ArrayBuffer
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : new Uint8Array(body);
    const digest = hash(bytes);
    blobs[path] = bytes;
    artifacts[key] = runtimeArtifactDescriptor(
      path,
      bytes,
      artifact.mediaType,
      typeof digest === 'string' ? digest : await digest,
      artifact.assetCodec,
    );
  }
  return { kind: asset.kind, payload: asset.payload, ...defined({ refs: asset.refs }), artifacts };
}

export function assembleRuntimePackContent(
  packageId: string,
  assets: DirectPackJson['assets'],
  blobs: Record<string, PackBlob>,
  options: Pick<RuntimePackContent, 'programs' | 'dependencies'> = {},
): RuntimePackContent {
  const source = { schemaVersion: '3.0.0' as const, packageId, assets };
  parsePackSourceJson(source).unwrap();
  return { source, blobs, ...options };
}

function populateBlobBodies(
  bodies: Map<string, RuntimeBody>,
  packageUrl: string,
  blobs: Readonly<Record<string, PackBlob>> | undefined,
  validatePaths = false,
): void {
  for (const [path, values] of Object.entries(blobs ?? {})) {
    const resolvedPath = validatePaths
      ? validateArtifactPath(path, {
          packageRoot: packageUrl,
          guid: '',
          artifactKey: path,
        }).unwrap()
      : path;
    bodies.set(new URL(resolvedPath, packageUrl).href, {
      bytes: values instanceof Uint8Array ? values : decodePackBlob(values),
      mediaType: 'application/octet-stream',
    });
  }
}

async function encodeRuntimePackJson(
  pack: RuntimePackPublication['pack'],
  contentBlobs: RuntimePackContent['blobs'],
  packageUrl: string,
  bodies: Map<string, RuntimeBody>,
): Promise<Uint8Array> {
  const assets = [];
  for (const asset of pack.assets) {
    if (
      asset.kind !== 'mesh' ||
      !((asset.payload as Record<string, unknown>).vertices instanceof Float32Array)
    ) {
      assets.push(asset);
      continue;
    }
    if (asset.artifacts.body !== undefined)
      throw new TypeError('native Mesh cannot also declare a body artifact');
    const { distanceField, ...geometry } = asset.payload as Record<string, unknown>;
    const produced = (
      await meshAssetOutputProducer.produce({
        guid: asset.guid,
        sourceKey: asset.guid,
        asset: geometry as unknown as Asset,
      })
    ).unwrap();
    const artifacts: Record<string, unknown> = { ...asset.artifacts };
    for (const [key, body] of Object.entries(produced.artifacts)) {
      const root = `${asset.guid}/${key}`;
      let path = root;
      for (let suffix = 1; Object.hasOwn(contentBlobs ?? {}, path); suffix++)
        path = `${root}-${suffix}`;
      bodies.set(new URL(path, packageUrl).href, { bytes: body.bytes, mediaType: body.mediaType });
      artifacts[key] = runtimeArtifactDescriptor(
        path,
        body.bytes,
        body.mediaType,
        await bytesDigest(body.bytes),
        body.assetCodec,
      );
    }
    assets.push({
      ...asset,
      payload: { kind: asset.kind, ...defined({ distanceField }) },
      artifacts,
    });
  }
  return new TextEncoder().encode(JSON.stringify(normaliseForPack({ ...pack, assets })));
}

function usesRuntimeMeshBody(asset: unknown): asset is MeshAsset {
  return (
    isRecord(asset) &&
    asset.kind === 'mesh' &&
    isStandaloneStaticMesh(asset as unknown as MeshAsset)
  );
}

async function contentFromOutputs(
  packageId: string,
  submitted: PackOutputMap,
  programs?: RuntimePackContent['programs'],
  sceneComponents?: readonly ScriptablePackSceneComponentInput[],
  cookStaticMeshes = false,
): Promise<RuntimePackContent> {
  // Take the entire output graph before the first producer can yield.
  const owned = cookStaticMeshes
    ? copyPackOutputData(submitted, usesRuntimeMeshBody)
    : (copyPackData(submitted) as PackOutputMap);
  const producers = runtimeOutputProducers(programs, sceneComponents, cookStaticMeshes);
  const assets: Record<string, DirectPackJson['assets'][string]> = {};
  const blobs: Record<string, PackBlob> = {};
  for (const [sourceKey, asset] of Object.entries(owned)) {
    if (!isValidPackSourceKey(sourceKey)) throw new TypeError('invalid runtime sourceKey');
    if (
      typeof asset !== 'object' ||
      asset === null ||
      !isScriptablePackAssetKind(asset.kind) ||
      'execution' in asset
    )
      throw new TypeError('runtime outputs must be prepared assets, not build-only source');
    if (asset.kind === 'material' && Array.isArray(asset.passes) && !isEngineMaterial(asset))
      throw new TypeError('authored material programs require build-time Cook');
    const guid = AssetGuid.format(AssetGuid.derive(definePackageId(packageId), sourceKey));
    const producer = need(producers.get(asset.kind), `no runtime asset producer for ${asset.kind}`);
    const product = (await producer.produce({ guid, sourceKey, asset })).unwrap();
    assets[sourceKey] = await stageRuntimePackOutput(
      {
        guid,
        kind: asset.kind,
        payload:
          asset.kind === 'plugin' && 'module' in asset
            ? (asset as unknown as Record<string, unknown>)
            : projectImportedAssetPayload({ ...product, kind: asset.kind, guid }),
        ...(asset.kind === 'plugin' ? {} : { refs: product.refs.map((ref) => ref.guid) }),
        artifacts: product.artifacts,
      },
      blobs,
      cookStaticMeshes && asset.kind === 'mesh',
    );
  }
  return assembleRuntimePackContent(packageId, assets, blobs, programs ? { programs } : {});
}

const RUNTIME_PACK_BUILD_TASK = 'runtime-pack.build';

interface RuntimePackBuildSource {
  readonly packageId: string;
  readonly source: RuntimeScriptablePackSource;
  readonly values: NonNullable<Parameters<typeof executePackBuild>[1]['values']>;
  readonly programs: NonNullable<RuntimePackContent['programs']>;
}

interface RuntimePackBuildInput extends RuntimePackBuildSource {
  readonly imports?: RuntimePackProducerOptions['imports'];
  readonly moduleUrl?: string;
  readonly dependencies: ReadonlyMap<string, Asset>;
}

function runtimeBuildPlacement(
  runtime: ScriptablePackRuntime | undefined,
  tasks: TaskExecutor | undefined,
) {
  const authored = runtime?.outputs !== undefined;
  const required = runtime?.execution === 'task-worker';
  const available = tasks !== undefined && (!('mode' in tasks) || tasks.mode !== 'inline');
  return {
    workerBuild: required || (authored && available),
    cookStaticMeshes: required || authored,
  };
}

function runtimeGeneratorValues(
  metadata: ReturnType<typeof generatorDefinition>,
  values: PackInstanceJson['values'],
): RuntimePackBuildSource['values'] {
  if ('parameters' in metadata) return resolvePackParameterValues(metadata, values).unwrap();
  if (metadata.runtime?.outputs !== undefined && Object.keys(values).length === 0) return {};
  throw new TypeError(
    'instances require parameter capability or declared runtime outputs without values',
  );
}

async function buildRuntimeContent(
  input: RuntimePackBuildSource,
  build: unknown,
  readPinned: (guid: string) => Promise<Asset | undefined>,
  task?: TaskContext,
): Promise<RuntimePackContent> {
  let dependencyFault: AssetError | undefined;
  const definition = generatorDefinition(input.source, build);
  const built = await executePackBuild(
    definition,
    {
      packageId: definePackageId(input.packageId),
      ...('parameters' in definition ? { values: input.values } : {}),
      ...(task === undefined ? {} : { task }),
      async readByGuid<TAsset = Asset>(guid: import('@forgeax/engine-types').AssetGuid) {
        const asset = await readPinned(AssetGuid.format(guid));
        if (asset !== undefined) return ok(structuredClone(asset) as TAsset);
        dependencyFault = new AssetError({
          code: 'asset-not-found',
          expected: 'an explicitly declared, pinned dependency',
          hint: 'add every parameter branch dependency to runtime.dependencies before admission',
        });
        return err(dependencyFault);
      },
    },
    'runtime',
  );
  if (task?.aborted) throw taskAbortError();
  if (!built || typeof built.ok !== 'boolean')
    throw new TypeError('Pack build must return a Result');
  if (!built.ok) throw built.error;
  if (dependencyFault !== undefined) throw dependencyFault;
  return contentFromOutputs(
    input.packageId,
    built.value,
    input.programs,
    input.source.sceneComponents,
    task !== undefined || input.source.runtime?.outputs !== undefined,
  );
}

/** Collect buffers only from the privately captured, validated Pack output graph. */
function outputTransfers(value: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const seen = new Set<object>();
  const visit = (part: unknown): void => {
    if (typeof part !== 'object' || part === null || seen.has(part)) return;
    seen.add(part);
    if (ArrayBuffer.isView(part)) {
      if (part.buffer instanceof ArrayBuffer) buffers.add(part.buffer);
      return;
    }
    for (const child of Object.values(part)) visit(child);
  };
  visit(value);
  return [...buffers];
}

/** App supplies browser delivery only in the Worker that imports the program. */
export function createRuntimePackTaskKinds(
  importModule: (url: string) => Promise<Readonly<Record<string, unknown>>> = (url) =>
    import(/* @vite-ignore */ url),
) {
  const task: TaskModule<RuntimePackBuildInput, RuntimePackContent> = {
    async run(input, context) {
      const program = need(
        input.programs[input.source.program]?.artifact,
        'missing generator program',
      );
      // A native URL is issued by the host for the verified closure. Import that
      // URL here so evaluating the generator never runs its top level in Engine.
      const build =
        input.moduleUrl === undefined
          ? (await loadPackProgram(program, input.imports)).unwrap()
          : (await importModule(input.moduleUrl))[program.export];
      if (context.aborted) throw taskAbortError();
      const content = await buildRuntimeContent(
        input,
        build,
        async (guid) => input.dependencies.get(guid),
        context,
      );
      if (context.aborted) throw taskAbortError();
      return { value: content, transfer: outputTransfers(content) };
    },
  };
  return {
    [RUNTIME_PACK_BUILD_TASK]: {
      load: () => task,
      workerOnly: true,
      maxInFlight: 1,
    },
  };
}

export const runtimePackTaskKinds = createRuntimePackTaskKinds();

export function prepareRuntimePackAnchor(
  input: RuntimePackContent,
  resolved: ResolvedPackParameterInheritance,
): Result<RuntimePackContent, RuntimePackError> {
  let id = '';
  try {
    const content = parseRuntimePackContent(input);
    const source = content.source;
    id = PackageId.format(resolved.packageId);
    if (!isGenerator(source) || source.packageId !== PackageId.format(resolved.rootPackageId))
      throw new TypeError('resolved inheritance must belong to this ScriptablePack root');
    const definition = generatorDefinition(source, () => ok({}));
    if (!('parameters' in definition)) throw new TypeError('anchor requires parameter capability');
    const resolvedContract = validatePackDefinition({
      ...definition,
      parameters: resolved.parameters,
    }).unwrap();
    if (
      fingerprint(projectScriptablePackMeta(definition, source.source).parameters) !==
      fingerprint(projectScriptablePackMeta(resolvedContract, source.source).parameters)
    )
      throw new TypeError('resolved parameter contract differs from the root');
    if (
      fingerprint(Object.keys(resolved.values).sort()) !==
      fingerprint(definition.parameters.map((parameter) => parameter.name).sort())
    )
      throw new TypeError('resolved values must contain exactly every parameter');
    const anchor = validatePackDefinition({
      ...definition,
      packageId: resolved.packageId,
      parameters: definition.parameters.map((parameter) => ({
        ...parameter,
        default: resolved.values[parameter.name],
      })),
    }).unwrap();
    // Source admission already owns the program closure and blobs. Only projected
    // metadata can borrow values from the inheritance result.
    const metadata = copyPackData(
      projectScriptablePackMeta(anchor, source.source),
    ) as ScriptablePackSourceMeta;
    return ok({ ...content, source: { ...source, ...metadata } });
  } catch (cause) {
    return invalidErr(id, cause);
  }
}

function runtimeOutputProducers(
  programs: RuntimePackContent['programs'],
  sceneComponents?: readonly ScriptablePackSceneComponentInput[],
  cookStaticMeshes = false,
) {
  const outputs = createAssetOutputProducerRegistry(
    projectScriptablePackSceneComponents(sceneComponents),
  );
  outputs.register(
    cookStaticMeshes
      ? {
          kind: 'mesh',
          version: `${meshAssetOutputProducer.version}+${meshAssetDataProducer.version}`,
          produce: (input) =>
            (usesRuntimeMeshBody(input.asset)
              ? meshAssetOutputProducer
              : meshAssetDataProducer
            ).produce(input),
        }
      : meshAssetDataProducer,
  );
  outputs.register({
    kind: 'plugin',
    version: 'plugin-definition/1',
    produce(input) {
      if (!('module' in input.asset))
        return err(
          ImportError.internal(
            'PluginAssetSource with its original module reference',
            { reason: 'missing module source' },
            'provide the source definition before lowering',
          ),
        );
      const program = pluginProgram(programs, input.asset.module);
      return program
        ? producePluginAsset(input, () => ({ program }))
        : err(
            ImportError.internal(
              'the referenced plugin module in this Pack program closure',
              { reason: 'missing program artifact' },
              'prepare the selected JS/TS module before admitting the Pack',
            ),
          );
    },
  });
  return outputs;
}

/** Direct agent-created data uses the ordinary output producers and native Pack source form. */
export async function prepareRuntimePackContent(
  packageId: string,
  assets: PackOutputMap,
  options: {
    readonly programs?: RuntimePackContent['programs'];
    readonly sceneComponents?: readonly ScriptablePackSceneComponentInput[];
    readonly dependencies?: RuntimePackContent['dependencies'];
  } = {},
): Promise<Result<RuntimePackContent, RuntimePackError>> {
  try {
    const content = {
      ...(await contentFromOutputs(packageId, assets, options.programs, options.sceneComponents)),
      ...defined({ dependencies: options.dependencies }),
    };
    projectRuntimePackTools(content);
    return ok(content);
  } catch (cause) {
    return invalidErr(packageId, cause);
  }
}

/** Producer state only. Both runtime readers consume its ordinary Catalog and bytes. */
export class RuntimePackProducer {
  private readonly packs = new Map<string, RuntimePackAdmittedSource>();
  private readonly published = new Map<string, RuntimePackAcceptedPublication>();
  private readonly executions = new Map<string, RuntimePackExecution>();
  private readonly listeners = new Set<(delta: CatalogDelta) => void>();
  private readonly packageUrls = new Map<string, RuntimePackAcceptedPublication>();
  private readonly programs = new Map<string, RuntimePackProgram>();
  private readonly loadedPrograms = new Map<string, ReturnType<typeof loadPackProgram>>();
  private readonly workerBuilds = new Map<string, TaskHandle<RuntimePackContent>>();
  private readonly committedOutputs = new Map<string, CommittedOutput>();
  private readonly admissions = new Map<string, AbortController>();
  private readonly memoryCache?: Map<string, RuntimePackCacheEntry>;
  private readonly persistentCache?: RuntimePackPersistentCache;
  private closed = false;
  private mutationRevision = 0;
  private request = 0;
  private readonly catalogRoot = PackageId.format(PackageId.random());
  private catalogRevision = 0;
  readonly catalog;
  readonly fetch: PackageFetcher = (input, init) => {
    if (!init?.signal?.aborted) {
      for (const { bodies } of this.packageUrls.values()) {
        const body = bodies.get(input);
        if (body !== undefined) return bodyResponse(body);
      }
    }
    return bodyResponse(undefined, init?.signal);
  };
  constructor(private readonly options: RuntimePackProducerOptions) {
    if (!options.scopeId)
      throw new TypeError('Runtime Pack producer requires the active scope identity');
    if (options.cache instanceof Map) this.memoryCache = options.cache;
    else if (options.cache) this.persistentCache = new RuntimePackPersistentCache(options.cache);
    this.catalog = {
      expectedScope: { scopeId: this.options.scopeId, generation: 0 },
      openPackage: (packageUrl: string): PackageFetcher | undefined => {
        const bodies = this.packageUrls.get(packageUrl)?.bodies;
        return bodies && bodyFetcher(bodies);
      },
      retainArtifact: (packageUrl: string, path: string): PackageFetcher | undefined => {
        const url = new URL(path, packageUrl).href;
        const body = this.packageUrls.get(packageUrl)?.bodies.get(url);
        return (
          body && ((input, init) => bodyResponse(input === url ? body : undefined, init?.signal))
        );
      },
      enumerate: async (): Promise<
        Result<readonly CatalogEntry[], AssetError> & {
          readonly revisions: readonly CatalogRevisionPoint[];
        }
      > =>
        Object.assign(ok(this.rows()), {
          revisions: [{ rootId: this.catalogRoot, revision: this.catalogRevision }],
        }),
      subscribe: (listener: (delta: CatalogDelta) => void) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
  }
  rows(): readonly CatalogEntry[] {
    // Keep each Pack's shared publication table shared in the detached snapshot.
    return structuredClone([...this.published.values()].flatMap(({ state }) => state.rows));
  }
  /** Read only the matching committed row, detached from producer-owned state. */
  catalogRow(guid: string): CatalogEntry | undefined {
    const row = this.committedOutputs.get(guid.toLowerCase())?.row;
    return row === undefined ? undefined : structuredClone(row);
  }
  inspect(): {
    /** Public module identities supported by this Host; transport URLs remain Host-owned. */
    readonly imports: Readonly<Record<string, string>>;
    readonly packs: readonly RuntimePackContent[];
    readonly executions: readonly RuntimePackExecution[];
  } {
    return json({
      imports: Object.fromEntries(
        Object.entries(this.options.imports ?? {}).map(([specifier, binding]) => [
          specifier,
          binding.identity,
        ]),
      ),
      packs: [...this.packs.values()].map((value) => value.content),
      executions: [...this.executions.values()],
    });
  }
  programEntries(): ReadonlyMap<string, RuntimePackProgram> {
    return new Map([...this.programs].map(([key, value]) => [key, json(value)]));
  }
  snapshot(): RuntimePackSnapshot {
    return encodePackData(
      saveRuntimePackSnapshot(
        [...this.packs.values()],
        [...this.executions.values()].flatMap((value) =>
          value.status !== 'withdrawn' && value.lastKnownGood
            ? [{ ...value.instance, values: value.lastKnownGood.values }]
            : [],
        ),
        [
          ...new Set(
            [...this.committedOutputs.values()].flatMap(({ pin }) =>
              pin?.recipe && ('fixed' in pin.recipe || pin.recipe.instance !== undefined)
                ? [pin.recipe]
                : [],
            ),
          ),
        ],
      ),
    );
  }
  private packageUrlFor(path: string) {
    return new URL(path, this.options.baseUrl ?? 'https://runtime-pack.invalid/').href;
  }
  private programConflict(programs: RuntimePackContent['programs'], id: string, prefix: string) {
    for (const [name, program] of Object.entries(programs ?? {})) {
      const installed = this.programs.get(name);
      if (installed && fingerprint(installed) !== fingerprint(program))
        return conflictErr(id, `${prefix}${name}`);
    }
    return undefined;
  }
  private failExecution(
    id: string,
    request: number,
    status: 'cancelled' | 'failed',
    code: 'runtime-pack-cancelled' | 'runtime-pack-execution-failed',
    cause: unknown,
  ) {
    const error = failure(code, id, cause);
    const current = this.executions.get(id);
    if (current?.request === request && current.status !== 'withdrawn')
      this.executions.set(id, { ...current, status, error });
    return err(error);
  }
  private currentPublication(id: string) {
    return publicationReceipt(
      need(this.published.get(id)?.state, `admitted Pack has no publication ${id}`),
    );
  }
  private currentRow(guid: string) {
    return (
      this.committedOutputs.get(guid.toLowerCase())?.row ??
      this.options.assetSource?.currentRow?.(guid)
    );
  }
  async exportSource(versions: ReadonlyMap<string, string>): Promise<RuntimePackSnapshot> {
    const recipes = new Set<RuntimePackRecipe>();
    for (const [guid, digest] of versions) {
      const pin = this.committedOutputs.get(guid.toLowerCase())?.pin;
      if (pin?.digest !== digest || !pin.recipe)
        throw new TypeError(`source version unavailable ${guid}@${digest}`);
      recipes.add(pin.recipe);
    }
    return encodePackData(saveRuntimePackSnapshot([], [], [...recipes]));
  }
  private reusableDependency(
    pin: RuntimePackPinnedAsset,
    visited: Set<RuntimePackRecipe>,
  ): boolean {
    const recipe = pin.recipe;
    const current = this.currentRow(pin.row.guid);
    if (
      !current ||
      !matchesPinnedPublication(current, pin, pin.row.guid) ||
      !recipe ||
      !('fixed' in recipe) ||
      recipe.outputs.some((output) => output.kind === 'plugin')
    )
      return false;
    if (visited.has(recipe)) return true;
    visited.add(recipe);
    // Complete sibling publications and historical inputs remain part of the
    // retained source. A changed or unavailable version is a cache miss.
    for (const output of recipe.outputs) {
      const row = this.currentRow(output.guid);
      if (
        !row ||
        !matchesPinnedPublication(row, pin, output.guid, output.digest) ||
        !sameExternalEvidence(row, pin.row)
      )
        return false;
    }
    for (const edge of pin.row.publication?.externalEvidence ?? [])
      if (edge.usage !== 'content' && !matchesCurrentEvidence(edge, this.currentRow(edge.guid)))
        return false;
    return [...recipe.dependencies.values()].every((dep) => this.reusableDependency(dep, visited));
  }
  private async readDependencies(
    versions: Readonly<Record<string, string>>,
    recovery?: (guid: string, digest: string) => Promise<RuntimePackPinnedAsset>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, RuntimePackPinnedAsset>> {
    const dependencies = new Map<string, RuntimePackPinnedAsset>();
    const missing = new Map<string, string>();
    for (const [guid, digest] of Object.entries(versions)) {
      signal?.throwIfAborted();
      if (recovery) {
        const pin = await recovery(guid, digest);
        if (pin.digest !== digest) throw new TypeError(`dependency version mismatch ${guid}`);
        dependencies.set(guid, pin);
        continue;
      }
      let pin = this.committedOutputs.get(guid.toLowerCase())?.pin;
      if (pin?.digest !== digest) {
        pin = undefined;
        for (const owner of this.packs.values()) {
          const retained = owner.dependencies.get(guid);
          if (retained?.digest === digest && this.reusableDependency(retained, new Set())) {
            pin = retained;
            break;
          }
        }
      }
      if (pin) dependencies.set(guid, pin);
      else missing.set(guid, digest);
    }
    if (!missing.size) return dependencies;
    const source = this.options.assetSource;
    if (source?.retain) {
      const retained = await source.retain(new Map(missing), signal);
      signal?.throwIfAborted();
      for (const [guid, digest] of missing) {
        const pin = retained.get(guid);
        if (!pin || pin.digest !== digest || !pin.recipe)
          throw new TypeError(`retained dependency version differs ${guid}`);
        dependencies.set(guid, pin);
      }
      return dependencies;
    }
    if (!source?.exportSource)
      throw new TypeError('dependencies require their producer exportSource for durable admission');
    const saved = parseRuntimePackSnapshot(await source.exportSource(new Map(missing), signal));
    signal?.throwIfAborted();
    // One complete graph is verified once before any recipe is reconstructed.
    const resolver = await this.restoreDependencyResolver(saved, signal);
    const selections = new Map<string, string>();
    for (const root of saved.recipeRoots ?? []) {
      for (const output of savedRecipeOutputs(saved.closure?.recipes[root])) {
        const digest = missing.get(output.guid);
        if (digest === undefined) continue;
        if (selections.has(output.guid) || output.digest !== digest)
          throw new TypeError(`exported dependency version differs ${output.guid}`);
        selections.set(output.guid, root);
      }
    }
    for (const guid of missing.keys())
      if (!selections.has(guid)) throw new TypeError(`exported dependency missing ${guid}`);
    const restored = new Map<string, ReadonlyMap<string, RuntimePackPinnedAsset>>();
    for (const root of saved.recipeRoots ?? []) restored.set(root, await resolver.root(root));
    for (const [guid, digest] of missing) {
      const pin = restored.get(selections.get(guid) ?? '')?.get(guid);
      if (!pin) throw new TypeError(`exported dependency missing ${guid}`);
      if (pin.digest !== digest) throw new TypeError(`exported dependency version differs ${guid}`);
      dependencies.set(guid, pin);
    }
    return dependencies;
  }
  /** Reconstruct in a private fixed closure, without asserting visibility in the live Catalog. */
  private async rebuildRecipe(
    content: RuntimePackContent,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
    instance?: PackInstanceJson,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const { onCommit: _commit, cache: _cache, assetSource: _source, ...options } = this.options;
    let current = new Map<string, CatalogEntry>();
    const privateProducer = new RuntimePackProducer({
      ...options,
      assetSource: { currentRow: (guid) => current.get(guid) },
      validate: (state, fetcher, pins) => {
        current = new Map([...pins].map(([guid, pin]) => [guid, pin.row]));
        return options.validate(state, fetcher, pins);
      },
    });
    try {
      (await privateProducer.admitContent(content, { dependencies }, undefined, signal)).unwrap();
      signal?.throwIfAborted();
      if (instance) (await privateProducer.generate(instance, signal)).unwrap();
      signal?.throwIfAborted();
      const accepted = need(
        privateProducer.published.get(instance?.packageId ?? content.source.packageId),
        'private rebuild did not produce a candidate',
      );
      const outputs = new Map<string, RuntimePackPinnedAsset>();
      for (const { pin } of privateProducer.committedOutputs.values())
        if (pin !== undefined) outputs.set(pin.row.guid, pin);
      const decoded = outputs.values().next().value?.recipe?.assets ?? new Map();
      return { candidate: { ...accepted, decoded }, outputs };
    } finally {
      privateProducer.dispose();
    }
  }

  private async candidate(
    content: RuntimePackContent,
    revision: string,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset> = new Map(),
    hash = createScriptablePackFingerprinter(),
  ) {
    const packageId = content.source.packageId;
    const bodies = new Map<string, RuntimeBody>();
    if (isGenerator(content.source))
      return {
        state: { packageId, status: 'admitted' as const, content, rows: [] as CatalogEntry[] },
        bodies,
        decoded: new Map<string, Asset | (() => Promise<Asset>)>(),
      };
    const parsed = parsePackSourceJson(content.source).unwrap();
    if (parsed.format !== 'direct') throw new TypeError('expected a direct source');
    projectRuntimePackTools(content);
    const assets = projectDirectPackJson(parsed).assets.map((asset) => {
      let { payload, refs } = asset;
      if (asset.kind === 'plugin' && 'module' in asset.payload) {
        const source = { kind: asset.kind, ...asset.payload } as unknown as PluginAssetSource;
        const program = need(
          pluginProgram(content.programs, source.module),
          'plugin source module missing from program closure',
        );
        const lowered = producePluginAsset(
          { guid: asset.guid, sourceKey: asset.sourceKey, asset: source },
          () => ({ program }),
        ).unwrap();
        payload = lowered.payload;
        refs = lowered.refs.map((ref) => ref.guid);
      } else if (asset.kind === 'mesh' && asset.payload.vertices instanceof Float32Array) {
        // Fingerprint the portable domain result, including derived bounds. Source author data stays unchanged.
        payload = withMeshAabb({
          ...asset.payload,
        } as unknown as MeshAsset) as unknown as typeof payload;
      }
      const artifacts = Object.fromEntries(
        Object.entries(asset.artifacts ?? {}).map(([k, v]) => [
          k,
          { contentEncoding: 'identity', ...(v as object) },
        ]),
      );
      return { ...asset, payload, refs, artifacts };
    });
    const packageUrl = this.packageUrlFor(
      `${encodeURIComponent(packageId)}/${revision.slice(revision.indexOf(':') + 1)}/pack.json`,
    );
    const sourcePath = `runtime/${packageId}`;
    populateBlobBodies(bodies, packageUrl, content.blobs);
    const pins = collectRuntimePackDependencies(dependencies, externalReferenceRoots(assets));
    const externalEvidence = [
      ...new Set([...Object.keys(content.dependencies ?? {}), ...pins.keys()]),
    ]
      .sort()
      .map((guid) => {
        const pin = pins.get(guid) ?? dependencies.get(guid);
        if (!pin) throw new TypeError(`missing dependency evidence ${guid}`);
        const hasDep = content.dependencies?.[guid] !== undefined;
        return {
          guid,
          digest: pin.digest,
          usage: pins.has(guid)
            ? hasDep
              ? ('both' as const)
              : ('reference' as const)
            : ('content' as const),
        };
      });
    const outputFacts = await Promise.all(
      assets.map(async ({ guid, sourceKey, kind, payload: raw, refs, artifacts }) => {
        // Interleaved vertices are a verified projection of canonical attributes. Hash their
        // source once; validation rejects any inconsistent projection before publication.
        const payload =
          kind === 'mesh' && raw.vertices instanceof Float32Array
            ? (({ vertices: _, ...domain }) => domain)(raw)
            : raw;
        return {
          guid,
          sourceKey,
          kind,
          digest: await hash({ kind, payload, refs, artifacts }),
          refs,
        };
      }),
    );
    const publication = createRuntimePackPublication({
      digest: await hash(outputFacts),
      outputs: outputFacts,
      pack: { assets: assets.map(({ sourceKey: _key, ...asset }) => asset) },
      scopeId: this.options.scopeId,
      sourcePath,
      sourceRevision: revision,
      packageUrl,
      externalEvidence,
    });
    const { schemaVersion, kind, assets: packAssets } = publication.pack;
    parsePackV2({ schemaVersion, kind, assets: packAssets }).unwrap();
    for (const asset of packAssets)
      for (const descriptor of Object.values(asset.artifacts)) {
        const { path, byteLength, integrity } = descriptor as {
          path: string;
          byteLength: number;
          integrity: { digest: string };
        };
        const body = bodies.get(new URL(path, packageUrl).href);
        const bytes = body && (await bodyBytes(body));
        if (
          !bytes ||
          bytes.byteLength !== byteLength ||
          (await bytesDigest(bytes)) !== integrity?.digest
        )
          throw new TypeError(`artifact integrity mismatch ${path}`);
      }
    let encoded: Promise<Uint8Array> | undefined;
    bodies.set(packageUrl, {
      bytes: () =>
        (encoded ??= encodeRuntimePackJson(
          publication.pack,
          content.blobs,
          packageUrl,
          bodies,
        ).catch((error) => {
          encoded = undefined;
          throw error;
        })),
      mediaType: 'application/json',
    });
    const rows = projectPackageCatalog(
      assets.map((asset) => ({ ...asset, packageId, sourcePath })),
      packageUrl,
    ).map((row) => ({ ...row, publication: publication.publication }));
    return this.validateCandidate(
      { packageId, status: 'admitted', content, publication, rows },
      bodies,
      pins,
      (input) => (bodies.has(input) ? bodyResponse(bodies.get(input)) : this.fetch(input)),
    );
  }

  private async validateCandidate(
    state: RuntimePackPublicationState,
    bodies: ReadonlyMap<string, RuntimeBody>,
    pins: ReadonlyMap<string, RuntimePackPinnedAsset>,
    fetcher = bodyFetcher(bodies),
  ) {
    const validated = await this.options.validate(
      state,
      fetcher,
      new Map([...pins].map(([guid, { row, asset }]) => [guid, { row, asset }])),
    );
    if (!validated.ok) throw validated.error;
    return { state, bodies, decoded: validated.value };
  }
  private refreshPreparation(
    candidate: RuntimePackCandidate,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
  ): RuntimePackCandidate | Promise<RuntimePackCandidate> {
    const { state, bodies } = candidate;
    const publication = state.publication?.publication;
    if (!publication || this.options.isPreparationCurrent?.(state) !== false) return candidate;
    // Authored sources declare root pins. Publication evidence also contains their
    // transitive references, which must be resolved through the retained recipes.
    const roots =
      'source' in state.content
        ? externalReferenceRoots(publication.outputs)
        : fixedPublicationDependencies(publication).keys();
    const pins = collectRuntimePackDependencies(dependencies, roots);
    return this.validateCandidate(state, bodies, pins);
  }

  private async fixedCandidate(
    fixed: FixedPackPublication,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
  ): Promise<RuntimePackCandidate> {
    validateFixedPackPublication(fixed).unwrap();
    const execution =
      this.options.target === undefined ? undefined : fixed.executions?.[this.options.target];
    for (const program of Object.values(execution?.programs ?? {}))
      assertHostImports(program.imports, this.options.imports);
    const original = need(fixed.rows[0]?.publication, 'fixed publication missing');
    const roots = fixedPublicationDependencies(original);
    const pins = collectRuntimePackDependencies(dependencies, roots.keys());
    for (const [guid, evidence] of roots) {
      const pin = pins.get(guid);
      if (!pin || !matchesFixedDependency(evidence, pin))
        throw new TypeError(`fixed dependency version differs ${guid}`);
    }
    const packageUrl = this.packageUrlFor(
      `fixed/${(await fingerprintAsync(fixed)).slice(7)}/pack.json`,
    );
    const publication = {
      ...original,
      ...(original.current ? { current: { ...original.current, packageUrl } } : {}),
    };
    const pack = { ...fixed.pack, scopeId: this.options.scopeId };
    const rows = fixed.rows.map((row) => ({ ...row, packageUrl, publication }));
    const bodies = new Map<string, RuntimeBody>([
      [
        packageUrl,
        { bytes: new TextEncoder().encode(JSON.stringify(pack)), mediaType: 'application/json' },
      ],
    ]);
    populateBlobBodies(bodies, packageUrl, fixed.blobs, true);
    return this.validateCandidate(
      {
        ...defined({ packageId: fixed.rows[0]?.packageId }),
        status: 'admitted',
        content: fixed,
        rows,
        publication: { pack, publication },
      },
      bodies,
      pins,
    );
  }
  private async rebuildFixed(
    fixed: FixedPackPublication,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const candidate = await this.fixedCandidate(fixed, dependencies);
    signal?.throwIfAborted();
    const recipe: RuntimePackRecipe = {
      fixed,
      dependencies,
      outputs: candidate.state.publication?.publication.outputs ?? [],
      assets: candidate.decoded,
    };
    const outputs = new Map<string, RuntimePackPinnedAsset>();
    for (const row of candidate.state.rows) {
      const asset = recipe.assets.get(row.guid);
      const output = findPublicationSibling(recipe.outputs, row.guid, outputs.size);
      if (!asset || !output) throw new TypeError(`fixed output not decoded ${row.guid}`);
      outputs.set(row.guid, {
        row,
        asset,
        digest: output.digest,
        generation: fixed.pack.generation,
        recipe,
      });
    }
    return { candidate, outputs };
  }
  private indexCommittedOutputs(
    key: string,
    { state, decoded }: RuntimePackCandidate,
    recipe?: RuntimePackRecipe,
  ) {
    const next = new Map<string, CommittedOutput>();
    for (const row of state.rows) {
      const guid = row.guid.toLowerCase();
      const prior = this.committedOutputs.get(guid);
      if (prior !== undefined && prior.owner !== key)
        throw new TypeError(`GUID collision ${row.guid}`);
      next.set(guid, { owner: key, row });
    }
    if (decoded.size === 0) return next;
    const publication = state.publication;
    const digests = new Map(
      publication?.publication.outputs.map(({ guid, digest }) => [guid, digest]),
    );
    for (const [guid, asset] of decoded) {
      const entry = next.get(guid.toLowerCase());
      const digest = digests.get(guid);
      if (!publication || entry?.row.guid !== guid || digest === undefined)
        throw new TypeError(`missing output evidence ${guid}`);
      entry.pin = {
        asset: recipe?.assets.get(guid) ?? asset,
        digest,
        generation: publication.pack.generation,
        row: entry.row,
        ...defined({ recipe }),
      };
    }
    return next;
  }

  private commit(
    candidate: RuntimePackCandidate,
    install?: () => void,
    recipe?: RuntimePackRecipe,
  ): void {
    const { state, bodies } = candidate;
    if (this.closed && state.status !== 'withdrawn')
      throw new TypeError('runtime Pack producer is disposed');
    const key = publicationKey(state.content);
    const before = this.published.get(key)?.state;
    const validateCommitDependencyEvidence = () => {
      if (recipe && 'fixed' in recipe)
        for (const [guid, pin] of collectRuntimePackDependencies(recipe.dependencies)) {
          const current = this.currentRow(guid);
          if (!current || !matchesPinnedPublication(current, pin))
            throw new TypeError(`fixed reference is not consumer-current ${guid}`);
        }
      for (const evidence of state.publication?.publication.externalEvidence ?? []) {
        if (evidence.usage === 'content') continue;
        const row = this.currentRow(evidence.guid);
        const actual = row?.publication?.outputs.find((output) => output.guid === evidence.guid);
        if (!actual || !matchesCurrentEvidence(evidence, row))
          throw new TypeError(`referenced dependency is not consumer-current ${evidence.guid}`);
      }
    };
    validateCommitDependencyEvidence();
    // Prepare all potentially failing clones and evidence before the first public mutation.
    const next = this.indexCommittedOutputs(key, candidate, recipe);
    const mutationRevision = this.mutationRevision;
    this.options.onCommit?.(state);
    // A synchronous realm callback may withdraw or dispose this prepared candidate.
    if (this.mutationRevision !== mutationRevision) {
      if (state.status === 'withdrawn') return;
      throw new RuntimePackCommitInterrupted('publication withdrawn or disposed during commit');
    }
    this.mutationRevision++;
    const oldUrl = before?.rows[0]?.packageUrl;
    if (oldUrl !== undefined) this.packageUrls.delete(oldUrl);
    if (state.status === 'withdrawn') this.published.delete(key);
    else {
      const accepted = { state, bodies };
      this.published.set(key, accepted);
      const url = state.rows[0]?.packageUrl;
      if (url !== undefined) this.packageUrls.set(url, accepted);
    }
    for (const row of before?.rows ?? []) this.committedOutputs.delete(row.guid.toLowerCase());
    for (const [guid, entry] of next) this.committedOutputs.set(guid, entry);
    install?.();
    const baselineRevision = this.catalogRevision++;
    if (this.listeners.size === 0) return;
    const oldGuids = new Set(before?.rows.map((row) => row.guid));
    const newGuids = new Set(state.rows.map((row) => row.guid));
    const delta: CatalogDelta = {
      scopeId: this.options.scopeId,
      generation: 0,
      revisions: {
        baseline: [{ rootId: this.catalogRoot, revision: baselineRevision }],
        current: [{ rootId: this.catalogRoot, revision: this.catalogRevision }],
      },
      added: state.rows.filter((row) => !oldGuids.has(row.guid)),
      changed: state.rows.filter((row) => oldGuids.has(row.guid)),
      removed: [...oldGuids].filter((guid) => !newGuids.has(guid)),
    };
    for (const listener of this.listeners) {
      try {
        // Each listener owns its copy. Shared publication evidence is cloned once per delta.
        listener(structuredClone(delta));
      } catch {
        /* An observer cannot roll back a producer commit. */
      }
    }
  }
  async admit(
    input: RuntimePackContent,
    signal?: AbortSignal,
  ): Promise<Result<RuntimePackPublicationReceipt, RuntimePackError>> {
    return this.admitContent(input, undefined, undefined, signal);
  }
  /** Atomically replace direct data after checking the caller's accepted publication. */
  async replace(
    input: RuntimePackContent,
    expected: Pick<AssetPublicationEnvelope, 'generation' | 'digest'>,
    signal?: AbortSignal,
  ): Promise<Result<RuntimePackPublicationReceipt, RuntimePackError>> {
    return this.admitContent(input, undefined, undefined, signal, expected);
  }
  private async admitContent(
    input: RuntimePackContent,
    recovery?: Pick<RuntimePackRestoreSource, 'dependencies' | 'admitted'>,
    prepared?: RuntimePackCandidate,
    signal?: AbortSignal,
    replacement?: Pick<AssetPublicationEnvelope, 'generation' | 'digest'>,
  ) {
    let id = '';
    try {
      const content = parseRuntimePackContent(input);
      id = content.source.packageId;
      if (this.closed || signal?.aborted)
        return cancelErr(id, 'producer disposed or request cancelled');
      const lifetime = this.admissions.get(id) ?? new AbortController();
      this.admissions.set(id, lifetime);
      const hash = createScriptablePackFingerprinter();
      const digest = await hash(content);
      if (this.closed || lifetime.signal.aborted || signal?.aborted)
        return cancelErr(id, 'admission cancelled while hashing');
      const previous = this.packs.get(id);
      const previousPublication = this.published.get(id)?.state.publication?.publication;
      if (
        replacement &&
        (!previous ||
          isGenerator(content.source) ||
          isGenerator(previous.content.source) ||
          previousPublication?.generation !== replacement.generation ||
          previousPublication.digest !== replacement.digest)
      )
        return conflictErr(
          id,
          'replacement requires the exact current direct-data publication generation and digest',
        );
      if (previous && !recovery && !replacement)
        return previous.digest === digest
          ? ok(this.currentPublication(id))
          : conflictErr(id, 'same identity has different content');
      if (this.executions.has(id)) return conflictErr(id, 'identity belongs to an instance');
      const validateAdmissionPrograms = () => {
        for (const program of Object.values(content.programs ?? {}))
          assertHostImports(program.artifact.imports, this.options.imports);
        const conflict = this.programConflict(content.programs, id, 'program ');
        if (conflict !== undefined) return conflict;
        if (
          isGenerator(content.source) &&
          JSON.stringify([...(content.source.runtime?.dependencies ?? [])].sort()) !==
            JSON.stringify(Object.keys(content.dependencies ?? {}).sort())
        )
          throw new TypeError('complete runtime dependency versions are required');
        return undefined;
      };
      const programFailure = validateAdmissionPrograms();
      if (programFailure !== undefined) return programFailure;

      const dependencies =
        recovery?.dependencies ??
        (await this.readDependencies(content.dependencies ?? {}, undefined, signal));
      const checkAdmission = (committing: boolean) => {
        if (this.closed || lifetime.signal.aborted || signal?.aborted)
          return cancelErr(
            id,
            committing
              ? 'admission withdrawn, disposed or cancelled'
              : 'admission cancelled during dependency recovery',
          );
        if (committing && this.executions.has(id))
          return conflictErr(id, 'concurrent instance claimed identity');
        const admitted = this.packs.get(id);
        if (replacement && admitted !== previous)
          return conflictErr(
            id,
            `publication changed during replacement ${committing ? 'validation' : 'preparation'}`,
          );
        if (!admitted || replacement) return undefined;
        if (
          admitted.digest === digest &&
          (!recovery ||
            sourceSnapshotFingerprint(admitted) ===
              sourceSnapshotFingerprint({ content, dependencies }))
        ) {
          if (recovery) recovery.admitted = admitted;
          return ok(this.currentPublication(id));
        }
        return conflictErr(
          id,
          committing
            ? 'concurrent admission differs'
            : 'saved source bindings conflict with admitted content',
        );
      };
      const earlyAdmission = checkAdmission(false);
      if (earlyAdmission !== undefined) return earlyAdmission;
      const candidate = prepared
        ? await this.refreshPreparation(prepared, dependencies)
        : await this.candidate(content, digest, dependencies, hash);
      const validateCandidateReferences = () => {
        const internal = new Set(candidate.state.rows.map((row) => row.guid));
        for (const asset of candidate.state.publication?.pack.assets ?? []) {
          for (const ref of asset.refs)
            if (!internal.has(ref) && !dependencies.has(ref))
              throw new TypeError(`undeclared reference ${ref}`);
          if (asset.kind === 'plugin') {
            const program = (asset.payload as { program: string }).program;
            if (!content.programs?.[program])
              throw new TypeError(`missing plugin program ${program}`);
          }
        }
      };
      validateCandidateReferences();

      const lateAdmission = checkAdmission(true);
      if (lateAdmission !== undefined) return lateAdmission;
      const concurrentProgram = this.programConflict(content.programs, id, 'concurrent program ');
      if (concurrentProgram !== undefined) return concurrentProgram;

      const reply = publicationReceipt(candidate.state);
      const admitted = { content, digest, dependencies };
      this.commit(
        candidate,
        () => {
          this.packs.set(id, admitted);
          if (recovery) recovery.admitted = admitted;
          for (const [name, program] of Object.entries(content.programs ?? {}))
            this.programs.set(name, program);
        },
        this.recipe(content, dependencies, candidate),
      );
      return ok(reply);
    } catch (cause) {
      return signal?.aborted || cause instanceof RuntimePackCommitInterrupted
        ? cancelErr(id, cause)
        : invalidErr(id, cause);
    }
  }
  async generate(
    input: PackInstanceJson,
    signal?: AbortSignal,
  ): Promise<Result<RuntimePackPublicationReceipt, RuntimePackError>> {
    return this.generateInstance(input, signal);
  }
  private async generateInstance(
    input: PackInstanceJson,
    signal?: AbortSignal,
    prepared?: { candidate: RuntimePackCandidate; owner: RuntimePackAdmittedSource },
  ): Promise<Result<RuntimePackPublicationReceipt, RuntimePackError>> {
    let id = '';
    const request = ++this.request;
    let instance: PackInstanceJson;
    let old: RuntimePackExecution | undefined;
    let requestCancelled: (() => boolean) | undefined;
    try {
      instance = parseRuntimePackInstance(input);
      id = instance.packageId;
      old = this.executions.get(id);
      if (this.packs.has(id)) return conflictErr(id, 'identity belongs to an admitted Pack');
      const owner = this.packs.get(instance.parent);
      if (!owner || !isGenerator(owner.content.source))
        throw new TypeError('parent must be an admitted ScriptablePack anchor');
      const beginInstanceGeneration = () => {
        if (prepared && prepared.owner !== owner)
          return conflictErr(id, 'instance parent changed during restore');
        if (old && old.instance.parent !== instance.parent)
          return conflictErr(id, 'instance parent cannot change');
        this.workerBuilds.get(id)?.cancel();
        this.executions.set(id, {
          instance,
          request,
          status: 'pending',
          ...defined({ lastKnownGood: old?.lastKnownGood }),
        });
        return undefined;
      };
      const beginInstanceGenerationFailure = beginInstanceGeneration();
      if (beginInstanceGenerationFailure !== undefined) return beginInstanceGenerationFailure;

      const cancelled = () =>
        this.closed ||
        this.packs.get(instance.parent) !== owner ||
        signal?.aborted === true ||
        this.executions.get(id)?.request !== request;
      requestCancelled = cancelled;
      if (cancelled()) return this.cancelled(id, request, 'generation cancelled');
      const source = owner.content.source;
      const metadata = generatorDefinition(source, () => ok({}));
      const values = runtimeGeneratorValues(metadata, instance.values);
      const program = need(
        owner.content.programs?.[source.program]?.artifact,
        `missing admitted generator program ${source.program}`,
      );
      const { workerBuild, cookStaticMeshes } = runtimeBuildPlacement(
        metadata.runtime,
        this.options.tasks,
      );
      const outputs = runtimeOutputProducers(
        owner.content.programs,
        source.sceneComponents,
        cookStaticMeshes,
      );
      const key = fingerprint({
        sourceRevision: owner.digest,
        packageId: id,
        program: program.digest,
        values,
        dependencies: owner.content.dependencies ?? {},
        producers: outputs.versions(),
      });
      const declared = prepared === undefined ? source.runtime?.outputs : undefined;
      const cached =
        prepared === undefined
          ? await this.cachedGeneration(key, id, owner, declared, signal)
          : undefined;
      let candidate = prepared
        ? await this.refreshPreparation(prepared.candidate, owner.dependencies)
        : cached?.candidate;
      if (cancelled()) return this.cancelled(id, request, 'late cache lookup');
      let content = prepared
        ? (candidate?.state.content as RuntimePackContent | undefined)
        : cached?.content;
      if (!content) {
        const buildInput = {
          packageId: id,
          source,
          values,
          programs: owner.content.programs ?? {},
        };
        const readPinned = async (guid: string): Promise<Asset | undefined> => {
          const asset = owner.dependencies.get(guid)?.asset;
          return typeof asset === 'function' ? await asset() : asset;
        };
        const assertCurrent = () => {
          if (cancelled()) throw taskAbortError('generation request is no longer current');
        };
        content = {
          ...(workerBuild
            ? await this.runWorkerBuild(buildInput, program, readPinned, assertCurrent, signal)
            : await this.runLocalBuild(buildInput, program, readPinned, assertCurrent)),
          dependencies: owner.content.dependencies ?? {},
        };
      }
      if (content.source.packageId !== id || isGenerator(content.source))
        throw new TypeError('cache does not belong to this instance');
      candidate ??= await this.candidate(content, key, owner.dependencies);
      if (cancelled()) return this.cancelled(id, request, 'late generation result');
      const publication = need(candidate.state.publication, `missing generated publication ${id}`);
      const cachedContent =
        this.memoryCache && cached === undefined
          ? {
              inputFingerprint: key,
              digest: await fingerprintAsync(content),
              content: copyPackData(content) as RuntimePackContent,
            }
          : undefined;
      if (cancelled()) return this.cancelled(id, request, 'late cache preparation');
      const reply = publicationReceipt(candidate.state);
      this.commit(
        candidate,
        () =>
          this.executions.set(id, {
            instance,
            request,
            status: 'current',
            lastKnownGood: { values: instance.values, generation: publication.pack.generation },
          }),
        this.recipe(owner.content, owner.dependencies, candidate, instance),
      );
      if (cachedContent) this.memoryCache?.set(key, cachedContent);
      if (!cached && declared) this.persistentCache?.write(key, content);
      return ok(reply);
    } catch (cause) {
      if (signal?.aborted || requestCancelled?.() || cause instanceof RuntimePackCommitInterrupted)
        return this.cancelled(
          id,
          request,
          cause instanceof Error ? cause.message : 'generation cancelled',
        );
      return this.failExecution(id, request, 'failed', 'runtime-pack-execution-failed', cause);
    }
  }
  private async cachedGeneration(
    key: string,
    packageId: string,
    owner: RuntimePackAdmittedSource,
    declared: NonNullable<RuntimeScriptablePackSource['runtime']>['outputs'],
    signal?: AbortSignal,
  ) {
    try {
      const entry = this.memoryCache?.get(key);
      let content: RuntimePackContent | undefined;
      if (entry) {
        content = parseRuntimePackContent(entry.content);
        if (
          entry.inputFingerprint !== key ||
          entry.digest !== (await fingerprintAsync(content)) ||
          content.source.packageId !== packageId ||
          fingerprint(content.programs ?? {}) !== fingerprint(owner.content.programs ?? {}) ||
          isGenerator(content.source)
        )
          throw new TypeError('invalid cache envelope');
      } else if (declared) {
        content = await this.persistentCache?.read(key, packageId, declared, owner.content, signal);
      }
      if (content && !signal?.aborted)
        return { content, candidate: await this.candidate(content, key, owner.dependencies) };
    } catch {
      this.memoryCache?.delete(key);
    }
    return undefined;
  }
  private async runLocalBuild(
    input: RuntimePackBuildSource,
    program: PackProgram,
    readPinned: (guid: string) => Promise<Asset | undefined>,
    assertCurrent: () => void,
  ) {
    const moduleKey = `${packProgramModuleIdentity(program, this.options.imports).unwrap()}/${program.entry}#${program.export}`;
    let loading = this.loadedPrograms.get(moduleKey);
    if (!loading) {
      loading = loadPackProgram(program, this.options.imports, this.options.programHost);
      this.loadedPrograms.set(moduleKey, loading);
    }
    const loaded = await loading;
    if (!loaded.ok) {
      this.loadedPrograms.delete(moduleKey);
      throw loaded.error;
    }
    assertCurrent();
    return buildRuntimeContent(input, loaded.value, readPinned);
  }

  private async runWorkerBuild(
    input: RuntimePackBuildSource,
    program: PackProgram,
    readPinned: (guid: string) => Promise<Asset | undefined>,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) {
    const { tasks, imports, programHost } = this.options;
    if (tasks === undefined) throw new Error('Runtime Pack generation requires a Task Worker');
    packProgramModuleIdentity(program, imports).unwrap();
    // Publication must not evaluate the program in this realm. Native package
    // hosts can supply a Worker-loadable locator separately from local loading.
    const moduleUrl = programHost?.publishForTask
      ? await programHost.publishForTask(program, imports ?? {})
      : programHost && !programHost.importModule
        ? await programHost.publish(program, imports ?? {})
        : undefined;
    const dependencies = new Map<string, Asset>();
    for (const guid of input.source.runtime?.dependencies ?? []) {
      assertCurrent();
      dependencies.set(guid, need(await readPinned(guid), `missing pinned dependency ${guid}`));
    }
    assertCurrent();
    const id = input.packageId;
    const build = tasks.submit<RuntimePackBuildInput, RuntimePackContent>(
      RUNTIME_PACK_BUILD_TASK,
      { ...input, imports, ...defined({ moduleUrl }), dependencies },
      { priority: 'background', ...defined({ signal }), debugName: id },
    );
    this.workerBuilds.set(id, build);
    try {
      return await build.result;
    } finally {
      if (this.workerBuilds.get(id) === build) this.workerBuilds.delete(id);
    }
  }

  private cancelled(id: string, request: number, cause: string) {
    return this.failExecution(id, request, 'cancelled', 'runtime-pack-cancelled', cause);
  }
  private recipe(
    content: RuntimePackContent,
    dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
    candidate: RuntimePackCandidate,
    instance?: PackInstanceJson,
  ): RuntimePackRecipe {
    return {
      content,
      dependencies,
      ...defined({ instance }),
      assets: candidate.decoded,
      outputs: candidate.state.publication?.publication.outputs ?? [],
    };
  }
  withdraw(packageId: string): void {
    this.mutationRevision++;
    this.admissions.get(packageId)?.abort();
    this.admissions.delete(packageId);
    this.workerBuilds.get(packageId)?.cancel();
    this.workerBuilds.delete(packageId);
    const pack = this.packs.get(packageId);
    this.packs.delete(packageId);
    if (pack) {
      for (const [id, state] of this.executions)
        if (state.instance.parent === packageId) this.withdraw(id);
      for (const name of Object.keys(pack.content.programs ?? {}))
        if (![...this.packs.values()].some((value) => value.content.programs?.[name]))
          this.programs.delete(name);
    }
    const current = this.executions.get(packageId);
    if (current)
      this.executions.set(packageId, { ...current, request: ++this.request, status: 'withdrawn' });
    const previous = this.published.get(packageId)?.state;
    if (!previous) return;
    const { publication: _publication, ...rest } = previous;
    this.commit({
      state: { ...rest, status: 'withdrawn', rows: [] },
      bodies: new Map(),
      decoded: new Map(),
    });
  }
  /** Restores source first; activation remains an explicit consumer operation. */
  async restore(
    input: RuntimePackSnapshot,
    signal?: AbortSignal,
  ): Promise<Result<void, RuntimePackError>> {
    let snapshot: RuntimePackSnapshot;
    try {
      snapshot = parseRuntimePackSnapshot(input);
    } catch (cause) {
      return invalidErr('', cause);
    }
    try {
      if (signal?.aborted) return cancelErr('', 'request cancelled');
      const recovery = await this.restoreDependencyResolver(snapshot, signal);
      return await this.restoreCurrent(snapshot, recovery, signal);
    } catch (cause) {
      return restoreErr(signal, cause);
    }
  }
  private async restoreDependencyResolver(snapshot: RuntimePackSnapshot, signal?: AbortSignal) {
    const completed = new Map<string, Promise<ReadonlyMap<string, RuntimePackPinnedAsset>>>();
    const rootIds = new Set(snapshot.recipeRoots);
    // Only explicit publication roots carry full candidates out of graph recovery.
    const preparedRoots = new WeakMap<RuntimePackRecipe, RuntimePackCandidate>();
    const contents = new Map<string, RuntimePackContent>();
    const sourceIds = new Map<RuntimePackContent, string>();
    const roots = new Set<string>();
    for (const content of snapshot.packs) {
      const digest = await fingerprintAsync(content);
      signal?.throwIfAborted();
      contents.set(digest, content);
      roots.add(digest);
      sourceIds.set(content, digest);
    }
    for (const [digest, content] of Object.entries(snapshot.closure?.contents ?? {})) {
      if ((await fingerprintAsync(content)) !== digest)
        throw new TypeError('saved source integrity mismatch');
      signal?.throwIfAborted();
      contents.set(digest, content);
    }
    const recipes = new Map<string, RuntimePackSavedRecipe>();
    for (const [id, recipe] of Object.entries(snapshot.closure?.recipes ?? {})) {
      if (
        (await fingerprintAsync(recipe)) !== id ||
        ('content' in recipe && !contents.has(recipe.content))
      )
        throw new TypeError('saved dependency recipe integrity mismatch');
      signal?.throwIfAborted();
      recipes.set(id, recipe);
    }
    const verifyEdges = (content: RuntimePackContent, edges: Readonly<Record<string, string>>) => {
      const versions = content.dependencies ?? {};
      const guids = Object.keys(versions);
      if (
        Object.keys(edges).length !== guids.length ||
        guids.some((guid) => !Object.hasOwn(edges, guid))
      )
        throw new TypeError('saved dependency bindings differ from declared inputs');
      for (const [guid, digest] of Object.entries(versions)) {
        if (savedOutput(recipes.get(edges[guid] ?? ''), guid)?.digest !== digest)
          throw new TypeError(`saved dependency binding unavailable ${guid}@${digest}`);
      }
    };
    const versions = (recipe: RuntimePackSavedRecipe): Readonly<Record<string, string>> => {
      if ('content' in recipe)
        return (
          need(contents.get(recipe.content), 'saved recipe content unavailable').dependencies ?? {}
        );
      const publication = need(recipe.fixed.rows[0]?.publication, 'fixed publication missing');
      const refs = fixedPublicationDependencies(publication);
      if (refs.size !== Object.keys(recipe.dependencies).length)
        throw new TypeError('fixed dependency bindings differ from retained references');
      return Object.fromEntries(
        [...refs].map(([guid, evidence]) => {
          const output = savedOutput(recipes.get(recipe.dependencies[guid] ?? ''), guid);
          if (!output || (evidence?.digest !== undefined && evidence.digest !== output.digest))
            throw new TypeError(`fixed dependency binding unavailable ${guid}`);
          return [guid, output.digest];
        }),
      );
    };
    for (const recipe of recipes.values()) {
      if ('content' in recipe)
        verifyEdges(
          need(contents.get(recipe.content), 'saved recipe content unavailable'),
          recipe.dependencies,
        );
      else versions(recipe);
    }
    for (const key of Object.keys(snapshot.closure?.bindings ?? {}))
      if (!roots.has(key)) throw new TypeError('saved bindings have no current source');
    for (const [digest, content] of contents)
      if (roots.has(digest)) verifyEdges(content, snapshot.closure?.bindings[digest] ?? {});
    for (const root of snapshot.recipeRoots ?? [])
      if (!recipes.has(root)) throw new TypeError('saved root recipe unavailable');
    if (
      findReferenceCycle(recipes.keys(), (id) => Object.values(recipes.get(id)?.dependencies ?? {}))
    )
      throw new TypeError('saved dependency recipe cycle');
    const resolve = async (
      guid: string,
      digest: string,
      recipeId: string,
    ): Promise<RuntimePackPinnedAsset> => {
      signal?.throwIfAborted();
      const selected = recipes.get(recipeId);
      if (!selected || savedOutput(selected, guid)?.digest !== digest)
        throw new TypeError(`saved dependency source missing ${guid}@${digest}`);
      let pending = completed.get(recipeId);
      if (!pending) {
        // Publish the pending recipe before descending into its dependencies.
        pending = Promise.resolve().then(async () => {
          const dependencies = new Map<string, RuntimePackPinnedAsset>();
          for (const [guid, digest] of Object.entries(versions(selected)))
            dependencies.set(guid, await resolve(guid, digest, selected.dependencies[guid] ?? ''));
          const result =
            'fixed' in selected
              ? await this.rebuildFixed(selected.fixed, dependencies, signal)
              : await this.rebuildRecipe(
                  need(contents.get(selected.content), 'missing saved content'),
                  dependencies,
                  selected.instance,
                  signal,
                );
          const recipe = result.outputs.get(guid)?.recipe;
          assertOutputSet(recipe?.outputs ?? [], savedRecipeOutputs(selected));
          if (recipe && rootIds.has(recipeId)) preparedRoots.set(recipe, result.candidate);
          return result.outputs;
        });
        completed.set(recipeId, pending);
      }
      const value = (await pending).get(guid);
      signal?.throwIfAborted();
      if (!value || value.digest !== digest)
        throw new TypeError(`restored dependency unavailable ${guid}`);
      return value;
    };
    return {
      prepared: (recipe: RuntimePackRecipe) => preparedRoots.get(recipe),
      dependency: (content: RuntimePackContent, guid: string, digest: string) =>
        resolve(
          guid,
          digest,
          snapshot.closure?.bindings[sourceIds.get(content) ?? '']?.[guid] ?? '',
        ),
      root: async (id: string): Promise<ReadonlyMap<string, RuntimePackPinnedAsset>> => {
        signal?.throwIfAborted();
        const first = need(
          savedRecipeOutputs(recipes.get(id))[0],
          `saved root recipe missing ${id}`,
        );
        await resolve(first.guid, first.digest, id);
        return need(completed.get(id), `saved root recipe not rebuilt ${id}`);
      },
    };
  }
  private async restoreCurrent(
    snapshot: RuntimePackSnapshot,
    recovery: Awaited<ReturnType<RuntimePackProducer['restoreDependencyResolver']>>,
    signal?: AbortSignal,
  ): Promise<Result<void, RuntimePackError>> {
    const plans = new Map<string, RuntimePackRestoreSource>();
    const pending = new Map<string, RuntimePackRestoreBuild>();
    const fixedPlans = new Map<string, RuntimePackFixedRecipe>();
    const includeRecipe = (recipe: RuntimePackRecipe): void => {
      if ('fixed' in recipe) {
        const key = fingerprint(recipe.fixed);
        if (fixedPlans.has(key)) return;
        this.fixedRestoreExists(recipe);
        fixedPlans.set(key, recipe);
        for (const pin of collectRuntimePackDependencies(recipe.dependencies).values()) {
          if (!pin.recipe) throw new TypeError('fixed reference lacks recovery recipe');
          const current = this.currentRow(pin.row.guid);
          if (current && !matchesPinnedPublication(current, pin))
            throw new TypeError(
              `fixed reference conflicts with current publication ${pin.row.guid}`,
            );
          if (!current || 'fixed' in pin.recipe) includeRecipe(pin.recipe);
        }
      } else {
        const plan = include(recipe.content, recipe.dependencies, recipe.instance, recipe.outputs);
        plan.candidate ??= recovery.prepared(recipe);
      }
    };
    const include = (
      content: RuntimePackContent,
      dependencies: ReadonlyMap<string, RuntimePackPinnedAsset>,
      instance?: PackInstanceJson,
      outputs?: readonly AssetPublicationOutput[],
    ) => {
      const id = content.source.packageId;
      const admitted = this.packs.get(id);
      const prior = plans.get(id);
      let identity: string | undefined;
      const conflicts = (other: RuntimePackRestoreSource | undefined) => {
        if (!other || (other.content === content && other.dependencies === dependencies))
          return false;
        identity ??= sourceSnapshotFingerprint({ content, dependencies });
        return sourceSnapshotFingerprint(other) !== identity;
      };
      if (conflicts(admitted))
        throw new TypeError(`restore source bindings conflict with admitted content ${id}`);
      if (pending.get(id)?.instance)
        throw new TypeError('restore instance overlaps an admitted Pack identity');
      if (conflicts(prior))
        throw new TypeError(`restore requires conflicting source versions ${id}`);
      const source = prior ?? { content, dependencies };
      if (!prior) plans.set(id, source);
      const outputId = instance?.packageId ?? id;
      const scheduled = pending.get(outputId);
      if (!scheduled) {
        const plan: RuntimePackRestoreBuild = { source, instance, outputs };
        pending.set(outputId, plan);
        return plan;
      }
      if (
        scheduled.source !== source ||
        fingerprint(scheduled.instance ?? null) !== fingerprint(instance ?? null)
      )
        throw new TypeError('restore requires conflicting publications');
      if (outputs) {
        if (scheduled.outputs) assertOutputSet(outputs, scheduled.outputs);
        scheduled.outputs = outputs;
      }
      return scheduled;
    };
    for (const content of snapshot.packs) {
      signal?.throwIfAborted();
      const dependencies = await this.readDependencies(
        content.dependencies ?? {},
        snapshot.closure ? (guid, digest) => recovery.dependency(content, guid, digest) : undefined,
        signal,
      );
      include(content, dependencies);
    }
    for (const instance of snapshot.instances) {
      const owner = need(
        plans.get(instance.parent) ?? this.packs.get(instance.parent),
        `saved instance has no source ${instance.packageId}`,
      );
      include(owner.content, owner.dependencies, instance);
    }
    for (const id of snapshot.recipeRoots ?? []) {
      const pins = await recovery.root(id);
      includeRecipe(
        need(pins.values().next().value?.recipe, `saved root has no reconstructed recipe ${id}`),
      );
    }
    // Follow only references in the produced assets. Historical inputs remain private.
    for (const [id, plan] of pending) {
      if (plan.instance && plans.has(id))
        throw new TypeError('restore instance overlaps an admitted Pack identity');
      const { content, dependencies } = plan.source;
      plan.candidate ??= (
        await this.rebuildRecipe(content, dependencies, plan.instance, signal)
      ).candidate;
      const outputs = plan.candidate.state.publication?.publication.outputs ?? [];
      if (plan.outputs) assertOutputSet(outputs, plan.outputs);
      plan.outputs = outputs;
      const roots = externalReferenceRoots(outputs);
      for (const [guid, pin] of collectRuntimePackDependencies(dependencies, roots)) {
        const current = this.currentRow(guid);
        if (current && !matchesPinnedPublication(current, pin))
          throw new TypeError(`restore reference conflicts with current version ${guid}`);
        if (!current && pin.recipe) includeRecipe(pin.recipe);
      }
    }
    return this.publishRestore(plans, pending, fixedPlans.values(), recovery.prepared, signal);
  }

  private fixedRestoreExists(recipe: RuntimePackFixedRecipe): boolean {
    let present = 0;
    let ordinal = -1;
    for (const output of recipe.outputs) {
      ordinal++;
      const current = this.currentRow(output.guid);
      if (!current) continue;
      const row = findPublicationSibling(recipe.fixed.rows, output.guid, ordinal);
      if (
        !row ||
        !matchesPinnedPublication(current, {
          row,
          digest: output.digest,
          generation: recipe.fixed.pack.generation,
        })
      )
        throw new TypeError(`fixed restore version changed ${output.guid}`);
      present++;
    }
    if (present > 0 && present !== recipe.outputs.length)
      throw new TypeError('partial fixed publication already exists');
    return present > 0;
  }

  private async publishRestore(
    plans: ReadonlyMap<string, RuntimePackRestoreSource>,
    pending: Map<string, RuntimePackRestoreBuild>,
    fixedPlans: Iterable<RuntimePackFixedRecipe>,
    prepared: (recipe: RuntimePackRecipe) => RuntimePackCandidate | undefined,
    signal?: AbortSignal,
  ): Promise<Result<void, RuntimePackError>> {
    const worklist = new Set<() => Promise<Result<unknown, RuntimePackError> | undefined>>([
      ...[...fixedPlans].map((recipe) => async () => {
        try {
          if (this.fixedRestoreExists(recipe)) return ok(undefined);
          const previous = prepared(recipe);
          const candidate = previous
            ? await this.refreshPreparation(previous, recipe.dependencies)
            : await this.fixedCandidate(recipe.fixed, recipe.dependencies);
          signal?.throwIfAborted();
          this.commit(candidate, undefined, recipe);
          return ok(undefined);
        } catch (cause) {
          return restoreErr(signal, cause);
        }
      }),
      ...[...plans.values()].map(
        (plan) => () =>
          this.admitContent(
            plan.content,
            plan,
            pending.get(plan.content.source.packageId)?.candidate,
            signal,
          ),
      ),
      ...[...pending.values()].flatMap(({ instance, candidate }) =>
        instance === undefined
          ? []
          : [
              async () => {
                if (!candidate) throw new TypeError('missing prepared instance');
                const owner = plans.get(instance.parent)?.admitted;
                return owner && this.generateInstance(instance, signal, { candidate, owner });
              },
            ],
      ),
    ]);
    while (worklist.size > 0) {
      const remaining = worklist.size;
      let last: RuntimePackError | undefined;
      for (const step of worklist) {
        if (signal?.aborted) return cancelErr('', 'request cancelled');
        const result = await step();
        if (result?.ok) worklist.delete(step);
        else if (result?.error.code === 'runtime-pack-cancelled') return result;
        else if (result !== undefined) last = result.error;
      }
      if (worklist.size === remaining)
        return err(last ?? failure('runtime-pack-invalid', '', 'restore made no progress'));
    }
    return ok(undefined);
  }
  dispose(): void {
    if (this.closed) return;
    this.mutationRevision++;
    this.closed = true;
    this.persistentCache?.dispose();
    for (const controller of this.admissions.values()) controller.abort();
    const failures: unknown[] = [];
    for (const id of [...this.published.keys()]) {
      try {
        this.withdraw(id);
      } catch (cause) {
        failures.push(cause);
      }
    }
    for (const state of [
      this.listeners,
      this.packageUrls,
      this.published,
      this.committedOutputs,
      this.packs,
      this.programs,
      this.loadedPrograms,
      this.admissions,
    ])
      state.clear();
    if (failures.length)
      throw new AggregateError(failures, 'Runtime Pack publication cleanup failed');
  }
}

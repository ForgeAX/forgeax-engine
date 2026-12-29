import { createHash } from 'node:crypto';
import { availableParallelism, freemem } from 'node:os';
import { resolve } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import type {
  ImporterRegistry,
  ImportRunnerFs,
  ScriptablePackProductionOptions,
  ScriptablePackStagedOutput,
} from '@forgeax/engine-import';
import {
  createDeclaredPackAssetSnapshotSource,
  materializePreparedScriptablePack,
  type PreparedScriptablePack,
  packBuildConcurrency,
  planScriptablePackInputs,
  prepareDirectPackTransport,
  produceScriptablePackProducts,
  projectImportProductForBuild,
  projectPackBuildCatalog,
  projectPreparedPackPublication,
  rebindPreparedScriptablePack,
  type ScriptablePackInput,
  sourceDeclarationForCatalogPath,
} from '@forgeax/engine-import';
import {
  bindRuntimePackPublication,
  catalogSourcePathFor,
  isImmutablePackagePath,
  packageTransportRevision,
  RUNTIME_PACK_SUFFIX,
} from '@forgeax/engine-pack/build';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import {
  declaredPackAssets,
  declaredRuntimePackGuids,
  type PackInstanceResolution,
  type ScanSourceDeclaration,
} from '@forgeax/engine-pack/scanner';
import {
  projectDirectPackJson,
  projectScriptablePackRuntimeOutputs,
} from '@forgeax/engine-pack/source';
import {
  createScriptablePackModuleExecutorPool,
  createScriptablePackSourceSnapshot,
  type ScriptablePackModuleExecutorPool,
  type ScriptablePackSourceSnapshot,
} from '@forgeax/engine-pack/source-node';
import {
  type AssetPublicationEnvelope,
  assetPublicationOutputSetDigest,
  assetPublicationReceiptMatches,
  canonicalJson,
  type PackIndexEntry,
  type ResourceRevision,
} from '@forgeax/engine-types';
import { logWorkspaceTiming, workspaceTimingEnabled } from '../errors.js';
import type { PluginPackInternalOptions } from '../plugin-contract.js';
import { stringifyPluginDiagnostic, structuredPluginError } from '../structured-plugin-error.js';
import type { DevPackBody, PluginServerProjectionState } from './plugin-server.js';

/**
 * In-memory published dev record for one ScriptablePack / instance subject.
 * Reused in O(1) across warm dev rebuilds when its content key, cooker
 * identities, and external dependencies are unchanged.
 */
export interface PublishedAuthoredPackRecord {
  readonly contentKey: string;
  readonly displaySourcePath: string;
  readonly sourcePath: string;
  readonly immutable: boolean;
  readonly cacheable: boolean;
  readonly packageUrl: string;
  readonly publication: AssetPublicationEnvelope;
  readonly revision: ResourceRevision | undefined;
  readonly refs: ReadonlyMap<string, readonly string[]>;
  readonly receipts: ReadonlyMap<string, string>;
  readonly catalogEntries: readonly PackIndexEntry[];
  readonly packageBody: DevPackBody;
  readonly artifactBodies: ReadonlyMap<
    string,
    { readonly bytes: Uint8Array; readonly mimeType: string }
  >;
  readonly stagedOutputs: readonly ScriptablePackStagedOutput[];
  readonly externalSourceRevisions: ReadonlyMap<string, string>;
  readonly cookerKeys: readonly string[];
  readonly cookerIdentities: Readonly<Record<string, string | undefined>>;
  readonly cookerScopes: Readonly<Record<string, readonly string[]>>;
  readonly cookerScopeIdentities: Readonly<Record<string, string | undefined>>;
  readonly runtimeOutputs: readonly {
    readonly guid: string;
    readonly sourceKey: string;
    readonly kind: string;
  }[];
  readonly sceneComponents: unknown;
}

interface AuthoredPackPublicationContext {
  readonly onProgress?: (event: import('../plugin-contract.js').PluginPackSourceProgress) => void;
  readonly opts: PluginPackInternalOptions;
  readonly transportBase?: string | undefined;
  readonly draft: PluginServerProjectionState;
  /** Accepted rows, used to retire removed dynamic outputs on a new generation. */
  readonly previousCatalogEntries?: readonly PackIndexEntry[];
  readonly scopeId?: string;
  readonly signal?: AbortSignal;
  readonly sourceDeclarations: ReadonlyMap<string, ScanSourceDeclaration>;
  readonly packInstances: ReadonlyMap<string, PackInstanceResolution>;
  readonly importerRegistry: ImporterRegistry;
  readonly fsForImport: ImportRunnerFs;
  readonly currentProjection: Record<string, unknown>;
  readonly directProjection: Record<string, unknown>;
  readonly authoredCookedProjection: Record<string, unknown>;
  /** Optional caller-owned persistent worker pool; borrowed without disposing. */
  readonly executors?: ScriptablePackModuleExecutorPool;
}

const DEV_PACK_PREFIX = '/__forgeax-ddc/';
// The policy below is sink-free and depends only on the current product tuple.
const DEV_PACK_TRANSPORT_IDENTITY = `vite-authored-pack/1:${DEV_PACK_PREFIX}:${RUNTIME_PACK_SUFFIX}`;

type ProgressEvent = Parameters<NonNullable<ScriptablePackProductionOptions['onProgress']>>[0];

const elapsedMs = (startedAt: number): number => Math.round(performance.now() - startedAt);

function emitAuthoredTiming(record: Readonly<Record<string, unknown>>): void {
  console.error(
    '[forgeax.authored-pack.timing]',
    stringifyPluginDiagnostic({ ...record, atMs: Math.round(performance.now()) }),
  );
}

function publicationTiming(stage: string, startedAt: number, sourcePath?: string): void {
  logWorkspaceTiming('[forgeax.authored-pack.timing]', {
    stage,
    elapsedMs: elapsedMs(startedAt),
    sourcePath,
  });
}

/** Observe the existing worklist; phase transitions include its original admission waits. */
function createAuthoredPackProgressTiming() {
  const startedAt = performance.now();
  const pending = new Map<string, { readonly event: ProgressEvent; readonly startedAt: number }>();
  const end = (sourcePath: string, status: 'end' | 'unfinished', failure?: unknown) => {
    const previous = pending.get(sourcePath);
    if (previous === undefined) return;
    emitAuthoredTiming({
      stage: 'produce-source',
      ...previous.event,
      status,
      elapsedMs: elapsedMs(startedAt),
      durationMs: elapsedMs(previous.startedAt),
      ...(failure === undefined ? {} : { failure }),
    });
    pending.delete(sourcePath);
  };
  return {
    onProgress(event: ProgressEvent): void {
      end(event.sourcePath, 'end');
      emitAuthoredTiming({
        stage: 'produce-source',
        ...event,
        status: event.phase === 'ready' ? 'end' : 'start',
        elapsedMs: elapsedMs(startedAt),
        ...(event.phase === 'ready' ? { durationMs: 0 } : {}),
      });
      if (event.phase !== 'ready')
        pending.set(event.sourcePath, { event, startedAt: performance.now() });
    },
    finish(failure?: unknown): void {
      for (const sourcePath of pending.keys()) end(sourcePath, 'unfinished', failure);
      emitAuthoredTiming({
        stage: 'produce-and-cook',
        status: failure === undefined ? 'end' : 'failed',
        elapsedMs: elapsedMs(startedAt),
        ...(failure === undefined ? {} : { failure }),
      });
    },
  };
}

/** Recipe identity is the registered cooker key; never derive a new cache key. */
async function timeAuthoredPackRecipe<T>(
  stage: 'native-discover' | 'native-cook',
  recipe: string,
  input: unknown,
  invoke: () => T | Promise<T>,
): Promise<T> {
  const id = (input !== null && typeof input === 'object' ? input : {}) as {
    readonly sourcePath?: unknown;
    readonly sourceKey?: unknown;
    readonly guid?: unknown;
  };
  const record = {
    stage,
    recipe,
    sourcePath: id.sourcePath,
    sourceKey: id.sourceKey,
    guid: id.guid,
  };
  const startedAt = performance.now();
  emitAuthoredTiming({ ...record, status: 'start', durationMs: 0 });
  try {
    const result = await invoke();
    emitAuthoredTiming({ ...record, status: 'end', durationMs: elapsedMs(startedAt) });
    return result;
  } catch (failure) {
    emitAuthoredTiming({ ...record, status: 'failed', durationMs: elapsedMs(startedAt), failure });
    throw failure;
  }
}

function dynamicPluginError(value: unknown): Error {
  const candidate = value !== null && typeof value === 'object' ? value : {};
  const failure = candidate as {
    readonly code?: unknown;
    readonly expected?: unknown;
    readonly hint?: unknown;
    readonly detail?: unknown;
  };
  return structuredPluginError({
    code: typeof failure.code === 'string' ? failure.code : 'pack-build-failed',
    expected:
      typeof failure.expected === 'string'
        ? failure.expected
        : 'the Pack source generation to produce a valid terminal result',
    hint:
      typeof failure.hint === 'string'
        ? failure.hint
        : 'inspect the Pack source subject and rebuild the current generation',
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
  });
}

function packDevInputs(
  context: AuthoredPackPublicationContext,
  generationFor: (displaySourcePath: string) => number,
  sourceIdentityFor: ((sourcePath: string) => string) | undefined,
  executors: ScriptablePackModuleExecutorPool,
  enginePackageRoot: string | undefined,
  sourceSnapshot: ScriptablePackSourceSnapshot,
): readonly ScriptablePackInput[] {
  const policy =
    (packageId: PackageId): ScriptablePackInput['policy'] =>
    (product) => {
      const transportRevision = `${product.inputFingerprint}:${packageTransportRevision(
        projectImportProductForBuild(product.product),
      )}`.replace(/[^a-zA-Z0-9._-]/g, '-');
      return {
        base: '/',
        packagePath:
          `${DEV_PACK_PREFIX}${PackageId.format(packageId)}.${transportRevision}${RUNTIME_PACK_SUFFIX}`.replace(
            /^\/+/,
            '',
          ),
        artifactPath: (guid, key) =>
          `${guid.toLowerCase()}/${transportRevision}/${key.includes('.') ? key : `${key}.bin`}`,
      };
    };
  return planScriptablePackInputs(context.sourceDeclarations, context.packInstances, {
    sourceSnapshot,
    executors,
    enginePackageRoot,
    displayPath: (sourcePath) => catalogSourcePathFor(process.cwd(), sourcePath, sourceIdentityFor),
    generationFor,
    policy,
    transportIdentity: () => DEV_PACK_TRANSPORT_IDENTITY,
    executionBudget: (displayPath) =>
      !context.draft.authoredPublications.has(displayPath) ? 'production' : 'interactive',
  });
}

/**
 * Keep a deterministic republish on the accepted generation.
 *
 * The production session generation is an attempt fence, while the
 * publication generation is the durable identity carried by authored scene
 * mounts. Watcher noise can schedule several attempts for the same source
 * bytes; minting a new publication generation for each one makes an
 * unchanged saved mount fail its own publication fence. Reuse the accepted
 * generation only when the complete source/output tuple is unchanged.
 */
export function preserveAcceptedPublicationGeneration(
  publication: AssetPublicationEnvelope,
  accepted: AssetPublicationEnvelope | undefined,
): AssetPublicationEnvelope {
  if (!accepted || !hasSameAuthoredPublicationIdentity(accepted, publication)) return publication;
  return withAuthoredPublicationGeneration(publication, accepted.generation);
}

function withAuthoredPublicationGeneration(
  publication: AssetPublicationEnvelope,
  generation: number,
): AssetPublicationEnvelope {
  if (generation === publication.generation) return publication;
  return {
    ...publication,
    generation,
    ...(publication.current === undefined
      ? {}
      : { current: { ...publication.current, generation } }),
  };
}

function hasSameAuthoredPublicationIdentity(
  accepted: AssetPublicationEnvelope | undefined,
  candidate: AssetPublicationEnvelope | undefined,
): boolean {
  return (
    accepted !== undefined &&
    candidate !== undefined &&
    accepted.sourcePath === candidate.sourcePath &&
    accepted.sourceRevision === candidate.sourceRevision &&
    accepted.outputSetDigest === candidate.outputSetDigest &&
    accepted.digest === candidate.digest
  );
}

export function validateAuthoredPublication(
  publication: AssetPublicationEnvelope,
  accepted: AssetPublicationEnvelope | undefined,
): void {
  const fail = (code: string, stage: 'receipt' | 'output' | 'cancelled', hint: string): never => {
    throw structuredPluginError({
      code,
      expected: 'a complete authored Pack publication for the current generation',
      hint,
      detail: { stage, sourcePath: publication.sourcePath },
    });
  };
  if (publication.schemaVersion !== 'asset-publication/1')
    fail('asset-publication-schema-invalid', 'receipt', 'publish a supported envelope');
  if (!Number.isSafeInteger(publication.generation) || publication.generation < 1)
    fail('asset-publication-generation-invalid', 'receipt', 'publish a positive generation');
  const { outputs, outputSetDigest, receipt } = publication;
  const guids = new Set<string>();
  const sourceKeys = new Set<string>();
  for (const output of outputs) {
    const guid = output.guid.toLowerCase();
    if (guids.has(guid) || sourceKeys.has(output.sourceKey))
      fail(
        'asset-publication-output-duplicate',
        'output',
        'use unique output GUIDs and sourceKeys',
      );
    guids.add(guid);
    sourceKeys.add(output.sourceKey);
  }
  if (outputs.length === 0 || assetPublicationOutputSetDigest(outputs) !== outputSetDigest)
    fail('asset-publication-output-set-mismatch', 'receipt', 'publish the complete output tuple');
  if (
    !assetPublicationReceiptMatches(publication) ||
    canonicalJson(receipt.externalEvidence) !== canonicalJson(publication.externalEvidence)
  )
    fail('asset-publication-receipt-mismatch', 'receipt', 'publish a receipt for the output tuple');
  if (
    accepted &&
    publication.generation <= accepted.generation &&
    (publication.generation !== accepted.generation ||
      !hasSameAuthoredPublicationIdentity(accepted, publication))
  )
    fail('asset-publication-stale', 'cancelled', 'retry against the current publication');
}

export function selectAuthoredPublicationGeneration(
  accepted: AssetPublicationEnvelope | undefined,
  candidate: AssetPublicationEnvelope | undefined,
): number {
  if (accepted === undefined) return 1;
  return hasSameAuthoredPublicationIdentity(accepted, candidate)
    ? accepted.generation
    : accepted.generation + 1;
}

interface StagedDevPackResult {
  readonly receipts: ReadonlyMap<string, string>;
  readonly packageBody: DevPackBody;
  readonly artifactBodies: ReadonlyMap<
    string,
    { readonly bytes: Uint8Array; readonly mimeType: string }
  >;
}

async function stageDevPack(
  context: AuthoredPackPublicationContext,
  prepared: Pick<PreparedScriptablePack, 'product' | 'finalized'>,
  publication: AssetPublicationEnvelope,
  delivery?: 'direct',
): Promise<StagedDevPackResult> {
  const { draft } = context;
  const { finalized, product } = prepared;
  const transportRevision = `${product.inputFingerprint}:${finalized.sourceRevision}`.replace(
    /[^a-zA-Z0-9._-]/g,
    '-',
  );
  const pack = bindRuntimePackPublication(
    finalized.pack,
    context.scopeId ?? 'asset-runtime',
    publication,
  );
  let packageBody: DevPackBody = '';
  const artifactBodies = new Map<
    string,
    { readonly bytes: Uint8Array; readonly mimeType: string }
  >();
  const receipts = await materializePreparedScriptablePack(
    prepared,
    {
      packagePath: finalized.packageUrl,
      artifactPath: (path) => `${DEV_PACK_PREFIX}${path}`,
      receiptPath: (guid) =>
        `${DEV_PACK_PREFIX}${guid.toLowerCase()}.${transportRevision}.receipt.json`,
    },
    {
      writePackage: (path, body) => {
        packageBody = body;
        draft.metaPackBodies.set(path, body);
      },
      writeArtifact: (path, bytes, mimeType) => {
        const entry = { bytes, mimeType };
        artifactBodies.set(path, entry);
        draft.devArtifactBodies.set(path, entry);
      },
      writeReceipt: (path, body) => {
        const entry = {
          bytes: new TextEncoder().encode(body),
          mimeType: 'application/json',
        };
        artifactBodies.set(path, entry);
        draft.devArtifactBodies.set(path, entry);
      },
    },
    pack,
    delivery,
  );
  return { receipts, packageBody, artifactBodies };
}

function assertPublicationOpen(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw structuredPluginError({
    code: 'cleanup-failed',
    expected: 'the active production generation to remain open while publishing authored Packs',
    hint: 'discard the aborted candidate and retry the next generation',
    detail: { stage: 'cleanup', subject: 'authored-pack-publication' },
  });
}

function inputContentKey(
  input: ScriptablePackInput,
  scopeId: string,
  enginePackageRoot: string | undefined,
): string {
  const raw = canonicalJson({
    sourcePath: input.sourcePath,
    displaySourcePath: input.displaySourcePath,
    packageId: PackageId.format(input.subjectPackageId ?? input.definition.packageId),
    sourceClosure: input.sourceClosure,
    values: input.values ?? null,
    inheritedValues: input.inheritedValues ?? null,
    scopeId,
    enginePackageRoot: enginePackageRoot ?? null,
    transportIdentity: input.transportIdentity ?? null,
  });
  return createHash('sha256').update(raw).digest('hex');
}

function collectExternalGuidRevisions(
  sourceDeclarations: ReadonlyMap<string, ScanSourceDeclaration>,
): ReadonlyMap<string, string> {
  const revisions = new Map<string, string>();
  for (const declaration of sourceDeclarations.values()) {
    if (declaration.format === 'meta.json') {
      for (const asset of declaration.value.subAssets) {
        revisions.set(asset.guid.toLowerCase(), declaration.sourceRevision);
      }
    } else if (declaration.format === 'pack.json') {
      for (const asset of declaredPackAssets(declaration.value)) {
        revisions.set(asset.guid.toLowerCase(), declaration.sourceRevision);
      }
    }
  }
  return revisions;
}

interface ResolvedCookerCacheState {
  readonly keys: readonly string[];
  readonly identities: ReadonlyMap<string, string | undefined>;
  readonly scoped: ReadonlyMap<string, NonNullable<NativeCooker['cacheScope']>>;
  readonly emptyScopeOf: Map<string, Promise<readonly string[] | undefined>>;
  readonly scopeIdentities: Map<string, Promise<string | undefined>>;
}

async function resolveCookerCacheState(
  cookers: readonly NativeCooker[] | undefined,
): Promise<ResolvedCookerCacheState> {
  const list = cookers ?? [];
  const identities = new Map<string, string | undefined>();
  const scoped = new Map<string, NonNullable<NativeCooker['cacheScope']>>();
  await Promise.all(
    list.map(async (cooker) => {
      if (cooker.cacheScope !== undefined) scoped.set(cooker.key, cooker.cacheScope);
      const id =
        cooker.cacheIdentity === undefined
          ? undefined
          : await Promise.resolve()
              .then(() => cooker.cacheIdentity?.())
              .catch(() => undefined);
      identities.set(cooker.key, id);
    }),
  );
  const keys = [...identities.keys()].sort();
  return {
    keys,
    identities,
    scoped,
    emptyScopeOf: new Map(),
    scopeIdentities: new Map(),
  };
}

function memoizedScopeIdentity(
  state: ResolvedCookerCacheState,
  key: string,
  scope: NonNullable<NativeCooker['cacheScope']>,
  items: readonly string[],
): Promise<string | undefined> {
  const memoKey = `${key}\0${JSON.stringify(items)}`;
  let pending = state.scopeIdentities.get(memoKey);
  if (pending === undefined) {
    pending = Promise.resolve()
      .then(() => scope.identity(items))
      .catch(() => undefined);
    state.scopeIdentities.set(memoKey, pending);
  }
  return pending;
}

function memoizedEmptyScopeOf(
  state: ResolvedCookerCacheState,
  key: string,
  scope: NonNullable<NativeCooker['cacheScope']>,
): Promise<readonly string[] | undefined> {
  let pending = state.emptyScopeOf.get(key);
  if (pending === undefined) {
    pending = Promise.resolve()
      .then(() => scope.of([]))
      .catch(() => undefined);
    state.emptyScopeOf.set(key, pending);
  }
  return pending;
}

async function cookerCacheMatches(
  record: PublishedAuthoredPackRecord,
  current: ResolvedCookerCacheState,
): Promise<boolean> {
  if (
    record.cookerKeys.length !== current.keys.length ||
    record.cookerKeys.some((key, index) => key !== current.keys[index])
  ) {
    return false;
  }
  for (const key of current.keys) {
    const scope = current.scoped.get(key);
    if (scope !== undefined && Object.hasOwn(record.cookerScopes, key)) {
      const items = record.cookerScopes[key];
      if (items === undefined) return false;
      const scopeId = await memoizedScopeIdentity(current, key, scope, items);
      if (scopeId === undefined || scopeId !== record.cookerScopeIdentities[key]) return false;
    } else {
      const currentId = current.identities.get(key);
      if (currentId !== record.cookerIdentities[key]) return false;
    }
  }
  return true;
}

async function captureCookerCacheEvidence(
  prepared: PreparedScriptablePack,
  cookerState: ResolvedCookerCacheState,
): Promise<{
  readonly cacheable: boolean;
  readonly cookerIdentities: Readonly<Record<string, string | undefined>>;
  readonly cookerScopes: Readonly<Record<string, readonly string[]>>;
  readonly cookerScopeIdentities: Readonly<Record<string, string | undefined>>;
}> {
  const cookerIdentities: Record<string, string | undefined> = {};
  const cookerScopes: Record<string, readonly string[]> = {};
  const cookerScopeIdentities: Record<string, string | undefined> = {};
  for (const key of cookerState.keys) {
    cookerIdentities[key] = cookerState.identities.get(key);
  }
  let cacheable = prepared.product.externalEvidence.every(
    (row) => row.usage === 'reference' || typeof row.digest === 'string',
  );
  for (const [key, scope] of cookerState.scoped) {
    const matching = prepared.product.product.assets.filter((asset) => asset.kind === key);
    const items =
      matching.length === 0
        ? await memoizedEmptyScopeOf(cookerState, key, scope)
        : await Promise.resolve()
            .then(() =>
              scope.of(
                matching.map((asset) => ({ payload: asset.payload, artifacts: asset.artifacts })),
              ),
            )
            .catch(() => undefined);
    if (items !== undefined) {
      const sorted = [...new Set(items)].sort();
      const id = await memoizedScopeIdentity(cookerState, key, scope, sorted);
      cookerScopes[key] = sorted;
      cookerScopeIdentities[key] = id;
      if (id === undefined) cacheable = false;
    } else if (cookerState.identities.get(key) === undefined && matching.length > 0) {
      cacheable = false;
    }
  }
  if (cacheable) {
    for (const asset of prepared.product.product.assets) {
      if (
        cookerState.identities.has(asset.kind) &&
        cookerState.identities.get(asset.kind) === undefined &&
        !Object.hasOwn(cookerScopes, asset.kind)
      ) {
        cacheable = false;
        break;
      }
    }
  }
  return { cacheable, cookerIdentities, cookerScopes, cookerScopeIdentities };
}

function createDeferredExecutorPool(maxConcurrency: number): {
  readonly pool: ScriptablePackModuleExecutorPool;
  readonly dispose: () => Promise<void>;
} {
  let inner: ScriptablePackModuleExecutorPool | undefined;
  const pool: ScriptablePackModuleExecutorPool = {
    acquire() {
      inner ??= createScriptablePackModuleExecutorPool({
        maxWorkers: maxConcurrency,
        maxTasksPerWorker: 1,
      });
      return inner.acquire();
    },
    dispose() {
      return inner === undefined ? Promise.resolve() : inner.dispose();
    },
  };
  return {
    pool,
    dispose: () => (inner === undefined ? Promise.resolve() : inner.dispose()),
  };
}

export function defaultAuthoredPackConcurrency(): number {
  return packBuildConcurrency(
    {
      parallelism: availableParallelism(),
      freeBytes: process.availableMemory?.() ?? freemem(),
      heapHeadroomBytes: getHeapStatistics().heap_size_limit - process.memoryUsage().heapUsed,
    },
    process.env.FORGEAX_BUILD_CONCURRENCY,
  );
}

export async function publishAuthoredDevPacks(
  raw: readonly PackIndexEntry[],
  context: AuthoredPackPublicationContext,
): Promise<PackIndexEntry[]> {
  const maxConcurrency = defaultAuthoredPackConcurrency();
  if (context.executors !== undefined) {
    return publishWithExecutors(raw, context, context.executors, maxConcurrency);
  }
  const deferred = createDeferredExecutorPool(maxConcurrency);
  try {
    return await publishWithExecutors(raw, context, deferred.pool, maxConcurrency);
  } finally {
    await deferred.dispose();
  }
}

interface StagedPackageProjection {
  readonly publication: AssetPublicationEnvelope;
  readonly refs: ReadonlyMap<string, readonly string[]>;
  readonly receipts: ReadonlyMap<string, string>;
  readonly revision: PackIndexEntry['revision'];
  readonly projection: Record<string, unknown>;
}

function wrapAuthoredCookers(
  rawCookers: readonly NativeCooker[] | undefined,
  signal: AbortSignal | undefined,
): readonly NativeCooker[] | undefined {
  if (rawCookers === undefined) return undefined;
  const runCookerStep = <T>(
    stage: 'native-discover' | 'native-cook',
    key: string,
    input: unknown,
    invoke: () => T | Promise<T>,
  ): T | Promise<T> => {
    assertPublicationOpen(signal);
    return workspaceTimingEnabled() ? timeAuthoredPackRecipe(stage, key, input, invoke) : invoke();
  };
  return rawCookers.map((cooker) => {
    const { discover, cacheIdentity, cacheScope } = cooker;
    // Memoize cache identity & scope identities within one single publication generation
    // so cooker state resolution, product cache lookup, and evidence capture share one hash pass.
    let cachedIdentity: ReturnType<NonNullable<NativeCooker['cacheIdentity']>> | undefined;
    const scopeIdentityMemo = new Map<string, Promise<string>>();
    const wrappedScope =
      cacheScope === undefined
        ? undefined
        : {
            of: cacheScope.of.bind(cacheScope),
            identity: (scope: readonly string[]) => {
              const memoKey = JSON.stringify(scope);
              let pending = scopeIdentityMemo.get(memoKey);
              if (pending === undefined) {
                pending = Promise.resolve().then(() => cacheScope.identity(scope));
                scopeIdentityMemo.set(memoKey, pending);
              }
              return pending;
            },
          };
    return {
      key: cooker.key,
      ...(cooker.concurrency === undefined ? {} : { concurrency: cooker.concurrency }),
      ...(cacheIdentity === undefined
        ? {}
        : {
            cacheIdentity: () => {
              cachedIdentity ??= cacheIdentity.call(cooker);
              return cachedIdentity;
            },
          }),
      ...(wrappedScope === undefined ? {} : { cacheScope: wrappedScope }),
      ...(discover === undefined
        ? {}
        : {
            discover: (input: unknown) =>
              runCookerStep('native-discover', cooker.key, input, () =>
                discover.call(cooker, input),
              ),
          }),
      // Drain an accepted cook, but do not start another output after close.
      cook: (input: unknown) =>
        runCookerStep('native-cook', cooker.key, input, () => cooker.cook(input)),
    };
  });
}

function parseDeclaredAssetGuids(
  raw: readonly PackIndexEntry[],
  sourceDeclarations: ReadonlyMap<string, ScanSourceDeclaration>,
): { readonly declaredGuids: readonly AssetGuid[]; readonly availableGuids: Set<string> } {
  const declaredGuids = [
    ...raw.map((entry) => entry.guid),
    ...[...sourceDeclarations.values()].flatMap((declaration) =>
      declaration.format === 'meta.json'
        ? declaration.value.subAssets.map((asset) => asset.guid)
        : [],
    ),
  ].map((guid) => {
    const parsed = AssetGuid.parse(guid);
    if (!parsed.ok) throw structuredPluginError(parsed.error);
    return parsed.value;
  });
  const availableGuids = new Set(declaredGuids.map((guid) => AssetGuid.format(guid).toLowerCase()));
  return { declaredGuids, availableGuids };
}

function indexPreviousOwnersByGuid(
  previousPublished: ReadonlyMap<string, PublishedAuthoredPackRecord>,
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [displayPath, record] of previousPublished) {
    for (const output of record.publication.outputs) {
      owners.set(output.guid.toLowerCase(), displayPath);
    }
    for (const output of record.runtimeOutputs) {
      owners.set(output.guid.toLowerCase(), displayPath);
    }
  }
  return owners;
}

async function isCachedPackStillClean(
  cached: PublishedAuthoredPackRecord | undefined,
  expectedKey: string | undefined,
  externalGuidRevisions: ReadonlyMap<string, string>,
  cookerState: ResolvedCookerCacheState,
): Promise<boolean> {
  if (cached === undefined || !cached.cacheable || cached.contentKey !== expectedKey) return false;
  for (const [guid, expectedRevision] of cached.externalSourceRevisions) {
    if (externalGuidRevisions.get(guid) !== expectedRevision) return false;
  }
  return cookerCacheMatches(cached, cookerState);
}

function packDependsOnDirtyOrRemovedOwner(
  displayPath: string,
  cached: PublishedAuthoredPackRecord,
  previousOwnerByGuid: ReadonlyMap<string, string>,
  currentInputPaths: ReadonlySet<string>,
  dirtySet: ReadonlySet<string>,
): boolean {
  for (const evidence of cached.publication.externalEvidence) {
    const guid = evidence.guid.toLowerCase();
    if (cached.externalSourceRevisions.has(guid)) continue;
    const owner = previousOwnerByGuid.get(guid);
    if (owner === undefined || owner === displayPath) continue;
    if (!currentInputPaths.has(owner)) return true;
    if ((evidence.usage === 'content' || evidence.usage === 'both') && dirtySet.has(owner)) {
      return true;
    }
  }
  return false;
}

async function partitionCleanAndDirtyPacks(
  packInputs: readonly ScriptablePackInput[],
  previousPublished: ReadonlyMap<string, PublishedAuthoredPackRecord>,
  contentKeys: ReadonlyMap<string, string>,
  externalGuidRevisions: ReadonlyMap<string, string>,
  cookerState: ResolvedCookerCacheState,
): Promise<{
  readonly cleanRecords: Map<string, PublishedAuthoredPackRecord>;
  readonly dirtySet: Set<string>;
  readonly previousOwnerByGuid: Map<string, string>;
}> {
  const cleanRecords = new Map<string, PublishedAuthoredPackRecord>();
  const dirtySet = new Set<string>();
  const previousOwnerByGuid = indexPreviousOwnersByGuid(previousPublished);
  const currentInputPaths = new Set(packInputs.map((input) => input.displaySourcePath));

  await Promise.all(
    packInputs.map(async (input) => {
      const displayPath = input.displaySourcePath;
      const cached = previousPublished.get(displayPath);
      const clean = await isCachedPackStillClean(
        cached,
        contentKeys.get(displayPath),
        externalGuidRevisions,
        cookerState,
      );
      if (clean && cached !== undefined) cleanRecords.set(displayPath, cached);
      else dirtySet.add(displayPath);
    }),
  );

  // Propagate content dependencies and removed-pack references to fixed point.
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const [displayPath, cached] of cleanRecords) {
      if (
        packDependsOnDirtyOrRemovedOwner(
          displayPath,
          cached,
          previousOwnerByGuid,
          currentInputPaths,
          dirtySet,
        )
      ) {
        cleanRecords.delete(displayPath);
        dirtySet.add(displayPath);
        propagated = true;
      }
    }
  }
  return { cleanRecords, dirtySet, previousOwnerByGuid };
}

function collectCleanPackContext(
  activeClean: ReadonlyMap<string, PublishedAuthoredPackRecord>,
  baseAvailableGuids: ReadonlySet<string>,
): {
  readonly cleanStagedOutputs: ScriptablePackStagedOutput[];
  readonly cleanAvailableGuids: Set<string>;
  readonly cleanAvailableKinds: Map<string, string>;
  readonly cleanSceneComponents: unknown[];
} {
  const cleanStagedOutputs: ScriptablePackStagedOutput[] = [];
  const cleanAvailableGuids = new Set(baseAvailableGuids);
  const cleanAvailableKinds = new Map<string, string>();
  const cleanSceneComponents: unknown[] = [];
  for (const record of activeClean.values()) {
    for (const output of record.stagedOutputs) cleanStagedOutputs.push(output);
    for (const output of record.publication.outputs) {
      const guid = output.guid.toLowerCase();
      cleanAvailableGuids.add(guid);
      cleanAvailableKinds.set(guid, output.kind);
    }
    for (const output of record.runtimeOutputs) {
      const guid = output.guid.toLowerCase();
      cleanAvailableGuids.add(guid);
      cleanAvailableKinds.set(guid, output.kind);
    }
    if (Array.isArray(record.sceneComponents) && record.sceneComponents.length > 0) {
      cleanSceneComponents.push(...record.sceneComponents);
    }
  }
  return { cleanStagedOutputs, cleanAvailableGuids, cleanAvailableKinds, cleanSceneComponents };
}

function attachSharedSceneComponents(
  sources: readonly ScriptablePackInput[],
  cleanSceneComponents: readonly unknown[],
): readonly ScriptablePackInput[] {
  const first = sources[0];
  if (cleanSceneComponents.length === 0 || first === undefined) return sources;
  const existing = Array.isArray(first.definition.sceneComponents)
    ? first.definition.sceneComponents
    : [];
  return [
    {
      ...first,
      definition: {
        ...first.definition,
        sceneComponents: [...cleanSceneComponents, ...existing] as never,
      },
    },
    ...sources.slice(1),
  ];
}

async function produceDirtyScriptableBatch(
  sources: readonly ScriptablePackInput[],
  context: AuthoredPackPublicationContext,
  cookers: readonly NativeCooker[] | undefined,
  assetSource: ReturnType<typeof createDeclaredPackAssetSnapshotSource>,
  maxConcurrency: number,
  cleanContext: ReturnType<typeof collectCleanPackContext>,
): Promise<ReadonlyMap<string, PreparedScriptablePack>> {
  const producingAt = performance.now();
  const timing = workspaceTimingEnabled() ? createAuthoredPackProgressTiming() : undefined;
  try {
    const prepared = await produceScriptablePackProducts({
      sources: attachSharedSceneComponents(sources, cleanContext.cleanSceneComponents),
      ...(context.opts.ddc?.buildCacheRoot === undefined
        ? {}
        : { buildCacheRoot: context.opts.ddc.buildCacheRoot }),
      ...(context.opts.ddc?.buildCacheSeedRoot === undefined
        ? {}
        : { buildCacheSeedRoot: context.opts.ddc.buildCacheSeedRoot }),
      ...(context.opts.ddc?.buildCacheSharedRoot === undefined
        ? {}
        : { buildCacheSharedRoot: context.opts.ddc.buildCacheSharedRoot }),
      ...(context.opts.ddc?.identityRoot === undefined
        ? {}
        : { cacheIdentityRoot: context.opts.ddc.identityRoot }),
      ...(cookers === undefined ? {} : { cookers }),
      ...(cleanContext.cleanStagedOutputs.length === 0
        ? {}
        : { declaredExternalOutputs: cleanContext.cleanStagedOutputs }),
      maxConcurrency,
      assetSource,
      availableGuids: cleanContext.cleanAvailableGuids,
      ...(cleanContext.cleanAvailableKinds.size === 0
        ? {}
        : { availableKinds: cleanContext.cleanAvailableKinds }),
      onProgress: (event) => {
        timing?.onProgress(event);
        context.onProgress?.(event);
      },
    });
    if (!prepared.ok) throw dynamicPluginError(prepared.error);
    if (timing === undefined) publicationTiming('produce-and-cook', producingAt);
    timing?.finish();
    return prepared.value;
  } catch (failure) {
    timing?.finish(failure);
    throw failure;
  }
}

async function finalizeDirtyMaterialGenerations(
  dirtyInputs: readonly ScriptablePackInput[],
  updatedInputs: readonly ScriptablePackInput[],
  prepared: ReadonlyMap<string, PreparedScriptablePack>,
  context: AuthoredPackPublicationContext,
  reproduce: (
    sources: readonly ScriptablePackInput[],
  ) => Promise<ReadonlyMap<string, PreparedScriptablePack>>,
): Promise<ReadonlyMap<string, PreparedScriptablePack>> {
  const materialCooker = context.opts.cookers?.find(({ key }) => key === 'material');
  if (materialCooker === undefined) return prepared;
  const changedMaterials = updatedInputs.filter(
    (input, index) =>
      input !== dirtyInputs[index] &&
      prepared
        .get(input.displaySourcePath)
        ?.publication.outputs.some(({ kind }) => kind === 'material'),
  );
  if (changedMaterials.length === 0) return prepared;
  if (materialCooker.publicationGeneration !== 'metadata-only') return reproduce(updatedInputs);
  const rebound = new Map(prepared);
  for (const input of changedMaterials) {
    const candidate = prepared.get(input.displaySourcePath);
    if (!candidate) throw new TypeError('missing prepared material Pack');
    const result = await rebindPreparedScriptablePack(input, candidate);
    if (!result.ok) throw dynamicPluginError(result.error);
    rebound.set(input.displaySourcePath, result.value);
  }
  return rebound;
}

async function runDirtyScriptablePass(
  dirtyInputs: readonly ScriptablePackInput[],
  activeClean: ReadonlyMap<string, PublishedAuthoredPackRecord>,
  options: {
    readonly context: AuthoredPackPublicationContext;
    readonly cookers: readonly NativeCooker[] | undefined;
    readonly assetSource: ReturnType<typeof createDeclaredPackAssetSnapshotSource>;
    readonly availableGuids: ReadonlySet<string>;
    readonly maxConcurrency: number;
    readonly sourceSnapshot: ScriptablePackSourceSnapshot;
  },
): Promise<ReadonlyMap<string, PreparedScriptablePack>> {
  if (dirtyInputs.length === 0) return new Map();
  const cleanContext = collectCleanPackContext(activeClean, options.availableGuids);
  const produce = (sources: readonly ScriptablePackInput[]) =>
    produceDirtyScriptableBatch(
      sources,
      options.context,
      options.cookers,
      options.assetSource,
      options.maxConcurrency,
      cleanContext,
    );
  const initialPrepared = await produce(dirtyInputs);
  const updatedInputs = dirtyInputs.map((input) => {
    const accepted = options.context.draft.authoredPublications.get(input.displaySourcePath);
    const probe = initialPrepared.get(input.displaySourcePath)?.publication;
    const publicationGeneration = selectAuthoredPublicationGeneration(accepted, probe);
    return publicationGeneration === input.publicationGeneration
      ? input
      : { ...input, publicationGeneration };
  });
  const prepared = await finalizeDirtyMaterialGenerations(
    dirtyInputs,
    updatedInputs,
    initialPrepared,
    options.context,
    produce,
  );
  if (updatedInputs.some((input, index) => input !== dirtyInputs[index])) {
    const current = await options.sourceSnapshot.verify();
    if (!current.ok) throw dynamicPluginError(current.error);
  }
  const finalPrepared = new Map<string, PreparedScriptablePack>();
  for (const input of updatedInputs) {
    const item = prepared.get(input.displaySourcePath);
    if (item === undefined) continue;
    finalPrepared.set(input.displaySourcePath, {
      ...item,
      publication: withAuthoredPublicationGeneration(item.publication, input.publicationGeneration),
    });
  }
  return finalPrepared;
}

function findBrokenCleanReferencePacks(
  packInputs: readonly ScriptablePackInput[],
  cleanRecords: ReadonlyMap<string, PublishedAuthoredPackRecord>,
  preparedDirty: ReadonlyMap<string, PreparedScriptablePack>,
  previousOwnerByGuid: ReadonlyMap<string, string>,
  dirtySet: ReadonlySet<string>,
): ScriptablePackInput[] {
  if (cleanRecords.size === 0) return [];
  const dirtyOutputKinds = new Map<string, string>();
  for (const prepared of preparedDirty.values()) {
    for (const output of prepared.publication.outputs) {
      dirtyOutputKinds.set(output.guid.toLowerCase(), output.kind);
    }
  }
  for (const input of packInputs) {
    if (!dirtySet.has(input.displaySourcePath) || input.subjectPackageId !== undefined) continue;
    for (const output of projectScriptablePackRuntimeOutputs(input.definition)) {
      dirtyOutputKinds.set(output.guid.toLowerCase(), output.kind);
    }
  }
  const broken: ScriptablePackInput[] = [];
  for (const input of packInputs) {
    const cached = cleanRecords.get(input.displaySourcePath);
    if (cached === undefined) continue;
    const hasMissingRef = cached.publication.externalEvidence.some((evidence) => {
      const guid = evidence.guid.toLowerCase();
      if (cached.externalSourceRevisions.has(guid)) return false;
      const previousOwner = previousOwnerByGuid.get(guid);
      return (
        previousOwner !== undefined && dirtySet.has(previousOwner) && !dirtyOutputKinds.has(guid)
      );
    });
    if (hasMissingRef) broken.push(input);
  }
  return broken;
}

async function createPublishedPackRecord(
  input: ScriptablePackInput,
  prepared: PreparedScriptablePack,
  publication: AssetPublicationEnvelope,
  staged: StagedDevPackResult,
  catalogEntries: readonly PackIndexEntry[],
  externalGuidRevisions: ReadonlyMap<string, string>,
  cookerState: ResolvedCookerCacheState,
  contentKey: string,
): Promise<PublishedAuthoredPackRecord> {
  const externalRevs = new Map<string, string>();
  for (const evidence of publication.externalEvidence) {
    const guid = evidence.guid.toLowerCase();
    const rev = externalGuidRevisions.get(guid);
    if (rev !== undefined) externalRevs.set(guid, rev);
  }
  const cookerEvidence = await captureCookerCacheEvidence(prepared, cookerState);
  return {
    contentKey,
    displaySourcePath: input.displaySourcePath,
    sourcePath: input.sourcePath,
    immutable: isImmutablePackagePath(input.sourcePath),
    cacheable: cookerEvidence.cacheable,
    packageUrl: prepared.finalized.packageUrl,
    publication,
    revision: prepared.revision,
    refs: new Map(publication.outputs.map(({ guid, refs }) => [guid.toLowerCase(), refs])),
    receipts: staged.receipts,
    catalogEntries,
    packageBody: staged.packageBody,
    artifactBodies: staged.artifactBodies,
    stagedOutputs: prepared.product.stagedOutputs,
    externalSourceRevisions: externalRevs,
    cookerKeys: cookerState.keys,
    cookerIdentities: cookerEvidence.cookerIdentities,
    cookerScopes: cookerEvidence.cookerScopes,
    cookerScopeIdentities: cookerEvidence.cookerScopeIdentities,
    runtimeOutputs:
      input.subjectPackageId === undefined
        ? projectScriptablePackRuntimeOutputs(input.definition)
        : [],
    sceneComponents: input.definition.sceneComponents,
  };
}

function restoreCleanPublishedPack(
  cached: PublishedAuthoredPackRecord,
  context: AuthoredPackPublicationContext,
  accept: (publication: AssetPublicationEnvelope) => void,
  packages: Map<string, StagedPackageProjection>,
  dynamicPackEntries: PackIndexEntry[],
): void {
  accept(cached.publication);
  context.draft.metaPackBodies.set(cached.packageUrl, cached.packageBody);
  for (const [artifactPath, artifactBody] of cached.artifactBodies) {
    context.draft.devArtifactBodies.set(artifactPath, artifactBody);
  }
  packages.set(cached.packageUrl, {
    publication: cached.publication,
    revision: cached.revision,
    refs: cached.refs,
    receipts: cached.receipts,
    projection: context.currentProjection,
  });
  dynamicPackEntries.push(...cached.catalogEntries);
}

async function publishScriptableDevPacks(
  packInputs: readonly ScriptablePackInput[],
  options: {
    readonly context: AuthoredPackPublicationContext;
    readonly scopeId: string;
    readonly cookers: readonly NativeCooker[] | undefined;
    readonly declaredGuids: readonly AssetGuid[];
    readonly availableGuids: ReadonlySet<string>;
    readonly externalGuidRevisions: ReadonlyMap<string, string>;
    readonly maxConcurrency: number;
    readonly sourceSnapshot: ScriptablePackSourceSnapshot;
    readonly previousPublished: ReadonlyMap<string, PublishedAuthoredPackRecord>;
    readonly nextPublished: Map<string, PublishedAuthoredPackRecord>;
    readonly accept: (publication: AssetPublicationEnvelope) => void;
    readonly packages: Map<string, StagedPackageProjection>;
    readonly dynamicPackEntries: PackIndexEntry[];
    readonly stage: (
      url: string,
      prepared: Pick<PreparedScriptablePack, 'product' | 'finalized' | 'revision'>,
      publication: AssetPublicationEnvelope,
      delivery?: 'direct',
    ) => Promise<StagedDevPackResult>;
  },
): Promise<void> {
  const { context, previousPublished, nextPublished, externalGuidRevisions } = options;
  const cookerState = await resolveCookerCacheState(context.opts.cookers);
  const contentKeys = new Map(
    packInputs.map((input) => [
      input.displaySourcePath,
      inputContentKey(input, options.scopeId, context.opts.enginePackageRoot),
    ]),
  );
  const { cleanRecords, dirtySet, previousOwnerByGuid } = await partitionCleanAndDirtyPacks(
    packInputs,
    previousPublished,
    contentKeys,
    externalGuidRevisions,
    cookerState,
  );
  // Retire stale metaPackBodies for dirty or removed dynamic packs only.
  for (const entry of context.previousCatalogEntries ?? []) {
    if (entry.provenance?.provider === 'pack-ts' && entry.execution === 'cooked') {
      if (!cleanRecords.has(entry.sourcePath))
        context.draft.metaPackBodies.delete(entry.packageUrl);
    }
  }
  const assetSource = createDeclaredPackAssetSnapshotSource(
    context.sourceDeclarations,
    options.cookers ?? [],
    options.declaredGuids,
    { importerRegistry: context.importerRegistry, fsForImport: context.fsForImport },
  );
  const passOptions = {
    context,
    cookers: options.cookers,
    assetSource,
    availableGuids: options.availableGuids,
    maxConcurrency: options.maxConcurrency,
    sourceSnapshot: options.sourceSnapshot,
  };
  const dirtyInputs = packInputs.filter((input) => dirtySet.has(input.displaySourcePath));
  let preparedDirty = await runDirtyScriptablePass(dirtyInputs, cleanRecords, passOptions);
  if (dirtyInputs.length > 0) {
    const newlyDirty = findBrokenCleanReferencePacks(
      packInputs,
      cleanRecords,
      preparedDirty,
      previousOwnerByGuid,
      dirtySet,
    );
    if (newlyDirty.length > 0) {
      for (const input of newlyDirty) {
        cleanRecords.delete(input.displaySourcePath);
        dirtySet.add(input.displaySourcePath);
        const prev = previousPublished.get(input.displaySourcePath);
        if (prev !== undefined) context.draft.metaPackBodies.delete(prev.packageUrl);
      }
      preparedDirty = await runDirtyScriptablePass(
        packInputs.filter((input) => dirtySet.has(input.displaySourcePath)),
        cleanRecords,
        passOptions,
      );
    }
  }
  for (const input of packInputs) {
    assertPublicationOpen(context.signal);
    const cached = cleanRecords.get(input.displaySourcePath);
    if (cached !== undefined) {
      restoreCleanPublishedPack(
        cached,
        context,
        options.accept,
        options.packages,
        options.dynamicPackEntries,
      );
      nextPublished.set(input.displaySourcePath, cached);
      continue;
    }
    const prepared = preparedDirty.get(input.displaySourcePath);
    if (prepared === undefined) {
      throw structuredPluginError({
        code: 'catalog-declaration-missing',
        expected: 'the dynamic Pack generation to retain every current source subject',
        hint: 'rerun the source inventory and rebuild the accepted generation',
        detail: { stage: 'scan', sourcePath: input.sourcePath },
      });
    }
    const publication = preserveAcceptedPublicationGeneration(
      prepared.publication,
      context.draft.authoredPublications.get(input.displaySourcePath),
    );
    const staged = await options.stage(prepared.finalized.packageUrl, prepared, publication);
    const catalogEntries = projectPackBuildCatalog(
      prepared.product,
      input.displaySourcePath,
      input.subjectPackageId ?? input.definition.packageId,
      prepared.finalized.packageUrl,
    );
    options.dynamicPackEntries.push(...catalogEntries);
    nextPublished.set(
      input.displaySourcePath,
      await createPublishedPackRecord(
        input,
        prepared,
        publication,
        staged,
        catalogEntries,
        externalGuidRevisions,
        cookerState,
        contentKeys.get(input.displaySourcePath) ?? '',
      ),
    );
  }
}

async function publishDirectDevPacks(
  raw: readonly PackIndexEntry[],
  context: AuthoredPackPublicationContext,
  availableGuids: ReadonlySet<string>,
  dynamicPackEntries: readonly PackIndexEntry[],
  packages: ReadonlyMap<string, StagedPackageProjection>,
  stage: (
    url: string,
    prepared: Pick<PreparedScriptablePack, 'product' | 'finalized' | 'revision'>,
    publication: AssetPublicationEnvelope,
    delivery?: 'direct',
  ) => Promise<StagedDevPackResult>,
): Promise<void> {
  for (const entry of raw) {
    assertPublicationOpen(context.signal);
    if (
      !entry.packageUrl.endsWith('.pack.json') ||
      entry.packageUrl.includes(DEV_PACK_PREFIX) ||
      packages.has(entry.packageUrl)
    ) {
      continue;
    }
    const sourceDeclaration = sourceDeclarationForCatalogPath(
      entry.sourcePath,
      context.sourceDeclarations,
      context.opts.sourceIdentityFor,
    );
    const sourcePath = sourceDeclaration?.sourcePath ?? resolve(process.cwd(), entry.sourcePath);
    const declaration = sourceDeclaration?.declaration;
    if (declaration?.format !== 'pack.json') {
      throw structuredPluginError({
        code: 'catalog-declaration-missing',
        expected: 'the scanner inventory to contain the authored Pack declaration',
        hint: 'rerun Pack inventory and publish only the accepted declaration set',
        detail: { stage: 'scan', sourcePath },
      });
    }
    if (declaration.value.format !== 'direct') continue;
    const projected = projectDirectPackJson(declaration.value);
    const preparingAt = performance.now();
    const prepared = await prepareDirectPackTransport({
      projected,
      sourcePath,
      displaySourcePath: entry.sourcePath,
      sourceRevision: declaration.sourceRevision,
      availableGuids: new Set([
        ...availableGuids,
        ...dynamicPackEntries.map((candidate) => candidate.guid),
        ...declaredRuntimePackGuids(context.sourceDeclarations.values()),
      ]),
      ...(context.opts.cookers === undefined ? {} : { cookers: context.opts.cookers }),
      policy: {
        base: '/',
        packagePath: `__forgeax-ddc/${projected.packageId}${RUNTIME_PACK_SUFFIX}`,
        artifactPath: (assetGuid, key) => `${assetGuid}/${key}.bin`,
        sink: () => {},
      },
    });
    publicationTiming('direct-pack', preparingAt, sourcePath);
    if (!prepared.ok) throw dynamicPluginError(prepared.error);
    const generation =
      (context.draft.authoredPublications.get(entry.sourcePath)?.generation ?? 0) + 1;
    const publication = preserveAcceptedPublicationGeneration(
      projectPreparedPackPublication(prepared.value, entry.sourcePath, generation),
      context.draft.authoredPublications.get(entry.sourcePath),
    );
    await stage(entry.packageUrl, prepared.value, publication, 'direct');
  }
}

function projectPublishedCatalogEntries(
  raw: readonly PackIndexEntry[],
  dynamicPackEntries: readonly PackIndexEntry[],
  packages: ReadonlyMap<string, StagedPackageProjection>,
  directProjection: Record<string, unknown>,
): PackIndexEntry[] {
  return [...raw, ...dynamicPackEntries].map((entry) => {
    const pkg = packages.get(entry.packageUrl);
    if (pkg === undefined) return entry;
    const { publication, receipts, revision, projection } = pkg;
    const packageUrl = publication.current?.packageUrl ?? entry.packageUrl;
    const guid = entry.guid.toLowerCase();
    const refs = pkg.refs.get(guid);
    if (refs === undefined) return { ...entry, packageUrl, publication, ...directProjection };
    const cookReceiptUrl = receipts.get(guid);
    return {
      ...entry,
      packageUrl,
      ...projection,
      publication,
      refs,
      ...(cookReceiptUrl === undefined ? {} : { cookReceiptUrl }),
      ...(revision === undefined ? {} : { revision }),
    };
  });
}

async function publishWithExecutors(
  raw: readonly PackIndexEntry[],
  context: AuthoredPackPublicationContext,
  executors: ScriptablePackModuleExecutorPool,
  maxConcurrency: number,
): Promise<PackIndexEntry[]> {
  assertPublicationOpen(context.signal);
  const { draft } = context;
  const scopeId = context.scopeId ?? 'asset-runtime';
  // The candidate is replaced atomically with its routes and Catalog. Retain
  // generation fences for authored paths that disappear and later return.
  const publications = new Map(draft.authoredPublications);
  const previousPublished =
    draft.publishedAuthoredPacks ?? new Map<string, PublishedAuthoredPackRecord>();
  const nextPublished = new Map<string, PublishedAuthoredPackRecord>();
  const accept = (publication: AssetPublicationEnvelope) => {
    validateAuthoredPublication(
      publication,
      draft.authoredPublications.get(publication.sourcePath),
    );
    publications.set(publication.sourcePath, publication);
  };
  const cookers = wrapAuthoredCookers(context.opts.cookers, context.signal);
  const packages = new Map<string, StagedPackageProjection>();
  const stage = async (
    url: string,
    prepared: Pick<PreparedScriptablePack, 'product' | 'finalized' | 'revision'>,
    publication: AssetPublicationEnvelope,
    delivery?: 'direct',
  ): Promise<StagedDevPackResult> => {
    accept(publication);
    const staged = await stageDevPack(context, prepared, publication, delivery);
    packages.set(url, {
      publication,
      revision: prepared.revision,
      refs: new Map(publication.outputs.map(({ guid, refs }) => [guid.toLowerCase(), refs])),
      receipts: staged.receipts,
      projection:
        delivery === 'direct' ? context.authoredCookedProjection : context.currentProjection,
    });
    return staged;
  };
  const dynamicPackEntries: PackIndexEntry[] = [];
  const { declaredGuids, availableGuids } = parseDeclaredAssetGuids(
    raw,
    context.sourceDeclarations,
  );
  const externalGuidRevisions = collectExternalGuidRevisions(context.sourceDeclarations);
  const sourceSnapshot = createScriptablePackSourceSnapshot();
  const packInputs = packDevInputs(
    context,
    (displaySourcePath) => draft.authoredPublications.get(displaySourcePath)?.generation ?? 1,
    context.opts.sourceIdentityFor,
    executors,
    context.opts.enginePackageRoot,
    sourceSnapshot,
  );
  if (packInputs.length > 0) {
    await publishScriptableDevPacks(packInputs, {
      context,
      scopeId,
      cookers,
      declaredGuids,
      availableGuids,
      externalGuidRevisions,
      maxConcurrency,
      sourceSnapshot,
      previousPublished,
      nextPublished,
      accept,
      packages,
      dynamicPackEntries,
      stage,
    });
  }
  await publishDirectDevPacks(raw, context, availableGuids, dynamicPackEntries, packages, stage);
  assertPublicationOpen(context.signal);
  const projected = projectPublishedCatalogEntries(
    raw,
    dynamicPackEntries,
    packages,
    context.directProjection,
  );
  draft.authoredPublications = publications;
  draft.publishedAuthoredPacks = nextPublished;
  return projected;
}

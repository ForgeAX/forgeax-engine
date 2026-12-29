import { relative, resolve } from 'node:path';
import {
  catalogImporterPolicyFor,
  containsSourcePackageError,
  type ProducerReadiness,
  parseProducerReadiness,
} from '@forgeax/engine-import';
import {
  buildCatalogProjection,
  type CatalogBuildResult,
  type CatalogProducerVisibility,
  calculateCatalogDelta,
  createPackScanCache,
  metaPathForGuid,
  STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS,
} from '@forgeax/engine-pack/build';
import { declaredSourceGuids } from '@forgeax/engine-pack/scanner';
import {
  createScriptablePackMetadataCache,
  createScriptablePackSourceSnapshot,
  type ScriptablePackModuleExecutorPool,
  type ScriptablePackSourceSnapshot,
} from '@forgeax/engine-pack/source-node';
import {
  err,
  ok,
  type PackIndexEntry,
  type Result,
  type RuntimeAssetBinding,
} from '@forgeax/engine-types';
import { createPluginPackFailure, logWorkspaceTiming } from '../errors.js';
import {
  createProductionSession,
  type ProductionDeclaration,
  type ProductionRunResult,
  type ProductionSession,
} from '../production/session.js';
import type { DevSession } from './dev-session.js';
import type { PreparedMetaImport } from './meta-import.js';
import type {
  PluginServerCallbacks,
  PluginServerProjectionState,
  PluginServerRouteCallbacks,
  PluginServerState,
} from './plugin-server.js';
import { isMaterializedDevRow, projectCatalogSourceFailure } from './transport-routes.js';

type CatalogInventory = CatalogBuildResult;
const MAX_PENDING_META_PREPARATIONS = 4;
const MAX_ACTIVE_META_PREPARATIONS = 3;

interface ProductionGenerationState {
  inventory: CatalogInventory | undefined;
  candidate: PluginServerProjectionState | undefined;
  authoredPublished: boolean;
  metaPreparation: ReturnType<typeof prepareMetaImports> | undefined;
}

/** Overlap detached product preparation while admitting Catalog rows in declaration order. */
function prepareMetaImports(
  declarations: readonly ProductionDeclaration[],
  inventory: CatalogInventory,
  createTask: NonNullable<PluginServerCallbacks['metaImportPreparation']>,
  signal: AbortSignal,
  onStart: (sourcePath: string) => void,
) {
  const queue = declarations
    .flatMap(({ format, sourcePath }) => {
      const meta = sourcePath === undefined ? undefined : inventory.declarations.get(sourcePath);
      if (format !== 'meta.json' || sourcePath === undefined || meta === undefined) return [];
      const prepare = createTask(sourcePath, meta, signal);
      return prepare === undefined ? [] : [{ sourcePath, prepare }];
    })
    .values();
  const active = new Map<string, Promise<Result<PreparedMetaImport, unknown>>>();
  let running = 0;
  let draining = false;
  const fill = (): void => {
    // Leave cooker capacity for authored Packs and bound retained products.
    while (
      !draining &&
      !signal.aborted &&
      running < MAX_ACTIVE_META_PREPARATIONS &&
      active.size < MAX_PENDING_META_PREPARATIONS
    ) {
      const next = queue.next();
      if (next.done) return;
      const { sourcePath, prepare } = next.value;
      running++;
      active.set(
        sourcePath,
        Promise.resolve()
          .then(async (): Promise<Result<PreparedMetaImport, unknown>> => {
            if (signal.aborted) return err(signal.reason);
            onStart(sourcePath);
            return ok(await prepare());
          })
          .catch((error: unknown) => err(error))
          .finally(() => {
            running--;
            fill();
          }),
      );
    }
  };
  fill();
  return {
    async take(path: string): Promise<PreparedMetaImport | undefined> {
      const preparation = active.get(path);
      if (preparation === undefined) return undefined;
      const result = await preparation;
      active.delete(path);
      fill();
      if (!result.ok) throw result.error;
      return result.value;
    },
    async drain(): Promise<void> {
      draining = true;
      await Promise.all(active.values());
      active.clear();
    },
  };
}

function projectAcceptedEntries(
  raw: readonly PackIndexEntry[],
  accepted: readonly PackIndexEntry[],
  appendMissing = false,
): readonly PackIndexEntry[] {
  // Authored publication handles all Packs once. Later declarations have no
  // delta: retain the expanded catalog instead of walking and allocating it
  // again for every already-published Pack.
  if (accepted.length === 0) return raw;
  const acceptedByGuid = new Map(
    accepted.map((entry) => [entry.guid.toLowerCase(), entry] as const),
  );
  const projected = raw.map((entry) => acceptedByGuid.get(entry.guid.toLowerCase()) ?? entry);
  if (!appendMissing) return projected;
  const seen = new Set(projected.map((entry) => entry.guid.toLowerCase()));
  for (const entry of accepted) {
    const key = entry.guid.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    projected.push(entry);
  }
  return projected;
}

function declarationsForInventory(inventory: CatalogInventory): readonly ProductionDeclaration[] {
  return [...inventory.sourceDeclarations.values()].flatMap((sourceDeclaration) => {
    if (
      sourceDeclaration.format === 'meta.json' &&
      !inventory.declarations.has(sourceDeclaration.sourcePath)
    ) {
      return [];
    }
    const sourceKey = relative(process.cwd(), sourceDeclaration.sourcePath).replace(/\\/g, '/');
    const guids = declaredSourceGuids(sourceDeclaration);
    return [
      {
        sourceKey,
        sourcePath: sourceDeclaration.sourcePath,
        guids,
        format: sourceDeclaration.format,
      },
    ];
  });
}

export interface ProductionBridge {
  readonly session: ProductionSession<ProductionGenerationState>;
  readonly inventoryForRequest: (
    initial: boolean,
    session?: ProductionSession<ProductionGenerationState>,
  ) => Promise<CatalogInventory>;
  readonly invalidateScanPaths: (paths: Iterable<string>) => void;
  readonly replaceSession: () => ProductionSession<ProductionGenerationState>;
}

interface ProductionBridgeContext {
  readonly onProgress?: import('../plugin-contract.js').PluginPackOptions['onProgress'];
  readonly enginePackageRoot?: string | undefined;
  readonly producerReadiness?: ProducerReadiness | undefined;
  readonly takeInitialSourceSnapshot?: (() => ScriptablePackSourceSnapshot | undefined) | undefined;
  readonly ignorePath?: ((path: string) => boolean) | undefined;
  /** Host-owned projection from physical paths to stable catalog identities. */
  readonly sourceIdentityFor?: ((sourcePath: string) => string) | undefined;
  readonly transportBase: () => string | undefined;
  readonly registeredImporterKeys: ReadonlySet<string>;
  readonly catalogVisibility: CatalogProducerVisibility;
  readonly runtimeBinding: () => RuntimeAssetBinding | undefined;
  readonly roots: () => readonly string[];
  readonly state: PluginServerState;
  readonly callbacks: PluginServerCallbacks;
  readonly scriptablePackExecutors?: () => ScriptablePackModuleExecutorPool;
}

function metaAlreadyMaterialized(
  guids: readonly string[],
  state: PluginServerState,
  callbacks: PluginServerCallbacks,
  repairTransport: boolean,
): boolean {
  return (
    guids[0] !== undefined &&
    guids.every((guid) =>
      state.catalogProjection.entries.some(
        (row) => row.guid.toLowerCase() === guid.toLowerCase() && isMaterializedDevRow(row, state),
      ),
    ) &&
    (!repairTransport || callbacks.metaTransportReady(guids[0]))
  );
}

export function createProductionBridge(context: ProductionBridgeContext): ProductionBridge {
  const {
    producerReadiness,
    enginePackageRoot,
    takeInitialSourceSnapshot,
    ignorePath,
    sourceIdentityFor,
    transportBase,
    registeredImporterKeys,
    catalogVisibility,
    runtimeBinding,
    roots,
    state,
    callbacks,
    scriptablePackExecutors,
  } = context;
  const readiness = parseProducerReadiness(producerReadiness);
  const scanCache = createPackScanCache();
  const metadataCache = createScriptablePackMetadataCache();
  let startupSnapshot = takeInitialSourceSnapshot;
  const startupTiming = (
    stage: string,
    startedAt: number,
    detail: Record<string, unknown> = {},
  ): void =>
    logWorkspaceTiming('[forgeax.pack-startup.timing]', {
      stage,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...detail,
    });
  const createCandidateState = (
    catalogProjection: CatalogInventory,
  ): PluginServerProjectionState => {
    return {
      catalogProjection,
      metaPackBodies: new Map(state.metaPackBodies),
      // Producers replace entries; published bodies are immutable. Keep their
      // identity so unrelated lazy imports reuse prepared HTTP representations.
      devArtifactBodies: new Map(state.devArtifactBodies),
      authoredPublications: state.authoredPublications,
      publishedAuthoredPacks: state.publishedAuthoredPacks ?? new Map(),
      pendingImportPublications: new Map(),
    };
  };

  let progressGeneration = 0;
  let sessionRevision = 0;
  const createSession = (): ProductionSession<ProductionGenerationState> => {
    const revision = ++sessionRevision;
    let observedGeneration = progressGeneration;
    let producerGeneration: number | undefined;
    const observeGeneration = (generation: number): void => {
      if (producerGeneration === generation) return;
      producerGeneration = generation;
      observedGeneration = ++progressGeneration;
    };
    const observe = (event: import('../plugin-contract.js').PluginPackProgress): void => {
      if (revision !== sessionRevision) return;
      try {
        context.onProgress?.(event);
      } catch {
        // Presentation observers cannot reject an authoritative publication.
      }
    };
    const stage = (
      value: 'inventory' | 'publish' | 'ready' | 'failed' | 'cancelled',
      error?: unknown,
    ) =>
      observe({
        generation: observedGeneration,
        kind: 'stage',
        stage: value,
        ...(error === undefined ? {} : { error }),
      });
    const sourceProgress = (
      signal: AbortSignal,
      source: import('../plugin-contract.js').PluginPackSourceProgress,
    ): void => {
      if (!signal.aborted) observe({ generation: observedGeneration, kind: 'source', source });
    };
    return createProductionSession<ProductionGenerationState>({
      serial: true,
      sourceKeys: () => [...roots()],
      createState: ({ acceptedState, intent }) => ({
        inventory: acceptedState?.inventory,
        authoredPublished: false,
        metaPreparation: undefined,
        candidate:
          intent === 'materialize' ? createCandidateState(state.catalogProjection) : undefined,
      }),
      inventory: async ({ generation, sourceKeys, signal, state: generationState }) => {
        observeGeneration(generation);
        stage('inventory');
        if (!readiness.ok) throw readiness.error;
        const inventoryStartedAt = performance.now();
        // The preparation snapshot is a one-shot candidate. Its scanner
        // verification rejects any intervening edit; a retry observes disk anew.
        const handedOffSnapshot = startupSnapshot?.();
        startupSnapshot = undefined;
        const sourceSnapshot =
          handedOffSnapshot ?? createScriptablePackSourceSnapshot({ metadataCache });
        const scanOptions = {
          // Catalog inventory needs source metadata only. Authored publication
          // reacquires a fresh build lease for every producer pass.
          scriptablePack: {
            ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS,
            metadataOnly: true,
            ...(enginePackageRoot === undefined
              ? {}
              : { packageBinding: { name: '@forgeax/engine', root: enginePackageRoot } }),
            sourceSnapshot,
          },
          scanCache,
          ...(scriptablePackExecutors === undefined
            ? {}
            : { executors: scriptablePackExecutors() }),
          ...(ignorePath === undefined ? {} : { ignorePath }),
        };
        const inventory = await buildCatalogProjection(sourceKeys, {
          base: transportBase() ?? '/',
          importerPolicy: catalogImporterPolicyFor(registeredImporterKeys),
          scanOptions,
          visibility: catalogVisibility,
          ...(sourceIdentityFor === undefined ? {} : { sourceIdentityFor }),
        });
        startupTiming('inventory-total', inventoryStartedAt, {
          rootCount: sourceKeys.length,
          entryCount: inventory.entries.length,
          declarationCount: inventory.sourceDeclarations.size,
        });
        // A degraded scan is never an accepted production inventory, including
        // startup. Repair must publish a complete authoritative generation.
        if (inventory.authority !== 'authoritative') {
          throw createPluginPackFailure({
            code: 'scan-failed',
            expected: 'an authoritative Catalog projection before publishing a generation',
            hint: 'inspect catalog diagnostics, repair the root, rebuild, and retry',
            detail: { stage: 'scan', subject: 'catalog' },
            cause: inventory.diagnostics,
          });
        }
        generationState.inventory = inventory;
        generationState.candidate = createCandidateState({
          ...inventory,
          entries: projectAcceptedEntries(inventory.entries, state.catalogProjection.entries),
        });
        const declarations = declarationsForInventory(inventory);
        if (readiness.value === 'before-consume' && callbacks.metaImportPreparation !== undefined)
          generationState.metaPreparation = prepareMetaImports(
            declarations,
            inventory,
            callbacks.metaImportPreparation,
            signal,
            (sourcePath) =>
              sourceProgress(signal, { phase: 'import', sourcePath, completed: 0, total: 1 }),
          );
        return declarations;
      },
      produce: async ({
        generation,
        declaration,
        intent,
        repairTransport,
        signal,
        state: generationState,
      }) => {
        observeGeneration(generation);
        const inventory = generationState.inventory;
        const candidate = generationState.candidate;
        if (inventory === undefined || candidate === undefined) {
          throw createPluginPackFailure({
            code: 'produce-failed',
            expected: 'the production generation to retain its inventory declaration',
            hint: 'repair the generation candidate lifetime and retry the rebuild',
            detail: { stage: 'produce', subject: `generation:${generation}` },
          });
        }
        let producedEntries: readonly PackIndexEntry[] = [];
        if (declaration.format === 'meta.json') {
          if (!readiness.ok) throw readiness.error;
          if (intent === 'attempt' && readiness.value === 'on-demand') return;
          if (
            intent === 'materialize' &&
            metaAlreadyMaterialized(declaration.guids, state, callbacks, repairTransport)
          )
            return;
        }
        try {
          if (declaration.format === 'meta.json') {
            const metaPath =
              declaration.sourcePath ?? resolve(process.cwd(), declaration.sourceKey);
            const producerStartedAt = performance.now();
            sourceProgress(signal, {
              phase: 'import',
              sourcePath: metaPath,
              completed: 0,
              total: 1,
            });
            try {
              await callbacks.ensureMetaImport(
                metaPath,
                inventory.declarations.get(metaPath),
                signal,
                candidate,
                runtimeBinding(),
                await generationState.metaPreparation?.take(metaPath),
              );
              sourceProgress(signal, {
                phase: 'ready',
                sourcePath: metaPath,
                completed: 1,
                total: 1,
              });
            } finally {
              startupTiming('meta-import', producerStartedAt, {
                generation,
                sourceKey: declaration.sourceKey,
              });
            }
          } else if (
            (declaration.format === 'pack.json' || declaration.format === 'pack.ts') &&
            !generationState.authoredPublished
          ) {
            generationState.authoredPublished = true;
            const producerStartedAt = performance.now();
            try {
              producedEntries = await callbacks.publishAuthoredDevPacks(
                inventory.entries.filter(
                  (entry) =>
                    entry.sourcePath.endsWith('.pack.json') ||
                    entry.sourcePath.endsWith('.pack.ts'),
                ),
                candidate,
                signal,
                runtimeBinding(),
                (source) => sourceProgress(signal, source),
              );
            } finally {
              startupTiming('authored-pack-publication', producerStartedAt, {
                generation,
                scope: 'all-authored-packs',
                triggerSourceKey: declaration.sourceKey,
              });
            }
          }
        } catch (error) {
          // A malformed external source is one failed producer row, not a
          // reason to discard unrelated declarations in the same generation.
          // Authored Pack failures retain their existing all-or-nothing route.
          if (
            declaration.format !== 'meta.json' ||
            signal.aborted ||
            !containsSourcePackageError(error)
          ) {
            throw error;
          }
          const declarationMeta =
            declaration.sourcePath === undefined
              ? undefined
              : inventory.declarations.get(declaration.sourcePath);
          const sourcePath =
            declarationMeta?.source ?? declaration.sourcePath ?? declaration.sourceKey;
          const affectedGuids =
            declaration.guids.length > 0
              ? declaration.guids
              : inventory.entries
                  .filter((entry) => entry.sourcePath === sourcePath)
                  .map((entry) => entry.guid);
          candidate.catalogProjection = projectCatalogSourceFailure(
            candidate.catalogProjection,
            error,
            affectedGuids,
            sourcePath,
            declaration.sourcePath,
          ).catalog;
          return;
        }
        if (producedEntries.length === 0) return;
        const candidateEntries = projectAcceptedEntries(
          candidate.catalogProjection.entries,
          producedEntries,
          true,
        );
        candidate.catalogProjection = { ...inventory, entries: candidateEntries };
      },
      publish: async ({ generation, intent, signal, state: generationState }) => {
        if (signal.aborted) return;
        observeGeneration(generation);
        stage('publish');
        await generationState.metaPreparation?.drain();
        generationState.metaPreparation = undefined;
        const publishStartedAt = performance.now();
        const inventory = generationState.inventory;
        const candidate = generationState.candidate;
        if (inventory === undefined || candidate === undefined) {
          throw createPluginPackFailure({
            code: 'commit-failed',
            expected: 'the accepted production candidate to retain its Catalog projection',
            hint: 'repair the generation candidate lifetime and retry the rebuild',
            detail: { stage: 'commit', subject: `generation:${generation}` },
          });
        }
        try {
          await callbacks.commitGeneration(candidate, signal);
        } finally {
          startupTiming('generation-commit', publishStartedAt, { generation });
        }
        if (signal.aborted) return;
        const previous = state.catalogProjection.entries;
        Object.assign(state, candidate);
        generationState.candidate = undefined;
        if (intent === 'materialize' && previous !== state.catalogProjection.entries) {
          const delta = calculateCatalogDelta(previous, state.catalogProjection.entries);
          if (delta !== undefined) callbacks.publishMaterializedCatalog(delta);
        }
        stage('ready');
      },
      discard: async ({ state: generationState, error }) => {
        stage(error === undefined ? 'cancelled' : 'failed', error);
        await generationState.metaPreparation?.drain();
        generationState.metaPreparation = undefined;
      },
    });
  };

  let session = createSession();
  return {
    get session() {
      return session;
    },
    inventoryForRequest: async (initial, requestedSession = session) => {
      const requestStartedAt = performance.now();
      const result = initial
        ? await requestedSession.start()
        : await requestedSession.rebuild(roots().map((sourceKey) => ({ sourceKey })));
      startupTiming(initial ? 'production-start' : 'production-rebuild', requestStartedAt, {
        generation: result.generation,
        status: result.status,
      });
      if (result.status === 'failed') throw result.error;
      if (result.status === 'stale') {
        throw createPluginPackFailure({
          code: 'stale-generation',
          expected: 'the requested Catalog generation to remain current',
          hint: 'retry the rebuild after the active generation settles',
          detail: { stage: 'scan', subject: `generation:${result.generation}` },
        });
      }
      const inventory = requestedSession.acceptedState()?.inventory;
      if (inventory === undefined) {
        throw createPluginPackFailure({
          code: 'scan-failed',
          expected: 'the accepted ProductionSession to retain its inventory snapshot',
          hint: 'repair the production candidate lifetime and retry the rebuild',
          detail: { stage: 'scan', subject: `generation:${result.generation}` },
        });
      }
      return inventory;
    },
    invalidateScanPaths: (paths) => {
      scanCache.invalidate(paths);
    },
    replaceSession: () => {
      scanCache.clear();
      metadataCache.clear();
      session = createSession();
      return session;
    },
  };
}

interface ProductionRouteBridgeContext {
  readonly callbacks: PluginServerCallbacks;
  readonly activeDevSession: DevSession;
  readonly roots: readonly string[];
  readonly producerReadiness?: ProducerReadiness | undefined;
  readonly state: PluginServerState;
}

function containsFailureCode(error: unknown, code: string, seen = new Set<unknown>()): boolean {
  if (error === null || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  const failure = error as { readonly code?: unknown; readonly cause?: unknown };
  return failure.code === code || containsFailureCode(failure.cause, code, seen);
}

export function createProductionRouteBridge(
  context: ProductionRouteBridgeContext,
): PluginServerRouteCallbacks {
  const { callbacks, activeDevSession, roots, producerReadiness, state } = context;
  const acceptedEntries = (guid: string): readonly PackIndexEntry[] => {
    const guidLower = guid.toLowerCase();
    return state.catalogProjection.entries.filter(
      (entry) => entry.guid.toLowerCase() === guidLower,
    );
  };
  const entriesAfter = (guid: string, result: ProductionRunResult): readonly PackIndexEntry[] => {
    if (result.status === 'failed') {
      if (containsFailureCode(result.error, 'commit-failed')) {
        const accepted = acceptedEntries(guid);
        if (accepted.length > 0) return accepted;
      }
      throw result.error;
    }
    if (result.status === 'stale') {
      throw createPluginPackFailure({
        code: 'stale-generation',
        expected: 'the production generation to remain current',
        hint: 'retry the asset request after the active generation settles',
        detail: { stage: 'route', subject: guid },
      });
    }
    const entries = acceptedEntries(guid);
    if (entries.length === 0) {
      throw createPluginPackFailure({
        code: 'route-failed',
        expected: `the accepted Catalog to contain ${guid}`,
        hint: 'rebuild the Catalog and retry the declared asset request',
        detail: { stage: 'route', subject: guid },
      });
    }
    return entries;
  };
  const trackRoute = <T>(task: Promise<T>, signal: AbortSignal | undefined): Promise<T> =>
    activeDevSession.track(
      signal === undefined ? task : task.then((entries) => (signal.aborted ? ([] as T) : entries)),
    );
  const materialize = async (guid: string): Promise<ProductionRunResult> => {
    await activeDevSession.waitForRebuild();
    return activeDevSession.production.materialize(guid);
  };
  const rebuild = () =>
    activeDevSession.production.rebuild(roots.map((sourceKey) => ({ sourceKey })));
  return {
    materializeAsset: (guid, signal) =>
      trackRoute(
        materialize(guid).then((result) => entriesAfter(guid, result)),
        signal,
      ),
    rebuildAsset: (guid, signal) => {
      const task = (async (): Promise<readonly PackIndexEntry[]> => {
        let result = await rebuild();
        if (result.status === 'stale') result = await rebuild();
        let entries = entriesAfter(guid, result);
        const readiness = parseProducerReadiness(producerReadiness);
        if (readiness.ok && readiness.value === 'on-demand') {
          const metaPath = metaPathForGuid(state.catalogProjection.declarations, guid);
          if (metaPath !== undefined) {
            entries = entriesAfter(guid, await materialize(guid));
          }
        }
        return entries;
      })();
      return trackRoute(task, signal);
    },
    ensureMetaPackBody: callbacks.ensureMetaPackBody,
  };
}

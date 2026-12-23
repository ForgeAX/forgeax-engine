import { resolve } from 'node:path';
import type { ImportPublicationInput, RunImportMeta } from '@forgeax/engine-import';
import type { CatalogBuildResult, CatalogProducerVisibility } from '@forgeax/engine-pack/build';
import type { ScriptablePackModuleExecutorPool } from '@forgeax/engine-pack/source-node';
import type {
  AssetPublicationEnvelope,
  CatalogDelta,
  PackIndexEntry,
  RuntimeAssetBinding,
} from '@forgeax/engine-types';
import type { ViteDevServer } from 'vite';
import { resolvePackBuildInputs } from '../build-inputs.js';
import {
  appendPluginPackCleanup,
  createPluginPackFailure,
  normalizePluginPackFailure,
  type PluginPackFailure,
  projectRuntimeDiagnostics,
} from '../errors.js';
import type { HttpArtifactCompression } from '../http-artifact.js';
import type { PluginPackInternalOptions, PluginPackSourceProgress } from '../plugin-contract.js';
import type { PublishedAuthoredPackRecord } from './authored-pack-publication.js';
import type { DispatcherServer, MiddlewareDispatcher } from './dispatcher.js';
import { createMiddlewareDispatcher } from './dispatcher.js';
import type { PreparedMetaImport } from './meta-import.js';
import {
  createConfigureServer,
  type PluginServerLifecycleState,
} from './plugin-server-configure.js';
import { createProductionBridge, type ProductionBridge } from './production-bridge.js';

function normalizeRebindFailure(error: unknown, subject: string): PluginPackFailure {
  return normalizePluginPackFailure(error, {
    code: 'watch-failed',
    expected: 'the replacement watcher to complete its ready barrier',
    hint: 'inspect the watcher diagnostic, repair the root, rebuild, verify, and retry',
    detail: { stage: 'watch', subject },
  });
}

function cleanupFailure(error: unknown, subject: string): PluginPackFailure {
  return createPluginPackFailure({
    code: 'cleanup-failed',
    expected: 'the failed dev generation watcher and session to close',
    hint: 'inspect the cleanup diagnostic, close the failed generation, and retry the rebind',
    detail: { stage: 'cleanup', subject },
    cause: error,
  });
}

async function closeGeneration(
  stopWatcher: () => Promise<void>,
  session: { close(): Promise<void> } | undefined,
  subject: string,
): Promise<PluginPackFailure | undefined> {
  // Abort intake before watcher callbacks drain the generation they may await.
  const closingSession = Promise.resolve().then(() => session?.close());
  const [watcher, closedSession] = await Promise.allSettled([
    Promise.resolve().then(stopWatcher),
    closingSession,
  ]);
  let failure =
    watcher.status === 'rejected'
      ? cleanupFailure(watcher.reason, `${subject}-watcher`)
      : undefined;
  if (closedSession.status === 'rejected') {
    const sessionFailure = cleanupFailure(closedSession.reason, `${subject}-session`);
    failure =
      failure === undefined ? sessionFailure : appendPluginPackCleanup(failure, sessionFailure);
  }
  return failure;
}

export interface PluginServerLike extends DispatcherServer {
  readonly environments?: ViteDevServer['environments'];
  readonly ws?: {
    send(payload: { type: string } & Record<string, unknown>): void;
  };
}

export type DevPackBody =
  | string
  | Uint8Array
  | {
      readonly text: string;
      readonly artifactPaths: readonly string[];
    };

export function packBodyContent(body: DevPackBody | undefined): string | Uint8Array | undefined {
  return typeof body === 'object' && 'text' in body ? body.text : body;
}

export interface PluginServerState {
  readonly artifactCompression?: HttpArtifactCompression;
  catalogProjection: CatalogBuildResult;
  authoredPublications: ReadonlyMap<string, AssetPublicationEnvelope>;
  publishedAuthoredPacks?: ReadonlyMap<string, PublishedAuthoredPackRecord>;
  scriptablePackExecutors?: ScriptablePackModuleExecutorPool | undefined;
  metaPackBodies: Map<string, DevPackBody>;
  devArtifactBodies: Map<string, { readonly bytes: Uint8Array; readonly mimeType: string }>;
}

export type PluginServerProjectionState = PluginServerState & {
  pendingImportPublications: Map<string, ImportPublicationInput>;
};

export interface PluginServerCallbacks {
  metaImportPreparation?(
    path: string,
    declaration: RunImportMeta,
    signal: AbortSignal,
  ): (() => Promise<PreparedMetaImport>) | undefined;
  publishAuthoredDevPacks(
    entries: readonly PackIndexEntry[],
    projection: PluginServerProjectionState,
    signal?: AbortSignal,
    runtimeBinding?: RuntimeAssetBinding,
    onProgress?: (event: PluginPackSourceProgress) => void,
  ): Promise<readonly PackIndexEntry[]>;
  ensureMetaImport(
    metaPath: string,
    declaration: RunImportMeta | undefined,
    signal: AbortSignal,
    projection: PluginServerProjectionState,
    runtimeBinding?: RuntimeAssetBinding,
    prepared?: PreparedMetaImport,
  ): Promise<PackIndexEntry[]>;
  metaTransportReady(guid: string): boolean;
  publishMaterializedCatalog(delta: CatalogDelta): void;
  commitGeneration(candidate: PluginServerProjectionState, signal?: AbortSignal): Promise<void>;
  ensureMetaPackBody(
    url: string,
    runtimeBinding?: RuntimeAssetBinding,
  ): Promise<string | undefined>;
  setCatalogDeltaPublisher(publisher: (delta: CatalogDelta) => void): void;
}

export interface PluginServerRouteCallbacks {
  materializeAsset(guid: string, signal?: AbortSignal): Promise<readonly PackIndexEntry[]>;
  rebuildAsset(guid: string, signal?: AbortSignal): Promise<readonly PackIndexEntry[]>;
  ensureMetaPackBody(
    url: string,
    runtimeBinding?: RuntimeAssetBinding,
  ): Promise<string | undefined>;
}

export interface PluginServerContext {
  readonly opts: PluginPackInternalOptions;
  readonly transportBase?: string | undefined;
  /** Current project DDC root used by importer/publication callbacks. */
  readonly projectDdcRoot: string;
  /** Replace the project DDC root before starting the next runtime generation. */
  readonly setProjectDdcRoot: (root: string) => void;
  readonly registeredImporterKeys: ReadonlySet<string>;
  readonly catalogVisibility: CatalogProducerVisibility;
  readonly resetState: () => void;
  readonly scopedCatalogEntry: (
    binding: RuntimeAssetBinding | undefined,
    entry: PackIndexEntry,
  ) => PackIndexEntry;
  readonly scopedCatalogBody: (binding: RuntimeAssetBinding) => string;
  readonly state: PluginServerState;
  readonly callbacks: PluginServerCallbacks;
  readonly setSourceRefresh: (refresh: (url: string) => Promise<void>) => void;
  readonly scriptablePackExecutors?: () => ScriptablePackModuleExecutorPool;
  readonly disposeExecutors?: () => Promise<void>;
}

function stalePackBody(guid: string): PluginPackFailure {
  return createPluginPackFailure({
    code: 'stale-generation',
    expected: 'the Pack body to belong to the active generation',
    hint: 'retry the asset request after the active generation settles',
    detail: { stage: 'route', subject: guid },
  });
}

export function createPluginServer(context: PluginServerContext) {
  const { opts, registeredImporterKeys, catalogVisibility, state, callbacks } = context;
  // Vite may close and then reuse the same plugin object when hosts create
  // sequential servers (for example a preview probe followed by dev/HMR).
  // Keep the old dispatcher terminally closed so its middleware remains a
  // truthful 410, and route the next server through a fresh dispatcher.
  let activeDispatcher = createMiddlewareDispatcher();
  const dispatcher: MiddlewareDispatcher = {
    get registrationCount() {
      return activeDispatcher.registrationCount;
    },
    install(server) {
      activeDispatcher.install(server);
    },
    replace(handler) {
      activeDispatcher.replace(handler);
    },
    close() {
      return activeDispatcher.close();
    },
  };
  const configuredServers = new Set<PluginServerLike>();
  const lifecycle: PluginServerLifecycleState = {
    roots: [...resolvePackBuildInputs({ roots: opts.roots, base: context.transportBase }).roots],
    startupReady: Promise.resolve(),
    stopWatcher: async () => {},
    watchEpoch: 0,
    readyFailedEpoch: undefined,
    configuredServer: undefined,
    devSession: undefined,
    rebuildCatalogInPlace: async () => false,
  };
  const productionBridge: ProductionBridge = createProductionBridge({
    producerReadiness: opts.producerReadiness,
    onProgress: opts.onProgress,
    enginePackageRoot: opts.enginePackageRoot,
    takeInitialSourceSnapshot: opts.takeInitialSourceSnapshot,
    ignorePath: opts.ignorePath,
    sourceIdentityFor: opts.sourceIdentityFor,
    transportBase: () => context.transportBase,
    registeredImporterKeys,
    catalogVisibility,
    runtimeBinding: () => lifecycle.devSession?.runtimeScope(),
    roots: () => lifecycle.roots,
    state,
    callbacks,
    ...(context.scriptablePackExecutors === undefined
      ? {}
      : { scriptablePackExecutors: context.scriptablePackExecutors }),
  });
  const configureServer = createConfigureServer({
    context,
    productionBridge,
    lifecycle,
    configuredServers,
    dispatcher,
    runtimeDiagnostics: projectRuntimeDiagnostics,
  });
  let generationClosed = false;
  let closeInFlight: Promise<void> | undefined;

  const configureServerForGeneration: typeof configureServer = (...args) => {
    generationClosed = false;
    configureServer(...args);
  };

  const rebind = async (
    binding: RuntimeAssetBinding,
    nextRoots: readonly string[],
    nextProjectDdcRoot?: string,
  ): Promise<RuntimeAssetBinding> => {
    const server = lifecycle.configuredServer;
    if (server === undefined) {
      throw new Error('forgeax:pack rebind requires configureServer first');
    }
    const previousProjectDdcRoot = context.projectDdcRoot;
    if (nextProjectDdcRoot !== undefined) {
      context.setProjectDdcRoot(resolve(nextProjectDdcRoot));
    }
    const previousRuntime = lifecycle.devSession?.runtimeScope();
    const previousRoots = [...lifecycle.roots];
    const previousSession = lifecycle.devSession;
    const stopPreviousWatcher = lifecycle.stopWatcher;
    lifecycle.watchEpoch += 1;
    await stopPreviousWatcher();
    await previousSession?.close();
    await context.disposeExecutors?.();
    productionBridge.replaceSession();
    context.resetState();
    configureServerForGeneration(server, nextRoots, binding);
    let startupFailure: PluginPackFailure | undefined;
    try {
      await lifecycle.startupReady;
    } catch (error) {
      startupFailure = normalizeRebindFailure(error, lifecycle.roots[0] ?? 'watcher');
    }
    const failedRebindState = lifecycle.devSession?.state();
    if (startupFailure !== undefined || failedRebindState?.status === 'failed') {
      const failedRebindFailure =
        startupFailure ??
        (failedRebindState?.status === 'failed'
          ? failedRebindState.error
          : normalizeRebindFailure(undefined, lifecycle.roots[0] ?? 'watcher'));
      const rebindDiagnostics = projectRuntimeDiagnostics([
        {
          code: failedRebindFailure.code,
          cause: failedRebindFailure,
          message: failedRebindFailure.expected,
          hint: failedRebindFailure.hint,
        },
      ]);
      const failedRebindSession = lifecycle.devSession;
      if (
        startupFailure === undefined &&
        previousRuntime === undefined &&
        failedRebindSession?.runtimeScope() !== undefined
      ) {
        failedRebindSession.publishRuntime('degraded', 'degraded', rebindDiagnostics);
        return failedRebindSession.runtimeScope() ?? binding;
      }
      // Capture the failed generation's watcher before configureServer can
      // replace the lifecycle handle during rollback. Its async close is part
      // of the rollback fence, not a best-effort background cleanup.
      const cleanupError = await closeGeneration(
        lifecycle.stopWatcher,
        failedRebindSession,
        'failed-rebind',
      );
      if (cleanupError !== undefined) {
        throw appendPluginPackCleanup(failedRebindFailure, cleanupError);
      }
      await context.disposeExecutors?.();
      productionBridge.replaceSession();
      context.resetState();
      lifecycle.roots = previousRoots;
      context.setProjectDdcRoot(previousProjectDdcRoot);
      configureServerForGeneration(server, previousRoots, previousRuntime);
      let restoreFailure: PluginPackFailure | undefined;
      try {
        await lifecycle.startupReady;
      } catch (error) {
        restoreFailure = normalizeRebindFailure(error, lifecycle.roots[0] ?? 'watcher');
      }
      const restoredSession = lifecycle.devSession;
      const restoredState = restoredSession?.state();
      restoreFailure ??= restoredState?.status === 'failed' ? restoredState.error : undefined;
      if (restoreFailure !== undefined) {
        const restoreCleanup = await closeGeneration(
          lifecycle.stopWatcher,
          restoredSession,
          'restored',
        );
        throw restoreCleanup === undefined
          ? restoreFailure
          : appendPluginPackCleanup(restoreFailure, restoreCleanup);
      }
      if (previousRuntime === undefined && restoredSession?.runtimeScope() === undefined) {
        throw failedRebindFailure;
      }
      if (restoredSession !== undefined) {
        const restoredBinding = restoredSession.runtimeScope();
        restoredSession.publishRuntime('degraded', 'degraded', [
          ...(restoredBinding?.diagnostics ?? []),
          ...rebindDiagnostics,
        ]);
      }
      return restoredSession?.runtimeScope() ?? binding;
    }
    return lifecycle.devSession?.runtimeScope() ?? binding;
  };

  // Keep the active scope observable through the same Pack producer that owns
  // rebinding. Consumers must not reach into the private DevSession to decide
  // whether a catalog has been published.
  const runtimeBinding = (): RuntimeAssetBinding | undefined =>
    lifecycle.devSession?.runtimeScope();

  const close = (): Promise<void> => {
    if (closeInFlight !== undefined) return closeInFlight;
    if (generationClosed) return Promise.resolve();
    generationClosed = true;
    const closingDispatcher = activeDispatcher;
    closeInFlight = (async () => {
      lifecycle.watchEpoch += 1;
      await Promise.all([
        lifecycle.devSession?.close() ?? productionBridge.session.close(),
        lifecycle.stopWatcher(),
      ]);
      await context.disposeExecutors?.();
      configuredServers.clear();
      context.resetState();
      lifecycle.configuredServer = undefined;
      lifecycle.devSession = undefined;
      lifecycle.startupReady = Promise.resolve();
      await closingDispatcher.close();
      activeDispatcher = createMiddlewareDispatcher();
      productionBridge.replaceSession();
    })().finally(() => {
      closeInFlight = undefined;
    });
    return closeInFlight;
  };

  return {
    invalidateModules(ids: readonly string[]): void {
      for (const server of configuredServers) {
        for (const { moduleGraph } of Object.values(server.environments ?? {})) {
          for (const id of ids) {
            const module = moduleGraph.getModuleById(id);
            if (module !== undefined) moduleGraph.invalidateModule(module);
          }
        }
      }
    },
    configureServer: configureServerForGeneration,
    async ready() {
      await lifecycle.startupReady;
      const state = lifecycle.devSession?.state();
      if (state?.status === 'failed') throw state.error;
    },
    rebind,
    runtimeBinding,
    async materializePackBody(guid: string, binding?: RuntimeAssetBinding): Promise<void> {
      const dev = lifecycle.devSession;
      const session = productionBridge.session;
      const activeBinding = dev?.runtimeScope();
      if (
        binding !== undefined &&
        (activeBinding?.scopeId !== binding.scopeId ||
          activeBinding.generation !== binding.generation)
      ) {
        throw stalePackBody(guid);
      }
      await dev?.waitForRebuild();
      const result = await session.materialize(guid, true);
      if (result.status === 'failed') throw result.error;
      if (result.status === 'stale') throw stalePackBody(guid);
    },
    rebuildCatalogInPlace: (filenames: readonly string[]) =>
      lifecycle.rebuildCatalogInPlace(filenames),
    close,
  };
}

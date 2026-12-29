// apps/preview -- Vite host for asset-resident Cordis game plugins.
//
// Project roots compile into literal program tables; runtime mounting stays native Cordis.
// Composition:
//   1. createApp(canvas) -- one-shot engine wiring
//   2. load the selected project program table
//   3. provide GameHost, mount gameplay, then start the App
//
// The slug defaults to
// `game-default` and may be overridden via `?game=<slug>`.

import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import templateRuntimePacks from 'virtual:forgeax/preview-runtime-packs';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import type { PackProgramHost } from '@forgeax/engine/pack/runtime';
import {
  createBrowserPackProgramHost,
  prepareBrowserPackProgramScope,
} from '@forgeax/engine/pack/runtime-browser';
import { animationClipsPlugin, animationPlugin } from '@forgeax/engine-animation';
import { animationVisibilityPlugin } from '@forgeax/engine-animation/visibility';
import {
  type App,
  activateExecutionRoot,
  type CanvasAppError,
  EngineConfigurationError,
  type GameHost,
  gameHostPlugin,
} from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import {
  AssetRegistry,
  createCatalogHotSubscription,
  createCatalogSource,
} from '@forgeax/engine-assets-runtime';
import { audioPlugin } from '@forgeax/engine-audio';
import { audioDecoderPlugin } from '@forgeax/engine-audio/decoder';
import { installAudioHostHooks, webAudioPlugin } from '@forgeax/engine-audio/webaudio';
import { skinningPlugin } from '@forgeax/engine-geometry/skinning';
import { gamepadPlugin } from '@forgeax/engine-input/gamepad';
import { decodeCatalogWire } from '@forgeax/engine-pack';
import { physicsComponentsPlugin } from '@forgeax/engine-physics';
import type { PluginPrograms } from '@forgeax/engine-plugin';
import { buildProfileModel, createProfiler } from '@forgeax/engine-profiler';
import { installRhiDebugHostHooks } from '@forgeax/engine-rhi-debug';
import { EngineEnvironmentError } from '@forgeax/engine-runtime';
import { terrainCorePlugin } from '@forgeax/engine-terrain';
import { terrainAssetPlugin } from '@forgeax/engine-terrain/assets';
import {
  installTerrainRenderHostBridge,
  terrainRenderPlugin,
} from '@forgeax/engine-terrain/render';
import { type CatalogEntry, ImportError } from '@forgeax/engine-types';
import { uiAssetContribution } from '@forgeax/engine-ui';
import { vfxCorePlugin } from '@forgeax/engine-vfx';
import { createPreviewInspection } from './preview-inspection';
import { capturePreviewStartupRhi } from './startup-rhi-capture';
import { captureSurfaceStandardEvidence } from './surface-standard-evidence';
import { PREVIEW_UI_SOURCE_GUID, type UiAuthoringAssetGateway } from './ui-authoring';
import { createPreviewUiRun, type PreviewUiRun, reportPreviewEngineFailure } from './ui-root';

interface TemplatePrograms {
  readonly root: string | null;
  createPrograms(
    sessionId: string,
    contextId: string,
    sessionGeneration: number,
    fallback?: PackProgramHost,
  ): PluginPrograms;
}

const previewQuery = new URLSearchParams(window.location.search);
if (previewQuery.get('fixture') === 'gltf-transform') {
  document.body.dataset.previewFixture = 'gltf-transform';
}
const positiveQueryInt = (name: string, fallback: number): number => {
  const value = Number(previewQuery.get(name));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
const canvas = document.querySelector<HTMLCanvasElement>('#app');
if (!canvas) throw new Error('preview: missing <canvas id="app"> in index.html');
const previewCanvas = canvas;

// Pack owns the Preview realm identity; this shared projection is used for
// both the scoped development transport and production publication tuples.
const runtimeDevBinding = import.meta.env.DEV ? runtimeBinding : undefined;
const previewRun = createPreviewUiRun(previewCanvas.parentElement ?? document.body);
const previewProfiler = previewQuery.get('profile') === '1' ? createProfiler() : undefined;
installRhiDebugHostHooks();
installAudioHostHooks();
installTerrainRenderHostBridge();
const previewAnimationPlugins = [
  animationPlugin(),
  animationClipsPlugin(),
  animationVisibilityPlugin(),
];
const previewPlugins = [
  webAudioPlugin(),
  audioPlugin(),
  audioDecoderPlugin(),
  skinningPlugin(),
  vfxCorePlugin(),
  gamepadPlugin(),
  physicsComponentsPlugin(),
  terrainCorePlugin(),
  terrainAssetPlugin(),
  terrainRenderPlugin(),
];

const slug = new URLSearchParams(window.location.search).get('game') ?? 'game-default';
// The Surface evidence lane owns its four-cell World and deliberately
// publishes only the Surface asset roots.  Keep the ordinary gameplay
// bootstrap out of that lane so its unrelated default-scene dependencies
// cannot turn a shader readback into an asset-import failure.
const studioModel = previewQuery.get('shadingModel');
const studioLighting = previewQuery.get('lights') ?? 'on';
const reverseStudioLeaf = previewQuery.get('side') === 'reverse';
const surfaceEvidenceMode = previewQuery.get('surfaceEvidence') === '1';

const templates: Record<
  string,
  { engine: () => Promise<TemplatePrograms>; host: () => Promise<TemplatePrograms> }
> = {
  'game-capability-lab': {
    engine: () => import('virtual:forgeax/plugin-programs/game-capability-lab/engine'),
    host: () => import('virtual:forgeax/plugin-programs/game-capability-lab/frontend'),
  },
  'depth-of-field': {
    engine: () => import('virtual:forgeax/plugin-programs/depth-of-field/engine'),
    host: () => import('virtual:forgeax/plugin-programs/depth-of-field/frontend'),
  },
  empty: {
    engine: () => import('virtual:forgeax/plugin-programs/empty/engine'),
    host: () => import('virtual:forgeax/plugin-programs/empty/frontend'),
  },
  'game-3d': {
    engine: () => import('virtual:forgeax/plugin-programs/game-3d/engine'),
    host: () => import('virtual:forgeax/plugin-programs/game-3d/frontend'),
  },
};
const templateSlug = slug === 'game-default' ? 'game-capability-lab' : slug;
const selected = templates[templateSlug];
if (!selected) throw new Error(`preview: unknown project ${slug}`);
const previewStartupTraceStartedAt = performance.now();
const previewStartupTrace: { readonly stage: string; readonly elapsedMs: number }[] = [];
const tracePreviewStartup = (stage: string): void => {
  if (previewQuery.get('startupTrace') !== '1') return;
  previewStartupTrace.push({
    stage,
    elapsedMs: Math.round(performance.now() - previewStartupTraceStartedAt),
  });
  Object.assign(window, { __forgeaxPreviewStartupTrace: [...previewStartupTrace] });
};
tracePreviewStartup('template-programs:loading');
const [engine, host] =
  surfaceEvidenceMode || studioModel !== null
    ? [undefined, undefined]
    : await Promise.all([selected.engine(), selected.host()]);
tracePreviewStartup('template-programs:ready');
const authoredPacks = templateRuntimePacks[templateSlug] ?? [];
const usesRuntimePacks = engine !== undefined && (slug === 'game-3d' || authoredPacks.length > 0);
if (usesRuntimePacks && runtimeBinding === undefined)
  throw new Error('Preview Runtime Packs require the Pack runtime binding');
const runtimeProgramHost = usesRuntimePacks
  ? createBrowserPackProgramHost(
      await prepareBrowserPackProgramScope(
        new URL('forgeax-pack-program-worker.js', document.baseURI).href,
      ),
    )
  : undefined;
const enginePrograms = engine?.createPrograms(
  crypto.randomUUID(),
  `preview:${slug}:engine`,
  1,
  runtimeProgramHost,
);
tracePreviewStartup('engine-programs:ready');

// Wire dev-mode ImportTransport so loadByGuid for raw-source assets in
// templates/<slug>/scene.pack.json (and the engine-assets submodule's
// sky.hdr) lazy-imports via the binding's scoped import endpoint. The shipped
// form deliberately leaves this transport absent and reads the emitted
// /pack-index.json, so a missing DDC artefact fails fast instead of probing a
// dev-only route.
tracePreviewStartup('app:create:loading');
const app = await createApp(
  previewCanvas,
  {
    uiRoot: previewRun.uiRoot,
    assetDecoders: [uiAssetContribution],
    ...(usesRuntimePacks && runtimeBinding !== undefined
      ? { runtimePacks: { scopeId: runtimeBinding.scopeId, authored: authoredPacks } }
      : {}),
    plugins: previewPlugins,
    animationPlugins: previewAnimationPlugins,
    ...(enginePrograms === undefined ? {} : { pluginPrograms: enginePrograms }),
    ...(runtimeDevBinding === undefined ? {} : { assetRuntimeBinding: runtimeDevBinding }),
    ...(previewProfiler === undefined ? {} : { profiler: previewProfiler }),
    ...(runtimeBinding === undefined ? {} : { assetRuntimeBinding: runtimeBinding }),
  },
  {
    ...forgeaxBundlerAdapter(),
    ...(runtimeDevBinding === undefined
      ? {}
      : { importTransport: createRuntimeAssetImportTransport(runtimeDevBinding) }),
  },
);
tracePreviewStartup(app.ok ? 'app:create:ready' : 'app:create:failed');
if (!app.ok) {
  if (runtimeDevBinding !== undefined) {
    try {
      previewRun.authoring.bind(
        await createPreviewUiCatalogGateway(runtimeDevBinding, import.meta.hot),
      );
    } catch (cause) {
      console.warn('[preview] UI catalog gateway unavailable:', cause);
    }
  }
  const diagnostic = reportCreateError(app.error);
  reportPreviewEngineFailure(previewRun, diagnostic);
} else {
  await startPreview(app.value, previewRun);
}

async function refreshPreviewCatalog(assets: NonNullable<App['assets']>): Promise<void> {
  tracePreviewStartup('catalog:refreshing');
  const catalog = await assets.catalogSource?.enumerate();
  if (catalog === undefined) throw new Error('Preview requires a Catalog source');
  if (!catalog.ok) throw catalog.error;
  tracePreviewStartup('catalog:ready');
}

async function startPreview(app: App, previewRun: PreviewUiRun): Promise<void> {
  const assets = app.assets;
  if (assets === undefined) {
    previewRun.cleanup();
    throw new Error('preview: canvas App did not provide its AssetRegistry');
  }
  // Graceful GPU shutdown: dispose before reload. Without this, rapid reloads
  // leak GPU contexts -> STATUS_ACCESS_VIOLATION.
  let disposed = false;
  let startupCaptureController: AbortController | undefined;
  const gracefulDispose = (): void => {
    if (disposed) return;
    disposed = true;
    startupCaptureController?.abort();
    void app.dispose().finally(() => previewRun.cleanup());
  };
  window.addEventListener('message', (ev) => {
    if ((ev.data as { type?: string } | null)?.type === 'VAG_PREVIEW_DISPOSE') {
      gracefulDispose();
    }
  });
  window.addEventListener('pagehide', gracefulDispose);

  if (!app.pluginContext.runtimePacks) configureRuntimeAssetCatalog(assets, runtimeBinding);
  await refreshPreviewCatalog(assets);
  if (disposed) return;
  if (studioModel !== null) {
    const { showShadingModelStudio } = await import('./shading-model-studio');
    await showShadingModelStudio(app, assets, studioModel, studioLighting, reverseStudioLeaf);
    return;
  }
  previewRun.authoring.bind(createPreviewUiAssetGateway(assets, runtimeBinding, import.meta.hot));
  const previewInspection = createPreviewInspection(app, previewRun.registerCleanup);

  const gameChannel = new MessageChannel();
  previewRun.registerCleanup(() => {
    gameChannel.port1.close();
    gameChannel.port2.close();
  });
  const gameHost: GameHost = {
    port: gameChannel.port1,
    canvas: previewCanvas,
    assets,
    app,
    renderer: app.renderer,
    // M2 D-9: wire the pointer-lock gate setter. The game template calls
    // setPointerLockAllowed(mode === 'fps') when switching modes; the
    // preview host delegates to the input backend's setPointerLockAllowed.
    // No lockProvider is injected — Web host goes W3C path.
    setPointerLockAllowed: (allowed: boolean) => app.input?.setPointerLockAllowed?.(allowed),
    uiRoot: previewRun.uiRoot,
    controlMode: {
      read: () =>
        previewCanvas.ownerDocument.pointerLockElement === previewCanvas
          ? 'pointer-locked'
          : 'pointer',
      subscribe: (listener) => {
        const document = previewCanvas.ownerDocument;
        document.addEventListener('pointerlockchange', listener);
        return () => document.removeEventListener('pointerlockchange', listener);
      },
    },
    gameProjection: previewInspection.registrar,
  };

  try {
    tracePreviewStartup('game-host:starting');
    await app.pluginContext.plugin(gameHostPlugin(gameHost));
    tracePreviewStartup('game-host:ready');
    if (engine?.root) {
      tracePreviewStartup('engine-root:starting');
      await activateExecutionRoot(app.pluginContext, {
        guid: engine.root,
      });
      tracePreviewStartup('engine-root:ready');
    }
    if (host?.root) {
      tracePreviewStartup('host-root:starting');
      const scope = app.pluginContext
        .isolate('assets')
        .isolate('pluginPrograms')
        .isolate('gameHost');
      if (!runtimeBinding) throw new Error('preview requires the Pack runtime binding');
      const importTransport = import.meta.env.DEV
        ? createRuntimeAssetImportTransport(runtimeBinding)
        : undefined;
      const catalog = createCatalogSource({
        url: import.meta.env.DEV
          ? runtimeBinding.catalogUrl
          : new URL('pack-index.json', document.baseURI).href,
        ...(import.meta.env.DEV
          ? {
              expectedScope: runtimeBinding,
              subscribe: createCatalogHotSubscription(import.meta.hot),
            }
          : {}),
        ...(importTransport === undefined ? {} : { importTransport }),
      });
      const reader = new AssetRegistry({ catalog, scopeId: runtimeBinding.scopeId });
      const hostPrograms = host.createPrograms(
        crypto.randomUUID(),
        `preview:${slug}:host`,
        1,
        runtimeProgramHost,
      );
      const provider = scope.plugin({
        provide: ['assets', 'pluginPrograms', 'gameHost'],
        apply(ctx) {
          ctx.provide('gameHost', { ...gameHost, port: gameChannel.port2 });
          ctx.provide('assets', reader);
          ctx.provide('pluginPrograms', hostPrograms);
          ctx.effect(() => () => reader.dispose());
        },
      });
      try {
        await provider.await();
        await activateExecutionRoot(scope, { guid: host.root });
        tracePreviewStartup('host-root:ready');
      } catch (cause) {
        await provider.dispose();
        throw cause;
      }
    }
  } catch (e: unknown) {
    await app.dispose();
    previewRun.cleanup();
    if (disposed) return;
    console.error('[preview] gameplay activation rejected:', e);
    throw e;
  }
  if (disposed) return;
  tracePreviewStartup('app:start');
  if (!surfaceEvidenceMode) {
    const started = app.start();
    if (started.ok && import.meta.env.DEV && previewQuery.get('rhiStartupCapture') === '1') {
      const captureController = new AbortController();
      startupCaptureController = captureController;
      previewRun.registerCleanup(() => captureController.abort());
      void capturePreviewStartupRhi(app, slug, captureController.signal, (value) => {
        // biome-ignore lint/suspicious/noConsole: opt-in RHI startup artifact receipt
        console.info(`[preview-rhi-startup] ${JSON.stringify(value)}`);
      });
    }
  }

  Object.assign(window, {
    __forgeaxSurfaceStandardEvidence: () =>
      captureSurfaceStandardEvidence(app, { resumeApp: !surfaceEvidenceMode }),
  });

  if (previewProfiler !== undefined) {
    const started = previewProfiler.startCapture({
      frameLimit: positiveQueryInt('profileFrames', 3600),
      eventLimit: positiveQueryInt('profileEvents', 786432),
      detail: 'nested',
    });
    if (!started.ok) {
      console.warn(`[preview] profiler start failed: ${started.error.code}`);
    } else {
      const poll = window.setInterval(() => {
        const capture = previewProfiler.latestCapture();
        if (capture === undefined) return;
        window.clearInterval(poll);
        const model = buildProfileModel(capture, { orderEvidence: 'recorder-closure' });
        if (!model.ok) {
          console.warn(`[preview] profiler model failed: ${model.error.code}`);
          return;
        }
        const phases = [...model.value.phases]
          .sort((left, right) => (right.p95DurationMicros ?? -1) - (left.p95DurationMicros ?? -1))
          .slice(0, 12);
        const frameP95 = (
          frames: readonly { readonly durationMicros: number }[],
        ): number | null => {
          const values = frames
            .map((frame) => frame.durationMicros)
            .filter((value) => value > 0)
            .sort((a, b) => a - b);
          return values[Math.max(0, Math.ceil(values.length * 0.95) - 1)] ?? null;
        };
        const firstFrames = model.value.frames.slice(0, 60);
        const lastFrames = model.value.frames.slice(-60);
        const lastFrame = model.value.frames[model.value.frames.length - 1];
        // Keep the opt-in capture visible to the host's profiling smoke output.
        // Other preview diagnostics intentionally use warn/error, per repo lint policy.
        // biome-ignore lint/suspicious/noConsole: profiler capture is an explicit host diagnostic
        console.info(
          '[preview] profiler capture',
          JSON.stringify({
            summary: model.value.summary,
            hottestPhases: phases,
            frameP95: {
              first60Micros: frameP95(firstFrames),
              last60Micros: frameP95(lastFrames),
              driftMicros: (frameP95(lastFrames) ?? 0) - (frameP95(firstFrames) ?? 0),
            },
            lastFrame:
              lastFrame === undefined
                ? undefined
                : {
                    frameId: lastFrame.frameId,
                    durationMicros: lastFrame.durationMicros,
                    recordCount: lastFrame.recordCount,
                    phaseCount: lastFrame.phaseCount,
                  },
          }),
        );
      }, 100);
    }
  }

  Object.assign(window, { __forgeaxPreviewInspection: previewInspection.inspection });
  tracePreviewStartup('inspection:ready');
  const reportedAppErrorCodes = new Set<string>();
  app.onError((err: { code?: string }) => {
    const code = err.code ?? 'unknown';
    if (!reportedAppErrorCodes.has(code)) {
      reportedAppErrorCodes.add(code);
      console.error(`[preview] app error: ${JSON.stringify(err)}`);
    }
    if (err.code === 'device-lost') {
      window.parent?.postMessage({ type: 'VAG_DEVICE_LOST' }, '*');
    }
  });
}

function createPreviewUiAssetGateway(
  assets: NonNullable<App['assets']>,
  binding: typeof runtimeBinding,
  hot: ImportMeta['hot'],
): UiAuthoringAssetGateway {
  return {
    preferredGuid: '019f8354-6386-4386-849d-f2ab4b96229d',
    listCatalog: () =>
      assets
        .listCatalog()
        .filter((entry) => entry.kind === 'ui')
        .map((entry) => ({
          guid: entry.guid,
          kind: 'ui' as const,
          ...(entry.sourcePath === undefined ? {} : { sourcePath: entry.sourcePath }),
        })),
    async loadByGuid(guid) {
      let parsed: ReturnType<typeof assets.parseGuid>;
      try {
        parsed = assets.parseGuid(guid);
      } catch (cause) {
        return {
          ok: false,
          error: new ImportError({
            code: 'import-internal-error',
            expected: 'a valid UI asset GUID',
            hint: 'Discover a catalogued UI GUID before loading it.',
            detail: { reason: cause instanceof Error ? cause.message : String(cause) },
          }),
        };
      }
      const loaded = await assets.load(parsed, uiAssetContribution.kind);
      if (loaded.ok) {
        const read = assets.read(loaded.value);
        assets.release(loaded.value).unwrap();
        if (read.ok) return read;
      }
      const imported = await readPreviewImportFailure(guid, binding);
      return {
        ok: false,
        error:
          imported ??
          new ImportError({
            code: 'import-internal-error',
            expected: 'the catalogued UI asset to load through the runtime registry',
            hint: 'Inspect the asset loading error and retry after repairing the source.',
            detail: { reason: loaded.ok ? 'ui-read-failed' : loaded.error.code },
          }),
      };
    },
    invalidate: (guid) => assets.invalidate(guid),
    replace: async (asset) => ({ ok: true, value: asset }),
    subscribe(listener) {
      if (hot === undefined) return () => {};
      const onAssetChanged = (data: unknown): void => {
        if (typeof data !== 'object' || data === null) return;
        const payload = data as {
          guids?: unknown;
          sourcePath?: unknown;
          revision?: unknown;
        };
        if (
          !Array.isArray(payload.guids) ||
          !payload.guids.every((guid) => typeof guid === 'string')
        )
          return;
        listener({
          guids: payload.guids,
          sourcePath: typeof payload.sourcePath === 'string' ? payload.sourcePath : 'ui source',
          revision: typeof payload.revision === 'number' ? payload.revision : Date.now(),
        });
      };
      hot.on('forgeax:asset-changed', onAssetChanged);
      return () => hot.off('forgeax:asset-changed', onAssetChanged);
    },
  };
}

async function createPreviewUiCatalogGateway(
  binding: NonNullable<typeof runtimeBinding>,
  hot: ImportMeta['hot'],
): Promise<UiAuthoringAssetGateway> {
  let entries = await fetchCatalogEntries(binding.catalogUrl);
  const findEntry = (guid: string): CatalogEntry | undefined =>
    entries.find((entry) => entry.guid.toLowerCase() === guid.toLowerCase());

  return {
    preferredGuid: PREVIEW_UI_SOURCE_GUID,
    listCatalog: () =>
      entries
        .filter((entry) => entry.kind === 'ui')
        .map((entry) => ({
          guid: entry.guid,
          kind: 'ui' as const,
          sourcePath: entry.sourcePath,
        })),
    async loadByGuid(guid) {
      const entry = findEntry(guid);
      if (entry === undefined) {
        return {
          ok: false,
          error: new ImportError({
            code: 'import-internal-error',
            expected: 'a catalogued UI asset GUID',
            hint: 'Discover a valid UI GUID before opening preview.',
            detail: { reason: `Unknown UI GUID: ${guid}` },
          }),
        };
      }
      // Authoring keeps source diagnostics; verified Pack/artifact decode stays
      // with the same publication-bound reader used by game UI.
      entries = await fetchCatalogEntries(binding.catalogUrl);
      const current = findEntry(guid);
      if (current?.lifecycle === 'missing' || current?.publication === undefined) {
        const response = await fetch(`${binding.importUrlBase}/${encodeURIComponent(guid)}`, {
          method: 'POST',
        });
        if (!response.ok)
          return { ok: false, error: importErrorFromResponse(await readJsonResponse(response)) };
        const imported = parseCatalogEntries(await response.json());
        const byGuid = new Map(entries.map((row) => [row.guid.toLowerCase(), row]));
        for (const row of imported) byGuid.set(row.guid.toLowerCase(), row);
        entries = [...byGuid.values()];
      }
      const reader = new AssetRegistry({
        catalog: createCatalogSource({ url: binding.catalogUrl, entries, expectedScope: binding }),
        scopeId: binding.scopeId,
      });
      reader.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      try {
        const loaded = await reader.load(guid, uiAssetContribution.kind);
        if (loaded.ok) return { ok: true, value: reader.read(loaded.value).unwrap() };
        return {
          ok: false,
          error: new ImportError({
            code: 'import-internal-error',
            expected: loaded.error.expected,
            hint: loaded.error.hint,
            detail: { reason: JSON.stringify(loaded.error) },
          }),
        };
      } finally {
        reader.dispose();
      }
    },
    invalidate: () => {},
    replace: async (asset) => ({ ok: true, value: asset }),
    subscribe(listener) {
      if (hot === undefined) return () => {};
      const onAssetChanged = (data: unknown): void => {
        if (typeof data !== 'object' || data === null) return;
        const payload = data as { guids?: unknown; sourcePath?: unknown; revision?: unknown };
        if (
          !Array.isArray(payload.guids) ||
          !payload.guids.every((guid) => typeof guid === 'string')
        )
          return;
        listener({
          guids: payload.guids,
          sourcePath: typeof payload.sourcePath === 'string' ? payload.sourcePath : 'ui source',
          revision: typeof payload.revision === 'number' ? payload.revision : Date.now(),
        });
      };
      hot.on('forgeax:asset-changed', onAssetChanged);
      return () => hot.off('forgeax:asset-changed', onAssetChanged);
    },
  };
}

async function fetchCatalogEntries(url: string): Promise<CatalogEntry[]> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`catalog request failed: HTTP ${response.status}`);
  return parseCatalogEntries(await response.json());
}

function parseCatalogEntries(body: unknown): CatalogEntry[] {
  const rows =
    typeof body === 'object' &&
    body !== null &&
    (body as { schemaVersion?: unknown }).schemaVersion === 'runtime-catalog-snapshot-v1'
      ? (body as { entries?: unknown }).entries
      : body;
  // Preview also navigates degraded snapshots so users can repair their sources.
  return decodeCatalogWire(rows).unwrap().filter(isCatalogEntry);
}

function isCatalogEntry(value: unknown): value is CatalogEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { guid?: unknown }).guid === 'string' &&
    typeof (value as { kind?: unknown }).kind === 'string' &&
    typeof (value as { packageUrl?: unknown }).packageUrl === 'string' &&
    typeof (value as { sourcePath?: unknown }).sourcePath === 'string'
  );
}

async function readJsonResponse(response: Response): Promise<{
  readonly code?: unknown;
  readonly detail?: unknown;
  readonly hint?: unknown;
}> {
  try {
    return (await response.json()) as {
      readonly code?: unknown;
      readonly detail?: unknown;
      readonly hint?: unknown;
    };
  } catch {
    return {};
  }
}

function importErrorFromResponse(body: {
  readonly code?: unknown;
  readonly detail?: unknown;
  readonly hint?: unknown;
}): ImportError {
  if (body.code === 'source-validation-failed' && isDiagnostics(body.detail)) {
    return new ImportError({
      code: 'source-validation-failed',
      expected: 'HTML, CSS, and companions within the UiAuthoringProfile',
      hint: typeof body.hint === 'string' ? body.hint : 'Repair the UI source and retry.',
      detail: { diagnostics: body.detail.diagnostics },
    });
  }
  return new ImportError({
    code: 'import-internal-error',
    expected: 'the UI importer to produce a Pack v2 asset',
    hint: typeof body.hint === 'string' ? body.hint : 'Repair the UI source and retry.',
    detail: { reason: typeof body.code === 'string' ? body.code : 'import-failed' },
  });
}

async function readPreviewImportFailure(
  guid: string,
  binding: typeof runtimeBinding,
): Promise<ImportError | undefined> {
  if (binding === undefined) return undefined;
  try {
    const response = await fetch(`${binding.importUrlBase}/${encodeURIComponent(guid)}`, {
      method: 'POST',
    });
    if (response.ok) return undefined;
    return importErrorFromResponse(await readJsonResponse(response));
  } catch {
    return undefined;
  }
}

function isDiagnostics(value: unknown): value is {
  readonly diagnostics: readonly import('@forgeax/engine-types').ImportDiagnostic[];
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { diagnostics?: unknown }).diagnostics)
  );
}

function reportCreateError(err: CanvasAppError): {
  readonly code: string;
  readonly detail: string;
} {
  if (err instanceof EngineConfigurationError) {
    const detail = `${err.detail.path}: ${err.detail.reason}`;
    console.error(`[preview] EngineConfigurationError ${err.code}: ${detail}`);
    return { code: err.code, detail };
  }
  if (err instanceof EngineEnvironmentError) {
    const inner = err.detail.webgpuError;
    const code = inner !== undefined && 'code' in inner ? inner.code : '<none>';
    console.error(`[preview] EngineEnvironmentError: webgpu inner=${code}`);
    return { code: 'engine-environment', detail: `webgpu inner=${code}` };
  }
  if (err.code === 'asset-assembly-failed') {
    console.error(`[preview] AssetRuntimeAssemblyError ${err.code}: ${err.hint}`);
    return { code: err.code, detail: err.detail.kind };
  }
  console.error(`[preview] ${err.name} ${err.code}: ${err.hint}`);
  return { code: err.code, detail: err.hint };
}

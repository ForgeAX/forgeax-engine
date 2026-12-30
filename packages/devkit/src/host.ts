import { Console } from 'node:console';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import type { EngineWorkspaceProjectPreparation } from '@forgeax/engine-app/workspace';
import { createHostStartup, type HostStartup } from '@forgeax/engine-devkit/host';
import { createHostAssembly, type HostAssembly } from '@forgeax/engine-devkit/host/protocol';
import {
  createScriptablePackProductCache,
  createStandardAssetOutputProducerRegistry,
} from '@forgeax/engine-import';
import { encodeCatalogWire } from '@forgeax/engine-pack';
import { defaultBuildCacheRoot } from '@forgeax/engine-pack/ddc';
import type { PackError } from '@forgeax/engine-pack/errors';
import { declaredPackAssets, type ScanInventory } from '@forgeax/engine-pack/scanner';
import { projectScriptablePackSceneComponents } from '@forgeax/engine-pack/source';
import {
  createPersistentScriptablePackMetadataCache,
  createScriptablePackModuleExecutorPool,
  createScriptablePackSourceSnapshot,
  type ScriptablePackMetadataCache,
} from '@forgeax/engine-pack/source-node';
import type { SsrAdmissionIdentity } from '@forgeax/engine-render';
import {
  captureMaterialSourceSnapshot,
  createMaterialPackCooker,
  createTextureGeneratorPackCooker,
  listMaterialSourcePaths,
  type MaterialSourceSnapshot,
} from '@forgeax/engine-shader-compiler';
import {
  createStandaloneRuntimeAssetBinding,
  type Importer,
  resolveLoadProgressLabels,
  sha256,
} from '@forgeax/engine-types';
import { createParticleCodeNativeCookerFromRoots } from '@forgeax/engine-vfx-compiler';
import {
  type PluginPack,
  type PluginPackProgress,
  pluginPack,
} from '@forgeax/engine-vite-plugin-pack';
import {
  type HttpArtifact,
  HttpArtifactCompression,
  identityAllowed,
  varyEncoding,
} from '@forgeax/engine-vite-plugin-pack/http-artifact';
import { forgeaxShader, type ShaderPreparationProgress } from '@forgeax/engine-vite-plugin-shader';
import {
  createLogger,
  type Environment,
  type HotUpdateOptions,
  type InlineConfig,
  type ModuleNode,
  type Plugin,
  type PreviewServer,
  type ResolvedConfig,
  type ViteDevServer,
  build as viteBuild,
  preview as vitePreview,
} from 'vite';
import { animationPlayback, environmentAnimationPlayback } from './animation-playback.js';
import { assetLibrarySourceIdentity, findEngineWorkspaceRoot } from './asset-libraries.js';
import {
  authoredRuntimePackIdentity,
  authoredRuntimePackImports,
  prepareAuthoredRuntimePacks,
} from './build/authored-runtime-packs.js';
import { type ProjectBuildClosure, resolveProjectBuildClosure } from './build/closure.js';
import { loadProjectCookers } from './build/cookers.js';
import type { prepareDesktopBuild } from './build/desktop.js';
import {
  collectShaderCompilerClosureEvidence,
  type ExecutionWorkerShaderClosure,
  executionBootstrapEntry,
  executionWorkerEntries,
} from './build/execution-workers.js';
import { createLiveProjectRefresher } from './build/live-project-refresh.js';
import type { preparePlayerBuild } from './build/player.js';
import {
  assertPluginSourceInputs,
  discoverPluginAssets,
  type PluginSourceInventory,
  publishedPluginInventory,
} from './build/plugin-assets.js';
import {
  pluginProgramsBuild,
  pluginPublicationEvidence,
  pluginRootDescriptor,
  pluginRuntimeProjection,
} from './build/plugin-programs.js';
import { selectDemandedRenderPlugins } from './build/render-plugin-selection.js';
import { runtimePacksModuleSource } from './build/runtime-packs-source.js';
import type { prepareWechatBuild } from './build/wechat.js';
import { createDefaultCloudCookers } from './cloud-cookers.js';
import { sharedBuildCacheDirectory } from './compile-cache.js';
import type { DistManifest } from './dist.js';
import { readEngineBuildCache } from './engine-authoring.js';
import {
  createEngineWorkspaceResolverForProject,
  engineDedupe,
  enginePackageRuntimeIdentity,
  localEnginePackageRoot,
  projectEngineWorkspace,
  resolveConsumerEngineAliases,
} from './engine-binding.js';
import { environmentExecutionWorkers } from './execution-workers.js';
import { filesystemPathRelative, isFilesystemPathWithin } from './filesystem-path.js';
import { emptyGameVfxSource, gameVfxSource } from './game-vfx-source.js';
import { buildTargetForPlatform } from './host/browser-target.js';
import {
  engineConfigurationForAppOptions,
  materialBuildCapabilityGuard,
} from './host/engine-configuration.js';
import { gameProjectionSource } from './host/game-projection-source.js';
import { openProjectViteServer, type ProjectViteServerHandle } from './host/project-server.js';
import {
  gameRenderFeaturesSource,
  renderFeatureSourceInputs,
} from './host/render-feature-contributions.js';
import {
  previewBatchEntrySource,
  previewOwnerFactsSource,
  previewRhiWindowFragments,
  resourcePresentationSource,
  toolPreviewHostSource,
  workspacePreviewSource,
} from './host/resource-presentation-source.js';
import { startupCacheHttp } from './host/startup-cache-http.js';
import {
  browserStartupDocument,
  STARTUP_PROGRESS_IMPORTS,
  startupProgressSource,
} from './host/startup-source.js';
import { hostVersions } from './host/versions.js';
import {
  adoptProjectConfig,
  assertHostBindingAdmission,
  type DevKitHostBinding,
  devKitHostBridge,
  hostBindingError,
  hostFrontendModuleAlias,
  isWorkspacePreview,
  type LiveProjectRefreshResult,
  notifyAuthoringSourceChange,
  preparedProjectSession,
  servedHostAssembly,
  sharedGameBinding,
  sharedProjectPages,
} from './host-binding.js';
import { createSessionImporters, DEFAULT_IMPORTERS } from './importers.js';
import { GPU_PASS_TIMING_PARAM, LIVE_BRIDGE_OWNER_PARAM } from './live-bridge-url.js';
import type { DevKitAppOptions } from './plugin-build.js';
import { commandError, readProjectFacts, readProjectStartupTimeoutMs } from './project.js';
import {
  isExcludedOptionalEngineContentPath,
  projectDemandsOptionalWaterContent,
  projectSourceRoots,
  scanProjectSources,
} from './project-source-scan.js';
import { DEV_PREPARATION_TIMEOUT_MS } from './startup-budget.js';
import { traceDevStartup } from './startup-timing.js';
import { readProjectToolContracts } from './tools/project-tools.js';
import type {
  BootstrapRoot,
  BuildOptions,
  CommandResult,
  PreviewOptions,
  ProjectCommandOptions,
  ProjectFacts,
  ProjectPortOptions,
} from './types.js';
import { completeCommand, failCommand, resolveProjectPort } from './types.js';
import { workspacePackCookPlugin } from './workspace-pack-cook.js';

export { createEngineWorkspaceResolverForProject, DEFAULT_IMPORTERS, devKitHostBridge };

const hostRequire = createRequire(import.meta.url);
const activeDevKitHosts = new Set<HostStartup>();
const projectRebuilds = new WeakMap<ViteDevServer, { tail: Promise<void>; generation: number }>();
const BROWSER_RANDOM_UUID_EXPR =
  "(globalThis.crypto?.randomUUID?.() ?? Array.from(globalThis.crypto?.getRandomValues?.(new Uint8Array(16)) ?? Array.from({ length: 16 }, () => Math.floor(Math.random() * 256)), (b, i) => (i === 6 ? (b & 15) | 64 : i === 8 ? (b & 63) | 128 : b).toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'))";

/** Prepare only verified BIN representations; the dist files remain the authority. */
export async function preparePreviewHttpArtifacts(
  root: string,
  manifest: DistManifest,
): Promise<Plugin> {
  const { matchesArtifactBytes } = await import('./dist.js');
  const compression = new HttpArtifactCompression();
  const bodies = new Map<string, HttpArtifact>();
  const base = new URL(manifest.base, 'http://localhost/');
  for (const artifact of manifest.artifacts) {
    if (!artifact.path.endsWith('.bin')) continue;
    const bytes = await readFile(resolve(root, artifact.path));
    if (!matchesArtifactBytes(bytes, artifact))
      throw new Error(`preview artifact changed after dist verification: ${artifact.path}`);
    const body = { bytes, mimeType: artifact.mediaType };
    await compression.prepare([body]);
    bodies.set(new URL(artifact.path, base).pathname, body);
  }
  return {
    name: 'forgeax:preview-http-artifacts',
    configurePreviewServer(server) {
      server.httpServer.once('close', () => bodies.clear());
      server.middlewares.use((request, response, next) => {
        const body = bodies.get(new URL(request.url ?? '/', 'http://localhost/').pathname);
        if (body === undefined) return next();
        for (const [name, value] of Object.entries(server.config.preview.headers ?? {}))
          if (value !== undefined) response.setHeader(name, value);
        varyEncoding(response);
        if (
          request.method !== 'GET' ||
          request.headers.range !== undefined ||
          request.headers['if-none-match'] !== undefined ||
          request.headers['if-modified-since'] !== undefined
        ) {
          if (!identityAllowed(request.headers['accept-encoding'])) {
            response.statusCode = 406;
            response.removeHeader('Content-Encoding');
            response.setHeader('Content-Length', '0');
            response.end();
            return;
          }
          return next();
        }
        compression.send(request, response, body);
      });
    },
  };
}

function viewportDebugViewSourceFragments(devMode: boolean, viewportDebugView: boolean) {
  if (!devMode && !viewportDebugView)
    return { setup: '', appOption: '', globalSetup: '', previewOption: '' };
  return {
    setup: `const viewportDebugViewRequested = !workerExecution && (${viewportDebugView ? 'true' : "workspaceTarget || query.get('forgeax-debug-view') === '1'"});
    const createViewportOutput = viewportDebugViewRequested ? (await import('@forgeax/engine/render/debug-view')).createViewportOutputExtension : undefined;
    const viewportOutput = createViewportOutput?.();`,
    appOption: "...(typeof viewportOutput === 'undefined' ? {} : { viewportOutput }),",
    globalSetup: `if (!workerExecution && viewportOutput !== undefined) {
      const vpControl = { get: () => app.renderer.getViewportOutput(), set: (m) => app.renderer.setViewportOutput(m) };
      globalThis.__forgeaxViewportOutput = vpControl;
      ctx.effect(() => () => { if (globalThis.__forgeaxViewportOutput === vpControl) delete globalThis.__forgeaxViewportOutput; }, 'devkit/viewport-output-debug');
    }`,
    previewOption:
      "...(typeof createViewportOutput === 'undefined' ? {} : { viewportOutput: createViewportOutput() }),",
  };
}

export async function disposeDevKitHosts(): Promise<void> {
  const hosts = [...activeDevKitHosts];
  activeDevKitHosts.clear();
  const failures: unknown[] = [];
  for (const host of hosts.reverse()) {
    try {
      await host.dispose();
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'DevKit server cleanup failed');
}

export function ignoreDevKitCatalogPath(path: string): boolean {
  return path.replace(/\\/g, '/').split('/').includes('shaders');
}

export function devKitDdcRoots(projectRoot: string): {
  readonly buildCacheRoot: string;
  readonly projectDdcRoot: string;
  readonly identityRoot: string;
} {
  return {
    buildCacheRoot: defaultBuildCacheRoot(projectRoot, process.env.FORGEAX_BUILD_CACHE_DIR),
    projectDdcRoot: resolve(projectRoot, '.forgeax', 'ddc', 'v2'),
    identityRoot: resolve(projectRoot),
  };
}

async function previewProducerIdentity(): Promise<string> {
  const visited = new Set<string>();
  const identities: [string, string][] = [];
  const visit = async (manifestPath: string): Promise<void> => {
    const path = await realpath(manifestPath);
    if (visited.has(path)) return;
    visited.add(path);
    const manifest = JSON.parse(await readFile(path, 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    const resolver = createRequire(path);
    identities.push([manifest.name, await enginePackageRuntimeIdentity(dirname(path))]);
    await Promise.all(
      Object.keys(manifest.dependencies ?? {})
        .filter((name) => name.startsWith('@forgeax/engine-'))
        .map((name) => visit(resolver.resolve(`${name}/package.json`))),
    );
  };
  await visit(hostRequire.resolve('@forgeax/engine-devkit/package.json'));
  return createHash('sha256')
    .update(JSON.stringify(identities.sort(([a], [b]) => a.localeCompare(b))))
    .update(previewBatchEntrySource())
    .digest('hex');
}

interface CanonicalKitLocation {
  readonly root: string;
  readonly guid: string;
}

async function discoverMaterialPackages(
  inventory: Pick<ScanInventory, 'declarations'> | undefined,
): Promise<readonly string[]> {
  if (inventory === undefined) return [];
  const paths: string[] = [];
  for (const declaration of inventory.declarations.values()) {
    if (declaration.format !== 'pack.json') continue;
    const assets = declaredPackAssets(declaration.value);
    if (
      assets.length === 1 &&
      assets[0]?.kind === 'material' &&
      assets[0].payload?.kind === 'material'
    )
      paths.push(declaration.sourcePath);
  }
  return paths.sort();
}

async function resolveCanonicalKit(
  bootstrapRoot: string,
  workspacePreview: boolean,
): Promise<CanonicalKitLocation | undefined> {
  if (bootstrapRoot !== 'resource-bootstrap' && !workspacePreview) return undefined;
  const root = resolve(
    hostRequire.resolve('@forgeax/engine-devkit/package.json'),
    '..',
    'assets/canonical-kit',
  );
  if (!existsSync(root)) throw new Error(`canonical preview kit root is missing: ${root}`);
  const { validateCanonicalKitReceipt } = await import('@forgeax/engine-devkit/preview');
  const receipt = validateCanonicalKitReceipt(
    JSON.parse(await readFile(resolve(root, 'cook-receipt.json'), 'utf8')),
  );
  if (!receipt.ok) throw new Error(`${receipt.error.code}: ${receipt.error.detail.field}`);
  const sourcePath = resolve(root, receipt.value.transport.source);
  const metaPath = resolve(root, receipt.value.transport.meta);
  if (!existsSync(sourcePath) || !existsSync(metaPath))
    throw new Error('canonical preview kit source and Meta must be package-owned files');
  const [source, meta] = await Promise.all([readFile(sourcePath), readFile(metaPath)]);
  for (const [file, bytes, expectedDigest] of [
    [receipt.value.transport.source, source, receipt.value.source.digest],
    [receipt.value.transport.meta, meta, receipt.value.source.metaDigest],
  ] as const) {
    const actualDigest = `sha256:${sha256(bytes)}`;
    if (actualDigest !== expectedDigest)
      throw Object.assign(new Error(`preview-kit-source-mismatch: ${file}`), {
        code: 'preview-kit-source-mismatch',
        expected: 'canonical preview kit source and Meta bytes to match their cook receipt',
        hint: 'Run the canonical kit producer and publish its source, Meta, and receipt together.',
        detail: { file, expectedDigest, actualDigest },
      });
  }
  return { root, guid: receipt.value.source.guid };
}

function projectSsrIdentity(
  facts: ProjectFacts,
  inventory: PluginSourceInventory,
  generation: {
    readonly command: 'serve' | 'build';
    readonly base: string;
    readonly bootstrapRoot: BootstrapRoot;
    readonly sessionGeneration: number;
    readonly animation: AnimationPlaybackOptions;
    readonly appOptions: DevKitAppOptions;
  },
): SsrAdmissionIdentity {
  const digest = (value: unknown): string => `sha256:${sha256(JSON.stringify(value))}`;
  const inputs = [
    ...new Map([
      ...[...inventory.sourceInputs].map(
        ([path, revision]) => [relative(facts.root, path).split(sep).join('/'), revision] as const,
      ),
      ...renderFeatureSourceInputs(facts.root, generation.appOptions.renderFeatures),
    ]),
  ].sort(([left], [right]) => left.localeCompare(right));
  const sourceTree = digest(inputs);
  const lockSha256 = digest(
    inputs.filter(([path]) =>
      ['package.json', 'pnpm-lock.yaml', 'bun.lock', 'package-lock.json'].includes(path),
    ),
  );
  return {
    sourceHead: `project:${facts.id}`,
    sourceTree,
    lockSha256,
    buildSha256: digest({
      sourceTree,
      lockSha256,
      roots: Object.entries(facts.roots).sort(([left], [right]) => left.localeCompare(right)),
      ...generation,
    }),
  };
}

function pluginProgramModule(root: 'engine' | 'frontend', namespace?: string): string {
  return `virtual:forgeax/plugin-programs/${namespace ? `${namespace}/` : ''}${root}`;
}

function hostStorageSource(_target: BuildOptions['target'], projectId: string) {
  const id = JSON.stringify(projectId);
  return {
    appImport: 'createBrowserGameSaves',
    platformImports: 'createBrowserFileStore',
    gameHost: `saves: createBrowserGameSaves(() => globalThis.indexedDB, ${id}),
          files: createBrowserFileStore(${id}, 'game-files'),`,
    service: '',
    options: (request: string) => request,
    bootstrapData: (data: string) => data,
  };
}

/**
 * Water is automatically enabled when project source or Packs reference `@forgeax/engine/water`
 * (`features.water`), and `devkitAppOptions.water` can explicitly force `true` or `false`.
 */
function isWaterEnabled(appOptions: DevKitAppOptions, features: HostEnabledFeatures): boolean {
  return appOptions.water ?? features.water;
}

function appWaterImport(appOptions: DevKitAppOptions, features: HostEnabledFeatures): string {
  return isWaterEnabled(appOptions, features)
    ? "import { appWater } from '@forgeax/engine/water/app';\n"
    : '';
}

function appWaterOption(appOptions: DevKitAppOptions, features: HostEnabledFeatures): string {
  return isWaterEnabled(appOptions, features) ? 'water: appWater, ' : '';
}

interface HostEnabledFeatures {
  readonly audio: boolean;
  readonly skinning: boolean;
  readonly vfx: boolean;
  readonly animation: boolean;
  readonly input: boolean;
  readonly gamepad: boolean;
  readonly physics: boolean;
  readonly terrain: boolean;
  readonly water: boolean;
  readonly ui: boolean;
  readonly videoBridge: boolean;
  readonly runtimePacks: boolean;
  readonly rhiDebug: boolean;
  readonly profiler: boolean;
}

const ALL_HOST_FEATURES: HostEnabledFeatures = Object.freeze({
  audio: true,
  skinning: true,
  vfx: true,
  animation: true,
  input: true,
  gamepad: true,
  physics: true,
  terrain: true,
  water: true,
  ui: true,
  videoBridge: true,
  runtimePacks: true,
  rhiDebug: true,
  profiler: true,
});

function hostOptionalPlugins(features: HostEnabledFeatures, appOptions: DevKitAppOptions = {}) {
  return {
    audio: features.audio,
    animation: features.animation,
    input: features.input,
    gamepad: features.gamepad,
    physics: features.physics,
    terrain: features.terrain,
    water: isWaterEnabled(appOptions, features),
    ui: features.ui,
    videoBridge: features.videoBridge,
  };
}

function hostFeatureImports(features: HostEnabledFeatures, includeHostAudio: boolean): string {
  const lines: string[] = [];
  if (features.audio) {
    lines.push("import { audioPlugin } from '@forgeax/engine/audio';");
    lines.push("import { audioDecoderPlugin } from '@forgeax/engine/audio/decoder';");
    if (includeHostAudio) {
      lines.push(
        "import { createHostAudioConsumer, installAudioHostHooks } from '@forgeax/engine/audio/webaudio';",
      );
    } else {
      lines.push("import { createAudioIntentBackend } from '@forgeax/engine/audio';");
    }
  }
  if (features.skinning) {
    lines.push("import { skinningPlugin } from '@forgeax/engine/geometry/skinning';");
  }
  if (features.animation) {
    lines.push(
      "import { animationClipsPlugin, animationPlugin } from '@forgeax/engine/animation';",
    );
    lines.push("import { animationVisibilityPlugin } from '@forgeax/engine/animation/visibility';");
  }
  if (features.vfx) {
    lines.push("import { vfxCorePlugin } from '@forgeax/engine/vfx';");
  }
  if (features.gamepad) {
    lines.push("import { gamepadPlugin } from '@forgeax/engine/input/gamepad';");
  }
  if (features.physics) {
    lines.push("import { physicsComponentsPlugin } from '@forgeax/engine/physics';");
  }
  if (features.terrain) {
    lines.push("import { terrainCorePlugin } from '@forgeax/engine/terrain';");
    lines.push("import { terrainAssetPlugin } from '@forgeax/engine/terrain/assets';");
    lines.push(
      "import { installTerrainRenderHostBridge, terrainRenderPlugin } from '@forgeax/engine/terrain/render';",
    );
  }
  if (features.rhiDebug) {
    lines.push("import { installRhiDebugHostHooks } from '@forgeax/engine/rhi-debug';");
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function hostFeaturePluginExprs(features: HostEnabledFeatures): string[] {
  const list: string[] = [];
  if (features.audio) list.push('audioPlugin()', 'audioDecoderPlugin()');
  if (features.skinning) list.push('skinningPlugin()');
  if (features.vfx) list.push('vfxCorePlugin()');
  if (features.gamepad) list.push('gamepadPlugin()');
  if (features.physics) list.push('physicsComponentsPlugin()');
  if (features.terrain) {
    list.push('terrainCorePlugin()', 'terrainAssetPlugin()', 'terrainRenderPlugin()');
  }
  return list;
}

function hostAnimationPluginsExpr(features: HostEnabledFeatures): string {
  return features.animation
    ? 'animationPlugins: [animationPlugin(), animationClipsPlugin(), animationVisibilityPlugin()], '
    : '';
}

function hostAudioBackendFactoryExpr(features: HostEnabledFeatures): string {
  return features.audio ? 'createAudioBackend: createAudioIntentBackend, ' : '';
}

function hostProfilerFactoryExpr(features: HostEnabledFeatures): string {
  return features.profiler ? 'createProfiler, ' : '';
}

function hostProfilerImportExpr(features: HostEnabledFeatures): string {
  return features.profiler ? "import { createProfiler } from '@forgeax/engine/profiler';\n" : '';
}

function hostBootstrapWaterImport(
  appOptions: DevKitAppOptions,
  features: HostEnabledFeatures,
): string {
  return appWaterImport(appOptions, features);
}

function hostBootstrapWaterOption(
  appOptions: DevKitAppOptions,
  features: HostEnabledFeatures,
): string {
  return appWaterOption(appOptions, features);
}

function hostRhiDebugInstallerExpr(features: HostEnabledFeatures): string {
  const parts: string[] = [];
  if (features.rhiDebug) parts.push('installRhiDebug: installRhiDebugHostHooks');
  if (features.terrain) parts.push('installTerrainRender: installTerrainRenderHostBridge');
  return parts.length > 0 ? `${parts.join(', ')}, ` : '';
}

function executionBootstrapSource(
  factsRoot: string,
  bootstrapRoot: BootstrapRoot,
  sessionGeneration: number,
  ssrIdentity: SsrAdmissionIdentity,
  projectId: string,
  target?: BuildOptions['target'],
  appOptions: DevKitAppOptions = {},
  staticPrograms = false,
  programNamespace?: string,
  features: HostEnabledFeatures = ALL_HOST_FEATURES,
): string {
  const storage = hostStorageSource(target, projectId);
  const isProject = bootstrapRoot === 'project-bootstrap';
  const optionalPlugins = hostOptionalPlugins(features, appOptions);
  const bootstrapPlugins = [
    ...hostFeaturePluginExprs(features),
    ...(features.vfx ? ['vfx.plugin'] : []),
    '...gameFeatures.plugins',
    'bridge',
  ].join(', ');
  const bootstrapFeatures = [
    ...(features.vfx ? ['vfx.feature'] : []),
    '...gameFeatures.features',
  ].join(', ');
  const renderSelection = selectDemandedRenderPlugins(factsRoot, {
    target: target ?? 'browser',
    hasVfx: isProject && features.vfx && (appOptions.vfxDependencies?.length ?? 0) > 0,
    hasWater: appOptions.water === true,
  });
  return `${renderSelection.importBlock}${hostFeatureImports(features, false)}${hostProfilerImportExpr(features)}${hostBootstrapWaterImport(appOptions, features)}import { ${storage.appImport} } from '@forgeax/engine/app/browser';
import type { GameHost } from '@forgeax/engine/app';
import { ${storage.platformImports} } from '@forgeax/engine/platform/browser';
import { root, createPrograms } from '${pluginProgramModule('engine', programNamespace)}';
import { runtimeBinding } from 'virtual:forgeax/pack-runtime';
import { createRuntimePackOptions${staticPrograms ? '' : ', createRuntimePackDeliveryClient'} } from './runtime-packs';
${features.vfx ? "import { createGameVfx } from './game-vfx';\n" : ''}import { createGameRenderFeatures } from './game-render-features';
export default async function executionBootstrap(data) {
  ${features.rhiDebug ? 'installRhiDebugHostHooks();' : ''}
  const gameFeatures = ${JSON.stringify(isProject)} ? createGameRenderFeatures() : { features: [], plugins: [], vfxProviders: [], vfxProvidersForWorld: undefined };
  ${features.vfx ? `const vfx = createGameVfx({ isolateViewGraph: data?.isolateVfxViewGraph === true, instanceArenas: data?.vfxInstanceArenas !== false, nativePlanning: data?.vfxNativePlanning !== false, retainedResources: data?.vfxRetainedResources !== false, dependencies: ${JSON.stringify(isProject ? (appOptions.vfxDependencies ?? []) : [])}, providers: gameFeatures.vfxProviders, providersForWorld: gameFeatures.vfxProvidersForWorld });` : ''}
  ${staticPrograms ? '' : `let prepareDelivery: ReturnType<typeof createRuntimePackDeliveryClient> = async () => ({ error: 'Runtime Pack page bridge is not ready' });`}
  const bridge = {
    name: 'forgeax:worker-game-host', inject: ['world', 'assets', 'executionBootstrapHost'],
    apply(ctx) {
      ${staticPrograms ? '' : `const lifetime = new AbortController(); prepareDelivery = createRuntimePackDeliveryClient(data?.programDeliveryChannel, lifetime.signal); ctx.effect(() => () => lifetime.abort(), 'devkit/runtime-pack-delivery');`}
      ${gameProjectionSource}
      const inspection = { list: listGameProjection, read: readGameProjection };
      globalThis.__forgeaxGameInspection = inspection;
      ctx.effect(() => () => { if (globalThis.__forgeaxGameInspection === inspection) delete globalThis.__forgeaxGameInspection; gameProjectionDefinitions.clear(); }, 'devkit/source-inspection');
      ctx.provide('gameHost', { ...(ctx.executionBootstrapHost.canvas === undefined ? {} : { canvas: ctx.executionBootstrapHost.canvas }), drawingBufferSize: () => ctx.executionBootstrapHost.drawingBufferSize(), assets: ctx.assets, ...(ctx.executionBootstrapHost.port === undefined ? {} : { port: ctx.executionBootstrapHost.port }), app: { world: ctx.world, assets: ctx.assets, ...(ctx.executionBootstrapHost.configuration === undefined ? {} : { configuration: ctx.executionBootstrapHost.configuration }) }, ...(ctx.executionBootstrapHost.readGiDiagnostics === undefined ? {} : { readGiDiagnostics: () => ctx.executionBootstrapHost.readGiDiagnostics() }), ...(ctx.executionBootstrapHost.inspectRenderer === undefined ? {} : { inspectRenderer: (options) => ctx.executionBootstrapHost.inspectRenderer(options) }), ${storage.gameHost} gameProjection, setPointerLockAllowed: (allowed) => ctx.executionBootstrapHost.setPointerLockAllowed(allowed) } satisfies GameHost);
    },
  };
  const runtimePacks = ${storage.options(`await createRuntimePackOptions(runtimeBinding.scopeId${staticPrograms ? '' : ', () => prepareDelivery()'})`)};
  const pluginPrograms = createPrograms(${BROWSER_RANDOM_UUID_EXPR}, 'engine-worker', ${sessionGeneration}, runtimePacks.programHost);
  return {
    ${hostBootstrapWaterOption(appOptions, features)}optionalPlugins: ${JSON.stringify(optionalPlugins)},
    renderPlugins: ${renderSelection.listExpr}, targetCapabilities: ${JSON.stringify(renderSelection.targetCapabilities)},
    ${hostAnimationPluginsExpr(features)}${hostAudioBackendFactoryExpr(features)}${hostProfilerFactoryExpr(features)}${hostRhiDebugInstallerExpr(features)}ssrIdentity: ${JSON.stringify(ssrIdentity)},
    runtimePacks: { ...runtimePacks, programHost: pluginPrograms.programHost ?? runtimePacks.programHost }, features: [${bootstrapFeatures}], plugins: [${bootstrapPlugins}], pluginPrograms, ...(root === null || ${JSON.stringify(bootstrapRoot === 'resource-bootstrap')} ? {} : { root: { guid: root } }),
  };
}`;
}

interface HostPreviewFragments {
  readonly numMipImport: string;
  readonly extraImports: string;
  readonly resourceExpr: string;
  readonly ownerFactsBlock: string;
  readonly prepareProjectBlock: string;
  readonly workspaceLocals: string;
  readonly snapshotLocals: string;
  readonly notifyLostExpr: string;
  readonly workspacePluginsExpr: string;
  readonly appFeaturesExpr: string;
  readonly workspaceActivationBlock: string;
  readonly startupPluginsTail: string;
  readonly workspaceModeBoot: string;
  readonly postStartBranch: string;
}

function buildHostPreviewFragments(
  enabled: boolean,
  facts: ProjectFacts,
  previewSource: ReturnType<typeof workspacePreviewSource>,
  vpDebug: ReturnType<typeof viewportDebugViewSourceFragments>,
  rhiWindow: ReturnType<typeof previewRhiWindowFragments>,
  pluginsExpr: string,
  waterOption: string,
  startupTimeout: string,
  vfxEnabled = true,
  physicsFeatureEnabled = true,
  renderPluginsExpr = 'undefined',
  targetCapabilitiesExpr = 'undefined',
): HostPreviewFragments {
  if (!enabled)
    return {
      numMipImport: '',
      extraImports: '',
      resourceExpr: 'null, resource = undefined',
      ownerFactsBlock: '',
      prepareProjectBlock:
        'async function prepareProject(app) { await prepareAssetRegistry(app.assets); }',
      workspaceLocals:
        'const workspaceTarget = false, workspaceGame = false, workspaceMode = false, workspaceTargetId = "", workspaceResultService = undefined;\nconst recipeValue = null;',
      snapshotLocals: '',
      notifyLostExpr: 'undefined',
      workspacePluginsExpr: '',
      appFeaturesExpr: vfxEnabled
        ? '...(gameVfx === undefined ? {} : { features: [gameVfx.feature, ...gameFeatures.features] }),'
        : '...(gameFeatures.features.length === 0 ? {} : { features: gameFeatures.features }),',
      workspaceActivationBlock: '',
      startupPluginsTail: 'appBootstrapPlugin',
      workspaceModeBoot: '',
      postStartBranch: '  if (!workspaceMode) {',
    };
  return {
    numMipImport: ', numMipLevels',
    extraImports: `import { HOST_ASSEMBLY_SERVICE, HOST_ASSEMBLY_CHANGED_TOPIC } from '@forgeax/engine/devkit/host/transport';
${physicsFeatureEnabled ? '' : "import { physicsComponentsPlugin } from '@forgeax/engine/physics';\n"}${previewSource.imports}
${rhiWindow.imports}`,
    resourceExpr:
      "query.get('forgeax-resource-preview'), resource = resourceValue === null ? undefined : JSON.parse(resourceValue)",
    ownerFactsBlock: previewOwnerFactsSource(rhiWindow.helper),
    prepareProjectBlock: `let preparedResourceOwner;
${resourcePresentationSource}
${previewSource.lighting}
async function prepareProject(app) { await prepareAssetRegistry(app.assets); if (resource === undefined) return; preparedResourceOwner = await prepareResourcePreview(app, resource); return preparedResourceOwner.facts; }`,
    workspaceLocals: `const workspaceTarget = query.has('forgeaxWorkspace') && !workerExecution && bootstrapRoot === 'project-bootstrap', workspaceGame = workspaceTarget && query.get('forgeaxWorkspace') === 'game', workspaceMode = workspaceTarget && !workspaceGame;
const workspaceTargetId = query.get('forgeaxWorkspaceTarget') ?? 'forgeax-workspace-target', workspaceResultService = workspaceTarget ? (await import('@forgeax/engine/app/workspace')).engineWorkspaceResultService(workspaceTargetId) : undefined;
const recipeValue = query.get('forgeax-tool-recipe');`,
    snapshotLocals:
      "const snapshotValue = query.get('forgeax-tool-snapshot'), runIdValue = query.get('forgeax-tool-run-id');",
    notifyLostExpr:
      "workspaceResultService !== undefined ? () => { if (hostTransport === undefined) return; const sessionId = query.get('forgeaxWorkspaceSession') ?? 'forgeax-workspace-session'; void hostTransport.request(workspaceResultService, { kind: 'lost', id: 'page-lost:' + sessionId, sessionId, targetId: workspaceTargetId }).catch(() => {}); } : undefined",
    workspacePluginsExpr: '...(workspaceMode ? [physicsComponentsPlugin()] : []), ',
    appFeaturesExpr:
      '...(workspaceMode ? { features: [(await ensureVfxRuntimeHost()).feature] } : gameVfx === undefined ? {} : { features: [gameVfx.feature, ...gameFeatures.features] }),',
    workspaceActivationBlock: `    if (workspaceTarget) {
      activateWorkspace = async () => {
        if (hostTransport === undefined || workerExecution) throw new Error('Workspace requires its main-realm Host transport');
        const extent = (name, fallback) => { const value = Number(query.get(name)); return Number.isSafeInteger(value) && value > 0 ? value : fallback; };
        const headed = query.get('forgeaxWorkspaceHeaded') !== '0';
        const alignedExtent = workspaceGame ? await waitForWorkspacePlayExtentFrame(canvas, app.world.identity, resizeCanvas, { headed }) : undefined;
        if (workspaceGame) {
          const firstFrameAbort = new AbortController();
          const onFirstFrameHide = () => firstFrameAbort.abort();
          window.addEventListener('pagehide', onFirstFrameHide, { once: true });
          const firstFrameReady = await waitForWorkspacePlayFirstFrame(canvas, app.world.identity, { timeoutMs: ${startupTimeout}, signal: firstFrameAbort.signal }).finally(() => window.removeEventListener('pagehide', onFirstFrameHide));
          if (!firstFrameReady && !firstFrameAbort.signal.aborted) {
            throw Object.assign(new Error('Play timed out waiting for the first presented frame'), {
              code: 'engine-workspace-first-frame-timeout',
              expected: 'the Play target to complete its first presented frame before reporting running',
              hint: 'Inspect renderer startup logs or slow asset/shader compilation and restart Play.',
              detail: { worldId: app.world.identity, targetId: workspaceTargetId, timeoutMs: ${startupTimeout} },
            });
          }
          if (firstFrameAbort.signal.aborted) return;
        }
        const { engineWorkspaceBrowserPlugin } = await import('@forgeax/engine/app/workspace');
        const previewReloadListeners = new WeakMap();
        const subscribeAssetReload = (targetApp, listener) => {
          const set = previewReloadListeners.get(targetApp);
          if (!set) return () => {};
          set.add(listener);
          return () => set.delete(listener);
        };
        const fiber = await ctx.plugin(engineWorkspaceBrowserPlugin, {
          app, canvas, surface: engineWorkspaceSurface, transport: hostTransport, subscribeAssetReload,
          ...(workspaceMode ? { createPreviewApp: async ({ context, canvas: previewCanvas, asset, targetId }) => {
            const vfx = asset.kind === 'vfx' ? await makeVfxRuntimeHost() : undefined;
            const previewWater = ${waterOption ? 'undefined' : "asset.kind === 'material' && await isSingleLayerWaterPreviewAsset(app.assets, asset.guid) ? (await import('@forgeax/engine/water/app')).appWater : undefined"};
            ${rhiWindow.create}
            const created = await createApp(previewCanvas, {
              context, assetCatalog: app.pluginContext.get('runtimePacks')?.catalog ?? assetCatalog, plugins: [physicsComponentsPlugin()], ${waterOption}...(previewWater ? { water: previewWater } : {}),
              renderPlugins: ${renderPluginsExpr}, targetCapabilities: ${targetCapabilitiesExpr},
              ${previewSource.childAppOptions} ${rhiWindow.options}
              ...(asset.kind === 'scene' ? { viewportHitWarmup: true } : {}), ${vpDebug.previewOption} ...(vfx ? { features: [vfx.feature] } : {}),
              ...(import.meta.env.DEV ? { assetRuntimeBinding: runtimeScopeBinding } : {}), pointerLockAllowed: () => false,
            }, bundler);
            if (!created.ok) throw created.error;
            if (import.meta.env.DEV && typeof attachDevCatalogHotReload === 'function' && typeof context?.effect === 'function' && created.value?.assets) {
              const reloadListeners = new Set();
              previewReloadListeners.set(created.value, reloadListeners);
              const detachPreviewCatalogHotReload = attachDevCatalogHotReload(created.value.assets, {
                transport: hostTransport,
                invalidateCatalogCache: clearCatalogEnumerateCache,
                onReload: (guid) => { for (const listener of reloadListeners) listener(guid); },
              });
              context.effect(() => () => { previewReloadListeners.delete(created.value); detachPreviewCatalogHotReload(); }, 'devkit/preview-catalog-hot-reload');
            }
            ${rhiWindow.arm}
            if (vfx) previewVfxHosts.set(created.value, vfx);
            return created.value;
          } } : {}),
          ...(workspaceGame ? { input: ctx.engineWorkspaceInput, gameReads: function* () { if (pageHidden || appState.current !== app) return; for (const entry of gameProjectionDefinitions.values()) if (entry.kind === 'read' && entry.definition.workspace) yield entry.definition; } } : {}),
          project: { id: ${JSON.stringify(facts.id)}, root: ${JSON.stringify(facts.root)}, name: ${JSON.stringify(facts.name)}, assetRoots: ${JSON.stringify(facts.assetRoots)}, assetLibraries: ${JSON.stringify(facts.assetLibraries.map((library) => library.specifier))} },
          target: { sessionId: query.get('forgeaxWorkspaceSession'), targetId: query.get('forgeaxWorkspaceTarget'), worldId: app.world.identity, headed, width: alignedExtent && alignedExtent.width > 0 ? alignedExtent.width : extent('forgeaxWorkspaceWidth', 1280), height: alignedExtent && alignedExtent.height > 0 ? alignedExtent.height : extent('forgeaxWorkspaceHeight', 720), url: (() => { const value = new URL(location.href); value.searchParams.delete(${JSON.stringify(LIVE_BRIDGE_OWNER_PARAM)}); return value.href; })() },
          openResourcePreview: async ({ app: previewApp, asset, canvas: previewCanvas, runtimeSnapshot }) => {
            const owner = await prepareResourcePreview(previewApp, { kind: asset.kind, guid: asset.guid, ...(runtimeSnapshot === undefined ? {} : { runtimeSnapshot }) }, previewCanvas);
            return { close: owner.close, refreshContent: owner.refreshContent, assetBinding: owner.assetBinding, ...(owner.material === undefined ? {} : { material: owner.material }), ...(owner.texture === undefined ? {} : { texture: owner.texture }), ...(owner.display === undefined ? {} : { display: owner.display }) };
          },
          ${previewSource.sceneOption}
        });
        await fiber.await();
      };
    }`,
    startupPluginsTail:
      "...(workspaceGame ? [{ name: 'forgeax:workspace-input-bootstrap', async apply(ctx) { const { engineWorkspaceInputPlugin } = await import('@forgeax/engine/app/workspace'); const fiber = ctx.plugin(engineWorkspaceInputPlugin, { canvas }); await fiber.await(); } }] : []), ...(workspaceMode ? [] : [appBootstrapPlugin])",
    workspaceModeBoot: `if (workspaceMode) {
  await frontendHost.activate();
  const appFiber = hostContext.plugin(appBootstrapPlugin);
  try { await appFiber.await(); } catch (error) {
    await appFiber.dispose(); globalThis.__forgeaxStartup?.fail?.(error);
    await reportWorkspaceFailure('workspace-bootstrap-failed', error);
  }
}
`,
    postStartBranch: `  if (workspaceMode && hostTransport !== undefined) {
    let queue = Promise.resolve();
    const applyWorkspaceAssembly = (assembly) => (queue = queue.then(async () => { if (assembly.revision !== frontendHost.assembly.current.revision) await frontendHost.update(assembly); }).catch((error) => hostTransport.close(error)));
    removeWorkspaceAssemblySubscription = hostTransport.subscribe(HOST_ASSEMBLY_CHANGED_TOPIC, applyWorkspaceAssembly);
    await applyWorkspaceAssembly(await hostTransport.request(HOST_ASSEMBLY_SERVICE, undefined));
  }
${toolPreviewHostSource(pluginsExpr)}if (!workspaceMode) {`,
  };
}

function boundRootActivationSource(
  binding: DevKitHostBinding | undefined,
  startupTimeout: string,
): { readonly preActivate: string; readonly activateBranch: string } {
  const boundRoot =
    binding?.workspace?.execution === 'game'
      ? undefined
      : (binding?.frontendAssembly ?? binding?.backend.assembly.current)?.root;
  const prep = binding?.frontendModule?.prepare;
  const spec = binding?.frontendModule?.specifier;
  const preActivate = prep
    ? `const preparedFrontendModule = await import(${JSON.stringify(spec)}); const preparedFrontend = await startNativePlugin(hostContext, preparedFrontendModule[${JSON.stringify(prep)}], initialAssembly.root?.config, { timeoutMs: ${startupTimeout} }); if (!preparedFrontend.ok) throw preparedFrontend.error;`
    : '';
  if (!boundRoot) return { preActivate, activateBranch: '' };
  const reusePrepared = prep
    ? `if (plugin === preparedFrontendModule[${JSON.stringify(prep)}]) return { fiber: preparedFrontend.value, dispose: () => preparedFrontend.value.dispose() };`
    : '';
  return {
    preActivate,
    activateBranch: `if (canonicalHostJson(descriptor) === canonicalHostJson(${JSON.stringify(boundRoot)})) {
      const module = await import(${JSON.stringify(spec)});
      const plugin = module[${JSON.stringify(binding?.frontendModule?.export ?? 'default')}];
      ${reusePrepared}
      if (!ctx.registry.resolve(plugin)) throw new Error('external frontend module is missing its selected native plugin export');
      const started = await startNativePlugin(ctx, plugin, descriptor.config, { signal, timeoutMs: startupTimeoutMs });
      if (!started.ok) throw started.error;
      return { fiber: started.value, dispose: () => started.value.dispose() };
    }`,
  };
}

interface HostSourceInput {
  readonly facts: ProjectFacts;
  readonly bootstrapRoot: BootstrapRoot;
  readonly canonicalEnvironmentGuid?: string | undefined;
  readonly binding?: DevKitHostBinding | undefined;
  readonly rhiCaptureEnabled: boolean;
  readonly devMode: boolean;
  readonly initialAssembly: HostAssembly;
  readonly ssrIdentity: SsrAdmissionIdentity;
  readonly previewRhiWindow: boolean;
  readonly animation: AnimationPlaybackOptions;
  readonly target: BuildOptions['target'];
  readonly appOptions: DevKitAppOptions;
  readonly materialProfile: BuildOptions['materialProfile'];
  readonly staticPrograms: boolean;
  readonly programNamespace?: string | undefined;
  readonly viewportDebugView: boolean;
  readonly features?: HostEnabledFeatures | undefined;
}

function hostProfilerSource(
  devMode: boolean,
  profilerEnabled = false,
): {
  readonly importSource: string;
  readonly initExpr: string;
} {
  return devMode || profilerEnabled
    ? {
        importSource: "import { createProfiler } from '@forgeax/engine/profiler';",
        initExpr: devMode
          ? 'createProfiler()'
          : 'cpuProfileRequested ? createProfiler() : undefined',
      }
    : {
        importSource: '',
        initExpr: 'undefined',
      };
}

function hostUiInspectionSource(devMode: boolean): string {
  return devMode
    ? "() => import('@forgeax/engine/ui').then((m) => m.inspectUi)"
    : "async () => () => ({ ok: false, error: 'UI inspection runs only on a development host' })";
}

function hostRenderPluginSelection(input: HostSourceInput) {
  return selectDemandedRenderPlugins(input.facts.root, {
    target: input.target ?? 'browser',
    devMode: input.devMode,
    hasVfx:
      input.bootstrapRoot !== 'resource-bootstrap' &&
      (input.features?.vfx ?? true) &&
      (input.appOptions.vfxDependencies?.length ?? 0) > 0,
    hasWater: input.bootstrapRoot !== 'resource-bootstrap' && input.appOptions.water === true,
    includePreviewPlugins:
      input.bootstrapRoot === 'resource-bootstrap' ||
      (input.binding !== undefined && input.binding.workspace?.execution !== 'game'),
  });
}

function hostExecutionFlags(input: HostSourceInput) {
  const isResourceRoot = input.bootstrapRoot === 'resource-bootstrap';
  const includePreviewRuntime = input.devMode || isResourceRoot || input.binding !== undefined;
  const features = input.features ?? ALL_HOST_FEATURES;
  return {
    isResourceRoot,
    includePreviewRuntime,
    previewRhiWindow: includePreviewRuntime && input.previewRhiWindow && !input.rhiCaptureEnabled,
    executionWorkersJson: JSON.stringify(
      isResourceRoot || input.binding !== undefined
        ? null
        : environmentExecutionWorkers(input.appOptions.execution?.workers),
    ),
    startupTimeout: JSON.stringify(input.facts.startupTimeoutMs ?? null),
    frameTimeout: JSON.stringify(
      input.facts.frameTimeoutMs === undefined ? 15_000 : input.facts.frameTimeoutMs,
    ),
    plugins: isResourceRoot ? [] : hostFeaturePluginExprs(features),
  };
}

function prepareHostSourceFragments(input: HostSourceInput) {
  const {
    facts,
    binding,
    devMode,
    target,
    appOptions,
    staticPrograms,
    programNamespace,
    viewportDebugView,
    features = ALL_HOST_FEATURES,
  } = input;
  const {
    includePreviewRuntime,
    previewRhiWindow: showPreviewRhiWindow,
    executionWorkersJson,
    startupTimeout,
    frameTimeout,
    plugins,
  } = hostExecutionFlags(input);
  const previewSource = workspacePreviewSource(binding, appOptions.canvasPixelRatio);
  const vpDebug = viewportDebugViewSourceFragments(devMode, viewportDebugView);
  const storage = hostStorageSource(target, facts.id);
  const rhiWindow = previewRhiWindowFragments(showPreviewRhiWindow);
  const packHostArg = staticPrograms
    ? ''
    : ", undefined, ctx.get('frontendPlatform', false)?.createPackProgramHost";
  const runtimePackOptions = storage.options(
    `await createRuntimePackOptions(runtimeScopeBinding.scopeId${packHostArg})`,
  );
  const deliverySource = nativeProgramSource(staticPrograms, appOptions, programNamespace);
  const optionalPlugins = hostOptionalPlugins(features, appOptions);
  const optionalPluginsExpr = `optionalPlugins: ${JSON.stringify(optionalPlugins)},`;
  const pluginsPrefix = plugins.length > 0 ? `${plugins.join(', ')}, ` : '';
  const bound = boundRootActivationSource(binding, startupTimeout);
  const renderSelection = hostRenderPluginSelection(input);
  const pv = buildHostPreviewFragments(
    includePreviewRuntime,
    facts,
    previewSource,
    vpDebug,
    rhiWindow,
    plugins.join(', '),
    appWaterOption(appOptions, features),
    startupTimeout,
    features.vfx,
    features.physics,
    renderSelection.listExpr,
    JSON.stringify(renderSelection.targetCapabilities),
  );
  const deliveryChannelSetup = staticPrograms
    ? ''
    : `const programDeliveryChannel = workerExecution ? ${BROWSER_RANDOM_UUID_EXPR} : undefined; if (programDeliveryChannel !== undefined) ctx.effect(() => serveRuntimePackDelivery(programDeliveryChannel), 'devkit/runtime-pack-delivery');`;
  const disposePreparedFrontend = binding?.frontendModule?.prepare
    ? 'await preparedFrontend.value.dispose();'
    : '';
  const profilerSource = hostProfilerSource(devMode, features.profiler);
  const uiInspectionSource = hostUiInspectionSource(devMode);
  return {
    features,
    previewSource,
    vpDebug,
    storage,
    runtimePackOptions,
    deliverySource,
    optionalPluginsExpr,
    pluginsPrefix,
    startupTimeout,
    frameTimeout,
    bound,
    pv,
    executionWorkersJson,
    deliveryChannelSetup,
    disposePreparedFrontend,
    profilerSource,
    uiInspectionSource,
    renderSelection,
    appOptionSource: `configuration,
            uiRoot: document.querySelector('#game-ui') ?? document.body,`,
    appDeviceSource: `...(pointerLockAllowed === undefined ? {} : { pointerLockAllowed }),
            ...(gpuStub === undefined ? {} : { gpuStub }),`,
  };
}

function hostSource(input: HostSourceInput): string {
  const {
    facts,
    bootstrapRoot,
    canonicalEnvironmentGuid,
    rhiCaptureEnabled,
    initialAssembly,
    ssrIdentity,
    animation,
    appOptions,
    materialProfile,
    programNamespace,
  } = input;
  const {
    features,
    previewSource,
    vpDebug,
    storage,
    runtimePackOptions,
    deliverySource,
    optionalPluginsExpr,
    pluginsPrefix,
    startupTimeout,
    frameTimeout,
    bound,
    pv,
    executionWorkersJson,
    deliveryChannelSetup,
    disposePreparedFrontend,
    profilerSource,
    uiInspectionSource,
    renderSelection,
    appOptionSource,
    appDeviceSource,
  } = prepareHostSourceFragments(input);

  return `${renderSelection.importBlock}import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
${profilerSource.importSource}
${appWaterImport(appOptions, features)}import type { App } from '@forgeax/engine/app';
import { ${STARTUP_PROGRESS_IMPORTS}${pv.numMipImport} } from '@forgeax/engine/types';
import { activateExecutionRoot, assembleAssetRuntime, assembleRuntimePacks, createApp, createBrowserConfigurationHost, createRendererInspectionError, EngineConfigurationError, gameHostPlugin, ${storage.appImport}, syncCanvasDrawingBuffer, withEngineSettings } from '@forgeax/engine/app/browser';
import { Context, startNativePlugin } from '@forgeax/engine/plugin';
import { ShaderRegistry } from '@forgeax/engine/shader';
import { createRuntimePackOptions${deliverySource.importMember} } from './runtime-packs';
import { ${storage.platformImports} } from '@forgeax/engine/platform/browser';
${deliverySource.importBootstrap}
import { root as engineRoot, createPrograms as enginePrograms } from '${pluginProgramModule('engine', programNamespace)}';
import { root as hostRoot, rootDescriptor as hostDescriptor, createPrograms as hostPrograms } from '${pluginProgramModule('frontend', programNamespace)}';
import { AssetRegistry, createCatalogSource, createCatalogHotSubscription } from '@forgeax/engine/assets-runtime';
import { createRuntimeAssetImportTransport, runtimeBinding } from 'virtual:forgeax/pack-runtime';
import { attachDevCatalogHotReload, createFrontendHost, waitForWorkspacePlayExtentFrame, waitForWorkspacePlayFirstFrame } from '@forgeax/engine/devkit/host/frontend';
import { createBrowserFrontendPlatform, createFrontendPlatformPlugin } from '@forgeax/engine/devkit/host/platform';
import { createHostAssembly, canonicalHostJson } from '@forgeax/engine/devkit/host/protocol';
${pv.extraImports}
${hostFeatureImports(features, true)}

const initialAssembly = createHostAssembly({ ...${JSON.stringify(initialAssembly)}, ...(hostDescriptor === null ? {} : { root: hostDescriptor }) });
${features.rhiDebug ? 'installRhiDebugHostHooks();' : ''}
${features.audio ? 'installAudioHostHooks();' : ''}
const hostContext = new Context();
${bound.preActivate}
const preparedPlatform = hostContext.get('frontendPlatform', false), frontendPlatform = preparedPlatform ?? createBrowserFrontendPlatform(), location = frontendPlatform.window.location;
const bootstrapRoot = ${JSON.stringify(bootstrapRoot)}, canonicalEnvironmentGuid = ${JSON.stringify(canonicalEnvironmentGuid ?? null)};
const query = new URLSearchParams(location.search);
const isolateVfxViewGraph = query.get('forgeax-vfx-view-graph') !== 'monolithic';
const vfxInstanceArenas = query.get('forgeax-vfx-instance-arena') !== 'individual';
const vfxNativePlanning = query.get('forgeax-vfx-planning') !== 'raw';
const vfxRetainedResources = query.get('forgeax-vfx-resources') !== 'declarations';
const resourceValue = ${pv.resourceExpr};
const executionWorkers = ${executionWorkersJson};
const workerExecution = executionWorkers !== null;
const animation = ${JSON.stringify(animation)};
const canvas = document.querySelector('#app');
if (!(canvas instanceof HTMLCanvasElement)) throw new Error('forgeax: missing canvas');
let configuredCanvasPixelRatio = ${appOptions.canvasPixelRatio === undefined ? 'undefined' : JSON.stringify(appOptions.canvasPixelRatio)};
const engineWorkspaceSurface = canvas.parentElement ?? canvas, resizeCanvas = () => syncCanvasDrawingBuffer(canvas, undefined, configuredCanvasPixelRatio), resizeObserver = new ResizeObserver(resizeCanvas);
if (!workerExecution) { resizeObserver.observe(canvas); resizeCanvas(); }
const runtimeScopeBinding = runtimeBinding;
if (runtimeScopeBinding === undefined) throw new Error('forgeax: Vite Pack runtime binding is required in the generated host');
const assetCatalog = createCatalogSource({ url: import.meta.env.DEV ? runtimeScopeBinding.catalogUrl : new URL('pack-index.json', document.baseURI).href, ...(import.meta.env.DEV ? { expectedScope: runtimeScopeBinding, subscribe: createCatalogHotSubscription(import.meta.hot) } : {}) });
const bundlerAdapter = forgeaxBundlerAdapter(), bundler = { ...bundlerAdapter, shaderManifestUrl: new URL(bundlerAdapter.shaderManifestUrl, location.href).href, ...(import.meta.env.DEV ? { importTransport: createRuntimeAssetImportTransport(runtimeScopeBinding) } : {}) };
const assetPreparation = new WeakMap();
let clearCatalogEnumerateCache: (() => void) | undefined;
{
  const rawEnumerate = assetCatalog.enumerate.bind(assetCatalog);
  const rawSubscribe = assetCatalog.subscribe.bind(assetCatalog);
  let cachedCatalogPromise: ReturnType<typeof assetCatalog.enumerate> | undefined;
  clearCatalogEnumerateCache = () => {
    cachedCatalogPromise = undefined;
  };
  assetCatalog.enumerate = () => {
    if (cachedCatalogPromise !== undefined) return cachedCatalogPromise;
    const p = rawEnumerate().then(
      (res) => {
        if (!res.ok && cachedCatalogPromise === p) cachedCatalogPromise = undefined;
        return res;
      },
      (err) => {
        if (cachedCatalogPromise === p) cachedCatalogPromise = undefined;
        throw err;
      },
    );
    cachedCatalogPromise = p;
    return p;
  };
  assetCatalog.subscribe = (listener) =>
    rawSubscribe((delta) => {
      cachedCatalogPromise = undefined;
      listener(delta);
    });
}
function prepareAssetRegistry(assets) {
  let pending = assetPreparation.get(assets);
  if (pending === undefined) assetPreparation.set(assets, (pending = (async () => { const catalog = await assets.enumerateCatalog(); if (!catalog.ok) throw catalog.error; })()));
  return pending;
}
${pv.ownerFactsBlock}
${gameProjectionSource}
const gameTime = import.meta.env.DEV ? (await import('@forgeax/engine/devkit/host/game-time')).createGameTimeControl({ now: () => performance.now(), delay: (ms) => new Promise((r) => setTimeout(r, ms)), idle: () => new Promise((resolve) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); resolve(); }; c.port2.postMessage(0); }) }) : undefined;
const advanceGameTime = async (app, request) => gameTime?.advance(app, request) ?? { ok: false, frames: 0, error: 'advance runs only on a development host' };
const clockGameTime = (app, request) => gameTime?.clock(app, request) ?? { running: false, error: 'the time scale runs only on a development host' };
const loadUiInspection = ${uiInspectionSource};
async function inspectGameRenderer(app, isCurrent) {
  const failure = (reason, cause) => { const e = createRendererInspectionError(reason, typeof cause === 'string' ? cause : undefined); return { ok: false, error: { code: e.code, expected: e.expected, hint: e.hint, detail: e.detail } }; };
  if (!isCurrent()) return failure('stale-session');
  try {
    const fields = ['state', 'frame', 'capabilities', 'deviceInfo']; let result;
    if (app.renderer !== undefined) { if (typeof app.renderer.state !== 'function' || app.renderer.state() !== 'alive') return failure('not-ready'); result = { ok: true, value: app.renderer.inspect({ fields }) }; }
    else if (typeof app.remoteEval === 'function') result = await app.remoteEval('return await execution.inspectRenderer({ fields: ["state", "frame", "capabilities", "deviceInfo"] });');
    else return failure('not-ready');
    if (!isCurrent()) return failure('stale-session');
    if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean' || (result.ok && (result.value === null || typeof result.value !== 'object'))) return failure('invalid-result');
    const snapshot = structuredClone(result.ok ? { ok: true, value: Object.fromEntries(fields.map((f) => [f, result.value[f]])) } : result);
    return isCurrent() ? snapshot : failure('stale-session');
  } catch (cause) { return failure(isCurrent() ? 'inspection' : 'stale-session', cause instanceof Error ? cause.message : undefined); }
}
function createGameInspection(app, projection, diagnostics) {
  const current = () => globalThis.__forgeaxGameInspection === inspection && appState.current === app;
  const inspection = { configuration: () => app.configuration?.inspect(), setQuality: (selection) => app.configuration?.setQuality(selection), ...projection, ...(diagnostics === undefined ? {} : { advance: (req) => advanceGameTime(app, req), clock: (req) => clockGameTime(app, req), ui: (req) => diagnostics.inspectUi(current() ? document.body : undefined, req), inspectRenderer: () => inspectGameRenderer(app, () => diagnostics.isLive() && current()), renderer: diagnostics.renderer }) };
  return inspection;
}
function exposeGameInspection(app, inspectUi, isLive = () => true) {
  const rendererErrors = trackRendererErrors(app, import.meta.env.DEV);
  globalThis.__forgeaxGameInspection = createGameInspection(app, { list: () => listGameProjection(), read: (id) => readGameProjection(id) }, { isLive, inspectUi, renderer() { const i = app.renderer.inspect(); return { state: i.state, frameId: i.frame.frameId, frame: i.frame, capabilities: i.capabilities, limits: i.limits, execution: app.execution.report(), configuration: app.configuration?.inspect(), lastError: app.lastError, rendererError: rendererErrors.read() }; } });
}
function rendererErrorSource(error) {
  let source;
  for (let entry = error, depth = 0; entry !== null && typeof entry === 'object' && depth < 8; entry = entry.detail?.cause, depth += 1)
    if (typeof entry.code === 'string' && !entry.code.startsWith('app-')) source = entry;
  return source;
}
function trackRendererErrors(app, log) {
  let latest = null, first = null, count = 0; const logged = new Set(), completed = () => app.execution.report().frame.completed;
  const isShaderCompile = (code, msg) => /Error while parsing WGSL|CreateShaderModule|Invalid ShaderModule|ShaderModuleDescriptor|shader compilation|shader-compile|failed to compile shader|WGSL.*(?:error|invalid|parse|expected|unresolved|unknown|type)|(?:tint|naga).*(?:error|invalid|failed)/i.test(msg) || /wgsl|shader-compile|shader-parse|shader-module/i.test(String(code ?? ''));
  const unsubscribe = app.onError((error) => {
    const source = rendererErrorSource(error); if (source === undefined) return;
    count += 1; const entry = { code: source.code, message: String(source.hint ?? source.message ?? '').slice(0, 4096), frame: completed() };
    latest = entry;
    if (first === null || (!isShaderCompile(first.code, first.message) && isShaderCompile(entry.code, entry.message))) first = entry;
    const key = entry.code + ' ' + entry.message; if (!log || logged.has(key) || logged.size >= 16) return;
    logged.add(key); console.warn('[forgeax] renderer error ' + entry.code + ' at frame ' + entry.frame + ': ' + entry.message + ' (logged once; __forgeaxGameInspection.renderer().rendererError counts repeats)');
  });
  return { read: () => (latest === null ? null : { ...latest, ...(first !== null && (first.code !== latest.code || first.message !== latest.message) ? { firstError: first } : {}), framesAgo: Math.max(0, completed() - latest.frame), count }), unsubscribe };
}
${pv.prepareProjectBlock}
const gpuPassTiming = query.get(${JSON.stringify(GPU_PASS_TIMING_PARAM)}) === '1' ? {} : undefined, renderAblation = query.get('forgeax-render-ablation') ?? undefined, shadowWorkload = query.get('forgeax-shadow-workload') === '1' ? true : undefined, geometryLane = query.get('forgeax-geometry-lane') === 'direct' ? 'direct' : undefined;
const featureReadOnlyDepthBatchDiagnostic = (() => {
  const v = query.getAll('forgeax-feature-read-only-depth-batch'); if (v.length === 0) return undefined; if (v.length !== 1 || (v[0] !== '0' && v[0] !== '1')) throw new Error('Read-only depth batching diagnostic requires exactly one 0 or 1'); return v[0] === '1';
})();
const gbufferBatchOrderDiagnostic = (() => {
  const order = query.get('forgeax-gbuffer-order'), encoded = query.get('forgeax-gbuffer-program-digests'); if (order === null && encoded === null) return undefined; if ((order !== 'near' && order !== 'far') || encoded === null) throw new Error('GBuffer ordering diagnostic requires near/far order and audited program digests'); const programDigests = JSON.parse(encoded); if (!Array.isArray(programDigests) || programDigests.length > 128 || !programDigests.every((d) => typeof d === 'string' && /^sha256:[0-9a-f]{64}$/.test(d))) throw new Error('GBuffer ordering diagnostic program digests must be SHA-256 values'); return { order, programDigests };
})();
const renderTaskYield = ['features', 'completion', 'none'].includes(query.get('forgeax-render-task-yield') ?? '') ? query.get('forgeax-render-task-yield') : ${JSON.stringify(appOptions.renderTaskYield ?? 'none')};
const renderPipelineCapacity = ({ '2': 2, '3': 3, '4': 4 })[query.get('forgeax-render-pipeline-capacity') ?? ''] ?? ${JSON.stringify(appOptions.renderPipelineCapacity ?? 3)};
const dynamicGeometryMeshBudgetBytes = query.has('forgeax-dynamic-mesh-budget-bytes') ? Number(query.get('forgeax-dynamic-mesh-budget-bytes')) : ${JSON.stringify(appOptions.dynamicGeometryMeshBudgetBytes)};
const textureMipSkip = query.has('forgeax-texture-mip-skip') ? Number(query.get('forgeax-texture-mip-skip')) : ${JSON.stringify(appOptions.textureMipSkip)};
const cpuProfileRequested = query.get('forgeax-cpu-profile') === '1', rhiCaptureRequested = query.get('forgeax-rhi-capture') === '1' || ${JSON.stringify(rhiCaptureEnabled)};
const gpuStub = query.get('forgeax-gpu-stub') === '1' ? (await import('@forgeax/engine/app/browser')).DEFAULT_WEBGPU_STUB_PROFILE : undefined;
const renderBackendValue = query.get('forgeax-render-backend');
const renderBackend = renderBackendValue === 'auto' || renderBackendValue === 'webgpu' || renderBackendValue === 'webgl2' ? renderBackendValue : undefined;
if (query.has('forgeax-render-backend') && renderBackend === undefined) throw new EngineConfigurationError('configuration-invalid', { path: 'rendering.renderBackend', reason: 'unknown backend selector' });
const configuration = withEngineSettings(${JSON.stringify(engineConfigurationForAppOptions(appOptions, 'browser'))}, {
  ...(animation === undefined ? {} : { simulation: { animation } }), ${previewSource.presentation}
  rendering: { ...(query.has('forgeax-dynamic-mesh-budget-bytes') ? { resources: { dynamicGeometryMeshBudgetBytes } } : {}), ...(query.has('forgeax-texture-mip-skip') ? { qualityLimits: { textureMipSkip } } : {}), ...(renderBackend === undefined ? {} : { renderBackend }) },
  execution: { ...(query.has('forgeax-render-pipeline-capacity') ? { renderPipelineCapacity } : {}), ...(executionWorkers === null || Object.keys(executionWorkers).length === 0 ? {} : { workers: executionWorkers }) },
});
if (configuration.settings?.presentation?.canvasPixelRatio !== undefined) {
  configuredCanvasPixelRatio = configuration.settings.presentation.canvasPixelRatio;
  if (!workerExecution) resizeCanvas();
}
const profiler = ${profilerSource.initExpr};
${pv.workspaceLocals}
const startupCover = bootstrapRoot === 'project-bootstrap' && recipeValue === null ? globalThis.__forgeaxStartup : undefined;
${startupProgressSource(appOptions.loadingLabels)}${pv.snapshotLocals}
const appState: { current?: App | import('@forgeax/engine/app').ExecutionApp } = {};
let disposeFrontendHost, activateGameHost: (() => Promise<void>) | undefined, removeStartupErrorListener, removeStartupInputBinding, activateWorkspace;
const notifyWorkspacePageLost = ${pv.notifyLostExpr};
const appBootstrapPlugin = {
  name: 'forgeax:generated-app-bootstrap',
  inject: workspaceGame ? ['engineWorkspaceInput'] : [],
  async apply(ctx) {
    const ownsPageLifecycle = bootstrapRoot !== 'resource-bootstrap' && resource === undefined && recipeValue === null;
    let pageHidden = false;
    ctx.effect(() => {
      const onPageHide = () => { pageHidden = true; notifyWorkspacePageLost?.(); resizeObserver.disconnect(); if (disposeFrontendHost !== undefined) void disposeFrontendHost(); else void appState.current?.dispose(); };
      if (ownsPageLifecycle) window.addEventListener('pagehide', onPageHide, { once: true });
      return () => { if (ownsPageLifecycle) window.removeEventListener('pagehide', onPageHide); };
    }, 'devkit/generated-page-lifecycle');
    const pointerLockAllowed = query.has('forgeaxCapture') || recipeValue !== null ? () => false : undefined;
    let touchControls = window.matchMedia('(pointer: coarse)').matches;
    const controlModeListeners = new Set<() => void>();
    const controlMode: NonNullable<import('@forgeax/engine/app').GameHost['controlMode']> = {
      read: () => document.pointerLockElement === canvas ? 'pointer-locked' : touchControls ? 'touch' : 'pointer',
      subscribe: listener => { controlModeListeners.add(listener); return () => { controlModeListeners.delete(listener); }; },
    };
    ctx.effect(() => {
      const notify = () => { for (const listener of controlModeListeners) listener(); };
      const pointer = (event: PointerEvent) => {
        if (event.pointerType !== 'touch' && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
        const next = event.pointerType === 'touch';
        if (next === touchControls) return;
        touchControls = next; notify();
      };
      document.addEventListener('pointerdown', pointer, { capture: true });
      document.addEventListener('pointerlockchange', notify);
      return () => { document.removeEventListener('pointerdown', pointer, { capture: true }); document.removeEventListener('pointerlockchange', notify); controlModeListeners.clear(); };
    }, 'devkit/game-control-mode');
    if (profiler !== undefined) ctx.provide('profiler', profiler);
    ${deliveryChannelSetup}
    ${storage.service}
    const gameChannel = workerExecution || (bootstrapRoot === 'project-bootstrap' && !workspaceMode) ? new MessageChannel() : undefined;
    if (gameChannel !== undefined) ctx.effect(() => () => { gameChannel.port1.close(); gameChannel.port2.close(); }, 'devkit/game-channel');
    const runtimePacks = workerExecution ? undefined : ${runtimePackOptions};
    const pluginPrograms = workerExecution ? undefined : enginePrograms(${BROWSER_RANDOM_UUID_EXPR}, 'engine-main', initialAssembly.sessionGeneration, runtimePacks.programHost);
    const hasGameFeatures = !workerExecution && bootstrapRoot === 'project-bootstrap' && !workspaceMode && resource === undefined && recipeValue === null;
    ${
      features.vfx
        ? `const localGameModules = hasGameFeatures ? await Promise.all([import('./game-render-features'), import('./game-vfx')]) : undefined;
    const gameFeatures = localGameModules?.[0].createGameRenderFeatures() ?? { features: [], plugins: [], vfxProviders: [], vfxProvidersForWorld: undefined };
    const gameVfx = localGameModules?.[1].createGameVfx({ isolateViewGraph: isolateVfxViewGraph, instanceArenas: vfxInstanceArenas, nativePlanning: vfxNativePlanning, retainedResources: vfxRetainedResources, dependencies: ${JSON.stringify(appOptions.vfxDependencies ?? [])}, providers: gameFeatures.vfxProviders, providersForWorld: gameFeatures.vfxProvidersForWorld });`
        : `const localGameModules = hasGameFeatures ? await Promise.all([import('./game-render-features')]) : undefined;
    const gameFeatures = localGameModules?.[0].createGameRenderFeatures() ?? { features: [], plugins: [], vfxProviders: [], vfxProvidersForWorld: undefined };
    const gameVfx = undefined;`
    }
    ${features.audio ? 'let hostAudio: ReturnType<typeof createHostAudioConsumer> | undefined;' : 'const hostAudio = undefined;'}
    ${vpDebug.setup}
    const result = await createApp(
      canvas,
      workerExecution ? {
        ${appOptionSource}
        execution: {
          workers: executionWorkers, ${optionalPluginsExpr} ${deliverySource.bootstrapOption}
          bootstrapData: ${storage.bootstrapData(deliverySource.bootstrapData)},
          ...(gameChannel === undefined ? {} : { bootstrapPort: gameChannel.port2 }),
          frameTimeoutMs: ${frameTimeout},
          startupTimeoutMs: ${startupTimeout}, bootstrap: ${deliverySource.bootstrapUrl},
          assetCatalog: { url: import.meta.env.DEV ? runtimeScopeBinding.catalogUrl : new URL('pack-index.json', document.baseURI).href, ...(!import.meta.env.DEV && typeof assetCatalog !== 'undefined' && typeof assetCatalog?.enumerate === 'function' && typeof hostRoot !== 'undefined' && hostRoot !== null ? await (async () => { const c = await assetCatalog.enumerate(); return c.ok ? { entries: c.value } : {}; })() : {}), ...(import.meta.env.DEV ? { expectedScope: runtimeScopeBinding, runtimeBinding: runtimeScopeBinding } : {}) },
          diagnostics: {
            profiler: import.meta.env.DEV || cpuProfileRequested, rhiCapture: rhiCaptureRequested,
            ...(gpuPassTiming === undefined ? {} : { gpuPassTiming }), ...(shadowWorkload === undefined ? {} : { shadowWorkload }),
            ...(geometryLane === undefined ? {} : { geometryLane }), ...(gbufferBatchOrderDiagnostic === undefined ? {} : { gbufferBatchOrderDiagnostic }),
            ...(featureReadOnlyDepthBatchDiagnostic === undefined ? {} : { featureReadOnlyDepthBatchDiagnostic }),
            renderTaskYield, renderPipelineCapacity,
          },
        },
        ${appDeviceSource}
      } : {
        ${appOptionSource}
        ${optionalPluginsExpr}
        ${appWaterOption(appOptions, features)}context: ctx.root,
        renderPlugins: ${renderSelection.listExpr}, targetCapabilities: ${JSON.stringify(renderSelection.targetCapabilities)},
        ${ssrIdentity === undefined ? '' : `ssrIdentity: ${JSON.stringify(ssrIdentity)},`}
        assetCatalog, pluginPrograms, runtimePacks: { ...runtimePacks, programHost: pluginPrograms.programHost ?? runtimePacks.programHost },
        gpuPassTiming, ...(renderAblation === undefined ? {} : { renderAblation }), ...(shadowWorkload === undefined ? {} : { shadowWorkload }),
        profiler, ...(workspaceTarget ? { viewportHitWarmup: true } : {}), ${vpDebug.appOption} ...(workspaceGame ? { input: ctx.engineWorkspaceInput.game } : {}),
        ${
          features.animation
            ? 'animationPlugins: [animationPlugin(), animationClipsPlugin(), animationVisibilityPlugin()],'
            : ''
        }
        plugins: [${pluginsPrefix}${pv.workspacePluginsExpr}${features.vfx ? '...(gameVfx === undefined ? [] : [gameVfx.plugin]), ' : ''}...gameFeatures.plugins],
        ${pv.appFeaturesExpr}
        ...(import.meta.env.DEV ? { assetRuntimeBinding: runtimeScopeBinding } : {}),
        ${appDeviceSource}
      },
      {
        ...bundler, ...(Reflect.has(globalThis, '__forgeaxSingleHtml') ? { workerScriptDelivery: 'embedded' } : {}),
        ...(import.meta.env.DEV && !workerExecution && rhiCaptureRequested
          ? {
              attachGpuDeviceRecorder: async (device: GPUDevice, surface: GPUCanvasContext | undefined) => {
                const rhiDebug = await import('@forgeax/engine/rhi-debug');
                rhiDebug.installRhiDebugHostHooks?.();
                const attached = await rhiDebug.attachGpuDeviceRecorder(
                  device,
                  surface === undefined ? {} : { surface },
                );
                if (!attached.ok) throw new Error(attached.error.hint);
                return attached.value;
              },
            }
          : {}),
        configurationHost: bundler.configurationHost ?? createBrowserConfigurationHost(${JSON.stringify(facts.id)}),
        ${
          features.audio
            ? `...(workerExecution || bootstrapRoot !== 'resource-bootstrap' ? {
          createHostAudio: (options?: Parameters<typeof createHostAudioConsumer>[1]) => {
            const factory = bundler.createHostAudio ?? ctx.get('executionHostAudioFactory');
            return (hostAudio = factory === undefined ? createHostAudioConsumer(undefined, options) : factory(options));
          },
        } : {}),`
            : ''
        }
        ...(workerExecution ? { importTransport: undefined } : {}),
      },
    );
    if (!result.ok) throw result.error;
    const app = result.value;
    if (!workerExecution && (gbufferBatchOrderDiagnostic !== undefined || featureReadOnlyDepthBatchDiagnostic !== undefined)) {
      const selected = app.renderer.setProfile({ ...app.renderer.inspect().profile, ...(gbufferBatchOrderDiagnostic === undefined ? {} : { gbufferBatchOrderDiagnostic }), ...(featureReadOnlyDepthBatchDiagnostic === undefined ? {} : { featureReadOnlyDepthBatchDiagnostic }) });
      if (!selected.ok) throw selected.error;
    }
    appState.current = app;
    if (import.meta.env.DEV && !workerExecution) {
      const detachCatalogHotReload = attachDevCatalogHotReload(app.assets, { transport: hostTransport, invalidateCatalogCache: clearCatalogEnumerateCache });
      ctx.effect(() => () => detachCatalogHotReload(), 'devkit/dev-catalog-hot-reload');
    }
    ${vpDebug.globalSetup}
    ctx.effect(() => async () => { (await app.dispose()).unwrap(); if (appState.current === app) appState.current = undefined; }, 'devkit/generated-app-resource');
    ${materialBuildCapabilityGuard(materialProfile)}
    if (pageHidden) throw new Error('forgeax: page left during App startup');
    if (workerExecution) {
      // DOM plugins
      const assets = new AssetRegistry({ shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }), importTransport: bundler.importTransport });
      const assembly = assembleAssetRuntime(assets, [], { ownsRegistry: true, catalogSource: assetCatalog, ...(import.meta.env.DEV ? { runtimeBinding: runtimeScopeBinding } : {}) });
      if (!assembly.ok) { await app.dispose(); throw assembly.error; }
      const uiRoot = document.querySelector('#game-ui');
      ctx.provide('assets', assets);
      const host = {
        app, assets, ${features.audio ? 'get audio() { return hostAudio?.engine; }, ' : ''}${storage.gameHost} ...(gameChannel === undefined ? {} : { port: gameChannel.port1 }),
        get canvas() { return ('canvas' in app ? app.canvas : undefined) ?? canvas; },
        drawingBufferSize: () => { const current = ('canvas' in app ? app.canvas : undefined) ?? canvas; return { width: current.width, height: current.height }; },
        uiRoot: uiRoot instanceof HTMLElement ? uiRoot : document.body, controlMode,
        ...(typeof app.execution?.readGiDiagnostics === 'function' ? { readGiDiagnostics: () => app.execution.readGiDiagnostics() } : {}),
        ...(typeof app.execution?.inspectRenderer === 'function' ? { inspectRenderer: (options: Parameters<NonNullable<typeof app.execution.inspectRenderer>>[0]) => app.execution.inspectRenderer!(options) } : {}),
        setPointerLockAllowed: (allowed: boolean) => app.input?.setPointerLockAllowed?.(allowed),
        gameProjection,
      } satisfies import('@forgeax/engine/app').GameHost;
      ctx.provide('gameHost', host);
      ctx.effect(() => () => assembly.value.dispose(), 'devkit/host-assets');
      const localInspection = globalThis.__forgeaxGameInspection;
      const diagnostics = import.meta.env.DEV || cpuProfileRequested;
      const sourceRead = (method: 'list' | 'read', id?: string) => app.remoteEval === undefined ? localInspection?.[method](id) : app.remoteEval('globalThis.__forgeaxGameInspection.' + method + '(' + (id === undefined ? '' : JSON.stringify(id)) + ')');
      const diagnosticReads = diagnostics ? { inspectUi: await loadUiInspection(), rendererErrors: trackRendererErrors(app, import.meta.env.DEV) } : undefined;
      const inspection = createGameInspection(app, {
        list: async () => { if (diagnostics && !import.meta.env.DEV) return { reads: [] }; const source = await sourceRead('list'); return { reads: [...listGameProjection().reads, ...(Array.isArray(source?.reads) ? source.reads : [])] }; },
        read: (id: string) => { const entry = gameProjectionDefinitions.get(id); if (entry?.kind === 'read') return entry.definition.read(); if (!diagnostics && app.remoteEval === undefined && localInspection?.read === undefined) throw new Error('forgeax: game read projection not found ' + id); return sourceRead('read', id); },
      }, diagnosticReads === undefined ? undefined : {
        isLive: () => !pageHidden, inspectUi: diagnosticReads.inspectUi,
        renderer: () => {
          const execution = app.execution.report(), local = 'renderer' in app ? app.renderer.inspect() : undefined;
          return { state: execution.render?.state ?? local?.state ?? (execution.engine.health === 'running' ? 'alive' : execution.engine.health), frameId: execution.render?.completedFrame ?? execution.frame.completed, ...(local === undefined ? {} : { frame: local.frame }), execution, lastError: app.lastError, rendererError: diagnosticReads.rendererErrors.read() };
        },
      });
      globalThis.__forgeaxGameInspection = inspection;
      ctx.effect(() => () => { diagnosticReads?.rendererErrors.unsubscribe(); if (globalThis.__forgeaxGameInspection === inspection) delete globalThis.__forgeaxGameInspection; gameProjectionDefinitions.clear(); }, diagnostics ? 'devkit/host-inspection' : 'devkit/host-release-inspection');
    }
${pv.workspaceActivationBlock}
    if (bootstrapRoot === 'project-bootstrap' && recipeValue === null && (!workspaceTarget || workspaceGame)) {
      const startup = globalThis.__forgeaxStartup;
      const execReport = app.execution.report();
      const localAdapter = 'renderer' in app ? app.renderer?.inspect?.({ fields: ['deviceInfo'] })?.deviceInfo?.adapterInfo : undefined;
      startup?.bindSession?.(execReport.world.identity, execReport.render?.capabilities?.backendKind ?? execReport.render?.backend?.selected, localAdapter);
      removeStartupErrorListener = app.onError((error) => {
        if (error.code === 'app-pointer-lock-failed' || rendererErrorSource(error)?.code === 'render-feature-capability-missing') { console.warn(error); return; }
        startup?.fail?.(error, app.execution.report());
      });
      removeStartupInputBinding = startup?.bindInput?.((enabled) => {
        app.input?.setInputAllowed?.(enabled); if (!enabled) app.input?.clear?.();
      });
    }
    if (workspaceMode) await activateWorkspace?.();
    if ((import.meta.env.DEV || cpuProfileRequested) && !workerExecution) exposeGameInspection(app as App, await loadUiInspection(), () => !pageHidden);
    let gameHostFiber, engineRootFiber;
    ctx.effect(() => async () => { resizeObserver.disconnect(); gameProjectionDefinitions.clear(); await engineRootFiber?.dispose(); await gameHostFiber?.dispose(); removeStartupErrorListener?.(); removeStartupErrorListener = undefined; removeStartupInputBinding?.(); removeStartupInputBinding = undefined; }, 'devkit/generated-app');
    if (bootstrapRoot !== 'resource-bootstrap' && !workerExecution && !workspaceMode) {
      activateGameHost = async () => {
        const assets = app.assets;
        await prepareAssetRegistry(assets);
        if (assets === undefined) throw new Error('forgeax: generated App did not provide assets');
        const uiRoot = document.querySelector('#game-ui');
        gameHostFiber = await ctx.root.plugin(gameHostPlugin({
          app, assets, canvas, renderer: app.renderer, ${features.audio ? '...(hostAudio === undefined ? {} : { audio: hostAudio.engine }), ' : ''}${storage.gameHost}
          drawingBufferSize: () => ({ width: canvas.width, height: canvas.height }),
          ...(gameChannel === undefined ? {} : { port: gameChannel.port2, presentationPort: gameChannel.port1 }),
          ...(typeof app.execution?.readGiDiagnostics === 'function' ? { readGiDiagnostics: () => app.execution.readGiDiagnostics() } : {}),
          ...(typeof app.execution?.inspectRenderer === 'function' ? { inspectRenderer: (options) => app.execution.inspectRenderer!(options) } : {}),
          uiRoot: uiRoot instanceof HTMLElement ? uiRoot : document.body, controlMode,
          setPointerLockAllowed: (allowed) => app.input?.setPointerLockAllowed?.(allowed), startupTimeoutMs: ${startupTimeout}, gameProjection,
        }));
        if (engineRoot !== null) { const mounted = await activateExecutionRoot(ctx, { guid: engineRoot }, { timeoutMs: ${startupTimeout} }); engineRootFiber = mounted.fiber; }
      };
    }
  },
};
let removeWorkspaceAssemblySubscription;
const hostLifecyclePlugin = {
  name: 'forgeax:generated-host-lifecycle',
  apply(ctx) {
    ctx.effect(() => async () => {
      removeWorkspaceAssemblySubscription?.();
      await hostTransport?.close('generated frontend host disposed');
      ${disposePreparedFrontend}
    }, 'devkit/generated-host-lifecycle');
  },
};
const hostTransport = import.meta.env.DEV ? await frontendPlatform.connectHost((() => {
  const hostUrl = new URL((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/__forgeax/host');
  if (workspaceTarget) for (const k of ['forgeaxWorkspaceSession', 'forgeaxWorkspaceTarget', 'forgeaxWorkspaceToken']) { const v = query.get(k); if (v !== null) hostUrl.searchParams.set(k, v); }
  return hostUrl.href;
})()) : undefined;
async function reportWorkspaceFailure(id, error) {
  if (workspaceResultService === undefined || hostTransport === undefined) return;
  const serializeCause = (value, depth = 0, seen = new Set()) => {
    if (value === null || value === undefined || depth > 6) return undefined;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 16).map((v) => serializeCause(v, depth + 1, seen));
    const out = {};
    for (const key of ['name', 'message', 'stack', 'code', 'expected', 'hint', 'reason']) {
      if (typeof value[key] === 'string') out[key] = value[key];
    }
    if (value.detail !== null && typeof value.detail === 'object') out.detail = serializeCause(value.detail, depth + 1, seen);
    const next = value.cause ?? value.rootCause ?? value.error;
    if (next !== undefined) out.cause = serializeCause(next, depth + 1, seen);
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const serialized = serializeCause(error);
  const structured = error !== null && typeof error === 'object' ? error : undefined;
  let deepest = serialized;
  for (let i = 0; i < 6 && deepest && typeof deepest === 'object'; i += 1) {
    const next = deepest.cause ?? deepest.detail?.cause;
    if (!next || typeof next !== 'object') break;
    deepest = next;
  }
  const code = typeof structured?.code === 'string'
    ? structured.code
    : typeof deepest?.code === 'string'
      ? deepest.code
      : 'engine-workspace-bootstrap-failed';
  const expected = typeof structured?.expected === 'string'
    ? structured.expected
    : typeof deepest?.expected === 'string'
      ? deepest.expected
      : 'the workspace renderer to initialize';
  const hint = typeof structured?.hint === 'string'
    ? structured.hint
    : typeof deepest?.hint === 'string'
      ? deepest.hint
      : typeof deepest?.message === 'string'
        ? deepest.message
        : error instanceof Error
          ? error.message
          : String(error);
  const message = error instanceof Error
    ? error.message
    : typeof structured?.message === 'string'
      ? structured.message
      : hint;
  const serializedCause = serialized?.cause ?? serialized?.detail?.cause;
  const detail = structured?.detail !== null && typeof structured?.detail === 'object'
    ? {
        ...structured.detail,
        ...(serialized?.detail?.cause === undefined ? {} : { cause: serialized.detail.cause }),
      }
    : { message };
  try {
    await hostTransport.request(workspaceResultService, {
      kind: 'failed',
      id,
      sessionId: query.get('forgeaxWorkspaceSession'),
      targetId: workspaceTargetId,
      error: {
        code,
        message,
        expected,
        hint,
        detail,
        ...(serializedCause === undefined ? {} : { cause: serializedCause }),
      },
    });
  } catch {}
}
const frontendHost = await createFrontendHost({
  context: hostContext, startupTimeoutMs: ${startupTimeout},
  startupPlugins: [...(preparedPlatform ? [] : [createFrontendPlatformPlugin(frontendPlatform)]), hostLifecyclePlugin, ${pv.startupPluginsTail}],
  assembly: initialAssembly,
  activateRoot: async (ctx, descriptor, signal, startupTimeoutMs) => {
    ${bound.activateBranch}
    if (hostRoot === null || canonicalHostJson(descriptor) !== canonicalHostJson(hostDescriptor)) throw new Error('host root/program snapshot mismatch');
    const scope = ctx.isolate('assets').isolate('pluginPrograms').isolate('runtimePacks');
    const provider = scope.plugin({ provide: ['assets', 'pluginPrograms', 'runtimePacks'], async apply(ctx) {
      const assembly = assembleAssetRuntime(new AssetRegistry({ shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }) }), [], { catalogSource: assetCatalog, ownsRegistry: true }).unwrap();
      ctx.effect(() => () => assembly.dispose());
      const options = ${runtimePackOptions};
      const pluginPrograms = hostPrograms(${BROWSER_RANDOM_UUID_EXPR}, 'frontend', initialAssembly.sessionGeneration, options.programHost);
      ctx.provide('pluginPrograms', pluginPrograms);
      const runtimePacks = assembleRuntimePacks(ctx, assembly, { ...options, programHost: pluginPrograms.programHost ?? options.programHost });
      ctx.provide('runtimePacks', runtimePacks);
      const reader = new AssetRegistry({ catalog: runtimePacks.catalog, fetcher: runtimePacks.fetcher, scopeId: runtimeScopeBinding.scopeId });
      ctx.provide('assets', reader); ctx.effect(() => () => reader.dispose());
    } });
    await provider.await();
    return activateExecutionRoot(scope, { guid: hostRoot }, { signal, timeoutMs: startupTimeoutMs });
  },
  ...(hostTransport === undefined ? {} : { transport: hostTransport }), autoActivate: false,
}).catch(async (error) => {
  globalThis.__forgeaxStartup?.fail?.(error);
  if (workspaceTarget) await reportWorkspaceFailure('workspace-bootstrap-failed', error);
  throw error;
});
disposeFrontendHost = () => frontendHost.dispose();
${pv.workspaceModeBoot}const app = appState.current;
let appStarted = false;
if (app !== undefined) {
  try {
    await activateGameHost?.();
    if (!workspaceMode && bootstrapRoot !== 'resource-bootstrap') { app.start().unwrap(); appStarted = true; await frontendHost.activate(); }
    const pluginProjectionBridge = globalThis.__forgeaxPluginProjection;
    if (pluginProjectionBridge !== undefined) pluginProjectionBridge.current = { inspect() { const live = frontendHost.assembly.inspection; return { desired: initialAssembly.root ? [initialAssembly.root] : [], live, entries: live, liveState: 'attached' }; } };
${pv.postStartBranch}
    if (bootstrapRoot === 'project-bootstrap' && recipeValue === null) { (globalThis as typeof globalThis & { __forgeaxStartup?: { readonly prepare?: () => void } }).__forgeaxStartup?.prepare?.(); startupProgress?.firstFrame(); }
    if (workspaceGame) await activateWorkspace?.();
    if (!appStarted) app.start().unwrap();
    if (query.has('forgeaxCapture')) document.documentElement.dataset.forgeaxCaptureReady = 'true';
    }
  } catch (error) {
    if (appStarted) app.stop();
    globalThis.__forgeaxStartup?.fail?.(error);
    if (workspaceGame) await reportWorkspaceFailure('workspace-game-startup-failed', error);
    await frontendHost.dispose().catch(() => {});
    throw error;
  }
}
`;
}
async function readBuildHtmlHead(
  facts: ProjectFacts,
  target: BuildOptions['target'],
  htmlHead: BuildOptions['htmlHead'],
): Promise<string> {
  if (htmlHead === undefined) return '';
  if (target === 'wechat' || target === 'native')
    throw {
      code: 'build-html-unsupported',
      expected: 'an HTML presentation target',
      hint: 'Use the browser target for an HTML head fragment.',
      detail: { target },
    };
  return readFile(resolve(facts.root, htmlHead), 'utf8');
}

async function prepareProjectBuildOutput(
  facts: ProjectFacts,
  options: BuildOptions,
  base: string,
  outDir: string,
): Promise<CommandResult<unknown>> {
  const target = options.target ?? 'browser';
  if (target === 'wechat') {
    const { writeWechatProject, verifyWechatPackageBudget } = await import('./build/wechat.js');
    const { writeDistManifest } = await import('./dist.js');
    await writeWechatProject(facts, options, outDir);
    const manifest = await writeDistManifest(facts, base, outDir, target, options.materialProfile);
    await verifyWechatPackageBudget(outDir);
    return { ok: true, value: manifest };
  }
  if (target === 'browser' || target === 'native') {
    const [{ collectDistManifest }, { prepareDist }] = await Promise.all([
      import('./dist.js'),
      import('./delivery-dist.js'),
    ]);
    const manifest = await collectDistManifest(
      facts,
      base,
      outDir,
      target,
      'compiled',
      options.materialProfile,
    );
    const prepared = await prepareDist(outDir, manifest, {
      distribution: 'build',
      ...(target === 'native' ? { compressDocuments: false, compressEntries: false } : {}),
    });
    return { ok: true, value: prepared.manifest };
  }
  const { writeDistManifest } = await import('./dist.js');
  const manifest = await writeDistManifest(facts, base, outDir, target, options.materialProfile);
  return { ok: true, value: manifest };
}

function projectBuildViteOptions(
  outDir: string,
  options: BuildOptions,
  initialSources?: PluginSourceInventory,
  programDelivery?: 'native',
): Parameters<typeof createViteConfig>[3] {
  return {
    outDir,
    ...(programDelivery === undefined ? {} : { programDelivery }),
    ...(initialSources === undefined ? {} : { initialSources }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.arch === undefined ? {} : { arch: options.arch }),
    ...(options.target === undefined ? {} : { target: options.target }),
    ...(options.player === true ? { player: true } : {}),
    ...(options.animation === undefined ? {} : { animation: options.animation }),
    ...(options.sourcemap === undefined ? {} : { sourcemap: options.sourcemap }),
    ...(options.htmlHead === undefined ? {} : { htmlHead: options.htmlHead }),
    ...(options.materialProfile === undefined ? {} : { materialProfile: options.materialProfile }),
    ...(options.viewportDebugView === true ? { viewportDebugView: true } : {}),
  };
}

export async function buildProject(
  options: BuildOptions = {},
  initialSources?: PluginSourceInventory,
  programDelivery?: 'native',
): Promise<CommandResult<unknown>> {
  const previous = process.cwd();
  try {
    const facts = await readProjectFacts(options.root);
    if (!facts.ok) return facts;
    if (options.target === 'native' && options.base !== undefined && options.base !== './')
      throw new Error('The native target uses the relative base "./".');
    const base = options.base ?? (options.target === 'native' ? './' : '/');
    const outDir = resolve(facts.value.root, options.outDir ?? 'dist');
    process.chdir(facts.value.root);
    await viteBuild(
      await createViteConfig(
        facts.value,
        'build',
        base,
        projectBuildViteOptions(outDir, options, initialSources, programDelivery),
      ),
    );
    return await prepareProjectBuildOutput(facts.value, options, base, outDir);
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'game-build-failed') };
  } finally {
    process.chdir(previous);
  }
}

async function startHostedService(
  root: string | undefined,
  mode: 'dev' | 'preview',
  start: (ctx: HostStartup['context']) => Promise<CommandResult<unknown>>,
): Promise<CommandResult<unknown>> {
  const name = mode === 'dev' ? 'forgeax:devkit-dev-server' : 'forgeax:devkit-preview-server';
  const code = mode === 'dev' ? 'dev-server-failed' : 'preview-server-failed';
  let result: CommandResult<unknown> | undefined;
  let host: HostStartup | undefined;
  try {
    const startupPolicy = await readProjectStartupTimeoutMs(root);
    if (!startupPolicy.ok) return startupPolicy;
    host = await createHostStartup({
      startupTimeoutMs:
        startupPolicy.value === undefined ? DEV_PREPARATION_TIMEOUT_MS : startupPolicy.value,
      startupPlugins: [
        {
          name,
          async apply(ctx) {
            result = await start(ctx);
          },
        },
      ],
    });
    if (result?.ok) activeDevKitHosts.add(host);
    else await host.dispose();
    return (
      result ??
      failCommand(
        code,
        mode === 'dev'
          ? 'the DevKit development plugin to publish a result'
          : 'the DevKit preview plugin to publish a result',
        'Inspect the DevKit host startup diagnostics.',
        {},
      )
    );
  } catch (cause) {
    await host?.dispose();
    return { ok: false, error: commandError(cause, code) };
  }
}

export function servingPackPlugin(server: ViteDevServer | undefined): PluginPack | undefined {
  return server?.config?.plugins?.find((plugin) => plugin.name === 'forgeax:pack') as
    | PluginPack
    | undefined;
}

export function firstPackCatalogUrl(serverUrl: string, scopeId: string): URL {
  return new URL(createStandaloneRuntimeAssetBinding(scopeId).catalogUrl, serverUrl);
}

export async function probePackCatalog(
  catalogUrl: URL,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  const detail: Record<string, unknown> = { catalogUrl: catalogUrl.href, timeoutMs };
  for (let remaining = deadline - Date.now(); remaining > 0; remaining = deadline - Date.now()) {
    signal?.throwIfAborted();
    const attempt = new AbortController();
    const timer = setTimeout(() => attempt.abort(), Math.min(5_000, Math.max(1, remaining)));
    let status: number | undefined;
    try {
      const response = await fetch(catalogUrl, {
        signal: signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal,
      });
      signal?.throwIfAborted();
      status = response.status;
      detail.lastStatus = status;
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        signal?.throwIfAborted();
        return;
      }
      const body = await response.text();
      signal?.throwIfAborted();
      if (body.length > 0) detail.lastResponseBody = body.slice(0, 8_192);
    } catch (cause) {
      signal?.throwIfAborted();
      detail.lastFailure = cause instanceof Error ? cause.message : String(cause);
    } finally {
      clearTimeout(timer);
    }
    if (status !== undefined && status !== 503) break;
    await delay(Math.min(100, Math.max(1, remaining)), undefined, { signal }).catch((cause) => {
      signal?.throwIfAborted();
      throw cause;
    });
  }
  return detail;
}

export async function startDevProjectWithHost(
  options: ProjectCommandOptions & {
    readonly reuse?: { readonly generatedRoot: string; readonly viteCacheDir: string };
    readonly liveManaged?: boolean;
  } = {},
  observeInputs?: (paths: readonly string[]) => void,
  observeSession?: (session: {
    inputPaths(): readonly string[];
    refreshInPlace?(): Promise<LiveProjectRefreshResult>;
  }) => void,
): Promise<CommandResult<unknown>> {
  return startHostedService(options.root, 'dev', async (ctx) => {
    const facts = await readProjectFacts(options.root);
    if (!facts.ok) return facts;
    const previous = process.cwd();
    let changedDirectory = false;
    let hosted: ProjectViteServerHandle | undefined;
    const closeServer = async (): Promise<void> => {
      try {
        await hosted?.close();
      } finally {
        if (changedDirectory) {
          changedDirectory = false;
          process.chdir(previous);
        }
      }
    };
    try {
      process.chdir(facts.value.root);
      changedDirectory = true;
      hosted = await openProjectViteServer(createViteConfig, facts.value, {
        ...resolveProjectPort(options.port),
        ...(options.reuse === undefined
          ? {}
          : {
              generatedRoot: options.reuse.generatedRoot,
              viteCacheDir: options.reuse.viteCacheDir,
            }),
        ...(options.viewportDebugView === true ? { viewportDebugView: true } : {}),
        ...(options.liveManaged === true ? { liveManaged: true } : {}),
        beforeListen: (server) =>
          traceDevStartup('live-pack-ready', async () => {
            await servingPackPlugin(server)?.ready?.();
          }),
      });
      ctx.effect(() => closeServer, 'devkit/dev-server');
      const { server } = hosted;
      const session = preparedProjectSession(server.config);
      if (session) {
        observeInputs?.(session.inputPaths());
        observeSession?.(session);
      }
      if (options.json !== true) server.printUrls();
      return completeCommand({
        root: facts.value.root,
        urls: server.resolvedUrls,
        mode: 'dev',
        serves: 'source',
        capabilities: {
          'rhi.capture': {
            available: false,
            realm: 'host',
            reason: 'standalone-dev-server-has-no-live-app-cli-attachment',
          },
        },
      });
    } catch (cause) {
      await closeServer().catch(() => {});
      return { ok: false, error: commandError(cause, 'dev-server-failed') };
    }
  });
}

export async function serveBrowserDist(
  root: string,
  distRoot: string,
  manifest: DistManifest,
  port: { readonly port: number; readonly strictPort: boolean },
  scope: 'preview' | 'private' = 'preview',
  headers: 'isolated' | 'none' = 'isolated',
): Promise<PreviewServer> {
  return vitePreview({
    root,
    configFile: false,
    ...(scope === 'private' ? { logLevel: 'silent' as const } : {}),
    base: manifest.base,
    plugins: [startupCacheHttp(), await preparePreviewHttpArtifacts(distRoot, manifest)],
    preview: {
      open: false,
      host: '127.0.0.1',
      ...port,
      ...(headers === 'none'
        ? {}
        : {
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
              'Cross-Origin-Resource-Policy': 'cross-origin',
            },
          }),
    },
    build: { outDir: distRoot },
  });
}

export async function startPreviewProjectWithHost(
  options: PreviewOptions = {},
): Promise<CommandResult<unknown>> {
  return startHostedService(options.root, 'preview', async (ctx) => {
    const root = resolve(options.root ?? process.cwd());
    const distRoot = resolve(root, options.dist ?? 'dist');
    const { verifyDist } = await import('./dist.js');
    const verified = await verifyDist(distRoot);
    if (!verified.ok) return verified;
    if (verified.value.target !== undefined && verified.value.target !== 'browser')
      return failCommand(
        'preview-target-unavailable',
        'a browser distribution for the HTTP preview server',
        verified.value.target === 'wechat'
          ? 'Open the built WeChat project in WeChat Developer Tools.'
          : 'Run the native build in the output directory.',
        { target: verified.value.target },
      );
    try {
      const server = await serveBrowserDist(
        root,
        distRoot,
        verified.value,
        resolveProjectPort(options.port),
      );
      ctx.effect(() => () => server.close(), 'devkit/preview-server');
      if (options.json !== true) server.printUrls();
      return completeCommand({
        root,
        urls: server.resolvedUrls,
        mode: 'preview',
        serves: distRoot,
        capabilities: {
          'rhi.capture': {
            available: false,
            realm: 'host',
            reason: 'static-dist-host-does-not-install-dev-capture',
          },
        },
      });
    } catch (cause) {
      return { ok: false, error: commandError(cause, 'preview-server-failed') };
    }
  });
}

function createViteConfigTiming(
  facts: ProjectFacts,
  command: 'serve' | 'build',
  host: DevKitHostBinding | undefined,
): (stage: string) => void {
  const startedAt = performance.now();
  let previousAt = startedAt;
  return (stage: string): void => {
    const game = host?.workspace?.execution === 'game';
    const build = command === 'build' && process.env.FORGEAX_BUILD_PROGRESS === '1';
    if (!game && !build && process.env.FORGEAX_WORKSPACE_TIMING !== '1') return;
    const now = performance.now();
    console.error(
      build ? '[forgeax.build]' : game ? '[forgeax.play]' : '[forgeax.vite-config.timing]',
      JSON.stringify({
        root: facts.root,
        targetId: host?.workspace?.targetId,
        execution: game ? 'game' : 'preview',
        stage,
        totalMs: Math.round(now - startedAt),
        stageMs: Math.round(now - previousAt),
      }),
    );
    previousAt = now;
  };
}

function addWorkspaceTimingPlugins(
  plugins: Plugin[],
  host: DevKitHostBinding | undefined,
  timing: (stage: string) => void,
): void {
  if (
    host?.workspace?.execution !== 'game' &&
    (process.env.FORGEAX_WORKSPACE_TIMING !== '1' || !host?.workspace)
  )
    return;
  plugins.unshift({
    name: 'forgeax:workspace-vite-timing-start',
    configResolved: () => timing('vite-config-resolved'),
    configureServer: () => timing('vite-configure-server-start'),
  });
  plugins.push({
    name: 'forgeax:workspace-vite-timing-end',
    configureServer: () => timing('vite-configure-server-end'),
  });
}

const activeGeneratedRoots = new Map<string, number>();

async function acquireGeneratedRoot(
  projectRoot: string,
  serving: boolean,
  stable: string | undefined,
): Promise<string> {
  const generatedBase = resolve(projectRoot, '.forgeax', 'generated');
  await mkdir(generatedBase, { recursive: true });
  if (!serving) return generatedBase;
  if (stable === undefined) {
    const dir = await mkdtemp(resolve(generatedBase, 'serve-'));
    activeGeneratedRoots.set(dir, 1);
    return dir;
  }
  const refs = (activeGeneratedRoots.get(stable) ?? 0) + 1;
  activeGeneratedRoots.set(stable, refs);
  if (refs === 1) await rm(stable, { recursive: true, force: true });
  await mkdir(stable, { recursive: true });
  return stable;
}

async function releaseGeneratedRoot(generated: string): Promise<void> {
  const remaining = (activeGeneratedRoots.get(generated) ?? 1) - 1;
  if (remaining > 0) {
    activeGeneratedRoots.set(generated, remaining);
    return;
  }
  activeGeneratedRoots.delete(generated);
  await rm(generated, { recursive: true, force: true });
}

async function captureBuildMaterialSources(
  command: string,
  roots: readonly string[],
  sourceSnapshot: PluginSourceInventory['sourceSnapshot'],
  projectRoot: string,
): Promise<MaterialSourceSnapshot | undefined> {
  if (command !== 'build') return undefined;
  return captureMaterialSourceSnapshot(roots, {
    readText: (path) => sourceSnapshot.readText(path),
    paths: (sourceRoots) =>
      sourceSnapshot.observePaths(resolve(projectRoot, '.forgeax/material-source-snapshot'), () =>
        listMaterialSourcePaths(sourceRoots),
      ),
  });
}

function createHostCookers(
  roots: readonly string[],
  materialProfile: BuildOptions['materialProfile'] | undefined,
  sourceSnapshot: MaterialSourceSnapshot | undefined,
  readText: (path: string) => Promise<string>,
) {
  return {
    builtinCookers: [
      createMaterialPackCooker(roots, {
        ...(materialProfile === undefined ? {} : { profile: materialProfile }),
        ...(sourceSnapshot === undefined ? {} : { sourceSnapshot }),
      }),
      createTextureGeneratorPackCooker(roots, {
        ...(sourceSnapshot === undefined ? {} : { sourceSnapshot }),
      }),
      createParticleCodeNativeCookerFromRoots(roots),
    ],
    defaultCookers: createDefaultCloudCookers(
      sourceSnapshot === undefined ? undefined : readText,
      roots,
    ),
  };
}

let cachedDevkitRuntimeIdentity: Promise<string> | undefined;

function devkitRuntimeIdentity(): Promise<string> {
  cachedDevkitRuntimeIdentity ??= enginePackageRuntimeIdentity(
    dirname(hostRequire.resolve('@forgeax/engine-devkit/package.json')),
  ).catch(() => 'unknown-devkit');
  return cachedDevkitRuntimeIdentity;
}

async function metadataCacheNamespace(
  projectRoot: string,
  includeProjectRoot = true,
): Promise<string> {
  const hash = createHash('sha256').update('pack-metadata-cache:v1\0');
  const devkitId = await devkitRuntimeIdentity();
  hash.update(devkitId).update('\0');
  if (includeProjectRoot) hash.update(projectRoot).update('\0');
  const lockfiles = ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'bun.lock'] as const;
  const contents = await Promise.all(
    lockfiles.map(async (name) => ({
      name,
      bytes: await readFile(resolve(projectRoot, name)).catch(() => undefined),
    })),
  );
  for (const { name, bytes } of contents) {
    if (bytes !== undefined) hash.update(name).update('\0').update(bytes).update('\0');
  }
  return hash.digest('hex');
}

function portableMetadataKeyPath(realProjectRoot: string): (path: string) => string {
  return (path: string) => {
    const normalized = path.replaceAll('\\', '/');
    const enginePkg = normalized.match(/(?:^|\/)node_modules\/(@forgeax\/[^/]+\/.+)$/);
    if (enginePkg?.[1] !== undefined) return `pkg:${enginePkg[1]}`;
    return filesystemPathRelative(realProjectRoot, path, false) ?? normalized;
  };
}

async function admitInitialSourceSnapshot(
  facts: ProjectFacts,
  initialSources: PluginSourceInventory | undefined,
  metadataCache?: ScriptablePackMetadataCache,
  metadataKeyPath?: (path: string) => string,
): Promise<PluginSourceInventory['sourceSnapshot']> {
  if (initialSources === undefined)
    return createScriptablePackSourceSnapshot({
      metadataCache,
      ...(metadataKeyPath === undefined ? {} : { metadataKeyPath }),
    });
  await assertPluginSourceInputs(initialSources, facts.root);
  return initialSources.sourceSnapshot;
}

function textureViewMaterialPackages(
  canonicalKit: CanonicalKitLocation | undefined,
  resourcePreview: boolean,
): string[] {
  if (canonicalKit === undefined || !resourcePreview) return [];
  const textureViewRoot = resolve(canonicalKit.root, '..', '..', 'dist', 'texture-view');
  return ['2d', '2d-array', '3d'].map((dim) => resolve(textureViewRoot, `${dim}.pack.json`));
}

function assertNoBuiltinImporterOverride(importers: readonly Importer[]): void {
  const builtinKeys = new Set(DEFAULT_IMPORTERS.map((importer) => importer.key));
  for (const importer of importers)
    if (builtinKeys.has(importer.key))
      throw new TypeError(`duplicate builtin/project importer ${importer.key}`);
}

function previewInputsPlugin(pack: ReturnType<typeof pluginPack>): Plugin {
  let previewProducer: Promise<string> | undefined;
  return {
    name: 'forgeax:preview-inputs',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/__forgeax/preview-inputs', (_request, response) => {
        previewProducer ??= previewProducerIdentity();
        void previewProducer.then(
          (producer) => {
            response.setHeader('Content-Type', 'application/json');
            response.setHeader('Cache-Control', 'no-store');
            response.end(
              JSON.stringify({ producer, catalog: encodeCatalogWire(pack.catalogSnapshot()) }),
            );
          },
          (cause) => {
            response.statusCode = 500;
            response.end(JSON.stringify({ error: String(cause) }));
          },
        );
      });
    },
  };
}

function projectSourceWatchPlugin(projectWatchPaths: readonly string[]): Plugin {
  let injected: string[] = [];
  return {
    name: 'forgeax:project-source-watch',
    enforce: 'pre' as const,
    configResolved(config: ResolvedConfig) {
      const existing = new Set(config.configFileDependencies);
      injected = projectWatchPaths.filter((path) => !existing.has(path));
      config.configFileDependencies.push(...injected);
    },
    configureServer(server: ViteDevServer) {
      const temporary = new Set(injected);
      const deps = server.config.configFileDependencies;
      for (let i = deps.length - 1; i >= 0; i--)
        if (temporary.has(deps[i] ?? '')) deps.splice(i, 1);
      injected = [];
    },
  };
}

function generatedHostOwnerPlugin(release: () => Promise<void>): Plugin {
  let generatedServers = 0;
  return {
    name: 'forgeax:generated-host-owner',
    configureServer() {
      generatedServers += 1;
    },
    closeBundle() {
      const environment = this.environment as Environment | undefined;
      if (environment?.mode === 'dev') environment.moduleGraph.invalidateAll();
    },
    async closeServer() {
      generatedServers -= 1;
      if (generatedServers === 0) await release();
    },
  };
}

async function rhiDebugPlugins(projectRoot: string, workspaceServing = false): Promise<Plugin[]> {
  const engineDebug = process.env.FORGEAX_ENGINE_RHI_DEBUG === '1';
  const previewWindow = process.env.FORGEAX_PREVIEW_RHI_WINDOW === '1';
  if (!engineDebug && !previewWindow && !workspaceServing) return [];
  const { vitePluginRhiDebug } = await import('@forgeax/engine-rhi-debug/vite');
  return [
    {
      ...vitePluginRhiDebug({
        rootDir:
          previewWindow && !engineDebug
            ? (process.env.FORGEAX_EVIDENCE_DIR ?? projectRoot)
            : projectRoot,
      }),
      ...(engineDebug
        ? {}
        : {
            config: () => ({
              define: { 'import.meta.env.FORGEAX_ENGINE_RHI_DEBUG': JSON.stringify('0') },
            }),
          }),
    } as Plugin,
  ];
}

function viteResolveOptions(
  native: boolean,
  frontendAlias: { readonly find: string; readonly replacement: string } | undefined,
  consumerAliases: readonly {
    readonly find: string;
    readonly replacement: string;
    readonly customResolver?: (id: string) => string | null;
  }[],
): NonNullable<InlineConfig['resolve']> {
  const staticAliases = consumerAliases.filter(
    (alias) => typeof alias.customResolver !== 'function',
  );
  return {
    ...(native
      ? { conditions: ['forgeax-native', 'module', 'browser', 'development|production'] }
      : {}),
    alias: [...(frontendAlias === undefined ? [] : [frontendAlias]), ...staticAliases],
    dedupe: engineDedupe(consumerAliases),
  };
}

/**
 * Resolve View-pinned Engine packages via `resolveId` after `executionWorkerEntries`
 * instead of `resolve.alias` `customResolver`, which in Vite 8 runs before `enforce: 'pre'`
 * plugins and strips `engineCapabilityMeta`.
 */
function consumerEngineAliasesPlugin(
  aliases: readonly {
    readonly find: string;
    readonly replacement: string;
    readonly customResolver?: (id: string) => string | null;
  }[],
): Plugin | undefined {
  const resolvers = aliases.filter(
    (
      alias,
    ): alias is {
      readonly find: string;
      readonly replacement: string;
      readonly customResolver: (id: string) => string | null;
    } => typeof alias.customResolver === 'function',
  );
  if (resolvers.length === 0) return undefined;
  return {
    name: 'forgeax:consumer-engine-aliases',
    enforce: 'pre',
    resolveId(id) {
      for (const alias of resolvers) {
        if (id === alias.find || id.startsWith(`${alias.find}/`)) {
          const resolved = alias.customResolver(id);
          if (resolved !== null) return resolved;
        }
      }
      return null;
    },
  };
}

const IMMUTABLE_DEP_EXTENSION = /\.(?:m?js|cjs|wasm|css)$/i;
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function hasCacheBypassQuery(url: URL): boolean {
  return (
    url.searchParams.get('forgeax-startup-cache-reset') === '1' ||
    url.searchParams.has('t') ||
    url.searchParams.has('forgeax-program-session')
  );
}

function isImmutableDepPathname(pathname: string, hasVersionParam: boolean): boolean {
  if (
    pathname.startsWith('/__forgeax/') ||
    pathname.startsWith('/@id/') ||
    pathname.startsWith('/@vite/') ||
    pathname.startsWith('/@react-refresh') ||
    !IMMUTABLE_DEP_EXTENSION.test(pathname) ||
    pathname.includes('.pack.')
  ) {
    return false;
  }
  if (pathname.includes('/.vite/deps/') || pathname.includes('/.forgeax/vite-cache/')) {
    return hasVersionParam && pathname.includes('/deps/');
  }
  const inPackageDist =
    pathname.includes('/node_modules/') || /\/packages\/[^/]+\/(?:dist|pkg)\//.test(pathname);
  if (!inPackageDist) return false;
  // Unversioned JS/MJS under node_modules or packages/*/dist have their bare CJS imports
  // rewritten by Vite to `?v=<browserHash>`; caching them as immutable poisons reloads with
  // 504 (Outdated Optimize Dep) whenever Vite re-optimizes deps. Pure `.wasm` binaries and
  // explicitly versioned (`?v=`) URLs are safe to cache immutably.
  return pathname.endsWith('.wasm') || hasVersionParam;
}

/**
 * True only for immutable prebuilt/content-hashed dev dependencies safe for long-lived
 * HTTP caching. User authored sources, HTML documents, virtual modules, and HMR/reset
 * queries always return false so hot-reload and error recovery stay exact.
 */
export function isImmutableDevDependencyUrl(requestUrl: string, realProjectRoot: string): boolean {
  let url: URL;
  try {
    url = new URL(requestUrl, 'http://127.0.0.1/');
  } catch {
    return false;
  }
  if (hasCacheBypassQuery(url)) return false;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname).replaceAll('\\', '/');
  } catch {
    return false;
  }
  const normalizedRoot = realProjectRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  const fsPrefix = `/@fs${normalizedRoot.startsWith('/') ? '' : '/'}${normalizedRoot}/`;
  if (
    pathname.startsWith(fsPrefix) &&
    !pathname.startsWith(`${fsPrefix}node_modules/`) &&
    !pathname.startsWith(`${fsPrefix}.forgeax/vite-cache/`)
  ) {
    return false;
  }
  return isImmutableDepPathname(pathname, url.searchParams.has('v'));
}

function applyImmutableCacheControl(
  response: import('node:http').ServerResponse,
  statusCode: number,
): void {
  if (response.headersSent || statusCode < 200 || statusCode >= 300) return;
  const existing = String(response.getHeader('Cache-Control') ?? '').toLowerCase();
  if (!existing.includes('no-store')) {
    response.setHeader('Cache-Control', IMMUTABLE_CACHE_CONTROL);
  }
}

function updateWriteHeadCacheControl(headersArg: unknown): boolean {
  if (headersArg === null || typeof headersArg !== 'object' || Array.isArray(headersArg)) {
    return false;
  }
  const headers = headersArg as Record<string, unknown>;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== 'cache-control') continue;
    if (
      String(headers[key] ?? '')
        .toLowerCase()
        .includes('no-store')
    )
      return true;
    headers[key] = IMMUTABLE_CACHE_CONTROL;
    return true;
  }
  return false;
}

function immutableDevDepsCachePlugin(realProjectRoot: string): Plugin {
  return {
    name: 'forgeax:immutable-dev-deps-cache',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((request, response, next) => {
        if (
          request.method !== 'GET' ||
          request.url === undefined ||
          !isImmutableDevDependencyUrl(request.url, realProjectRoot)
        ) {
          next();
          return;
        }
        const originalWriteHead = response.writeHead;
        const originalEnd = response.end;
        response.writeHead = function (...args: unknown[]) {
          const statusCode = typeof args[0] === 'number' ? args[0] : this.statusCode;
          if (statusCode >= 200 && statusCode < 300) {
            const headersArg = typeof args[1] === 'string' ? args[2] : args[1];
            if (!updateWriteHeadCacheControl(headersArg)) {
              applyImmutableCacheControl(this, statusCode);
            }
          }
          return Reflect.apply(originalWriteHead, this, args);
        };
        response.end = function (...args: unknown[]) {
          applyImmutableCacheControl(this, this.statusCode);
          return Reflect.apply(originalEnd, this, args);
        };
        next();
      });
    },
  };
}

const IGNORED_FORGEAX_WATCH_SUBDIRS = new Set([
  'vite-cache',
  'ddc',
  'build-cache',
  'run-snapshots',
  'history',
  'dev-state',
]);

function isIgnoredProjectWatchSegments(
  segments: readonly string[],
  ignoredDirNames: ReadonlySet<string>,
  ignoredDirPrefix: RegExp,
): boolean {
  if (segments[0] === '.forgeax' && IGNORED_FORGEAX_WATCH_SUBDIRS.has(segments[1] ?? '')) {
    return true;
  }
  return segments.some((segment) => ignoredDirNames.has(segment) || ignoredDirPrefix.test(segment));
}

function viteServerOptions(
  port: ProjectPortOptions | undefined,
  servedRoots: readonly string[],
  projectRoots: readonly string[],
  engineWorkspaceRoot: string | undefined,
  frontendAlias: { readonly find: string; readonly replacement: string } | undefined,
  liveManaged = false,
): NonNullable<InlineConfig['server']> {
  const ignoredDirNames = new Set([
    '.git',
    '.forgeax-debug',
    '.forgeax-harness',
    'shots',
    'screenshots',
    'node_modules',
    'dist',
    'artifacts',
  ]);
  const ignoredDirPrefix = /^\.(?:shots|screenshots)(?:$|[-_.])/i;
  const normalizedProjectRoots = [...new Set(projectRoots.map((root) => resolve(root)))];
  const isIgnoredWatchPath = (candidatePath: string): boolean => {
    const resolved = resolve(candidatePath);
    for (const root of normalizedProjectRoots) {
      const rel = relative(root, resolved);
      if (rel === '' || rel.startsWith('..') || rel.startsWith(sep)) continue;
      if (isIgnoredProjectWatchSegments(rel.split(/[\\/]+/), ignoredDirNames, ignoredDirPrefix)) {
        return true;
      }
    }
    return false;
  };
  return {
    host: '127.0.0.1',
    ...port,
    ...(liveManaged
      ? { watch: null }
      : {
          watch: {
            ...(process.platform === 'darwin' ? { useFsEvents: false } : {}),
            ignored: isIgnoredWatchPath,
          },
        }),
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
    fs: {
      allow: [
        ...servedRoots,
        ...(engineWorkspaceRoot === undefined ? [] : [engineWorkspaceRoot]),
        ...(frontendAlias === undefined ? [] : [dirname(frontendAlias.replacement)]),
      ],
    },
  };
}

async function failProjectPreparation(
  cause: unknown,
  disposePreparation: (() => Promise<void>) | undefined,
  release: () => Promise<void>,
): Promise<never> {
  const failures: unknown[] = [cause];
  try {
    await disposePreparation?.();
  } catch (error) {
    failures.push(error);
  }
  try {
    await release();
  } catch (error) {
    failures.push(error);
  }
  throw failures.length === 1
    ? cause
    : new AggregateError(failures, 'Project preparation and cleanup failed');
}

function moduleBelongsToDefinitions(
  mod: ModuleNode,
  definitions: ReadonlySet<string>,
  visited = new Set<ModuleNode>(),
): boolean {
  if (visited.has(mod)) return false;
  visited.add(mod);
  return (
    Boolean(mod.file && definitions.has(mod.file)) ||
    [...mod.importers].some((m) => moduleBelongsToDefinitions(m, definitions, visited))
  );
}

async function hasCapturedRevisionChanged(
  file: string,
  capturedRevision: string,
): Promise<boolean> {
  try {
    return `sha256:${sha256(await readFile(file))}` !== capturedRevision;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw cause;
  }
}

interface HotUpdateInputs {
  readonly context: HotUpdateOptions;
  readonly host: DevKitHostBinding | undefined;
  readonly generated: string;
  readonly projectRoot: string;
  readonly roots: readonly string[];
  readonly projectInputPaths: ReadonlySet<string>;
  readonly definitions: ReadonlySet<string>;
  readonly declarations: ReadonlyMap<string, unknown>;
  readonly sourceInputs: ReadonlyMap<string, string>;
}

function isAssetDeclarationUpdate(
  sourcePath: string,
  underRoot: boolean,
  input: HotUpdateInputs,
): boolean {
  if (!underRoot || input.definitions.has(sourcePath)) return false;
  return (
    sourcePath.endsWith('.wgsl') ||
    input.declarations.has(sourcePath) ||
    !input.sourceInputs.has(sourcePath)
  );
}

function isSessionSourceUpdate(
  sourcePath: string,
  isAsset: boolean,
  changedModules: ReadonlySet<ModuleNode> | undefined,
  input: HotUpdateInputs,
): boolean {
  if (input.projectInputPaths.has(sourcePath) || input.definitions.has(sourcePath)) return true;
  if (isAsset && input.declarations.has(sourcePath)) return false;
  return (
    (!isAsset && input.sourceInputs.has(sourcePath)) ||
    [...(changedModules ?? [])].some((mod) => moduleBelongsToDefinitions(mod, input.definitions))
  );
}

function resolveImmutableFrontendPath(specifier: string | undefined): string | undefined {
  if (!specifier) return undefined;
  if (specifier.startsWith('file:')) {
    try {
      return resolve(fileURLToPath(specifier));
    } catch {
      return undefined;
    }
  }
  return isAbsolute(specifier) ? resolve(specifier) : undefined;
}

async function canonicalPathForCompare(path: string): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function assertImmutableFrontendUnchanged(
  canonicalSourcePath: string,
  canonicalImmutablePath: string | undefined,
  authoringSource: boolean | undefined,
  isAsset: boolean,
  underProject: boolean,
  sessionSource: boolean,
  changedCount: number,
  host: DevKitHostBinding | undefined,
): void {
  if (!host?.frontendModule) return;
  if (canonicalImmutablePath !== undefined && canonicalSourcePath === canonicalImmutablePath)
    hostBindingError(
      `external frontend modules are immutable; source changed: ${canonicalSourcePath}; supply a new revision/binding and replace the page`,
    );
  if (authoringSource || isAsset || underProject) return;
  if (sessionSource || changedCount > 0)
    hostBindingError(
      `external frontend modules are immutable; source changed: ${canonicalSourcePath}; supply a new revision/binding and replace the page`,
    );
}

async function classifyProjectHotUpdate(input: HotUpdateInputs): Promise<{
  readonly action: 'swallow' | 'pass-through' | 'catalog-in-place' | 'replace-session';
  readonly sourcePath: string;
}> {
  const sourcePath = resolve(input.context.file);
  const authoringSource = await notifyAuthoringSourceChange(input.host, input.context, sourcePath);
  if (
    sourcePath.startsWith(`${input.generated}${sep}`) ||
    relative(input.projectRoot, sourcePath).split(sep).includes('.forgeax')
  )
    return { action: 'swallow', sourcePath };
  const [canonicalSourcePath, canonicalProjectRoot, rawImmutablePath] = await Promise.all([
    canonicalPathForCompare(sourcePath),
    canonicalPathForCompare(input.projectRoot),
    Promise.resolve(resolveImmutableFrontendPath(input.host?.frontendModule?.specifier)),
  ]);
  const canonicalImmutablePath =
    rawImmutablePath === undefined ? undefined : await canonicalPathForCompare(rawImmutablePath);
  const underRoot = input.roots.some((root) => sourcePath.startsWith(`${root}${sep}`));
  const underProject =
    underRoot || isFilesystemPathWithin(canonicalProjectRoot, canonicalSourcePath);
  const isAsset = isAssetDeclarationUpdate(sourcePath, underRoot, input);
  const captured = isAsset || authoringSource ? undefined : input.sourceInputs.get(sourcePath);
  if (captured !== undefined && !(await hasCapturedRevisionChanged(input.context.file, captured)))
    return { action: 'swallow', sourcePath };
  const changedModules = input.context.server.moduleGraph.getModulesByFile(input.context.file);
  const sessionSource = isSessionSourceUpdate(sourcePath, isAsset, changedModules, input);
  assertImmutableFrontendUnchanged(
    canonicalSourcePath,
    canonicalImmutablePath,
    authoringSource,
    isAsset,
    underProject,
    sessionSource,
    changedModules?.size ?? 0,
    input.host,
  );
  if (!authoringSource && !sessionSource && !underRoot)
    return { action: 'pass-through', sourcePath };
  return authoringSource || (!sessionSource && underRoot)
    ? { action: 'catalog-in-place', sourcePath }
    : { action: 'replace-session', sourcePath };
}

function isConcurrentPluginCompileError(cause: unknown): boolean {
  const error = commandError(cause, 'project-rebuild-failed');
  const sourceCause = error.detail.cause;
  return (
    error.code === 'plugin-bootstrap-failed' &&
    sourceCause !== null &&
    typeof sourceCause === 'object' &&
    'reason' in sourceCause &&
    sourceCause.reason === 'source changed during plugin compilation'
  );
}

async function prepareCandidateViteConfig(
  realProjectRoot: string,
  base: string,
  options: Parameters<typeof createViteConfig>[3],
  generation: number,
  isClosed: () => boolean,
): Promise<InlineConfig | undefined> {
  const buildOnce = async (): Promise<InlineConfig | undefined> => {
    const facts = await readProjectFacts(realProjectRoot);
    if (!facts.ok) throw facts.error;
    await options?.host?.backend.context.get('devkitBackend')?.assertCurrent();
    const validated = await discoverPluginAssets(facts.value);
    const candidate = await createViteConfig(facts.value, 'build', base, {
      initialSources: validated,
      sessionGeneration: generation,
    });
    await viteBuild({ ...candidate, build: { ...candidate.build, write: false } });
    if (isClosed()) return undefined;
    await assertPluginSourceInputs(validated, facts.value.root);
    const { generatedRoot: _servedRoot, ...replacement } = options ?? {};
    const config = await createViteConfig(facts.value, 'serve', base, {
      ...replacement,
      sessionGeneration: generation,
    });
    return adoptProjectConfig(config, async () => {
      if (isClosed()) throw new Error('project session closed during candidate preparation');
      await assertPluginSourceInputs(validated, facts.value.root);
      return config;
    });
  };
  try {
    return await buildOnce();
  } catch (cause) {
    if (!isConcurrentPluginCompileError(cause)) throw cause;
    return isClosed() ? undefined : buildOnce();
  }
}

async function applyServerReplacement(
  server: ViteDevServer,
  replacement: InlineConfig,
  realProjectRoot: string,
): Promise<void> {
  const bridge = server.config.plugins.find(
    (plugin) => plugin.name === 'forgeax:devkit-backend-host',
  ) as (Plugin & { releaseForRestart(): Promise<void> }) | undefined;
  const targetRoot = resolve(replacement.root ?? realProjectRoot);
  const adopted = () => resolve(server.config.root) === targetRoot;
  await adoptProjectConfig(
    replacement,
    async () => {
      await bridge?.releaseForRestart();
      const inline = server.config.inlineConfig;
      const previous = { ...inline };
      Object.assign(inline, {
        ...replacement,
        server: { ...previous.server, ...replacement.server },
      });
      try {
        await server.restart();
        if (!adopted()) throw new Error('project session replacement failed; start a fresh server');
      } finally {
        if (!adopted()) {
          for (const key of Object.keys(replacement))
            if (!Object.hasOwn(previous, key)) Reflect.deleteProperty(inline, key);
          Object.assign(inline, previous);
        }
      }
    },
    adopted,
  );
}

function packRoots(
  sourceRoots: readonly string[],
  canonicalKit: CanonicalKitLocation | undefined,
): string[] {
  return [...sourceRoots, ...(canonicalKit === undefined ? [] : [canonicalKit.root])];
}

function createProjectPackProductCache(
  seedRoot: string | undefined,
  options: Parameters<typeof createScriptablePackProductCache>[0],
) {
  return createScriptablePackProductCache({
    ...options,
    ...(seedRoot === undefined ? {} : { seedRoot }),
  });
}

function projectProgramDelivery(
  requested: 'native' | undefined,
  nonBrowser: boolean,
): 'browser' | 'native' {
  return requested ?? (nonBrowser ? 'native' : 'browser');
}

function servesPlugin<T extends Plugin>(serving: boolean, create: () => T): T[] {
  return serving ? [create()] : [];
}

function assertMaterialProfileTarget(
  materialProfile: BuildOptions['materialProfile'] | undefined,
  target: BuildOptions['target'] | undefined,
): void {
  if (materialProfile !== undefined && target === 'wechat')
    throw new Error('webgpu-storage validation builds require a desktop WebGPU target');
}

function previewSourceFailureOptions(
  reportFailures: boolean,
  failedSources: Set<string>,
): { readonly onSourceFailure?: (path: string, error: PackError) => void } {
  if (!reportFailures) return {};
  return {
    onSourceFailure: (path: string, error: PackError) => {
      failedSources.add(path);
      process.stderr.write(`[pack-source] ${JSON.stringify({ path, error })}\n`);
    },
  };
}

function devPackReadinessOptions(facts: ProjectFacts): {
  readonly producerReadiness?: 'on-demand';
} {
  const hasPluginRoots = facts.roots.engine !== undefined || facts.roots.frontend !== undefined;
  return process.env.FORGEAX_DEV_PACK_READINESS === 'on-demand' && !hasPluginRoots
    ? { producerReadiness: 'on-demand' }
    : {};
}

function buildShaderPlugin(
  facts: ProjectFacts,
  materialPackages: readonly string[],
  engineWorkspaceRoot: string | undefined,
  resourcePreview: boolean,
  sourceIdentityFor: (sourcePath: string) => string,
  onShaderProgress: ((event: ShaderPreparationProgress) => void) | undefined,
): Plugin {
  return forgeaxShader({
    publication: facts.shaderPublication ?? 'source',
    publishAuthoredMaterialShaders: resourcePreview || facts.shaderPublication === 'compiled',
    materialPackages,
    ...(engineWorkspaceRoot === undefined ? {} : { workspaceRoot: engineWorkspaceRoot }),
    ...(facts.pointShadows === true ? { engineEntries: { pointShadows: true } } : {}),
    onProgress: (event: ShaderPreparationProgress) =>
      onShaderProgress?.(
        event.phase === 'inputs'
          ? event
          : { ...event, sourcePath: sourceIdentityFor(event.sourcePath) },
      ),
  }) as Plugin;
}

function pluginPublicationSignature(
  scopeId: string,
  published: PluginSourceInventory,
  catalogRows: ReturnType<ReturnType<typeof pluginPack>['catalogSnapshot']>,
): string {
  const byGuid = new Map(catalogRows.map((row) => [row.guid, row.publication]));
  const tuples = [...published.assets.keys()].sort().map((guid) => {
    const pub = byGuid.get(guid);
    return [
      guid,
      scopeId,
      pub?.generation ?? null,
      pub?.digest ?? null,
      pub?.outputSetDigest ?? null,
    ];
  });
  return JSON.stringify(tuples);
}

function diffSourceInputPaths(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): readonly string[] {
  const changed = new Set<string>();
  for (const [path, digest] of previous) {
    if (next.get(path) !== digest) changed.add(path);
  }
  for (const path of next.keys()) {
    if (!previous.has(path)) changed.add(path);
  }
  return [...changed];
}

function createPrepareGameAction(input: {
  readonly gamePrograms: ReturnType<typeof pluginProgramsBuild> | undefined;
  readonly host: DevKitHostBinding | undefined;
  readonly getSourceInventory: () => PluginSourceInventory;
  readonly setSourceInventory: (next: PluginSourceInventory) => void;
  readonly runtimeProjection: ReturnType<typeof pluginRuntimeProjection>;
  readonly productCache: Parameters<typeof discoverPluginAssets>[3];
  readonly facts: ProjectFacts;
  readonly sourceRoots: readonly string[];
  readonly scriptablePackMetadata: ScriptablePackMetadataCache | undefined;
  readonly pack: ReturnType<typeof pluginPack>;
  readonly inventory: () => Promise<Awaited<ReturnType<typeof publishedPluginInventory>>>;
  readonly scopeId: string;
  readonly gameAssembly: HostAssembly;
}): (() => Promise<HostAssembly>) | undefined {
  const { gamePrograms } = input;
  if (!gamePrograms) return undefined;
  let prepared = false;
  let lastPublicationKey: string | undefined;
  return async () => {
    await input.host?.backend.context.get('devkitBackend')?.assertCurrent();
    const freshFacts = await readProjectFacts(input.facts.root);
    if (!freshFacts.ok) throw freshFacts.error;
    if (JSON.stringify(freshFacts.value) !== JSON.stringify(input.facts))
      hostBindingError('project inputs changed; reopen the project before Play');
    const strictSnapshot = createScriptablePackSourceSnapshot({
      metadataCache: input.scriptablePackMetadata,
    });
    const strictScan = await scanProjectSources(input.facts, input.sourceRoots, {
      sourceSnapshot: strictSnapshot,
    });
    if (!strictScan.ok) throw strictScan.error;
    const previousInventory = input.getSourceInventory();
    const verified = await previousInventory.sourceSnapshot.verify();
    let inventoryRefreshed = false;
    let changedPaths: readonly string[] = [];
    if (!verified.ok) {
      const nextInventory = await resolveProjectSourceInventory(
        input.facts,
        undefined,
        strictScan.value,
        strictSnapshot,
        input.productCache,
      );
      changedPaths = diffSourceInputPaths(
        previousInventory.sourceInputs,
        nextInventory.sourceInputs,
      );
      input.setSourceInventory(nextInventory);
      input.runtimeProjection.updateSourceInputs(nextInventory.sourceInputs);
      inventoryRefreshed = true;
    }
    await input.pack.ready();
    const published = await input.inventory();
    const root = input.facts.roots.frontend
      ? published.assets.get(input.facts.roots.frontend)
      : undefined;
    if (input.facts.roots.frontend && !root)
      hostBindingError('game frontend root has no published definition');
    const catalogRows = input.pack.catalogSnapshot();
    const publication = root
      ? catalogRows.find((row) => row.guid === root.definition.guid)?.publication
      : undefined;
    if (root && !publication) hostBindingError('game frontend root has no publication evidence');
    const nextAssembly = createHostAssembly({
      ...input.gameAssembly,
      ...(root && publication
        ? {
            root: pluginRootDescriptor({
              ...root.definition,
              evidence: pluginPublicationEvidence(input.scopeId, root.definition, publication),
            }),
          }
        : {}),
    });
    const publicationKey = pluginPublicationSignature(input.scopeId, published, catalogRows);
    if (inventoryRefreshed || (prepared && publicationKey !== lastPublicationKey)) {
      await gamePrograms.refreshInPlace(published, changedPaths);
    } else {
      await gamePrograms.prepare();
    }
    prepared = true;
    lastPublicationKey = publicationKey;
    return nextAssembly;
  };
}

function createManagedLiveRefresher(
  serving: boolean,
  liveManaged: boolean | undefined,
  context: Parameters<typeof createLiveProjectRefresher>[0],
) {
  return serving && liveManaged === true ? createLiveProjectRefresher(context) : undefined;
}

function liveRefresherExtension(
  liveRefresher: ReturnType<typeof createLiveProjectRefresher> | undefined,
) {
  return liveRefresher ? { refreshInPlace: liveRefresher.refreshInPlace } : {};
}

function projectWatchPlugins(
  serving: boolean,
  liveRefresher: ReturnType<typeof createLiveProjectRefresher> | undefined,
  projectWatchPaths: readonly string[],
): Plugin[] {
  return serving && !liveRefresher ? [projectSourceWatchPlugin(projectWatchPaths)] : [];
}

function sessionInputPaths(
  liveRefresher: ReturnType<typeof createLiveProjectRefresher> | undefined,
  sourceInventory: PluginSourceInventory,
  realProjectRoot: string,
  cookerWatchFiles: ReadonlySet<string>,
  projectInputPaths: ReadonlySet<string>,
  generated: string,
  realGeneratedRoot: string,
): readonly string[] {
  if (liveRefresher) return liveRefresher.inputPaths();
  return [
    ...new Set([
      ...sourceInventory.sourceSnapshot.paths,
      ...(sourceInventory.filesystemInputs === undefined ? [] : [realProjectRoot]),
      ...cookerWatchFiles,
      ...projectInputPaths,
    ]),
  ]
    .filter(
      (path) =>
        !isFilesystemPathWithin(generated, path) &&
        !isFilesystemPathWithin(realGeneratedRoot, path),
    )
    .sort();
}

function resolveHostBuildFeatures(input: {
  readonly realProjectRoot: string;
  readonly target: BuildOptions['target'];
  readonly player: boolean | undefined;
  readonly serving: boolean;
  readonly appOptions: DevKitAppOptions;
  readonly facts: ProjectFacts;
  readonly declarations: ScanInventory['declarations'];
  readonly sourceInventory: PluginSourceInventory;
  readonly authoredPacks: readonly import('@forgeax/engine-app').AuthoredRuntimePack[];
}): { readonly hostFeatures: HostEnabledFeatures; readonly runtimeImports: readonly string[] } {
  const closureTarget =
    input.target === 'native' && input.player === true ? 'player' : (input.target ?? 'browser');
  const closure: ProjectBuildClosure = resolveProjectBuildClosure({
    projectRoot: input.realProjectRoot,
    target: closureTarget,
    serving: input.serving,
    appOptions: input.appOptions,
    facts: input.facts,
    declarations: input.declarations,
    sourceInventory: input.sourceInventory,
    authoredPacks: input.authoredPacks,
  });
  const hostFeatures: HostEnabledFeatures = input.serving
    ? ALL_HOST_FEATURES
    : {
        audio: closure.audio,
        skinning: closure.skinning,
        vfx: closure.vfx,
        animation: closure.animation,
        input: closure.input,
        gamepad: closure.gamepad,
        physics: closure.physics,
        terrain: closure.terrain,
        water: closure.water,
        ui: closure.ui,
        videoBridge: closure.videoBridge,
        runtimePacks: closure.runtimePacks,
        rhiDebug: closure.rhiDebug || process.env.FORGEAX_ENGINE_RHI_DEBUG === '1',
        profiler: closure.profiler,
      };
  const runtimeImports = hostFeatures.runtimePacks
    ? authoredRuntimePackImports(input.authoredPacks)
    : [];
  return { hostFeatures, runtimeImports };
}

function shouldEmitGameVfxSource(
  serving: boolean,
  hostFeatures: HostEnabledFeatures,
  target: BuildOptions['target'],
): boolean {
  return serving || hostFeatures.vfx || (target !== undefined && target !== 'browser');
}

async function resolvePersistentMetadataCache(
  options: {
    readonly scriptablePackMetadata?: ScriptablePackMetadataCache;
    readonly initialSources?: PluginSourceInventory;
  },
  realProjectRoot: string,
  sharedBuildCacheRoot: string | undefined,
  buildCacheRoot: string,
): Promise<ReturnType<typeof createPersistentScriptablePackMetadataCache> | undefined> {
  if (options.scriptablePackMetadata !== undefined || options.initialSources !== undefined) {
    return undefined;
  }
  const sharedMetadataNamespace = await metadataCacheNamespace(
    realProjectRoot,
    sharedBuildCacheRoot === undefined,
  );
  if (sharedMetadataNamespace === undefined) return undefined;
  return createPersistentScriptablePackMetadataCache({
    filePath:
      sharedBuildCacheRoot !== undefined
        ? resolve(
            sharedBuildCacheRoot,
            'pack-metadata',
            `${sharedMetadataNamespace.slice(0, 16)}.json`,
          )
        : resolve(buildCacheRoot, 'pack-metadata-v1.json'),
    namespace: sharedMetadataNamespace,
  });
}

async function resolveProjectSourceInventory(
  facts: ProjectFacts,
  initialSources: PluginSourceInventory | undefined,
  scannedValue: Parameters<typeof discoverPluginAssets>[1],
  sourceSnapshot: Parameters<typeof discoverPluginAssets>[2],
  productCache: Parameters<typeof discoverPluginAssets>[3],
): Promise<PluginSourceInventory> {
  if (initialSources !== undefined) return initialSources;
  const sharedExecutors = createScriptablePackModuleExecutorPool({
    maxWorkers: 4,
    maxTasksPerWorker: 16,
  });
  try {
    return await discoverPluginAssets(facts, scannedValue, sourceSnapshot, productCache, {
      executors: sharedExecutors,
    });
  } finally {
    await sharedExecutors.dispose();
  }
}

function resolveViteAnimationPlayback(
  option: AnimationPlaybackOptions | undefined,
): AnimationPlaybackOptions {
  return option === undefined ? environmentAnimationPlayback() : animationPlayback(option);
}

async function createViteProductCache(
  facts: ProjectFacts,
  ddcBuildCacheRoot: string,
  sharedBuildCacheRoot: string | undefined,
  outputVersions: ReturnType<
    ReturnType<typeof createStandardAssetOutputProducerRegistry>['versions']
  >,
  cookers: Parameters<typeof createProjectPackProductCache>[1]['cookers'],
) {
  const buildCacheSeedRoot = await readEngineBuildCache(facts.root);
  const productCache = await createProjectPackProductCache(buildCacheSeedRoot, {
    root: ddcBuildCacheRoot,
    ...(sharedBuildCacheRoot === undefined ? {} : { sharedWriteRoot: sharedBuildCacheRoot }),
    identityRoot: facts.root,
    outputVersions,
    cookers,
  });
  return { buildCacheSeedRoot, productCache };
}

async function resolveExtraServedRoots(realProjectRoot: string): Promise<readonly string[]> {
  const linkedNodeModules = await realpath(resolve(realProjectRoot, 'node_modules')).catch(
    () => undefined,
  );
  if (
    linkedNodeModules === undefined ||
    isFilesystemPathWithin(realProjectRoot, linkedNodeModules)
  ) {
    return [];
  }
  return [linkedNodeModules];
}

function viteServeCacheConfig(
  serving: boolean,
  realProjectRoot: string,
  bootstrapRoot: 'project-bootstrap' | 'resource-bootstrap',
  host: DevKitHostBinding | undefined,
): Pick<InlineConfig, 'cacheDir'> {
  if (!serving) return {};
  const execution = host?.workspace?.execution;
  const bucket =
    execution === 'preview'
      ? 'workspace-preview'
      : execution === 'game'
        ? 'workspace-play'
        : bootstrapRoot === 'resource-bootstrap'
          ? 'resource-preview'
          : 'serve';
  return { cacheDir: resolve(realProjectRoot, '.forgeax', 'vite-cache', bucket) };
}

function isIgnoredViteInventoryPath(path: string, failedSources: ReadonlySet<string>): boolean {
  return (
    ignoreDevKitCatalogPath(path) ||
    path.endsWith('.wgsl.meta.json') ||
    path.endsWith('target-profile.json.meta.json') ||
    failedSources.has(path)
  );
}

function executionWorkerClosure(
  hostFeatures: HostEnabledFeatures,
  facts: ProjectFacts,
  inventory?: Pick<ScanInventory, 'declarations'>,
): ExecutionWorkerShaderClosure {
  const evidence = collectShaderCompilerClosureEvidence(facts, inventory);
  return {
    runtimePacks: hostFeatures.runtimePacks,
    videoBridge: hostFeatures.videoBridge,
    vfx: hostFeatures.vfx,
    water: hostFeatures.water,
    rhiDebug: hostFeatures.rhiDebug,
    shaderPublication: facts.shaderPublication ?? 'source',
    hasSourceMaterialAssets: evidence.hasSourceMaterialAssets,
    externalLibraryGuids: evidence.externalLibraryGuids,
  };
}

export async function createViteConfig(
  facts: ProjectFacts,
  command: 'serve' | 'build',
  base = '/',
  options: {
    readonly initialSources?: PluginSourceInventory;
    readonly programDelivery?: 'native';
    readonly materialProfile?: BuildOptions['materialProfile'];
    readonly bootstrapRoot?: BootstrapRoot;
    readonly outDir?: string;
    readonly sourcemap?: BuildOptions['sourcemap'];
    readonly htmlHead?: BuildOptions['htmlHead'];
    readonly viewportDebugView?: boolean;
    readonly server?: ProjectPortOptions;
    readonly host?: DevKitHostBinding;
    readonly onPackProgress?: (event: PluginPackProgress) => void;
    readonly onCatalogRebuildResult?: (result: {
      readonly sourcePath: string;
      readonly published: boolean;
      readonly error?: unknown;
    }) => void;
    readonly onPreparation?: (
      operation: NonNullable<EngineWorkspaceProjectPreparation['operation']>,
    ) => void;
    readonly onShaderProgress?: (event: ShaderPreparationProgress) => void;
    readonly sessionGeneration?: number;
    readonly animation?: AnimationPlaybackOptions;
    readonly platform?: BuildOptions['platform'];
    readonly arch?: BuildOptions['arch'];
    readonly target?: BuildOptions['target'];
    readonly player?: BuildOptions['player'];
    readonly generatedRoot?: string;
    readonly scriptablePackMetadata?: ScriptablePackMetadataCache;
    readonly liveManaged?: boolean;
  } = {},
): Promise<InlineConfig> {
  const preparation = (
    operation: NonNullable<EngineWorkspaceProjectPreparation['operation']>,
  ): void => {
    try {
      options.onPreparation?.(operation);
    } catch {}
  };
  preparation('project-config');
  assertMaterialProfileTarget(options.materialProfile, options.target);
  const htmlHead = await readBuildHtmlHead(facts, options.target, options.htmlHead);
  const animation = resolveViteAnimationPlayback(options.animation);
  const timing = createViteConfigTiming(facts, command, options.host);
  const bootstrapRoot = options.bootstrapRoot ?? 'project-bootstrap';
  await assertHostBindingAdmission(facts, command, bootstrapRoot, options.host);
  const workspacePreview = isWorkspacePreview(options.host);
  const canonicalKit = await resolveCanonicalKit(bootstrapRoot, workspacePreview);
  timing('canonical-kit');
  const serving = command === 'serve';
  const staticPrograms = nativeProgramDelivery(options);
  const generated = await acquireGeneratedRoot(facts.root, serving, options.generatedRoot);
  let generatedReleased = false;
  const releaseGenerated = async (): Promise<void> => {
    if (!serving || generatedReleased) return;
    generatedReleased = true;
    await releaseGeneratedRoot(generated);
  };
  let disposePreparation: (() => Promise<void>) | undefined;
  try {
    const realProjectRoot = await realpath(facts.root);
    const realGeneratedRoot = await realpath(generated);
    const projectRoots = facts.assetRoots.map((root) => resolve(facts.root, root));
    const sourceRoots = projectSourceRoots(facts);
    const failedSources = new Set<string>();
    const includeOptionalWaterContent = projectDemandsOptionalWaterContent(facts);
    const ignorePath = (path: string) =>
      isExcludedOptionalEngineContentPath(facts, path, includeOptionalWaterContent) ||
      isIgnoredViteInventoryPath(path, failedSources);
    const ddc = devKitDdcRoots(facts.root);
    const sharedBuildCacheRoot = sharedBuildCacheDirectory(
      process.env,
      process.platform,
      homedir(),
    );
    const persistentMetadata = await resolvePersistentMetadataCache(
      options,
      realProjectRoot,
      sharedBuildCacheRoot,
      ddc.buildCacheRoot,
    );
    preparation('source-inventory');
    const sourceSnapshot = await admitInitialSourceSnapshot(
      facts,
      options.initialSources,
      options.scriptablePackMetadata ?? persistentMetadata,
      sharedBuildCacheRoot !== undefined ? portableMetadataKeyPath(realProjectRoot) : undefined,
    );
    timing('project-inventory-start');
    const [scanned, workspace] = await Promise.all([
      scanProjectSources(facts, sourceRoots, {
        sourceSnapshot,
        includeOptionalWater: includeOptionalWaterContent,
        ...previewSourceFailureOptions(serving && workspacePreview, failedSources),
      }),
      projectEngineWorkspace(facts.root),
    ]);
    persistentMetadata?.flush();
    timing('project-inventory-and-engine-resolver');
    if (!scanned.ok) throw scanned.error;
    const inventory = {
      declarations: new Map([...scanned.value.declarations].filter(([path]) => !ignorePath(path))),
    };
    const activatesProjectRoots = bootstrapRoot !== 'resource-bootstrap' && !workspacePreview;
    const materialPackages = [
      ...(await discoverMaterialPackages(inventory)),
      ...textureViewMaterialPackages(canonicalKit, !activatesProjectRoots),
    ];
    timing('material-packages');
    const roots = packRoots(sourceRoots, canonicalKit);
    const materialSources = await captureBuildMaterialSources(
      command,
      roots,
      sourceSnapshot,
      facts.root,
    );
    const { builtinCookers, defaultCookers } = createHostCookers(
      roots,
      options.materialProfile,
      materialSources,
      (path) => sourceSnapshot.readText(path),
    );
    const outputVersions = createStandardAssetOutputProducerRegistry(
      [...scanned.value.declarations.values()].flatMap((declaration) =>
        declaration.format === 'pack.ts'
          ? projectScriptablePackSceneComponents(declaration.definition.sceneComponents)
          : [],
      ),
    ).versions();
    const { buildCacheSeedRoot, productCache } = await createViteProductCache(
      facts,
      ddc.buildCacheRoot,
      sharedBuildCacheRoot,
      outputVersions,
      [...builtinCookers, ...defaultCookers],
    );
    timing('plugin-assets-start');
    preparation('plugin-programs');
    const sourceInventory = await resolveProjectSourceInventory(
      facts,
      options.initialSources,
      scanned.value,
      sourceSnapshot,
      productCache,
    );
    for (const path of await sourceSnapshot.observePaths(facts.root, () =>
      listMaterialSourcePaths(projectRoots),
    ))
      await sourceSnapshot.digest(path);
    timing('plugin-assets');
    const projectTools = await readProjectToolContracts(facts.root, sourceInventory);
    timing('tool-projection');
    const assembly = servedHostAssembly(options.host, options.sessionGeneration);
    const sharedPages = sharedProjectPages(options.host, serving, workspacePreview);
    const gameAssembly = createHostAssembly({ sessionGeneration: assembly.sessionGeneration });
    const gameBinding = sharedGameBinding(options.host, sharedPages !== undefined);
    const consumerAliases = await resolveConsumerEngineAliases(facts.root, options.host, workspace);
    timing('consumer-aliases');
    const frontendAlias = await hostFrontendModuleAlias(options.host);
    timing('frontend-alias');
    preparation('project-cookers');
    const cookerSession = await loadProjectCookers(
      facts,
      builtinCookers,
      {
        resolve: { alias: consumerAliases, dedupe: engineDedupe(consumerAliases) },
        plugins: workspace.plugins(),
        tools: projectTools,
      },
      {
        inventory: sourceInventory,
        buildCacheRoot: ddc.buildCacheRoot,
        defaultCookers,
      },
    );
    timing('project-cookers');
    disposePreparation = () => cookerSession.dispose();
    const importerSession = createSessionImporters();
    let disposal: Promise<void> | undefined;
    const disposeSession = () =>
      (disposal ??= Promise.resolve()
        .then(() => cookerSession.dispose())
        .finally(() => importerSession.dispose()));
    disposePreparation = disposeSession;
    const ssrIdentity = projectSsrIdentity(facts, sourceInventory, {
      command,
      base,
      bootstrapRoot,
      sessionGeneration: assembly.sessionGeneration,
      animation,
      appOptions: cookerSession.appOptions,
    });
    const { packs: authoredPacks } = await prepareAuthoredRuntimePacks(
      realProjectRoot,
      inventory.declarations,
      sourceSnapshot,
      options.target,
    );
    const { hostFeatures, runtimeImports } = resolveHostBuildFeatures({
      realProjectRoot,
      target: options.target,
      player: options.player,
      serving,
      appOptions: cookerSession.appOptions,
      facts,
      declarations: inventory.declarations,
      sourceInventory,
      authoredPacks,
    });
    const writeHostEntries = async () => {
      const { appOptions } = cookerSession;
      const versions = await hostVersions(facts);
      const labels = resolveLoadProgressLabels(appOptions.loadingLabels);
      const rhiCapture = process.env.FORGEAX_ENGINE_RHI_DEBUG === '1';
      const sourceIdentity = sha256(
        JSON.stringify(
          [...sourceInventory.sourceSnapshot.inputs]
            .map(([path, digest]) => [relative(facts.root, path).replaceAll('\\', '/'), digest])
            .sort(),
        ),
      );
      const writePage = (page: {
        readonly assembly: HostAssembly;
        readonly binding?: DevKitHostBinding | undefined;
        readonly namespace?: 'game';
      }) => {
        const game = page.namespace === 'game';
        const main = game ? 'game-main.ts' : 'main.ts';
        const bootstrapEntry = `${page.namespace ? 'game-' : ''}execution-bootstrap.ts`;
        return [
          writeFile(
            resolve(generated, game ? 'game.html' : 'index.html'),
            browserStartupDocument(
              facts.name,
              game || bootstrapRoot === 'project-bootstrap',
              labels,
              versions,
              htmlHead,
              facts.id,
              game ? undefined : sourceIdentity,
              appOptions.startupUi,
              `./${main}`,
            ),
          ),
          writeFile(
            resolve(generated, main),
            hostSource({
              facts,
              bootstrapRoot,
              canonicalEnvironmentGuid: game ? undefined : canonicalKit?.guid,
              binding: page.binding,
              rhiCaptureEnabled: rhiCapture,
              devMode: serving,
              initialAssembly: page.assembly,
              ssrIdentity,
              previewRhiWindow: !game && serving && process.env.FORGEAX_PREVIEW_RHI_WINDOW === '1',
              animation,
              target: options.target ?? 'browser',
              appOptions,
              materialProfile: options.materialProfile,
              staticPrograms,
              programNamespace: page.namespace,
              viewportDebugView: options.viewportDebugView === true,
              features: hostFeatures,
            }),
          ),
          writeFile(
            resolve(generated, bootstrapEntry),
            executionBootstrapSource(
              facts.root,
              bootstrapRoot,
              page.assembly.sessionGeneration,
              ssrIdentity,
              facts.id,
              options.target,
              appOptions,
              staticPrograms,
              page.namespace,
              hostFeatures,
            ),
          ),
        ];
      };
      const publishedBrowser =
        !serving && (options.target === undefined || options.target === 'browser');
      const runtimePacks = await runtimePacksModuleSource(
        facts,
        sourceInventory,
        staticPrograms ? 'native' : publishedBrowser ? 'published-browser' : 'browser',
        authoredPacks,
        realGeneratedRoot,
      );
      await Promise.all([
        ...(serving
          ? [
              writeFile(
                resolve(generated, 'preview-batch.html'),
                '<!doctype html><html><body><canvas></canvas><script type="module" src="./preview-batch.ts"></script></body></html>',
              ),
              writeFile(resolve(generated, 'preview-batch.ts'), previewBatchEntrySource()),
            ]
          : []),
        ...writePage({ assembly, binding: options.host }),
        ...(gameBinding
          ? writePage({ assembly: gameAssembly, binding: gameBinding, namespace: 'game' })
          : []),
        writeFile(resolve(generated, 'runtime-packs.ts'), runtimePacks),
        writeFile(
          resolve(generated, 'game-vfx.ts'),
          shouldEmitGameVfxSource(serving, hostFeatures, options.target)
            ? gameVfxSource
            : emptyGameVfxSource,
        ),
        writeFile(
          resolve(generated, 'game-render-features.ts'),
          gameRenderFeaturesSource(facts.root, generated, appOptions.renderFeatures),
        ),
      ]);
    };
    preparation('host-files');
    await writeHostEntries();
    timing('generated-files');
    const platformBuild = await preparePlatformBuild(
      facts,
      generated,
      sourceInventory,
      cookerSession.appOptions,
      { ...options, authoredPacks },
    );
    const projectInputPaths = new Set(
      ['forge.json', 'package.json', 'pnpm-lock.yaml', 'bun.lock', 'package-lock.json'].map(
        (file) => resolve(realProjectRoot, file),
      ),
    );
    const projectWatchPaths = [
      ...new Set([...roots, ...sourceInventory.sourceInputs.keys(), ...projectInputPaths]),
    ].filter((path) => existsSync(path) && !isFilesystemPathWithin(generated, path));
    const engineWorkspaceRoot = findEngineWorkspaceRoot();
    const runtimeBinding = createStandaloneRuntimeAssetBinding(facts.id);
    let sessionClosed = false;
    let programDefinitions: Set<string> | undefined;
    const getProgramDefinitions = () =>
      (programDefinitions ??= new Set([
        ...[...sourceInventory.assets.values()].flatMap((r) => [r.sourcePath, r.module]),
        ...cookerSession.watchFiles,
        ...projectTools.flatMap((t) => [t.moduleName, ...(t.executor ? [t.executor] : [])]),
      ]));
    assertNoBuiltinImporterOverride(cookerSession.importers);
    let initialSourceSnapshot: typeof sourceSnapshot | undefined = sourceSnapshot;
    const sourceIdentityFor = (sourcePath: string) => {
      const canonicalRel =
        canonicalKit === undefined
          ? undefined
          : filesystemPathRelative(canonicalKit.root, sourcePath, false);
      if (canonicalRel !== undefined) {
        return `@forgeax/engine-devkit/canonical-kit/${canonicalRel}`;
      }
      return (
        assetLibrarySourceIdentity(facts.assetLibraries, sourcePath) ??
        filesystemPathRelative(facts.root, sourcePath, false) ??
        sourcePath
      );
    };
    const pack = pluginPack({
      onProgress:
        options.onPackProgress === undefined
          ? undefined
          : (event) =>
              options.onPackProgress?.(
                event.kind === 'stage'
                  ? event
                  : {
                      ...event,
                      source: {
                        ...event.source,
                        sourcePath: sourceIdentityFor(event.source.sourcePath),
                      },
                    },
              ),
      roots,
      enginePackageRoot: await localEnginePackageRoot(facts.root),
      takeInitialSourceSnapshot: () => {
        const taken = initialSourceSnapshot;
        initialSourceSnapshot = undefined;
        return taken;
      },
      runtimeBinding,
      sourceIdentityFor,
      ...devPackReadinessOptions(facts),
      ddc: {
        ...ddc,
        buildCacheSeedRoot,
        ...(sharedBuildCacheRoot === undefined
          ? {}
          : { buildCacheSharedRoot: sharedBuildCacheRoot }),
      },
      watch: false,
      importers: [...importerSession.importers, ...cookerSession.importers],
      producerIdentity: cookerSession.producerIdentity,
      cookers: cookerSession.cookers,
      ignorePath,
    });
    const delivery = projectProgramDelivery(
      options.programDelivery,
      platformBuild.kind !== 'browser',
    );
    let currentSourceInventory = sourceInventory;
    const programInputs = {
      delivery,
      projectRoot: facts.root,
      tools: projectTools,
      inventory: () => publishedPluginInventory(facts.root, currentSourceInventory, pack),
      binding: runtimeBinding,
      pack,
    };
    const runtimeProjection = pluginRuntimeProjection(facts.root, sourceInventory.sourceInputs);
    const gamePrograms = sharedPages
      ? pluginProgramsBuild({
          ...programInputs,
          roots: facts.roots,
          namespace: 'game',
          deferPreparation: true,
        })
      : undefined;
    const prepareGame = createPrepareGameAction({
      gamePrograms,
      host: options.host,
      getSourceInventory: () => currentSourceInventory,
      setSourceInventory: (next) => {
        currentSourceInventory = next;
      },
      runtimeProjection,
      productCache,
      facts,
      sourceRoots,
      scriptablePackMetadata: options.scriptablePackMetadata ?? persistentMetadata,
      pack,
      inventory: programInputs.inventory,
      scopeId: runtimeBinding.scopeId,
      gameAssembly,
    });
    const createBridgePlugin = () =>
      devKitHostBridge(options.host, async () => {
        await pack.ready();
        timing('pack-ready');
        const published = await programInputs.inventory();
        timing('published-plugin-inventory');
        const root =
          !activatesProjectRoots || !facts.roots.frontend
            ? undefined
            : published.assets.get(facts.roots.frontend);
        if (facts.roots.frontend && activatesProjectRoots && !root)
          throw new Error(`host root ${facts.roots.frontend} has no published definition`);
        return createHostAssembly({
          ...assembly,
          ...(root ? { root: pluginRootDescriptor(root.definition) } : {}),
        });
      });
    const mainPrograms = pluginProgramsBuild({
      ...programInputs,
      ...(platformBuild.kind === 'native' ? { desktopAdapter: platformBuild.adapter } : {}),
      roots: activatesProjectRoots ? facts.roots : {},
    });
    const liveRefresher = createManagedLiveRefresher(serving, options.liveManaged, {
      facts,
      realProjectRoot,
      generated,
      realGeneratedRoot,
      projectRoots,
      projectInputPaths,
      cookerWatchFiles: cookerSession.watchFiles,
      renderFeaturePaths: renderFeatureSourceInputs(
        facts.root,
        cookerSession.appOptions.renderFeatures,
      ).map(([path]) => path),
      authoredPacks,
      projectTools,
      materialPackages,
      initialDeclarations: inventory.declarations,
      initialSourceInventory: sourceInventory,
      pack,
      runtimeProjection,
      mainPrograms,
    });
    const consumerAliasPlugin = consumerEngineAliasesPlugin(consumerAliases);
    const plugins: Plugin[] = [
      startupCacheHttp(),
      ...servesPlugin(serving, () => immutableDevDepsCachePlugin(realProjectRoot)),
      ...servesPlugin(serving, () => previewInputsPlugin(pack)),
      ...(platformBuild.kind === 'browser' ? [] : [platformBuild.plugin]),
      ...projectWatchPlugins(serving, liveRefresher, projectWatchPaths),
      executionWorkerEntries(
        runtimeImports,
        delivery,
        realGeneratedRoot,
        platformExecutionWorkers(platformBuild, cookerSession.appOptions),
        authoredRuntimePackIdentity(authoredPacks),
        executionWorkerClosure(hostFeatures, facts, inventory),
      ),
      executionBootstrapEntry(realGeneratedRoot),
      ...servesPlugin(serving, () => generatedHostOwnerPlugin(releaseGenerated)),
      ...(consumerAliasPlugin === undefined ? [] : [consumerAliasPlugin]),
      ...workspace.plugins(),
      ...(serving ? await rhiDebugPlugins(facts.root, options.host?.workspace !== undefined) : []),
      buildShaderPlugin(
        facts,
        materialPackages,
        engineWorkspaceRoot,
        !activatesProjectRoots,
        sourceIdentityFor,
        options.onShaderProgress,
      ),
      pack,
      ...servesPlugin(serving, () => workspacePackCookPlugin(cookerSession.cookers)),
      ...servesPlugin(serving, createBridgePlugin),
      runtimeProjection,
      mainPrograms,
      ...(gamePrograms ? [gamePrograms] : []),
      {
        name: 'forgeax:project-session',
        configureServer() {
          if (sharedPages) sharedPages.prepareGame = prepareGame;
        },
        ...{
          async disposeUnadopted() {
            try {
              await disposeSession();
            } finally {
              await releaseGenerated();
            }
          },
          inputPaths: () =>
            sessionInputPaths(
              liveRefresher,
              sourceInventory,
              realProjectRoot,
              cookerSession.watchFiles,
              projectInputPaths,
              generated,
              realGeneratedRoot,
            ),
          ...liveRefresherExtension(liveRefresher),
        },
        async generateBundle() {
          if (
            command !== 'build' ||
            (options.target ?? 'browser') !== 'browser' ||
            this.environment.name !== 'client' ||
            cookerSession.delivery.bundles === undefined
          )
            return;
          const { PLAYER_DELIVERY_FILE } = await import('./delivery-dist.js');
          this.emitFile({
            type: 'asset',
            fileName: PLAYER_DELIVERY_FILE,
            source: JSON.stringify(cookerSession.delivery),
          });
        },
        async closeBundle() {
          sessionClosed = true;
          if (sharedPages?.prepareGame === prepareGame && sharedPages)
            sharedPages.prepareGame = undefined;
          await disposeSession();
        },
        async hotUpdate(context) {
          if (options.liveManaged === true) return [];
          const environment = this.environment;
          if (environment.name !== 'client') return [];
          const decision = await classifyProjectHotUpdate({
            context,
            host: options.host,
            generated,
            projectRoot: facts.root,
            roots,
            projectInputPaths,
            definitions: getProgramDefinitions(),
            declarations: inventory.declarations,
            sourceInputs: sourceInventory.sourceInputs,
          });
          if (decision.action === 'swallow') return [];
          if (decision.action === 'pass-through') return;
          if (decision.action === 'catalog-in-place') {
            void pack
              .rebuildCatalogInPlace([decision.sourcePath])
              .then((published) => {
                options.onCatalogRebuildResult?.({
                  sourcePath: decision.sourcePath,
                  published: Boolean(published),
                });
                if (published)
                  try {
                    options.host?.backend.context.get('engineWorkspaceCatalog')?.notePublished();
                  } catch {}
              })
              .catch((cause) => {
                options.onCatalogRebuildResult?.({
                  sourcePath: decision.sourcePath,
                  published: false,
                  error: cause,
                });
                const error = cause instanceof Error ? cause : new Error(String(cause));
                context.server.config.logger.error(error.message);
                environment.hot.send({
                  type: 'error',
                  err: { name: error.name, message: error.message, stack: error.stack ?? '' },
                });
              });
            return [];
          }
          let queue = projectRebuilds.get(context.server);
          if (!queue) {
            queue = { tail: Promise.resolve(), generation: assembly.sessionGeneration };
            projectRebuilds.set(context.server, queue);
          }
          const owner = queue;
          let replacementStarted = false;
          const next = owner.tail
            .catch(() => {})
            .then(async () => {
              await new Promise<void>((r) => setTimeout(r, 0));
              if (sessionClosed) return;
              const generation = owner.generation + 1;
              const candidate = await prepareCandidateViteConfig(
                realProjectRoot,
                base,
                options,
                generation,
                () => sessionClosed,
              );
              if (candidate === undefined) return;
              if (sessionClosed) {
                await preparedProjectSession(candidate)?.disposeUnadopted();
                return;
              }
              replacementStarted = true;
              await applyServerReplacement(context.server, candidate, realProjectRoot);
              owner.generation = generation;
              options.onCatalogRebuildResult?.({
                sourcePath: context.file,
                published: true,
              });
            });
          owner.tail = next;
          void next.catch((cause) => {
            if (sessionClosed && !replacementStarted) return;
            options.onCatalogRebuildResult?.({
              sourcePath: context.file,
              published: false,
              error: cause,
            });
            const error = cause instanceof Error ? cause : new Error(JSON.stringify(cause));
            context.server.config.logger.error(error.message);
            environment.hot.send({
              type: 'error',
              err: { name: error.name, message: error.message, stack: error.stack ?? '' },
            });
          });
          return [];
        },
      },
    ];
    addWorkspaceTimingPlugins(plugins, options.host, timing);
    const extraServedRoots = await resolveExtraServedRoots(realProjectRoot);
    return {
      root: generated,
      ...viteServeCacheConfig(serving, realProjectRoot, bootstrapRoot, options.host),
      logLevel: 'warn',
      customLogger: createLogger('warn', {
        allowClearScreen: false,
        console: new Console({ stdout: process.stderr, stderr: process.stderr }),
      }),
      base,
      configFile: false,
      publicDir: false,
      define: { 'import.meta.env.DEV': JSON.stringify(command === 'serve') },
      ...(platformBuild.kind === 'native'
        ? { environments: { client: { keepProcessEnv: true } } }
        : {}),
      plugins,
      worker: { plugins: workspace.plugins },
      resolve: viteResolveOptions(platformBuild.kind !== 'browser', frontendAlias, consumerAliases),
      server: viteServerOptions(
        options.server,
        [facts.root, realProjectRoot, generated, realGeneratedRoot, ...roots, ...extraServedRoots],
        [facts.root, realProjectRoot],
        engineWorkspaceRoot,
        frontendAlias,
        options.liveManaged,
      ),
      build: viteBuildOptions(
        platformBuild,
        realGeneratedRoot,
        facts.root,
        options,
        usesLocalEngineBootstrap(delivery === 'native', cookerSession.appOptions),
      ),
    };
  } catch (cause) {
    return failProjectPreparation(cause, disposePreparation, releaseGenerated);
  }
}

function usesLocalEngineBootstrap(native: boolean, appOptions: DevKitAppOptions = {}): boolean {
  return native && environmentExecutionWorkers(appOptions.execution?.workers).engine === false;
}

function nativeProgramSource(native: boolean, appOptions: DevKitAppOptions, namespace?: string) {
  const entry = `${namespace ? 'game-' : ''}execution-bootstrap.ts`;
  const bootstrapUrl = `new URL('./${entry}', import.meta.url)`;
  const flags = 'isolateVfxViewGraph, vfxInstanceArenas, vfxNativePlanning, vfxRetainedResources';
  if (native)
    return {
      importMember: '',
      bootstrapUrl: usesLocalEngineBootstrap(native, appOptions)
        ? 'new URL(import.meta.url)'
        : bootstrapUrl,
      importBootstrap: `import localExecutionBootstrap from './${entry.slice(0, -3)}';`,
      bootstrapOption: 'localBootstrap: localExecutionBootstrap,',
      bootstrapData: `{ ${flags} }`,
    };
  return {
    bootstrapUrl,
    importMember: ', serveRuntimePackDelivery',
    importBootstrap: '',
    bootstrapOption: '',
    bootstrapData: `{ programDeliveryChannel, ${flags} }`,
  };
}

function nativeProgramDelivery(options: {
  readonly programDelivery?: 'native';
  readonly target?: BuildOptions['target'];
}): boolean {
  return options.programDelivery === 'native' || options.target === 'native';
}

type PlatformBuild =
  | { readonly kind: 'browser' }
  | (Awaited<ReturnType<typeof prepareWechatBuild>> & { readonly kind: 'wechat' })
  | (Awaited<ReturnType<typeof prepareDesktopBuild>> & { readonly kind: 'native' })
  | (Awaited<ReturnType<typeof preparePlayerBuild>> & { readonly kind: 'player' });

async function preparePlatformBuild(
  facts: ProjectFacts,
  generated: string,
  inventory: PluginSourceInventory,
  appOptions: DevKitAppOptions,
  options: {
    readonly authoredPacks: readonly AuthoredRuntimePack[];
    readonly target?: BuildOptions['target'];
    readonly platform?: BuildOptions['platform'];
    readonly arch?: BuildOptions['arch'];
    readonly player?: BuildOptions['player'];
  },
): Promise<PlatformBuild> {
  if (options.target === 'wechat') {
    const { prepareWechatBuild } = await import('./build/wechat.js');
    return {
      kind: 'wechat',
      ...(await prepareWechatBuild(facts, generated, inventory, appOptions, options.authoredPacks)),
    };
  }
  if (options.target === 'native' && options.player === true) {
    const { preparePlayerBuild } = await import('./build/player.js');
    return {
      kind: 'player',
      ...(await preparePlayerBuild(facts, generated, inventory, appOptions, options)),
    };
  }
  if (options.target === 'native') {
    const { prepareDesktopBuild } = await import('./build/desktop.js');
    return {
      kind: 'native',
      ...(await prepareDesktopBuild(facts, generated, inventory, appOptions, options)),
    };
  }
  return { kind: 'browser' };
}

function platformExecutionWorkers(platform: PlatformBuild, appOptions: DevKitAppOptions) {
  // WeChat runs in one realm. A host without Workers cannot honor environment overrides.
  if (platform.kind === 'wechat') return 'unavailable' as const;
  return environmentExecutionWorkers(appOptions.execution?.workers);
}

function viteBuildOptions(
  platform: PlatformBuild,
  realGeneratedRoot: string,
  projectRoot: string,
  output: { readonly sourcemap?: BuildOptions['sourcemap']; readonly outDir?: string },
  localBootstrap = false,
): NonNullable<InlineConfig['build']> {
  const wechat = platform.kind === 'wechat';
  const desktop = platform.kind === 'native' || platform.kind === 'player';
  return {
    target: buildTargetForPlatform(platform.kind),
    sourcemap: output.sourcemap ?? false,
    outDir: output.outDir ?? resolve(projectRoot, 'dist'),
    emptyOutDir: true,
    modulePreload: false,
    ...(desktop ? { assetsInlineLimit: 0 } : {}),
    rollupOptions: {
      preserveEntrySignatures: wechat || desktop ? 'strict' : 'allow-extension',
      ...(platform.kind === 'native' ? { external: isBuiltin } : {}),
      input:
        platform.kind !== 'browser'
          ? { game: platform.entry }
          : {
              index: resolve(realGeneratedRoot, 'index.html'),
              ...(localBootstrap
                ? {}
                : { 'execution-bootstrap': resolve(realGeneratedRoot, 'execution-bootstrap.ts') }),
            },
      output: {
        // A program's generated module name can encode its absolute source path.
        ...(wechat ? { format: 'cjs' as const, chunkFileNames: 'assets/chunk-[hash].js' } : {}),
        ...(desktop ? { format: 'es' as const, chunkFileNames: 'assets/chunk-[hash].mjs' } : {}),
        entryFileNames: wechat ? 'game.js' : desktop ? '[name].mjs' : 'assets/[name]-[hash].js',
      },
    },
  };
}

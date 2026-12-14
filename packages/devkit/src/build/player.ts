import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { AuthoredRuntimePack, EngineConfigurationDefinition } from '@forgeax/engine-app';
import type { Plugin } from 'vite';
import {
  engineConfigurationForAppOptions,
  nativeConfigurationControlSource,
} from '../host/engine-configuration.js';
import { gameProjectionSource } from '../host/game-projection-source.js';
import { hostStartupScript, nativeStartupDocument } from '../host/startup-source.js';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { ProjectFacts } from '../types.js';
import { preflightDesktopStartup } from './desktop-configuration.js';
import {
  emitNativeUiFonts,
  nativeGameSource,
  nativeHostSource,
  nativeWasmPackages,
  releaseNativePlayerSource,
} from './native-game-source.js';
import {
  PLAYER_CONFIG_FILE,
  PLAYER_CONFIG_SCHEMA,
  PLAYER_RECEIPT_SCHEMA,
} from './native-layout.js';
import { nativeGamePhysicsDimensions, type PluginSourceInventory } from './plugin-assets.js';
import { staticPackProgramsSource } from './static-pack-programs.js';

/** What the Player needs to open a game's window and locate its data. */
export interface PlayerConfig {
  readonly schemaVersion: typeof PLAYER_CONFIG_SCHEMA;
  readonly projectId: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly fullscreen: boolean;
  readonly presentMode?: string;
}

export function playerConfig(facts: ProjectFacts, options: DevKitAppOptions): PlayerConfig {
  const presentMode = options.desktop?.presentMode;
  return {
    schemaVersion: PLAYER_CONFIG_SCHEMA,
    projectId: facts.id,
    title: facts.name,
    width: options.desktop?.width ?? 1280,
    height: options.desktop?.height ?? 720,
    fullscreen: options.desktop?.fullscreen === true,
    ...(presentMode === undefined ? {} : { presentMode }),
  };
}

/**
 * The game directory for the ForgeaX Player: one OS-independent entry with no
 * Node imports and no native binary. The Player supplies window, GPU and storage.
 */
export async function preparePlayerBuild(
  facts: ProjectFacts,
  generated: string,
  inventory: PluginSourceInventory,
  options: DevKitAppOptions,
  destination: { readonly authoredPacks: readonly AuthoredRuntimePack[] },
): Promise<{ readonly plugin: Plugin; readonly entry: string }> {
  const dimensions = nativeGamePhysicsDimensions(inventory, facts.roots.engine);
  const definition = engineConfigurationForAppOptions(options, 'browser');
  // The directory serves every OS, so its configuration must start on each of them.
  for (const platform of ['win32', 'darwin', 'linux']) {
    const preflight = preflightDesktopStartup(definition, platform);
    if (!preflight.ok) throw preflight.error;
  }
  const config = playerConfig(facts, options);
  const entry = resolve(generated, 'player-main.ts');
  await Promise.all([
    writeFile(entry, playerSource(facts, options, definition, config)),
    writeFile(resolve(generated, 'player-game.ts'), nativeGameSource('player', dimensions, facts)),
    writeFile(
      resolve(generated, 'player-programs.ts'),
      await staticPackProgramsSource(facts, inventory, {
        packs: destination.authoredPacks,
        generatedRoot: generated,
      }),
    ),
  ]);
  return {
    entry,
    plugin: {
      name: 'forgeax:player',
      enforce: 'pre',
      async buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: PLAYER_CONFIG_FILE,
          source: `${JSON.stringify(config, null, 2)}\n`,
        });
        const engine = await this.resolve(
          '@forgeax/engine/package.json',
          resolve(facts.root, 'package.json'),
        );
        if (engine === null || engine.external)
          this.error('The project must resolve @forgeax/engine');
        for (const {
          module: pkg,
          wasm: [path, fileName],
        } of nativeWasmPackages(dimensions, 'player')) {
          const selected = await this.resolve(`${pkg}/package.json`, engine.id);
          if (selected === null || selected.external) this.error(`The Player requires ${pkg}`);
          this.emitFile({
            type: 'asset',
            fileName,
            source: await readFile(resolve(dirname(selected.id), path)),
          });
        }
        await emitNativeUiFonts((fileName, source) => {
          this.emitFile({ type: 'asset', fileName, source });
        });
      },
    },
  };
}

function playerSource(
  facts: ProjectFacts,
  options: DevKitAppOptions,
  definition: EngineConfigurationDefinition,
  config: PlayerConfig,
): string {
  const assembly = nativeHostSource(options, { target: 'player' });
  const windowOptions = JSON.stringify({
    title: config.title,
    width: config.width,
    height: config.height,
    ...(config.fullscreen ? { fullscreen: true } : {}),
    ...(config.presentMode === undefined ? {} : { presentMode: config.presentMode }),
  });
  return `import { decodeDocumentText } from '@forgeax/engine/codec';
import { createNativeRenderKernel } from '@forgeax/engine/render-kernel/native-cabi';
import { createNativeFileStore, createNativeFramePump, createNativeInput, createNativePackageFetcher, createNativePlatform, createNativePreferenceStorage, createNativeRecordStore, createNativeWindowRouter, createV8HostSpi, nativePackageUrl, nativeWindowDisplay } from '@forgeax/engine/platform-native';
import { activate } from './player-game.ts';
${assembly.imports}

const spi = createV8HostSpi();
const hostExit = () => globalThis.__forgeaxHost?.requestExit?.();
const fetcher = createNativePackageFetcher(spi);
const wasm = name => ({ now: () => spi.nowMs(), readWasm: async () => spi.readAsset('wasm/' + name + '.wasm'), instantiate: async imports => WebAssembly.instantiate(spi.readAsset('wasm/' + name + '.wasm'), imports) });
const releases = [], lifetime = new AbortController();
let stop, activation, app, ready = false, input, startup, completedFrames = 0, configuration, exitCode = 0;
const platforms = { win32: 'windows', darwin: 'macos', linux: 'linux', android: 'android', ios: 'ios' };
const deviceFacts = { platform: platforms[spi.platform] ?? 'unknown', runtime: 'native' };
const receipt = fields => console.info(JSON.stringify({ schemaVersion: ${JSON.stringify(PLAYER_RECEIPT_SCHEMA)}, projectId: ${JSON.stringify(facts.id)}, platform: deviceFacts.platform, arch: spi.arch, ...fields }));
const preferences = createNativePreferenceStorage(spi, 'quality.json');
const cacheRecords = createNativeRecordStore(spi, 'cache/runtime-packs-v1', { maxBytes: 32 * 1024 * 1024 });
const runtimePackCache = { async read(key, signal) { return (await cacheRecords.read(key, signal)).unwrap(); }, async write(key, bytes, signal) { if (bytes.byteLength <= 32 * 1024 * 1024) (await cacheRecords.replace(key, bytes, signal)).unwrap(); } };
const saves = createRecordGameSaves(createNativeRecordStore(spi, 'saves', { fileName: slot => 'slot-' + slot + '.json' }));
const files = createNativeFileStore(spi, 'files-v1');
const store = createEngineConfigurationStore(preferences), definition = ${JSON.stringify(definition)};
function close() {
  if (stop) return stop;
  lifetime.abort(); app?.stop();
  return (stop = releaseNativePlayer(releases, 'Player cleanup failed').then(() => { receipt({ event: 'exit', exitCode, completedFrames }); }, error => { receipt({ event: 'exit', exitCode: 1, completedFrames }); throw error; }).finally(hostExit));
}
function fail(error) { console.error('ForgeaX Player game failed', error); exitCode = 1; void close().catch(cleanup => console.error(cleanup)); }
// The native Host does not construct Engine workers or a second render backend.
function validatePlayerStartup(plan) {
  const { execution, rendering } = plan.settings, backend = rendering?.renderBackend;
  const path = execution?.taskWorkers !== undefined ? 'execution.taskWorkers' : Object.values(execution?.workers ?? {}).includes(true) ? 'execution.workers' : backend !== undefined && backend !== 'auto' && backend !== 'webgpu' ? 'rendering.renderBackend' : undefined;
  return path === undefined ? ok(plan) : err(new EngineConfigurationError('configuration-domain-unavailable', { path, reason: 'The Player does not construct this service or backend for ' + plan.facts.platform + '. Select compatible settings in the target device profile.' }));
}
${releaseNativePlayerSource}${gameProjectionSource}
try {
  const plan = value(validatePlayerStartup(value(await prepareEngineStartup(definition, { readDeviceFacts: () => deviceFacts, store }))));
  const configured = projectEngineStartup(plan);
  const kernel = value(createNativeRenderKernel({ window: ${windowOptions} }));
  releases.push(() => kernel.dispose());
  const windowFacts = () => { const facts = value(kernel.getWindowFacts()); return { width: facts.width, height: facts.height, scaleFactor: facts.scaleFactor, visible: facts.visible, ...(facts.fullscreen === undefined ? {} : { fullscreen: facts.fullscreen }) }; };
  const pump = createNativeFramePump({ poll: () => value(kernel.pollWindowEvents()), requestRedraw: () => value(kernel.requestRedraw()), now: () => spi.nowMs(), fail });
  const platform = createNativePlatform({ spi, initialDisplay: nativeWindowDisplay(windowFacts()), requestHostFrame: pump.requestHostFrame });
  releases.push(() => platform.dispose());
  const canFullscreen = windowFacts().fullscreen !== undefined;
  const router = createNativeWindowRouter({ platform, facts: windowFacts, input: (event, pixelRatio) => input?.accept(event, pixelRatio), close: () => void close().catch(fail), ...(canFullscreen ? { setFullscreen: next => value(kernel.setFullscreen(next)) } : {}) });
  releases.push(pump.start(router));
  const display = value(platform.display());
  const canvas = { width: display.drawingWidth, height: display.drawingHeight };
  const ui = await createBlitzUi({ wasm: wasm('ui'), html: ${JSON.stringify(nativeStartupDocument(facts.name))}, font: spi.readAsset('ui-fonts/files/noto-sans-sc-latin-wght-normal.woff2'), fontFamily: 'Noto Sans SC Variable', width: display.drawingWidth, height: display.drawingHeight, pixelRatio: display.pixelRatio, resources: { baseUrl: nativePackageUrl, read: async (url, signal) => { const response = await fetcher(url, { signal }); if (!response.ok) throw new Error('Cannot read UI resource: ' + url); return new Uint8Array(await response.arrayBuffer()); } } });
  if (lifetime.signal.aborted) { ui.dispose(); throw lifetime.signal.reason; }
  releases.push(() => ui.dispose());
  const host = { document: ui.document, events: ui.document, surface: () => canvas, now: () => platform.now().unwrap(), visible: () => platform.visible(), reducedMotion: false, reload: () => void close().catch(fail) };
  startup = ${hostStartupScript(true, 'host')};
  releases.push(() => startup.destroy());
  input = createNativeInput(ui.input, locked => value(kernel.setPointerLock(locked)), { setImeArea: area => value(kernel.setImeArea(area)) });
  startup.bindInput(enabled => input.setInputAllowed(enabled));
  releases.push(() => input.detach());
  releases.push(value(platform.subscribe(event => {
    if (event.kind === 'surface-lost') void close().catch(fail);
    if (event.kind === 'display') { canvas.width = event.display.drawingWidth; canvas.height = event.display.drawingHeight; ui.resize(event.display.drawingWidth, event.display.drawingHeight, event.display.pixelRatio); input.refreshImeArea(); }
    if (event.kind === 'visibility') { if (!event.visible) input.clear(); startup.visibilityChanged(); }
  })));
  const outputFormat = value(kernel.getThreadStats()).surfaceFormat ?? 'rgba8unorm';
  ${assembly.graphics}
  if (lifetime.signal.aborted) { graphics.renderer.dispose(); throw lifetime.signal.reason; }
  releases.push(() => graphics.renderer.dispose());
  releases.push(graphics.renderer.subscribe(event => {
    if (event.kind !== 'state-changed' || event.current !== 'device-lost' || lifetime.signal.aborted) return;
    input.clear();
    void Promise.resolve().then(() => graphics.renderer.recover()).then(result => { if (!lifetime.signal.aborted && !result.ok) fail(result.error); }).catch(fail);
  }));
  ${assembly.catalog}
  ${assembly.world}
  app = value(await createApp({
    ${assembly.app}
    sceneAdmission: () => ready ? 'scene' : 'ui-only',
    onFrameSubmitted: detail => { configuration?.observe('submitted', { ...detail, presentation: detail.receipt?.presentation }); startup.submitted(detail); },
    onFrameCompleted: detail => {
      configuration?.observe('completed', detail);
      startup.enter(detail);
      if (ready && detail.presentation === 'ready' && completedFrames < 60 && ++completedFrames === 60) {
        const { capabilities, deviceInfo } = graphics.renderer.inspect({ fields: ['capabilities', 'deviceInfo'] });
        receipt({ event: 'completed', profile: plan.profileId, completedFrames: 60, frame: detail, backend: capabilities.backendKind, adapter: deviceInfo?.adapterInfo ?? null, gameManifestSha256: null });
      }
    },
  }));
  if (lifetime.signal.aborted) { await app.dispose(); throw lifetime.signal.reason; }
  releases.push(async () => value(await app.dispose()));
  configuration = ${nativeConfigurationControlSource('definition', 'store')};
  Object.assign(app, { configuration });
  releases.push(async () => { configuration.dispose(); await preferences.flush(); });
  startup.bindSession(app.world.identity);
  releases.push(app.onError(error => { const fault = app.execution.report().fault; if (fault !== undefined && fault !== null) fail(error); }));
  releases.push(async () => (await activation?.catch(() => undefined))?.dispose());
  value(app.start()); value(await graphics.initialization);
  lifetime.signal.throwIfAborted();
  const fullscreen = canFullscreen ? { read: () => Boolean(windowFacts().fullscreen), set: next => value(kernel.setFullscreen(Boolean(next))) } : undefined;
  activation = activate({ app, graphics, canvas, ui, input, virtualControls: gameInput.virtualControls, wasm, gameProjection, saves, files, fullscreen, generation: 1, signal: lifetime.signal, active: () => !lifetime.signal.aborted });
  await activation; lifetime.signal.throwIfAborted();
  ready = true; startup.prepare();
} catch (error) { if (!lifetime.signal.aborted) fail(error); }
`;
}

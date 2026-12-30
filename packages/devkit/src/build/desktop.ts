import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthoredRuntimePack, EngineConfigurationDefinition } from '@forgeax/engine-app';
import type { Plugin } from 'vite';
import { DIST_MANIFEST_FILE } from '../dist.js';
import {
  engineConfigurationForAppOptions,
  nativeConfigurationControlSource,
} from '../host/engine-configuration.js';
import { gameProjectionSource } from '../host/game-projection-source.js';
import { hostStartupScript, nativeStartupDocument } from '../host/startup-source.js';
import { type HostVersions, hostVersions } from '../host/versions.js';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { BuildOptions, ProjectFacts } from '../types.js';
import { resolveProjectBuildClosure } from './closure.js';
import { desktopAddon } from './desktop-addon.js';
import { preflightDesktopStartup } from './desktop-configuration.js';
import { staticPackTaskUrlSpecifier } from './execution-workers.js';
import {
  emitNativeUiFonts,
  nativeGameSource,
  nativeHostSource,
  nativeWasmPackages,
  releaseNativePlayerSource,
} from './native-game-source.js';
import { DESKTOP_AUDIO_PACKAGE, desktopAudioAddonFile } from './native-layout.js';
import { nativeGamePhysicsDimensions, type PluginSourceInventory } from './plugin-assets.js';
import { staticPackProgramsSource } from './static-pack-programs.js';

async function resolveAudioPackage(name: string, importer: string, fallbackImporter?: string) {
  let entry: string;
  try {
    entry = createRequire(importer).resolve(name);
  } catch (cause) {
    if (fallbackImporter !== undefined) {
      try {
        entry = createRequire(fallbackImporter).resolve(name);
      } catch {
        throw new Error(
          `Missing optional desktop audio dependency "${name}". Install it in the project (pnpm add -D ${name}) and retry.`,
          { cause },
        );
      }
    } else {
      throw new Error(
        `Missing optional desktop audio dependency "${name}". Install it in the project (pnpm add -D ${name}) and retry.`,
        { cause },
      );
    }
  }
  let root = dirname(entry);
  for (;;) {
    const manifestPath = join(root, 'package.json');
    const source = await readFile(manifestPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (source !== undefined) {
      const manifest = JSON.parse(source) as {
        name?: string;
        dependencies?: Record<string, string>;
      };
      if (manifest.name === name) return { root, manifestPath, manifest };
    }
    const parent = dirname(root);
    if (parent === root) throw new Error(`Cannot locate installed audio dependency ${name}`);
    root = parent;
  }
}

type AudioEmit = (fileName: string, source: Uint8Array) => void;

async function emitAudioRuntimeFiles(
  source: string,
  destination: string,
  nativeFile: string | undefined,
  emit: AudioEmit,
): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const name = entry.name;
    if (name.startsWith('.')) continue;
    const input = join(source, name);
    const output = `${destination}/${name}`;
    if (entry.isDirectory() && !['node_modules', 'test', 'tests', 'examples'].includes(name))
      await emitAudioRuntimeFiles(input, output, undefined, emit);
    else if (
      entry.isFile() &&
      (name === nativeFile || /\.(m?js|cjs|json)$|^(LICEN[CS]E|NOTICE|COPYING)(\.|$)/i.test(name))
    )
      emit(output, await readFile(input));
  }
}

async function emitAudioDependencies(
  importer: string,
  dependencies: readonly string[],
  emitted: Map<string, string>,
  emit: AudioEmit,
): Promise<void> {
  for (const dependency of dependencies) {
    const { root, manifestPath, manifest } = await resolveAudioPackage(dependency, importer);
    const previous = emitted.get(dependency);
    if (previous === root) continue;
    if (previous !== undefined)
      throw new Error(`Native audio package resolves multiple versions of ${dependency}`);
    emitted.set(dependency, root);
    await emitAudioRuntimeFiles(root, `audio/node_modules/${dependency}`, undefined, emit);
    await emitAudioDependencies(
      manifestPath,
      Object.keys(manifest.dependencies ?? {}).sort(),
      emitted,
      emit,
    );
  }
}

/** Relocate the pinned package and its runtime dependency closure, including its licenses. */
export async function emitDesktopAudioPayload(
  platform: NodeJS.Platform,
  arch: string,
  emit: AudioEmit,
  projectRoot?: string,
): Promise<void> {
  const primaryImporter =
    projectRoot === undefined ? import.meta.url : resolve(projectRoot, 'package.json');
  const { root, manifestPath, manifest } = await resolveAudioPackage(
    DESKTOP_AUDIO_PACKAGE,
    primaryImporter,
    projectRoot === undefined ? undefined : import.meta.url,
  );
  const nativeFile = desktopAudioAddonFile(platform, arch);
  await readFile(join(root, nativeFile));
  await emitAudioRuntimeFiles(root, 'audio', nativeFile, emit);
  await emitAudioDependencies(
    manifestPath,
    Object.keys(manifest.dependencies ?? {}).sort(),
    new Map(),
    emit,
  );
}

export async function prepareDesktopBuild(
  facts: ProjectFacts,
  generated: string,
  inventory: PluginSourceInventory,
  options: DevKitAppOptions,
  destination: {
    readonly authoredPacks: readonly AuthoredRuntimePack[];
    readonly platform?: BuildOptions['platform'];
    readonly arch?: BuildOptions['arch'];
  },
): Promise<{ readonly plugin: Plugin; readonly entry: string; readonly adapter: string }> {
  const dimensions = nativeGamePhysicsDimensions(inventory, facts.roots.engine);
  const runtime = fileURLToPath(new URL('./desktop-platform.mjs', import.meta.url));
  const platform =
    destination.platform === undefined
      ? process.platform
      : ({ windows: 'win32', macos: 'darwin', linux: 'linux' } as const)[destination.platform];
  const arch = destination.arch ?? process.arch;
  const definition = engineConfigurationForAppOptions(options, 'browser');
  const preflight = preflightDesktopStartup(definition, platform);
  if (!preflight.ok) throw preflight.error;
  const addon = await desktopAddon(platform, arch);
  const adapter = existsSync(runtime)
    ? runtime
    : fileURLToPath(new URL('./desktop-platform.ts', import.meta.url));
  const versions = await hostVersions(facts);
  const entry = resolve(generated, 'desktop-main.ts');
  const taskWorker = resolve(generated, 'desktop-runtime-pack-worker.ts');
  await Promise.all([
    writeFile(
      entry,
      desktopSource(facts, adapter, options, definition, addon.fileName, taskWorker, versions),
    ),
    writeFile(
      taskWorker,
      `import { parentPort } from 'node:worker_threads';
import { runtimePackTaskKinds } from '@forgeax/engine/import';
import { serveTaskWorker } from '@forgeax/engine/platform';
if (parentPort === null) throw new Error('Runtime Pack requires a Node Worker');
serveTaskWorker(parentPort, runtimePackTaskKinds);
`,
    ),
    writeFile(
      resolve(generated, 'desktop-game.ts'),
      nativeGameSource(
        'desktop',
        dimensions,
        facts,
        resolveProjectBuildClosure({
          projectRoot: facts.root,
          target: 'native',
          serving: false,
          appOptions: options,
          facts,
          sourceInventory: inventory,
          authoredPacks: destination.authoredPacks,
        }),
      ),
    ),
    writeFile(
      resolve(generated, 'desktop-programs.ts'),
      await staticPackProgramsSource(facts, inventory, {
        packs: destination.authoredPacks,
        generatedRoot: generated,
      }),
    ),
  ]);
  return {
    entry,
    adapter,
    plugin: {
      name: 'forgeax:desktop-player',
      enforce: 'pre',
      resolveId(id) {
        return id === '@forgeax/engine-native-runtime' ? addon.module : null;
      },
      async buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: `native/${addon.fileName}`,
          source: await addon.read(),
        });
        await emitDesktopAudioPayload(
          platform,
          arch,
          (fileName, source) => {
            this.emitFile({ type: 'asset', fileName, source });
          },
          facts.root,
        );
        const engine = await this.resolve(
          '@forgeax/engine/package.json',
          resolve(facts.root, 'package.json'),
        );
        if (engine === null || engine.external)
          this.error('The project must resolve @forgeax/engine');
        for (const {
          module: pkg,
          wasm: [path, fileName],
        } of nativeWasmPackages(dimensions, 'desktop')) {
          const selected = await this.resolve(`${pkg}/package.json`, engine.id);
          if (selected === null || selected.external)
            this.error(`The Desktop player requires ${pkg}`);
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

function desktopSource(
  facts: ProjectFacts,
  adapter: string,
  options: DevKitAppOptions,
  definition: EngineConfigurationDefinition,
  nativeFile: string,
  taskWorker: string,
  versions: HostVersions,
): string {
  const assembly = nativeHostSource(options, { target: 'desktop' }, facts.root);
  const desktopWidth = options.desktop?.width ?? 1280;
  const desktopHeight = options.desktop?.height ?? 720;
  const desktopFullscreen = options.desktop?.fullscreen === true;
  const desktopPresentMode = options.desktop?.presentMode;
  const windowOptions = JSON.stringify({
    width: desktopWidth,
    height: desktopHeight,
    title: facts.name,
    ...(desktopFullscreen ? { fullscreen: true } : {}),
    ...(desktopPresentMode === undefined ? {} : { presentMode: desktopPresentMode }),
  });
  const windowBootstrap = `const kernel = value(createNativeRenderKernel({
    addonPath: fileURLToPath(new URL(${JSON.stringify(`native/${nativeFile}`)}, base)),
    window: ${windowOptions},
  }));
  releases.push(() => kernel.dispose());
  const canvas = { width: ${desktopWidth}, height: ${desktopHeight} };
  const window = {
    canvas,
    facts: () => kernel.getWindowFacts(),
    pollEvents: () => kernel.pollWindowEvents(),
    requestRedraw: () => kernel.requestRedraw(),
    setFullscreen: next => kernel.setFullscreen(next),
    setPointerLock: locked => kernel.setPointerLock(locked),
    setImeArea: area => kernel.setImeArea(area),
    gamepads: () => ok(null),
  };`;
  return `import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir, release as osRelease } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { audioPlugin } from '@forgeax/engine/audio';
import { WebAudioEngine, webAudioPlugin } from '@forgeax/engine/audio/webaudio';
import { decodeDocumentText } from '@forgeax/engine/codec';
import { createNativeRenderKernel } from '@forgeax/engine/render-kernel/native';
import { createDesktopCaseCapture, createDesktopFileStore, createDesktopGameSaves, createDesktopInput, createDesktopPackageFetcher, createDesktopPlatform, createDesktopPreferenceStorage, createDesktopRuntimePackCache, createDesktopRuntimePackTasks, desktopDeviceFacts, desktopPackageUrl, validateDesktopStartup } from ${JSON.stringify(adapter)};
import taskWorkerUrl from ${JSON.stringify(staticPackTaskUrlSpecifier(taskWorker))};
import { activate } from './desktop-game.ts';
${assembly.imports}

const base = new URL(/* @vite-ignore */ './', import.meta.url);
const fetcher = createDesktopPackageFetcher(fileURLToPath(base));
const wasm = name => ({ now: () => performance.now(), readWasm: () => readFile(new URL('wasm/' + name + '.wasm', base)), instantiate: async imports => WebAssembly.instantiate(await readFile(new URL('wasm/' + name + '.wasm', base)), imports) });
const releases = [], lifetime = new AbortController();
const trace = phase => { if (env.FORGEAX_DESKTOP_TRACE === '1') console.info('[forgeax.desktop.startup]', phase); };
let stop, activation, app, ready = false, input, startup, completedFrames = 0, presentation, sceneAdmissions = 0, rendererErrors = 0, configuration;
const deviceFacts = desktopDeviceFacts(process.platform);
const launch = { id: randomUUID(), pid: process.pid, startedAt: new Date().toISOString() };
const manifestDigest = readFile(new URL('${DIST_MANIFEST_FILE}', base)).then(bytes => createHash('sha256').update(bytes).digest('hex'), () => null);
const projectKey = ${JSON.stringify(Buffer.from(facts.id, 'utf8').toString('base64url'))};
const dataRoot = process.platform === 'win32' ? env.LOCALAPPDATA ?? homedir() : join(homedir(), '.local', 'share');
const dataDirectory = join(dataRoot, 'ForgeaX', projectKey);
const preferences = createDesktopPreferenceStorage(join(dataDirectory, 'quality.json'));
const runtimePackCache = createDesktopRuntimePackCache(join(dataDirectory, 'cache', 'runtime-packs-v1'));
const gameSaves = createDesktopGameSaves(join(dataDirectory, 'saves'));
const files = createDesktopFileStore(join(dataDirectory, 'files-v1'));
releases.push(gameSaves.flush);
const store = createEngineConfigurationStore(preferences), definition = ${JSON.stringify(definition)};
function close() { if (stop) return stop; lifetime.abort(); app?.stop(); return (stop = releaseNativePlayer(releases, 'Desktop player cleanup failed')); }
function fail(error) { console.error('ForgeAX desktop player failed', error); process.exitCode = 1; void close().catch(cleanup => console.error(cleanup)); }
const onSignal = () => void close().catch(fail);
process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
releases.push(() => { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); });
${releaseNativePlayerSource}${gameProjectionSource}
try {
  const plan = value(validateDesktopStartup(value(await prepareEngineStartup(definition, { readDeviceFacts: () => deviceFacts, store }))));
  const configured = projectEngineStartup(plan);
  ${windowBootstrap}
  trace('window-open');
  const platform = createDesktopPlatform(window, () => void close().catch(fail), fail, (event, pixelRatio) => input?.accept(event, pixelRatio));
  releases.push(() => platform.dispose());
  const display = value(platform.display());
  canvas.width = display.drawingWidth; canvas.height = display.drawingHeight;
  const ui = await createBlitzUi({ wasm: wasm('ui'), html: ${JSON.stringify(nativeStartupDocument(facts.name, undefined, versions))}, font: await readFile(new URL('ui-fonts/files/noto-sans-sc-latin-wght-normal.woff2', base)), fontFamily: 'Noto Sans SC Variable', width: display.drawingWidth, height: display.drawingHeight, pixelRatio: display.pixelRatio, resources: { baseUrl: desktopPackageUrl, read: async (url, signal) => { const response = await fetcher(url, { signal }); if (!response.ok) throw new Error('Cannot read UI resource: ' + url); return new Uint8Array(await response.arrayBuffer()); } } });
  if (lifetime.signal.aborted) { ui.dispose(); throw lifetime.signal.reason; }
  releases.push(() => ui.dispose());
  const preedit = ui.document.createElement('div');
  preedit.setAttribute('aria-hidden', 'true');
  preedit.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#17212d;color:white;padding:2px 5px;font:14px "Noto Sans SC Variable";text-decoration:underline';
  const updatePreedit = event => { const area = ui.input.focusedTextArea(); if (!area || !event.data) return preedit.remove(); preedit.textContent = ui.input.focusedText()?.type === 'password' ? '•'.repeat(Array.from(event.data).length) : event.data; preedit.style.left = area[0] + 'px'; preedit.style.top = area[1] + 'px'; if (!preedit.isConnected) ui.document.body.append(preedit); };
  const clearPreedit = () => preedit.remove();
  ui.document.addEventListener('compositionupdate', updatePreedit); ui.document.addEventListener('compositionend', clearPreedit);
  const stopPreeditFocus = ui.input.subscribeFocus(clearPreedit);
  releases.push(() => { stopPreeditFocus(); ui.document.removeEventListener('compositionupdate', updatePreedit); ui.document.removeEventListener('compositionend', clearPreedit); clearPreedit(); });
  trace('ui-created');
  const formatDesktopDriver = s => { const g = typeof s?.adapterName === 'string' ? s.adapterName.trim() : '', d = typeof s?.adapterDriver === 'string' ? s.adapterDriver.trim() : '', i = typeof s?.adapterDriverInfo === 'string' ? s.adapterDriverInfo.trim() : '', base = d && g && d.toLowerCase() === g.toLowerCase() ? '' : d; if (!base) return i; if (!i || base.toLowerCase().includes(i.toLowerCase())) return base; if (i.toLowerCase().includes(base.toLowerCase())) return i; return base + ' (' + i + ')'; };
  const readDesktopEnvironment = () => {
    const statsRes = kernel.getThreadStats();
    const s = statsRes.ok ? statsRes.value : null;
    const osName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
    return { os: osName + ' ' + osRelease(), arch: process.arch, runtime: 'Native (Node ' + process.versions.node + ')', backend: s?.backendName || 'Native', gpu: s?.adapterName || '', driver: formatDesktopDriver(s) };
  };
  const host = { document: ui.document, events: ui.document, surface: () => window.canvas, now: () => platform.now().unwrap(), visible: () => platform.visible(), reducedMotion: false, reload: () => void close().catch(fail), environment: readDesktopEnvironment };
  startup = ${hostStartupScript(true, 'host', undefined, undefined, undefined, versions)};
  releases.push(() => startup.destroy());
  const gamepads = value(window.gamepads()) === null ? undefined : () => value(window.gamepads());
  input = createDesktopInput(ui.input, locked => value(window.setPointerLock(locked)), { setImeArea: area => value(window.setImeArea(area)), gamepads });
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
    if (event.kind === 'error' && env.FORGEAX_DESKTOP_TRACE === '1' && rendererErrors++ < 5) console.error('[forgeax.desktop.renderer]', event.error);
    if (event.kind !== 'state-changed' || event.current !== 'device-lost' || lifetime.signal.aborted) return;
    input.clear();
    void Promise.resolve().then(() => graphics.renderer.recover()).then(result => { if (lifetime.signal.aborted) return; if (!result.ok) fail(result.error); else trace('renderer-recovered'); }).catch(fail);
  }));
  trace('renderer-constructed');
  ${assembly.catalog}
  ${assembly.world}
  const { AudioContext, mediaDevices } = await import(/* @vite-ignore */ new URL('audio/index.js', base).href);
  const audio = new WebAudioEngine({ context: () => new AudioContext(), ownsContext: true, fetchStream: fetcher, enumerateOutputs: async () => { const outputs = new Map([['', { id: '', label: 'System default' }]]); for (const device of await mediaDevices.enumerateDevices()) if (device.kind === 'audiooutput' && device.deviceId && device.deviceId !== 'default') outputs.set(device.deviceId, { id: device.deviceId, label: device.label || device.deviceId }); return [...outputs.values()]; } });
  releases.push(() => audio.destroy());
  const tasks = createDesktopRuntimePackTasks(taskWorkerUrl);
  releases.push(() => tasks.dispose());
  app = value(await createApp({
    ${assembly.app}
    sceneAdmission: () => { if (!ready) return 'ui-only'; if (env.FORGEAX_DESKTOP_TRACE === '1') sceneAdmissions++; return 'scene'; },
    onFrameSubmitted: detail => {
      configuration?.observe('submitted', { ...detail, presentation: detail.receipt?.presentation });
      startup.submitted(detail);
      if (env.FORGEAX_DESKTOP_TRACE === '1' && detail.receipt) presentation = { frameId: detail.receipt.frameId, state: detail.receipt.presentation, pending: detail.receipt.presentationPendingReason };
    },
    onFrameCompleted: detail => {
      configuration?.observe('completed', detail);
      startup.enter(detail);
      if (ready && detail.presentation === 'ready' && completedFrames < 60 && ++completedFrames === 60) {
        const { capabilities, deviceInfo, gi } = graphics.renderer.inspect({ fields: ['capabilities', 'deviceInfo', 'gi'] });
        void manifestDigest.then(gameManifestSha256 => console.info('[forgeax.desktop.completed]', JSON.stringify({ schemaVersion: 1, launch, platform: deviceFacts.platform, arch: process.arch, nodeVersion: process.versions.node, projectId: ${JSON.stringify(facts.id)}, profile: plan.profileId, gameManifestSha256, completedFrames: 60, frame: detail, backend: capabilities.backendKind, adapter: deviceInfo?.adapterInfo ?? null, rayQuery: capabilities.rayQuery, gi })));
      }
    },
  }));
  if (lifetime.signal.aborted) { await app.dispose(); throw lifetime.signal.reason; }
  releases.push(async () => value(await app.dispose()));
  configuration = ${nativeConfigurationControlSource('definition', 'store')};
  Object.assign(app, { configuration });
  releases.push(async () => { configuration.dispose(); await preferences.flush(); });
  startup.bindSession(app.world.identity);
  releases.push(app.onError(error => { if (env.FORGEAX_DESKTOP_TRACE === '1') console.error('[forgeax.desktop.app]', error); const fault = app.execution.report().fault; if (fault !== undefined && fault !== null) fail(error); }));
  releases.push(async () => (await activation?.catch(() => undefined))?.dispose());
  value(app.start()); value(await graphics.initialization); trace('renderer-ready');
  lifetime.signal.throwIfAborted();
  const fullscreen = typeof window.setFullscreen === 'function'
    ? { read: () => Boolean(window.facts().unwrap().fullscreen), set: next => value(window.setFullscreen(Boolean(next))) }
    : undefined;
  const caseCapture = createDesktopCaseCapture({ casesDirectory: join(homedir(), 'Desktop', 'ForgeaX-Cases') });
  activation = activate({ app, graphics, canvas, ui, input, wasm, audio, gameProjection, saves: gameSaves.saves, files, fullscreen, caseCapture, generation: 1, signal: lifetime.signal, active: () => !lifetime.signal.aborted });
  await activation; lifetime.signal.throwIfAborted();
  ready = true; trace('project-roots-active'); startup.prepare();
  if (env.FORGEAX_DESKTOP_TRACE === '1') {
    const startupSample = setTimeout(() => { if (completedFrames >= 60) return; const execution = app.execution.report(); console.info('[forgeax.desktop.pending]', JSON.stringify({ frames: execution.frame, sceneAdmissions, audio: execution.audio, renderer: graphics.renderer.state(), window: window.facts().unwrap(), presentation })); }, 6000);
    releases.push(() => clearTimeout(startupSample));
  }
} catch (error) { if (!lifetime.signal.aborted) fail(error); }
`;
}

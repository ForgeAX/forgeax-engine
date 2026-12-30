import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import { resolveLoadProgressLabels } from '@forgeax/engine-types';
import type { Plugin } from 'vite';
import { prepareDist } from '../delivery-dist.js';
import { collectDistManifest } from '../dist.js';
import {
  engineConfigurationForAppOptions,
  nativeConfigurationControlSource,
} from '../host/engine-configuration';
import { gameProjectionSource } from '../host/game-projection-source.js';
import { hostStartupScript, nativeStartupDocument } from '../host/startup-source.js';
import { type HostVersions, hostVersions } from '../host/versions.js';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { BuildOptions, ProjectFacts } from '../types.js';
import { resolveProjectBuildClosure } from './closure.js';
import {
  emitNativeUiFonts,
  nativeGameSource,
  nativeHostSource,
  nativeWasmPackages,
  releaseNativePlayerSource,
} from './native-game-source.js';
import { nativeGamePhysicsDimensions, type PluginSourceInventory } from './plugin-assets.js';
import { staticPackProgramsSource } from './static-pack-programs.js';
import { wechatFonts } from './wechat-fonts.js';
import { WECHAT_SHADER_TABLE, wechatShaderModule, wechatShaderTable } from './wechat-shaders.js';

const WECHAT_WGPU_MODULE = '\0forgeax:wechat-wgpu';
const STARTUP_PRESENTATION_FILE = 'forgeax-wechat-startup.json';

function nativeFailureDefault(appOptions: DevKitAppOptions): boolean {
  const failure = appOptions.startupUi?.failure;
  return failure === undefined || failure === 'default';
}

/** Consume the build plugin's derived policy before collecting package artifacts. */
async function consumeStartupPresentation(outDir: string): Promise<{
  defaultFailure: boolean;
  packageFailureTitle: string;
  confirm: string;
}> {
  const path = resolve(outDir, STARTUP_PRESENTATION_FILE);
  const defaults = resolveLoadProgressLabels().host;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (cause) {
    if ((cause as { code?: string }).code === 'ENOENT')
      return {
        defaultFailure: true,
        packageFailureTitle: defaults.nativePackageFailureTitle,
        confirm: defaults.confirm,
      };
    throw cause;
  }
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('defaultFailure' in value) ||
    typeof value.defaultFailure !== 'boolean'
  )
    throw new Error('Invalid WeChat startup presentation handoff');
  await rm(path);
  return {
    defaultFailure: value.defaultFailure,
    packageFailureTitle:
      'packageFailureTitle' in value && typeof value.packageFailureTitle === 'string'
        ? value.packageFailureTitle
        : defaults.nativePackageFailureTitle,
    confirm:
      'confirm' in value && typeof value.confirm === 'string' ? value.confirm : defaults.confirm,
  };
}

/** Native package preparation consumes the same Engine-owned payloads as public source builds. */
export async function prepareWechatBuild(
  facts: ProjectFacts,
  generated: string,
  inventory: PluginSourceInventory,
  appOptions: DevKitAppOptions = {},
  authoredPacks: readonly AuthoredRuntimePack[] = [],
) {
  const labels = resolveLoadProgressLabels(appOptions.loadingLabels);
  const physics = nativeGamePhysicsDimensions(inventory, facts.roots.engine);
  const staging = await realpath(await mkdtemp(resolve(generated, 'wechat-')));
  const native = resolve(staging, 'wgpu');
  const glxSdk = process.env.FORGEAX_WECHAT_GLX_SDK;
  const entry = resolve(generated, 'wechat-entry.ts');
  const shaderModule = resolve(generated, 'wechat-shaders.ts');
  await writeFile(shaderModule, wechatShaderModule);
  const shaders = wechatShaderTable(shaderModule);
  let shaderDist: string | undefined;
  await writeFile(
    resolve(generated, 'wechat-main.ts'),
    wechatHostSource(
      facts,
      native,
      process.env.FORGEAX_ENGINE_RHI_DEBUG === '1',
      appOptions,
      process.env.FORGEAX_WECHAT_CPU_PROFILE === '1',
      process.env.FORGEAX_WECHAT_FRAME_TRACE === '1',
      await hostVersions(facts),
      Boolean(glxSdk),
    ),
  );
  await writeFile(
    resolve(generated, 'wechat-game.ts'),
    nativeGameSource(
      'wechat',
      physics,
      facts,
      resolveProjectBuildClosure({
        projectRoot: facts.root,
        target: 'wechat',
        serving: false,
        appOptions,
        facts,
        sourceInventory: inventory,
        authoredPacks,
      }),
    ),
  );
  await writeFile(
    resolve(generated, 'wechat-programs.ts'),
    await staticPackProgramsSource(facts, inventory, {
      packs: authoredPacks,
      generatedRoot: generated,
      localOnly: true,
    }),
  );
  await writeFile(
    entry,
    `import { loadWechatShaders } from './wechat-shaders.ts';
function launch() {
const entryInspection = globalThis.__forgeaxGameInspection;
const step = phase => { if (entryInspection) entryInspection.phase = phase; console.info('[forgeax.wechat.startup]', phase); };
step('standards-module');
import('@forgeax/engine/platform-wechat/standards').then(({ installWechatStandards }) => {
  step('standards-installation'); installWechatStandards().unwrap();
  step('shader-sources'); return loadWechatShaders(wx);
}).then(() => {
  step('host-module'); return import('./wechat-main.ts');
}).then(module => module.start(launch)).catch(error => {
  console.error('ForgeAX graphics host failed', error);
  const seen = new Set();
  const encoded = JSON.stringify(error, (_k, v) => {
    if (v !== null && typeof v === 'object') {
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      if (v instanceof Error) return { ...v, name: v.name, message: v.message, cause: v.cause, errors: v.errors };
    }
    return v;
  });
  const diagnostic = encoded === undefined ? String(error) : JSON.parse(encoded);
  const inspection = globalThis.__forgeaxGameInspection ?? entryInspection;
  if (inspection) { inspection.phase = 'failed'; inspection.error = diagnostic; }
  if (!${nativeFailureDefault(appOptions)}) return;
  let reason = ${JSON.stringify(labels.host.startupFailed)};
  for (let cur = diagnostic, depth = 0; cur != null && depth < 16; depth++) {
    if (typeof cur === 'string') { if (cur !== '[circular]' && cur.trim()) reason = cur; break; }
    if (typeof cur !== 'object') break;
    const msg = cur.message ?? cur.errMsg ?? cur.reason ?? cur.detail?.reason;
    if (typeof msg === 'string' && msg.trim()) reason = msg;
    cur = cur.cause ?? cur.detail?.cause ?? cur.error ?? cur.failure ?? cur.errors?.[0];
  }
  reason = reason.replace(/\\s+/g, ' ').trim();
  if (reason.length > 160) reason = reason.slice(0, 157) + '...';
  wx.showModal?.({ title: ${JSON.stringify(labels.host.nativeStartupFailureTitle)}, content: reason + '\\n\\n' + ${JSON.stringify(labels.host.nativeReloadHint)}, confirmText: ${JSON.stringify(labels.reload)}, showCancel: false, success(r) { if (r.confirm) launch(); } });
});
}
const register = Reflect.get(globalThis, '__forgeaxRegisterWechatPayload');
if (typeof register !== 'function') throw new Error('ForgeAX WeChat package bootstrap is unavailable');
register(launch);`,
  );
  const nativeWgpuModule = JSON.stringify(resolve(native, 'wgpu-native.mjs'));
  let wgpuRequire: NodeRequire | undefined;
  let uiBinding: string | undefined;
  const fonts = wechatFonts(appOptions.wechat?.fontCoverage);
  const projectRoots = [facts.root, ...(facts.assetRoots ?? [])].map(
    (root) => `${resolve(facts.root, root).replaceAll('\\', '/')}/`,
  );
  const generatedPrefix = `${generated.replaceAll('\\', '/')}/`;
  fonts.observe(JSON.stringify([facts.name, labels, appOptions.startupUi]));
  const plugin: Plugin = {
    name: 'forgeax:wechat-package',
    enforce: 'pre',
    resolveId(id, importer) {
      if (
        id === '@forgeax/engine-render-wasm' ||
        id === '@forgeax/engine-render-wasm/webgpu' ||
        id === '@forgeax/engine-render-wasm/webgl2' ||
        id === '@forgeax/engine-render-wasm/composer'
      )
        return WECHAT_WGPU_MODULE;
      if (importer?.startsWith(native) && id.startsWith('@noble/hashes/'))
        return wgpuRequire?.resolve(id) ?? null;
      return null;
    },
    load(id) {
      // A lazy import from the portable UI facade must use this same instance.
      // Match only the selected owner's binding, including nested installations.
      if (id.replaceAll('\\', '/') === uiBinding)
        return `export { UiDocument, nativeWgpuReady as initialize } from ${nativeWgpuModule};`;
      if (id !== WECHAT_WGPU_MODULE) return null;
      // Naga uses the same verified module as the native RHI, even for lazy compilation.
      return `import * as bindings from ${nativeWgpuModule};
export { getCompilerFingerprint } from ${nativeWgpuModule};
export async function ensureReady() { await bindings.nativeWgpuReady(); return bindings; }`;
    },
    transform(code, id) {
      const path = (id.split('?')[0] ?? id).replaceAll('\\', '/');
      if (
        path === `${generatedPrefix}wechat-main.ts` ||
        (!path.includes('/node_modules/') &&
          !path.includes('/.forgeax/') &&
          !path.startsWith(generatedPrefix) &&
          projectRoots.some((root) => path.startsWith(root)))
      )
        fonts.observe(code);
      return shaderDist === undefined ? null : shaders.transform(code, id, shaderDist);
    },
    async buildStart(options) {
      // Vite selects both glue and native payload owners, including use-local bindings.
      const packageManifest = async (name: string, importer: string): Promise<string> => {
        const id = `${name}/package.json`;
        const selected = await this.resolve(id, importer);
        if (selected === null || selected.external)
          return this.error({
            code: 'UNRESOLVED_IMPORT',
            id,
            message: `Cannot resolve the native WeChat package ${id} from ${importer}`,
          });
        return selected.id;
      };
      const engineManifest = await packageManifest(
        '@forgeax/engine',
        resolve(facts.root, 'package.json'),
      );
      // Engine native owners may be nested dependencies of the selected umbrella.
      // Custom entries can consume the native bindings without running our bootstrap.
      const inputs =
        typeof options.input === 'string' ? [options.input] : Object.values(options.input);
      const standardEntry = inputs.length === 1 && inputs[0] === entry;
      shaderDist = standardEntry
        ? resolve(dirname(await packageManifest('@forgeax/engine-shader', engineManifest)), 'dist')
        : undefined;
      const wgpuRoot = dirname(
        await packageManifest('@forgeax/engine-render-wasm', engineManifest),
      );
      const uiRoot = dirname(await packageManifest('@forgeax/engine-ui-blitz', engineManifest));
      uiBinding = resolve(uiRoot, 'pkg/ui-native.mjs').replaceAll('\\', '/');
      this.emitFile({
        type: 'asset',
        fileName: 'wasm/ui.LICENSE',
        source: await readFile(resolve(uiRoot, 'LICENSE')),
      });
      const payloads = await Promise.all(
        nativeWasmPackages(physics).map(async (part) => ({
          ...part,
          root: dirname(await packageManifest(part.module, engineManifest)),
        })),
      );
      wgpuRequire = createRequire(resolve(wgpuRoot, 'package.json'));
      const { buildNativeWgpu } = await import(
        pathToFileURL(resolve(wgpuRoot, 'scripts/native-build.mjs')).href
      );
      await buildNativeWgpu({ out: native, wechat: true });
      if (glxSdk && standardEntry) {
        const platformRoot = dirname(
          await packageManifest('@forgeax/engine-platform-wechat', engineManifest),
        );
        const glxRoot = resolve(platformRoot, 'glx');
        const { buildWechatGlx } = await import(pathToFileURL(resolve(glxRoot, 'build.mjs')).href);
        const { wasm } = await buildWechatGlx(glxSdk, native);
        this.emitFile({ type: 'asset', fileName: 'wasm/glx.wasm', source: wasm });
        await writeFile(
          resolve(native, 'glx-entry.mjs'),
          `import factory from './glx.mjs';
import { createWechatGlx } from ${JSON.stringify(resolve(glxRoot, 'context.mjs'))};
export const create = (native,canvas) => createWechatGlx(native,canvas,factory);`,
        );
      }
      for (const [fileName, sourcePath] of [
        ['wasm/wgpu.wasm', resolve(native, 'wgpu.wasm')],
        ['wasm/wgpu.provenance.json', resolve(native, 'provenance.json')],
      ] as const)
        this.emitFile({ type: 'asset', fileName, source: await readFile(sourcePath) });
      for (const { root, wasm, evidence } of payloads) {
        for (const [path, fileName] of [wasm, ...evidence])
          this.emitFile({
            type: 'asset',
            fileName,
            source: await readFile(resolve(root, path)),
          });
      }
      if (!standardEntry)
        await emitNativeUiFonts((fileName, source) =>
          this.emitFile({ type: 'asset', fileName, source }),
        );
    },
    async generateBundle() {
      if (shaderDist !== undefined) {
        await emitNativeUiFonts(
          (fileName, source) => this.emitFile({ type: 'asset', fileName, source }),
          fonts.points(),
        );
        this.emitFile({ type: 'asset', fileName: WECHAT_SHADER_TABLE, source: shaders.encode() });
      }
      this.emitFile({
        type: 'asset',
        fileName: STARTUP_PRESENTATION_FILE,
        source: JSON.stringify({
          defaultFailure: nativeFailureDefault(appOptions),
          packageFailureTitle: labels.host.nativePackageFailureTitle,
          confirm: labels.host.confirm,
        }),
      });
    },
    async closeBundle() {
      await rm(staging, { recursive: true, force: true });
    },
  };
  return { plugin, entry };
}

export interface WriteWechatProjectOptions {
  /** Brotli compression quality (0-11). Defaults to 11 for release builds. */
  readonly brotliQuality?: number;
  /** Skip re-compressing already-compressed `.bin` payloads (analysis estimation only). */
  readonly skipBinCompression?: boolean;
}

export async function writeWechatProject(
  facts: ProjectFacts,
  options: BuildOptions,
  outDir: string,
  writeOptions: WriteWechatProjectOptions = {},
) {
  await mkdir(outDir, { recursive: true });
  const presentation = await consumeStartupPresentation(outDir);
  const entries = await readdir(outDir);
  const payload = resolve(outDir, 'payload');
  const player = await prepareDist(
    outDir,
    await collectDistManifest(facts, options.base ?? '/', outDir, 'wechat', 'compiled'),
    // Native Brotli shares repeated WGSL across Bundle entries. Inner zstd
    // obscures that repetition and increases the deployed package size.
    {
      distribution: 'payload',
      payloadRoot: payload,
      compressDocuments: false,
      compressEntries: false,
    },
  );
  for (const entry of entries) await rm(resolve(outDir, entry), { recursive: true });
  const compress = promisify(brotliCompress);
  const brotliQuality = writeOptions.brotliQuality ?? 11;
  const skipBinCompression = writeOptions.skipBinCompression === true;
  const resources = player.manifest.artifacts.flatMap(({ path }) => {
    if (path.endsWith('.js')) return [];
    if (skipBinCompression && path.endsWith('.bin')) return [];
    return [resolve(payload, path)];
  });
  // Four independent files bound native compression memory without serializing the package.
  for (let start = 0; start < resources.length; start += 4)
    await Promise.all(
      resources.slice(start, start + 4).map(async (path) => {
        const source = await readFile(path);
        const compressed = await compress(source, {
          params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality },
        });
        await writeFile(`${path}.br`, compressed);
        await rm(path);
      }),
    );
  await Promise.all([
    writeFile(
      resolve(outDir, 'game.js'),
      `const packageLoad = { events: 0, progressAvailable: false };
const inspection = { phase: 'subpackage-loading', error: undefined, renderer: () => ({ state: 'initializing', phase: inspection.phase, lastError: inspection.error, packageLoad: { ...packageLoad } }) };
globalThis.__forgeaxGameInspection = inspection;
console.info('[forgeax.wechat.startup]', 'subpackage-loading');
const payloadReady = new Promise(r => { globalThis.__forgeaxRegisterWechatPayload = r; });
let loadPending = true;
const packageReady = new Promise(resolve => {
  const succeed = () => { if (!loadPending) return; loadPending = false; inspection.phase = 'subpackage-loaded'; console.info('[forgeax.wechat.startup]', 'subpackage-loaded'); resolve(true); };
  const fail = error => {
    if (!loadPending) return;
    loadPending = false; resolve(false); delete globalThis.__forgeaxRegisterWechatPayload;
    const nativeMessage = error && error.errMsg, message = typeof nativeMessage === 'string' ? nativeMessage : String(error);
    inspection.phase = 'failed'; inspection.error = { operation: 'wx.loadSubpackage', name: 'payload', message, cause: error };
    console.error('ForgeAX package failed', error);
    if (${presentation.defaultFailure}) wx.showModal({ title: ${JSON.stringify(presentation.packageFailureTitle)}, content: message, confirmText: ${JSON.stringify(presentation.confirm)}, showCancel: false });
  };
  let task;
  try { task = wx.loadSubpackage({ name: 'payload', success: succeed, fail }); } catch (error) { fail(error); }
  try { packageLoad.progressAvailable = !!task && typeof task.onProgressUpdate === 'function'; if (packageLoad.progressAvailable && loadPending) task.onProgressUpdate(observeProgress); } catch (error) { packageLoad.observerError = String(error).slice(0, 512); }
});
packageReady.then(async loaded => { if (!loaded) return; const launch = await payloadReady; delete globalThis.__forgeaxRegisterWechatPayload; launch(); });
function observeProgress(event) {
  if (!loadPending) return;
  packageLoad.events++; packageLoad.lastProgressAt = Date.now();
  try { for (const k of ['progress', 'totalBytesWritten', 'totalBytesExpectedToWrite']) { const v = event && event[k]; if (Number.isSafeInteger(v) && v >= 0 && (k !== 'progress' || v <= 100)) packageLoad[k] = v; else packageLoad.invalidFields = (packageLoad.invalidFields || 0) + 1; } } catch (error) { packageLoad.observerError = String(error).slice(0, 512); }
}\n`,
    ),
    writeFile(
      resolve(outDir, 'game.json'),
      JSON.stringify(
        {
          deviceOrientation: 'landscape',
          showStatusBar: false,
          subpackages: [{ name: 'payload', root: 'payload/' }],
        },
        null,
        2,
      ),
    ),
    writeFile(
      resolve(outDir, 'project.config.json'),
      JSON.stringify(
        {
          appid: options.appid ?? 'touristappid',
          compileType: 'game',
          projectname: facts.name,
          setting: { es6: false, enhance: false, minified: false },
          libVersion: 'latest',
        },
        null,
        2,
      ),
    ),
  ]);
}

/**
 * Count deployed bytes, including the completed distribution manifest. A package over
 * a limit names its largest directories, two levels deep, so the owner of the excess
 * is visible without unpacking the build.
 */
export async function verifyWechatPackageBudget(outDir: string): Promise<void> {
  let total = 0;
  let main = 0;
  const groups = new Map<string, number>();
  async function count(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await count(path);
      else {
        const bytes = (await stat(path)).size;
        const segments = relative(outDir, path).split(sep);
        total += bytes;
        if (segments[0] !== 'payload') main += bytes;
        const group = segments.slice(0, Math.min(2, segments.length - 1)).join('/') || '.';
        groups.set(group, (groups.get(group) ?? 0) + bytes);
      }
    }
  }
  await count(outDir);
  if (main > 4 * 1024 * 1024 || total > 20 * 1024 * 1024) {
    const largest = [...groups]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 4)
      .map(([group, bytes]) => `${group} ${bytes}`)
      .join(', ');
    throw new Error(
      `WeChat package exceeds deployment limits: main ${main}/4194304 bytes, total ${total}/20971520 bytes; largest: ${largest}`,
    );
  }
}

export function wechatHostSource(
  facts: ProjectFacts,
  native: string,
  rhiDebug = false,
  appOptions: DevKitAppOptions = {},
  cpuProfile = false,
  frameTrace = false,
  versions?: HostVersions,
  glx = false,
): string {
  const loadingLabels = resolveLoadProgressLabels(appOptions.loadingLabels);
  const assembly = nativeHostSource(
    appOptions,
    { target: 'wechat', rhiDebug, cpuProfile },
    facts.root,
  );
  return `import { createWechatPlatform,${frameTrace ? ' createWechatFrameTrace,' : ''} createWechatWgpuHost, createWechatInputBackend, createWechatAudioBackend, createWechatPackageFetcher, createWechatRecordStore, createWechatFileStore } from '@forgeax/engine/platform-wechat';
import { inspectUi } from '@forgeax/engine/ui';
import { ensureKernelModuleReady as ensureReady } from '@forgeax/engine/render-kernel';
import * as nativeWgpu from ${JSON.stringify(resolve(native, 'wgpu-native.mjs'))};
${rhiDebug ? "import { createKernelDeviceRecorder, createRhiCapture } from '@forgeax/engine/app';" : ''}
${cpuProfile ? "import { createProfiler } from '@forgeax/engine/profiler';" : ''}
import { inspectPluginFiber } from '@forgeax/engine/plugin';
import { audioBackendPlugin, audioPlugin } from '@forgeax/engine/audio';
${assembly.imports}
let generation = 0, displayCanvas, wgpuHost, glxBridge, dispose, replacing = Promise.resolve();
export function start(reload) {
  const identity = ++generation;
  replacing = replacing.catch(() => {}).then(async () => { await dispose?.(); await boot(identity, reload); });
  return replacing;
}
async function boot(identity, reload) {
  const releases = [], lifetime = new AbortController(), appStartupErrors = [];
  let startup, app, graphics, ui, startupError, completed = 0, presented = 0, lastCompletion, phase;
  const profiler = ${cpuProfile ? 'createProfiler()' : 'undefined'};
  ${frameTrace ? 'let trace;' : ''}
  ${releaseNativePlayerSource}${gameProjectionSource}
  const advance = next => { if (phase === next) return; phase = next; console.info('[forgeax.wechat.startup]', JSON.stringify({ generation: identity, phase })); };
  const fail = (error, execution = app?.execution.report()) => {
    if (closed || startupError !== undefined) return;
    const appErrors = appStartupErrors.filter(o => o !== error);
    startupError = appErrors.length === 0 ? error : Object.assign(new Error('WeChat Host startup failed', { cause: error }), { detail: { appErrors } });
    advance('failed'); startup?.fail(startupError, execution);
  };
  const inspection = { ${rhiDebug ? 'get rhiCapture() { return app?.rhiCapture; },' : ''}
    graphicsBridge: () => ({ kind: glxBridge ? 'emscriptenglx' : 'webgl2', packaged: ${glx}, supported: !!wx.env?.isSupportEmscriptenGLX, direct: glxBridge ? Object.keys(glxBridge.direct).length : 0, batches: glxBridge?.batches() }),
    ui: request => inspectUi(!closed && globalThis.__forgeaxGameInspection === inspection ? ui?.document.body : undefined, request, ui),
    list: listGameProjection, read: readGameProjection, assets: () => graphics?.assets.inspect(), world: () => app?.world.inspect(),
    plugins: () => {
      const fibers = [];
      if (app === undefined) return { fibers, status: 'not-started' };
      for (const runtime of app.pluginContext.registry.values()) for (const fiber of runtime.fibers) { if (fibers.length >= 128) return { fibers, truncated: true }; fibers.push(inspectPluginFiber(fiber)); }
      return { fibers, truncated: false };
    },
    runtimePacks: () => app?.pluginContext.runtimePacks?.producer.inspect(),
    ${cpuProfile ? `profileStart: () => { const s = profiler.startCapture({ frameLimit: 180, eventLimit: 16384 }); return s.ok ? { ok: true, captureId: profiler.activeCaptureId() } : { ok: false, error: s.error }; }, profileState: () => ({ activeCaptureId: profiler.activeCaptureId(), latest: profiler.latestCapture() }),` : ''}
    ${
      frameTrace
        ? `frameReceiptTraceStart: () => phase === 'ready' ? trace.start() : { ok: false, error: 'scene-not-ready' },
    frameReceiptTraceStop: () => trace?.stop() ?? { ok: false, error: 'capture-not-active', state: { status: 'not-started' } },
    frameReceiptTraceState: () => trace?.state() ?? { status: 'not-started' },`
        : ''
    }
    renderer: () => ({ ...(app?.renderer.inspect() ?? { state: 'initializing' }), generation: identity, phase, completed, presented, execution: app?.execution.report(), lastCompletion: lastCompletion === undefined ? undefined : { ...lastCompletion }, startupError, lastError: app?.lastError }) };
  globalThis.__forgeaxGameInspection = inspection;
  releases.push(() => { if (startupError === undefined && globalThis.__forgeaxGameInspection === inspection) delete globalThis.__forgeaxGameInspection; }, () => gameProjectionDefinitions.clear());
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true; if (startupError === undefined) advance('disposing'); lifetime.abort();
    const failures = [];
    try { startup?.destroy(); } catch (e) { failures.push(e); }
    try { if (app?.execution.report().engine.health === 'running') app.pause().unwrap(); } catch (e) { failures.push(e); }
    await releaseNativePlayer(releases, 'WeChat Host cleanup failed', failures);
  };
  dispose = stop;
  try {
  const configurationDefinition = ${JSON.stringify(engineConfigurationForAppOptions(appOptions, 'wechat'))};
  const preferenceKey = ${JSON.stringify(`forgeax:quality:${facts.id}`)};
  const configurationStore = createEngineConfigurationStore({ read: () => wx.getStorageSync(preferenceKey), write: bytes => wx.setStorageSync(preferenceKey, bytes) });
  const plan = value(await prepareEngineStartup(configurationDefinition, {
    readDeviceFacts() { const d = wx.getDeviceInfo?.() ?? {}; return { platform: d.platform === 'ios' || d.platform === 'android' ? d.platform : 'unknown', runtime: 'wechat', ...(typeof d.model === 'string' && d.model ? { model: d.model } : {}) }; },
    store: configurationStore,
  }));
  const configured = projectEngineStartup(plan);
  const unsupportedDomain = plan.settings.audio !== undefined ? 'audio.host/publication' : plan.settings.execution?.taskWorkers !== undefined || Object.values(plan.settings.execution?.workers ?? {}).includes(true) ? 'execution.workers' : configured.renderBackend !== undefined && configured.renderBackend !== 'auto' && configured.renderBackend !== 'webgpu' ? 'rendering.renderBackend' : undefined;
  if (unsupportedDomain !== undefined) throw new EngineConfigurationError('configuration-domain-unavailable', { path: unsupportedDomain, reason: 'the native WeChat Host does not construct this service or backend' });
  let configurationControl;
  advance('platform');
  displayCanvas ??= wx.createCanvas();
  const platform = createWechatPlatform({ wx, requestAnimationFrame: cb => requestAnimationFrame(cb), cancelAnimationFrame: h => cancelAnimationFrame(h) }, displayCanvas).unwrap();
  releases.push(() => platform.dispose());
  ${frameTrace ? 'trace = createWechatFrameTrace(platform, identity);' : ''}
  const canvas = platform.canvas, native = { wx, WXWebAssembly };
  const fetcher = createWechatPackageFetcher(wx, { root: 'payload', baseUrl: 'https://forgeax.package/', encoding: 'br' });
  const display = platform.display().unwrap();
  canvas.width = Math.max(1, Math.round(display.width * (configured.canvasPixelRatio ?? display.pixelRatio)));
  canvas.height = Math.max(1, Math.round(display.height * (configured.canvasPixelRatio ?? display.pixelRatio)));
  advance('wgpu');
  ${
    glx
      ? `if (!wgpuHost && wx.env?.isSupportEmscriptenGLX) {
    const bridge = await import(${JSON.stringify(resolve(native, 'glx-entry.mjs'))});
    glxBridge = await bridge.create(native, canvas);
  }`
      : ''
  }
  const renderCanvas = glxBridge?.surface ?? canvas;
  await ensureReady({ initFn: async () => { await nativeWgpu.initializeNativeWgpu(wgpuHost ??= createWechatWgpuHost(native, 'payload/wasm/wgpu.wasm.br', [renderCanvas], glxBridge?.direct).unwrap()); return nativeWgpu; } });
  console.info('[forgeax.wechat.graphics]', JSON.stringify(inspection.graphicsBridge()));
  ${rhiDebug ? `const recording = createKernelDeviceRecorder(() => undefined, async () => { throw new Error('a WeChat kernel has no WebGPU device to record'); }); releases.push(async () => value(await recording.attachment.dispose())); const rhiCapture = createRhiCapture(recording.attachment);` : ''}
  advance('ui-and-fonts');
  const uiLifetime = new AbortController(); releases.push(() => uiLifetime.abort());
  ui = await createBlitzUi({
    native: nativeWgpu.UiDocument,
    html: ${JSON.stringify(nativeStartupDocument(facts.name, loadingLabels, versions, appOptions.startupUi))},
    width: canvas.width, height: canvas.height, pixelRatio: display.pixelRatio,
    font: new Uint8Array(await (await fetcher('https://forgeax.package/ui-fonts/files/noto-sans-sc-latin-wght-normal.woff2')).arrayBuffer()), fontFamily: 'Noto Sans SC Variable',
    resources: { baseUrl: 'https://forgeax.package/', read: async (url, signal) => new Uint8Array(await (await fetcher(url, { signal })).arrayBuffer()) },
    signal: uiLifetime.signal, onError: fail,
  });
  if (closed) { ui.dispose(); return; }
  if (startupError !== undefined) throw startupError;
  const readWechatEnvironment = () => {
    try {
      const dev = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : undefined;
      const appBase = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : undefined;
      return {
        os: dev?.system || dev?.platform || '',
        device: [dev?.brand, dev?.model].filter(Boolean).join(' '),
        runtime: [appBase?.version ? 'WeChat ' + appBase.version : 'WeChat', appBase?.SDKVersion ? 'SDK ' + appBase.SDKVersion : ''].filter(Boolean).join(' '),
        backend: 'WeChat WebGL2',
      };
    } catch { return { runtime: 'WeChat' }; }
  };
  const host = { document: ui.document, events: ui.document, surface: () => canvas, now: () => platform.now().unwrap(), visible: () => platform.visible(), reducedMotion: false, reload, environment: readWechatEnvironment };
  startup = ${hostStartupScript(true, 'host', loadingLabels, undefined, appOptions.startupUi, versions)};
  const input = createWechatInputBackend(wx, platform, { ui: ui.input, keyboard: wx, onError: error => console.warn('ForgeAX native input failed', error) }).unwrap();
  releases.push(() => input.detach());
  const audio = createWechatAudioBackend(wx, platform, { onError: error => console.warn('ForgeAX native audio failed', error) });
  releases.push(() => audio.destroy());
  startup.bindInput(enabled => input.setInputAllowed?.(enabled));
  advance('graphics');
  ${assembly.graphics}
  releases.push(() => graphics.renderer.dispose());
  ${assembly.world}
  let game;
  let gameLoading;
  ${assembly.catalog}
  advance('app');
  const records = createWechatRecordStore(wx, ${JSON.stringify(facts.id)}, 'runtime-packs-v1');
  const saves = createRecordGameSaves(createWechatRecordStore(wx, ${JSON.stringify(facts.id)}, 'game-saves-v1'));
  const files = createWechatFileStore(wx, ${JSON.stringify(facts.id)}, 'game-files-v1');
  const runtimePackCache = { async read(k, s) { return (await records.read(k, s)).unwrap(); }, async write(k, b, s) { if (b.byteLength <= 32 * 1024 * 1024) (await records.replace(k, b, s)).unwrap(); } };
  app = (await createApp({
    ${assembly.app} ${rhiDebug ? 'rhiCapture,' : ''}${cpuProfile ? '\n    profiler,' : ''}
    sceneAdmission: () => game !== undefined && startupError === undefined ? 'scene' : 'ui-only',
    onFrameSubmitted: detail => { configurationControl?.observe('submitted', { ...detail, presentation: detail.receipt?.presentation }); if (closed || generation !== identity) return; ${frameTrace ? 'trace.submitted(detail);' : ''} startup.submitted(detail); },
    onFrameCompleted: detail => {
      configurationControl?.observe('completed', detail); if (closed || generation !== identity) return;
      ${frameTrace ? 'trace.completed(detail);' : ''}
      completed += 1; lastCompletion = detail;
      if (game !== undefined && detail.presentation === 'ready' && ++presented === 60) console.info('[forgeax.wechat.completed]', JSON.stringify({ generation: identity, completed, presented, ...detail }));
      startup.enter(detail);
    },
  })).unwrap();
  configurationControl = ${nativeConfigurationControlSource('configurationDefinition', 'configurationStore')};
  Object.assign(app, { configuration: configurationControl });
  releases.push(async () => { configurationControl.dispose(); (await app.dispose()).unwrap(); });
  startup.bindSession(world.identity);
  releases.push(
    app.onError(error => { if (game === undefined) appStartupErrors.push(error); else { const ex = app.execution.report(); if (ex.fault !== undefined && ex.fault !== null) fail(error, ex); } }),
    platform.subscribe(event => {
      if (event.kind === 'visibility') startup.visibilityChanged();
      if (event.kind === 'display') { const n = event.display; canvas.width = Math.max(1, Math.round(n.width * n.pixelRatio)); canvas.height = Math.max(1, Math.round(n.height * n.pixelRatio)); ui.resize(canvas.width, canvas.height, n.pixelRatio); }
    }).unwrap(),
    async () => { await gameLoading?.catch(() => {}); await game?.dispose(); },
  );
  app.start().unwrap();
  advance('renderer-initialization');
  void (async () => { try {
    value(await graphics.initialization); if (closed || generation !== identity) return;
    advance('scene');
    const module = await import('./wechat-game.ts'); if (closed || generation !== identity) return;
    gameLoading = module.activate({ app, graphics, ui, canvas, gameProjection, saves, files, generation: identity, signal: lifetime.signal, active: () => !closed && generation === identity });
    game = await gameLoading;
    if (closed || generation !== identity) { await game.dispose(); return; }
    if (appStartupErrors.length > 0) throw appStartupErrors[0];
    startup.prepare(); advance('ready');
  } catch (error) { if (!closed && generation === identity) { console.error('ForgeAX game activation failed', error); fail(error); } } })();
  } catch (error) {
    if (closed) return;
    fail(error);
    try { await stop(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'WeChat Host startup failed', { cause: error }); }
    throw error;
  }
}
`;
}

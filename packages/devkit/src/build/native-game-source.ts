import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { ProjectFacts } from '../types.js';
import type { ProjectBuildClosure } from './closure.js';
import { selectDemandedRenderPlugins } from './render-plugin-selection.js';

/** The bootstrap face and all Unicode subsets share the installed font stylesheet. */
export async function emitNativeUiFonts(
  emit: (fileName: string, bytes: Uint8Array) => void,
  glyphs?: ReadonlySet<number>,
) {
  const root = dirname(
    createRequire(import.meta.url).resolve('@fontsource-variable/noto-sans-sc/package.json'),
  );
  if (glyphs !== undefined) {
    const css = await readFile(resolve(root, 'index.css'), 'utf8');
    const files = new Set<string>();
    const selected = css.replace(/(?:\/\*[^*]*\*\/\s*)?@font-face\s*\{[^}]*\}\s*/g, (face) => {
      const file = /url\(\.\/(files\/[\w-]+\.woff2)\)/.exec(face)?.[1];
      if (!file) throw new Error('Unknown Noto Sans SC source in font index');
      if (/noto-sans-sc-\d+-/.test(file)) {
        const ranges = [...face.matchAll(/U\+([\da-f]+)(?:-([\da-f]+))?/gi)];
        if (!ranges.length) throw new Error('Missing Noto Sans SC range');
        if (
          !ranges.some((range) => {
            if (!range[1]) throw new Error('Invalid Noto Sans SC range');
            const lo = Number.parseInt(range[1], 16);
            const hi = Number.parseInt(range[2] ?? range[1], 16);
            for (let point = lo; point <= hi; point++) if (glyphs.has(point)) return true;
            return false;
          })
        )
          return '';
      }
      files.add(file);
      return face;
    });
    if (!files.has('files/noto-sans-sc-latin-wght-normal.woff2'))
      throw new Error('Missing bootstrap face');
    emit('ui-fonts/index.css', new TextEncoder().encode(selected));
    files.add('LICENSE');
    for (const file of files) emit(`ui-fonts/${file}`, await readFile(resolve(root, file)));
    return;
  }
  const subsets = (await readdir(resolve(root, 'files')))
    .filter((file) => file.endsWith('.woff2'))
    .map((file) => `files/${file}`);
  for (const file of ['LICENSE', 'index.css', ...subsets])
    emit(`ui-fonts/${file}`, await readFile(resolve(root, file)));
}

export function nativeWasmPackages(
  physics: readonly ('2' | '3')[],
  target: 'wechat' | 'desktop' | 'player' = 'wechat',
) {
  const packageName = '@forgeax/engine-physics-rapier';
  const physicsWasm =
    target === 'wechat'
      ? physics.map((dimension) => {
          const name = `wasm/rapier${dimension}d`;
          return {
            module: `${packageName}${dimension}d`,
            wasm: ['pkg/rapier.wasm', `${name}.wasm`] as const,
            evidence: [
              ['pkg/provenance.json', `${name}.provenance.json`],
              ['pkg/LICENSE', `${name}.LICENSE`],
            ] as const,
          };
        })
      : [];
  return [
    ...(target === 'wechat'
      ? []
      : ([
          {
            module: '@forgeax/engine-ui-blitz',
            wasm: ['pkg/ui_blitz_bg.wasm', 'wasm/ui.wasm'],
            evidence: [
              ['pkg/provenance.json', 'wasm/ui.provenance.json'],
              ['LICENSE', 'wasm/ui.LICENSE'],
            ],
          },
        ] as const)),
    {
      module: '@forgeax/engine-codec',
      wasm: ['pkg/basis_transcoder.wasm', 'wasm/basis_transcoder.wasm'],
      evidence: [['dist/basis-native-factory.provenance.json', 'wasm/basis.provenance.json']],
    },
    ...physicsWasm,
  ] as const;
}

export type NativeGameOptionalFeatures = Partial<
  Pick<ProjectBuildClosure, 'terrain' | 'water' | 'audio' | 'vfx'>
>;

function nativeOptionalFeatureFragments(features?: NativeGameOptionalFeatures): {
  readonly imports: string;
  readonly plugins: string;
} {
  const imports: string[] = [];
  const plugins: string[] = [];
  if (features?.audio) {
    imports.push("import { audioDecoderPlugin } from '@forgeax/engine/audio/decoder';");
    plugins.push('audioDecoderPlugin()');
  }
  if (features?.vfx) {
    imports.push("import { vfxCorePlugin } from '@forgeax/engine/vfx';");
    plugins.push('vfxCorePlugin()');
  }
  if (features?.terrain) {
    imports.push("import { terrainCorePlugin } from '@forgeax/engine/terrain';");
    imports.push("import { terrainAssetPlugin } from '@forgeax/engine/terrain/assets';");
    imports.push("import { terrainRenderPlugin } from '@forgeax/engine/terrain/render';");
    plugins.push('terrainCorePlugin()', 'terrainAssetPlugin()', 'terrainRenderPlugin()');
  }
  if (features?.water) {
    imports.push("import { waterScenePlugin } from '@forgeax/engine/water/scene';");
    plugins.push('waterScenePlugin()');
  }
  return {
    imports: imports.length > 0 ? `${imports.join('\n')}\n` : '',
    plugins: plugins.length > 0 ? `${plugins.join(', ')}, ` : '',
  };
}

export function nativeGameSource(
  target: 'wechat' | 'desktop' | 'player',
  physics: readonly ('2' | '3')[],
  facts: ProjectFacts,
  features?: NativeGameOptionalFeatures,
): string {
  const startupTimeout = JSON.stringify(facts.startupTimeoutMs ?? null);
  const optional = nativeOptionalFeatureFragments(features);
  return `import { activateExecutionRoot, gameHostPlugin } from '@forgeax/engine/app';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { scenePlugin } from '@forgeax/engine/scene';
import { skinningPlugin } from '@forgeax/engine/geometry/skinning';
import { renderComponentsPlugin } from '@forgeax/engine/render';
import { animationClipsPlugin, animationPlugin } from '@forgeax/engine/animation';
${optional.imports}import { root as engineRoot } from 'virtual:forgeax/plugin-programs/engine';
import { createPrograms as frontendPrograms, root as frontendRoot } from 'virtual:forgeax/plugin-programs/frontend';
import { runtimeBinding } from 'virtual:forgeax/pack-runtime';
${target === 'wechat' ? "import { createWechatWasmHost } from '@forgeax/engine/platform-wechat';" : ''}
import { hasNativeBasisTranscoder, initBasisTranscoder } from '@forgeax/engine/codec';
${physics.map((dimension) => `import { initializeNativeRapier${dimension}D } from '@forgeax/engine/physics-rapier${dimension}d/native';`).join('\n')}
export async function activate({ app, graphics, ui, canvas, gameProjection, generation, signal, active, wasm, input, saves, files, audio, fullscreen, caseCapture }) {
  const wasmHost = ${target === 'wechat' ? "name => createWechatWasmHost({ wx, WXWebAssembly }, 'payload/wasm/' + name + '.wasm.br').unwrap()" : 'wasm'};
  if (!hasNativeBasisTranscoder()) await initBasisTranscoder(wasmHost('basis_transcoder'));
  ${physics.map((dimension) => (target === 'wechat' ? `const physics${dimension} = await initializeNativeRapier${dimension}D(wasmHost('rapier${dimension}d')); if (physics${dimension}.code) throw physics${dimension};` : `const physics${dimension} = await initializeNativeRapier${dimension}D(); if (physics${dimension}.code) throw physics${dimension};`)).join('\n')}
  const lifetime = new AbortController(), abort = () => lifetime.abort();
  signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  const fibers = [], channel = new MessageChannel(), assets = graphics.assets;
  let disposed = false;
  const cleanup = async () => {
    if (disposed) return; disposed = true; lifetime.abort(); signal.removeEventListener('abort', abort);
    const failures = [];
    for (const fiber of fibers.reverse()) { try { await fiber.dispose(); } catch (error) { failures.push(error); } }
    channel.port1.close(); channel.port2.close();
    if (failures.length) throw new AggregateError(failures, ${JSON.stringify(`${target} game cleanup failed`)});
  };
  try {
    for (const plugin of [renderComponentsPlugin(), scenePlugin(), skinningPlugin(), animationPlugin(), animationClipsPlugin(), ${optional.plugins}gameHostPlugin({ app, assets, canvas, drawingBufferSize: () => ({ width: canvas.width, height: canvas.height }), renderer: app.renderer, port: channel.port1, uiRoot: ui.document.querySelector('#game-ui'), gameProjection, startupTimeoutMs: ${startupTimeout}, ...(saves === undefined ? {} : { saves }), ...(files === undefined ? {} : { files }), ...(audio === undefined ? {} : { audio }), ...(fullscreen === undefined ? {} : { fullscreen }), ...(caseCapture === undefined ? {} : { caseCapture }), controlMode: ${target === 'wechat' ? "{ read: () => 'touch', subscribe: () => () => {} }" : 'input.controlMode'}, ...(typeof app.execution?.readGiDiagnostics === 'function' ? { readGiDiagnostics: () => app.execution.readGiDiagnostics() } : {}), ...(typeof app.execution?.inspectRenderer === 'function' ? { inspectRenderer: options => app.execution.inspectRenderer(options) } : {}), setPointerLockAllowed: allowed => input?.setPointerLockAllowed?.(allowed) })]) { const fiber = app.pluginContext.plugin(plugin); fibers.push(fiber); await fiber.await(); }
    if (engineRoot !== null) fibers.push((await activateExecutionRoot(app.pluginContext, { guid: engineRoot }, { signal: lifetime.signal, timeoutMs: ${startupTimeout} })).fiber);
    if (frontendRoot !== null && active()) {
      const frontend = app.pluginContext.isolate('assets').isolate('gameHost').isolate('pluginPrograms');
      const provider = frontend.plugin({ name: ${JSON.stringify(`${target}-frontend`)}, provide: ['assets', 'gameHost', 'pluginPrograms'], apply(ctx) {
        const runtime = app.pluginContext.runtimePacks, reader = new AssetRegistry({ catalog: runtime.catalog, fetcher: runtime.fetcher, scopeId: runtimeBinding.scopeId });
        ctx.provide('assets', reader); ctx.effect(() => () => reader.dispose());
        ctx.provide('gameHost', { ...app.pluginContext.gameHost, port: channel.port2 });
        ctx.provide('pluginPrograms', frontendPrograms(${JSON.stringify(`${target}-`)} + generation, 'frontend', generation));
      } });
      fibers.push(provider); await provider.await();
      fibers.push((await activateExecutionRoot(frontend, { guid: frontendRoot }, { signal: lifetime.signal, timeoutMs: ${startupTimeout} })).fiber);
    }
    return { dispose: cleanup };
  } catch (error) {
    try { await cleanup(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], ${JSON.stringify(`${target} game activation failed`)}, { cause: error }); }
    throw error;
  }
}
`;
}

/** The native hosts both release installed resources in reverse order, even when one fails. */
export const releaseNativePlayerSource = `
async function releaseNativePlayer(releases, message, failures = []) {
  for (const release of releases.reverse()) {
    try { await release(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, message);
}
`;

/** Shared startup wiring emitted inline so native players keep their own lifecycle and imports. */
function resolveNativeTargetParts(
  platform:
    | { target: 'desktop' | 'player' }
    | { target: 'wechat'; rhiDebug: boolean; cpuProfile: boolean },
) {
  const desktop = platform.target === 'desktop';
  const player = platform.target === 'player';
  const native = desktop || player;
  const packageUrl = desktop
    ? 'desktopPackageUrl'
    : player
      ? 'nativePackageUrl'
      : "'https://forgeax.package/'";
  const device =
    platform.target === 'wechat'
      ? platform.rhiDebug
        ? "renderBackend: 'webgl2', gpuDeviceObserver: recording.observer,"
        : "renderBackend: 'webgl2',"
      : 'kernel, outputFormat,';
  const inputPlugins = 'inputBackendPlugin(gameInput), inputPlugin()';
  const audioPlugins = desktop
    ? 'webAudioPlugin(audio, plan.settings.audio)'
    : 'audioBackendPlugin(audio)';
  const enginePlugins = desktop
    ? `${audioPlugins}, audioPlugin(), ${inputPlugins}`
    : player
      ? inputPlugins
      : `${inputPlugins}, ${audioPlugins}, audioPlugin()`;
  return {
    desktop,
    player,
    native,
    extension: native ? '.ts' : '',
    packageUrl,
    device,
    enginePlugins,
    wechatProfiler: platform.target === 'wechat' && platform.cpuProfile ? 'profiler,' : '',
    programIdentity:
      platform.target === 'wechat'
        ? "'wechat-' + identity, 'engine', identity"
        : `'${platform.target}-1', 'engine', 1`,
  };
}

export function nativeHostSource(
  options: DevKitAppOptions,
  platform:
    | { target: 'desktop' | 'player' }
    | { target: 'wechat'; rhiDebug: boolean; cpuProfile: boolean },
  projectRoot?: string,
) {
  const {
    desktop,
    player,
    native,
    extension,
    packageUrl,
    device,
    enginePlugins,
    wechatProfiler,
    programIdentity,
  } = resolveNativeTargetParts(platform);
  const renderSelection =
    projectRoot === undefined
      ? undefined
      : selectDemandedRenderPlugins(projectRoot, {
          target: platform.target,
          hasVfx: (options.vfxDependencies?.length ?? 0) > 0,
          hasWater: options.water,
        });
  const waterEnabled = options.water ?? renderSelection?.usesWater ?? false;
  const readShaderManifest = native
    ? `async url => {
      const response = await fetcher(url);
      if (!response.ok) throw new Error('Cannot read shader resource: ' + url);
      return value(await decodeDocumentText(new Uint8Array(await response.arrayBuffer())));
    }`
    : 'async url => (await fetcher(url)).text()';
  return {
    imports: `${renderSelection?.importBlock ?? ''}import { createApp${desktop ? '' : ', createRecordGameSaves'}, inputPlugin, canvasAspectPlugin, createEngineConfigurationControl, createEngineConfigurationStore, EngineConfigurationError, prepareEngineStartup, projectEngineStartup } from '@forgeax/engine/app';
import { World } from '@forgeax/engine/ecs';
import { PHYSICS_STARTUP_OPTIONS } from '@forgeax/engine/physics';
import { animationPlugin } from '@forgeax/engine/animation';
import { err, ok } from '@forgeax/engine/types';
import { inputBackendPlugin, makeCompositeBackend } from '@forgeax/engine/input';
import { createCatalogSource } from '@forgeax/engine/assets-runtime';
import { createBlitzUi${desktop ? ', gpuShaders' : ''} } from '@forgeax/engine/ui-blitz';
import { createKernelCompatRenderer } from '@forgeax/engine/runtime';
${waterEnabled ? "import { kernelWater } from '@forgeax/engine/water/render';\n" : ''}import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { createPrograms as enginePrograms } from 'virtual:forgeax/plugin-programs/engine';
import { runtimeBinding } from 'virtual:forgeax/pack-runtime';
import { authored, imports, programHost } from './${platform.target}-programs.ts';
import { createGameVfx } from './game-vfx${extension}';
import { createGameRenderFeatures } from './game-render-features${extension}';
const value = result => { if (!result.ok) throw result.error; return result.value; };`,
    graphics: `const gameFeatures = createGameRenderFeatures();
  const gameVfx = createGameVfx({ dependencies: ${JSON.stringify(options.vfxDependencies ?? [])}, providers: gameFeatures.vfxProviders, providersForWorld: gameFeatures.vfxProvidersForWorld });
  ${native ? 'const ' : ''}graphics = value(await createKernelCompatRenderer(${platform.target === 'wechat' ? 'renderCanvas' : 'canvas'}, {
    ${device}
    standardProfile: configured.standardProfile,
    assetBudgetBytes: configured.assetBudgetBytes,
    textureMipSkip: configured.textureMipSkip,
    dynamicGeometryMeshBudgetBytes: configured.dynamicGeometryMeshBudgetBytes,
    maxRenderShortSide: configured.sceneMaxRenderShortSide,
    outputColorSpace: configured.outputColorSpace,
    featureTextureReadbackBudgetBytes: configured.featureTextureReadbackBudgetBytes,
    features: [gameVfx.feature, ...gameFeatures.features],
    ${renderSelection === undefined ? '' : `renderPlugins: ${renderSelection.listExpr}, targetCapabilities: ${JSON.stringify(renderSelection.targetCapabilities)},`}
    ${waterEnabled ? 'water: kernelWater,' : ''}
    ${wechatProfiler}
    ui: ${
      player
        ? `useNativeUi && isTouchDevice && ui.paintBackend() === 'vello_gpu'
      ? { kind: 'native', paint(time, target, id, revision, reset) {
          if (reset) {
            ui.setCompositorEnabled(false);
            ui.setCompositorEnabled(true);
          }
          if (!ui.paintIntoKernel(time, target, id, revision)) return null;
          return ui.isCompositorActive() ? 'compositor' : 'texture';
        } }
      : { kind: 'rgba', paint: time => ui.paint(time) }`
        : platform.target === 'wechat'
          ? `{ kind: 'native', paint(time, target, id, revision) {
          return ui.paintIntoKernel(time, target, id, revision) ? 'texture' : null;
        } }`
          : "{ kind: 'sparse-strips', shaders: gpuShaders, paint: time => ui.paintGpu(time) }"
    },
    bundler: {
      ...forgeaxBundlerAdapter({ shaderManifestUrl: ${packageUrl} + 'shaders/manifest.json' }),
      readShaderManifest: ${readShaderManifest},
    },
  }));`,
    // On-screen controls merge into the one sample the World scans.
    world: `const gameInput = makeCompositeBackend(input);
  const world = new World({ time: configured.time });
  if (plan.settings.simulation?.physics !== undefined)
    world.insertResource(PHYSICS_STARTUP_OPTIONS, plan.settings.simulation.physics);`,
    catalog: `const catalog = createCatalogSource({ url: ${packageUrl} + 'pack-index.json', fetch: fetcher });`,
    app: `platform, renderer: graphics.renderer, world, assets: graphics.assets, assetCatalog: catalog,
    pluginPrograms: enginePrograms(${programIdentity}),
    runtimePacks: { scopeId: runtimeBinding.scopeId, authored, imports, programHost${desktop ? ', tasks' : ''}, cache: runtimePackCache },
    plugins: [...(configured.animation === undefined ? [] : [animationPlugin(configured.animation)]), ${enginePlugins}, canvasAspectPlugin(() => canvas), gameVfx.plugin, ...gameFeatures.plugins],`,
  };
}

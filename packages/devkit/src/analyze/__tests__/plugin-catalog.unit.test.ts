import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyCatalogAgainstBuild,
  discoverEnginePluginCatalog,
  KERNEL_PACKAGES,
  L0_KERNEL_PLUGIN_PACKAGES,
  resolveEnginePackageRoot,
} from '../plugin-catalog.js';

describe('plugin-catalog discovery and classification', () => {
  const getWorkspaceCatalog = (() => {
    let cached: ReturnType<typeof discoverEnginePluginCatalog> | undefined;
    return () => {
      if (!cached) {
        const engineRoot = resolveEnginePackageRoot();
        expect(engineRoot).toBeDefined();
        cached = discoverEnginePluginCatalog(engineRoot);
      }
      return cached;
    };
  })();

  it('discovers all 49 engine packages, sideEffects stats, addonDependencies, and 33+ render plugins', () => {
    const catalog = getWorkspaceCatalog();
    expect(catalog.totalPackages).toBe(49);
    expect(catalog.sideEffectsFalseCount).toBe(49);
    expect(catalog.addonDependencyEdges).toBe(0);
    expect(catalog.packagesWithDescriptors).toBeGreaterThanOrEqual(37);
    expect(catalog.plugins.length).toBeGreaterThanOrEqual(97);

    // DAG-safe Symbol.for('forgeax.plugin.descriptor') packages from PR #6567
    expect(catalog.plugins.some((p) => p.id === 'forgeax.codec.ktx2-basis')).toBe(true);
    expect(catalog.plugins.some((p) => p.id === 'forgeax.codec.zstd-wasm')).toBe(true);
    expect(catalog.plugins.some((p) => p.id === 'forgeax.pack.runtime')).toBe(true);
    expect(catalog.plugins.some((p) => p.id === 'forgeax.modeling-kernel.wasm')).toBe(true);

    const lumen = catalog.plugins.find((p) => p.id === 'forgeax.render.lumen-hwrt');
    expect(lumen).toBeDefined();
    expect(lumen?.capabilities).toEqual(['webgpu', 'ray-query']);
    expect(lumen?.fallbackGroup).toBe('gi');
    expect(lumen?.priority).toBe(100);
    expect(lumen?.domain).toBe('render');
    expect(lumen?.packageName).toBe('@forgeax/engine-render-kernel');

    const ssao = catalog.plugins.find((p) => p.id === 'forgeax.render.ssao');
    expect(ssao?.dependsOn).toContain('forgeax.render.hzb');

    const standardBundle = catalog.plugins.find((p) => p.id === 'forgeax.render.standard-3d');
    expect(standardBundle?.isBundle).toBe(true);
    expect((standardBundle?.children ?? []).length).toBeGreaterThanOrEqual(30);
  }, 60_000);

  it('classifies eager, lazy, pruned, unsupported plugins and builds a 5-target matrix', () => {
    const catalog = getWorkspaceCatalog();
    const bloom = catalog.plugins.find((p) => p.id === 'forgeax.render.bloom');
    const ssao = catalog.plugins.find((p) => p.id === 'forgeax.render.ssao');
    const projectRoot = '/workspace/sample';
    const entryId = `${projectRoot}/src/main.ts`;
    const bloomMod = bloom?.matchPaths[0];
    const ssaoMod = ssao?.matchPaths[0];
    if (!bloom || !ssao || !bloomMod || !ssaoMod) {
      throw new Error('Expected bloom and ssao plugins with matchPaths');
    }

    const architecture = classifyCatalogAgainstBuild({
      catalog,
      projectRoot,
      target: 'browser',
      modules: [
        {
          id: entryId,
          isEntry: true,
          importedIds: [bloomMod],
          dynamicallyImportedIds: [ssaoMod],
        },
        { id: bloomMod, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
        { id: ssaoMod, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
      ],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [
            { id: entryId, renderedLength: 1000 },
            { id: bloomMod, renderedLength: 4200 },
          ],
          emittedPluginIds: [bloom.id],
        },
        {
          fileName: 'assets/ssao.js',
          isEntry: false,
          modules: [{ id: ssaoMod, renderedLength: 8800 }],
          emittedPluginIds: [ssao.id],
        },
      ],
      packages: [
        {
          name: '@forgeax/engine-plugin',
          kind: 'engine',
          used: true,
          moduleCount: 5,
          rawBytes: 12000,
          gzipBytesEst: 4000,
          chunks: ['assets/index.js'],
        },
      ],
    });

    expect(architecture.kernelPackages).toEqual(KERNEL_PACKAGES);
    expect(KERNEL_PACKAGES).toEqual([
      '@forgeax/engine-plugin',
      '@forgeax/engine-types',
      '@forgeax/engine-math',
    ]);
    expect(L0_KERNEL_PLUGIN_PACKAGES).toHaveLength(9);
    expect(architecture.coverage.kernelBytes).toBe(12000);
    expect(architecture.coverage.pluginBytes).toBe(13000);

    const byId = new Map(architecture.plugins.map((entry) => [entry.id, entry]));
    expect(byId.get('forgeax.render.bloom')?.status).toBe('bundled-eager');
    expect(byId.get('forgeax.render.bloom')?.rawBytes).toBe(4200);
    expect(byId.get('forgeax.render.bloom')?.pullChain?.dynamic).toBe(false);

    expect(byId.get('forgeax.render.ssao')?.status).toBe('bundled-lazy');
    expect(byId.get('forgeax.render.ssao')?.rawBytes).toBe(8800);
    expect(byId.get('forgeax.render.ssao')?.pullChain?.dynamic).toBe(true);

    expect(byId.get('forgeax.render.lumen-hwrt')?.status).toBe('unsupported');
    expect(byId.get('forgeax.render.lumen-hwrt')?.unsupportedCapabilities).toEqual(['ray-query']);

    expect(byId.get('forgeax.render.stereo-xr')?.status).toBe('unsupported');
    expect(byId.get('forgeax.render.stereo-xr')?.unsupportedCapabilities).toEqual(['xr']);

    expect(byId.get('forgeax:xr')?.status).toBe('unsupported');
    expect(byId.get('forgeax:xr')?.unsupportedCapabilities).toEqual(['xr']);

    expect(byId.get('forgeax.render.dof')?.status).toBe('pruned');
    expect(byId.get('forgeax.render.dof')?.rawBytes).toBe(0);

    expect(architecture.coverage.bundledEagerCount).toBe(1);
    expect(architecture.coverage.bundledLazyCount).toBe(1);
    expect(architecture.coverage.unsupportedCount).toBeGreaterThanOrEqual(12);
    expect(architecture.coverage.prunedCount).toBe(
      catalog.plugins.length - 2 - architecture.coverage.unsupportedCount,
    );
    const unsupportedIds = architecture.plugins
      .filter((entry) => entry.status === 'unsupported')
      .map((entry) => entry.id);
    expect(unsupportedIds).toContain('forgeax.render.lumen-hwrt');
    expect(unsupportedIds).toContain('forgeax:xr');

    expect(architecture.targetMatrix.map((row) => row.target)).toEqual([
      'browser-webgpu',
      'browser-webgl2',
      'wechat',
      'native-desktop',
      'openxr',
    ]);
    const browserRow = architecture.targetMatrix.find((r) => r.target === 'browser-webgpu');
    expect(browserRow?.prunedPluginIds).toContain('forgeax.render.lumen-hwrt');
    expect(browserRow?.prunedPluginIds).toContain('forgeax.render.stereo-xr');
    const wechatRow = architecture.targetMatrix.find((r) => r.target === 'wechat');
    expect(wechatRow?.prunedPluginIds).toContain('forgeax.render.lumen-hwrt');
    expect(wechatRow?.prunedPluginIds).toContain('forgeax.render.volumetric-fog');
    const nativeRow = architecture.targetMatrix.find((r) => r.target === 'native-desktop');
    expect(nativeRow?.prunedPluginIds).not.toContain('forgeax.render.lumen-hwrt');
    expect(nativeRow?.prunedPluginIds).toContain('forgeax.render.stereo-xr');
    const openxrRow = architecture.targetMatrix.find((r) => r.target === 'openxr');
    expect(openxrRow?.prunedPluginIds).toEqual(
      expect.arrayContaining(['forgeax:gamepad', 'forgeax:ui-dom', 'forgeax:video-frame-bridge']),
    );
    expect(openxrRow?.prunedCount).toBeGreaterThanOrEqual(3);
  });

  it('prevents false positives when a shared dist chunk survives without the plugin id', () => {
    const catalog = getWorkspaceCatalog();
    const stdBundle = catalog.plugins.find((p) => p.id === 'forgeax.render.standard-3d');
    const sharedChunk = stdBundle?.matchPaths.find((path) => path.includes('/chunk-'));
    expect(sharedChunk).toBeDefined();
    if (!sharedChunk) return;

    const architecture = classifyCatalogAgainstBuild({
      catalog,
      projectRoot: '/workspace/sample',
      target: 'browser',
      modules: [{ id: sharedChunk, isEntry: true, importedIds: [], dynamicallyImportedIds: [] }],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [{ id: sharedChunk, renderedLength: 5000 }],
          emittedPluginIds: [],
        },
      ],
      packages: [],
    });

    const entry = architecture.plugins.find((p) => p.id === 'forgeax.render.standard-3d');
    expect(entry?.status).toBe('pruned');
    expect(entry?.rawBytes).toBe(0);
  });

  it('ignores stray plugin id strings in unrelated chunks when no plugin module survived', () => {
    const catalog = getWorkspaceCatalog();

    const architecture = classifyCatalogAgainstBuild({
      catalog,
      projectRoot: '/workspace/sample',
      target: 'browser',
      modules: [
        {
          id: '/workspace/sample/src/main.ts',
          isEntry: true,
          importedIds: [],
          dynamicallyImportedIds: [],
        },
      ],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [{ id: '/workspace/sample/src/main.ts', renderedLength: 1000 }],
          emittedPluginIds: ['forgeax.render.scene-velocity'],
        },
      ],
      packages: [],
    });

    const entry = architecture.plugins.find((p) => p.id === 'forgeax.render.scene-velocity');
    expect(entry?.status).toBe('pruned');
    expect(entry?.rawBytes).toBe(0);
    expect(entry?.chunks).toEqual([]);
  });

  it('discovers Symbol.for("forgeax.plugin.descriptor") declarations across workspace packages', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-plugin-catalog-'));
    try {
      const engDir = join(temp, 'engine');
      const simDir = join(temp, 'engine-custom-sim', 'src');
      await mkdir(engDir, { recursive: true });
      await mkdir(simDir, { recursive: true });
      await writeFile(
        join(engDir, 'package.json'),
        JSON.stringify({ name: '@forgeax/engine', sideEffects: false }),
      );
      await writeFile(
        join(engDir, 'api-tiers.json'),
        JSON.stringify({ addonDependencies: { app: ['audio', 'physics'] } }),
      );
      await writeFile(
        join(temp, 'engine-custom-sim', 'package.json'),
        JSON.stringify({ name: '@forgeax/engine-audio', sideEffects: false }),
      );
      await writeFile(
        join(simDir, 'index.ts'),
        `export const audioPlugin = {
          [Symbol.for('forgeax.plugin.descriptor')]: {
            id: 'forgeax.audio.mixer',
            displayName: 'Spatial Audio Mixer',
            realm: 'host',
            capabilities: ['webaudio'],
            dependsOn: [],
            summary: 'Mixer host plugin',
          },
        };\n`,
      );

      const catalog = discoverEnginePluginCatalog(engDir);
      expect(catalog.totalPackages).toBe(2);
      expect(catalog.sideEffectsFalseCount).toBe(2);
      expect(catalog.addonDependencyEdges).toBe(2);
      expect(catalog.packagesWithDescriptors).toBe(1);
      expect(catalog.plugins).toHaveLength(1);
      expect(catalog.plugins[0]?.id).toBe('forgeax.audio.mixer');
      expect(catalog.plugins[0]?.domain).toBe('simulation');
      expect(catalog.plugins[0]?.capabilities).toEqual(['webaudio']);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('resolves local const and 1-hop relative imported const descriptor objects and fields', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-plugin-const-'));
    try {
      const engDir = join(temp, 'engine');
      const appSrc = join(temp, 'app', 'src');
      await mkdir(engDir, { recursive: true });
      await mkdir(appSrc, { recursive: true });
      await writeFile(
        join(engDir, 'package.json'),
        JSON.stringify({ name: '@forgeax/engine', sideEffects: false }),
      );
      await writeFile(
        join(temp, 'app', 'package.json'),
        JSON.stringify({ name: '@forgeax/engine-app', sideEffects: false }),
      );
      await writeFile(
        join(appSrc, 'ids.ts'),
        `export const LEVEL_SERVICE_PLUGIN_ID = 'forgeax.app.level-service';\nexport const LEVEL_CAPS = ['workers'] as const;\n`,
      );
      await writeFile(
        join(appSrc, 'level-service.ts'),
        `import { LEVEL_CAPS, LEVEL_SERVICE_PLUGIN_ID } from './ids.js';
const LEVEL_SERVICE_DISPLAY = 'Level Service';
const LEVEL_SERVICE_DESCRIPTOR = Object.freeze({
  id: LEVEL_SERVICE_PLUGIN_ID,
  displayName: LEVEL_SERVICE_DISPLAY,
  realm: 'world' as const,
  capabilities: LEVEL_CAPS,
  dependsOn: [],
  summary: 'Manages active level transitions',
});
export const levelServicePlugin = /*#__PURE__*/ definePlugin(LEVEL_SERVICE_DESCRIPTOR, {
  name: LEVEL_SERVICE_PLUGIN_ID,
  apply() {},
});\n`,
      );

      const catalog = discoverEnginePluginCatalog(engDir);
      expect(catalog.plugins).toHaveLength(1);
      expect(catalog.plugins[0]).toMatchObject({
        id: 'forgeax.app.level-service',
        displayName: 'Level Service',
        packageName: '@forgeax/engine-app',
        domain: 'kernel',
        realm: 'world',
        tier: 'domain',
        capabilities: ['workers'],
        summary: 'Manages active level transitions',
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('parses tier: "kernel" from literals and 1-hop consts and defaults omitted tier to "domain"', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-plugin-tier-'));
    try {
      const engDir = join(temp, 'engine');
      const ecsSrc = join(temp, 'ecs', 'src');
      await mkdir(engDir, { recursive: true });
      await mkdir(ecsSrc, { recursive: true });
      await writeFile(
        join(engDir, 'package.json'),
        JSON.stringify({ name: '@forgeax/engine', sideEffects: false }),
      );
      await writeFile(
        join(temp, 'ecs', 'package.json'),
        JSON.stringify({ name: '@forgeax/engine-ecs', sideEffects: false }),
      );
      await writeFile(join(ecsSrc, 'tiers.ts'), `export const KERNEL_TIER = 'kernel' as const;\n`);
      await writeFile(
        join(ecsSrc, 'index.ts'),
        `import { KERNEL_TIER } from './tiers.js';
export const ecsKernelPlugin = definePlugin(
  {
    id: 'forgeax.ecs.world',
    displayName: 'ECS World',
    realm: 'world',
    tier: KERNEL_TIER,
  },
  { name: 'forgeax.ecs.world', apply() {} },
);
export const ecsLiteralKernelPlugin = definePlugin(
  {
    id: 'forgeax.ecs.scheduler',
    displayName: 'ECS Scheduler',
    realm: 'world',
    tier: 'kernel',
  },
  { name: 'forgeax.ecs.scheduler', apply() {} },
);
export const ecsDomainPlugin = definePlugin(
  {
    id: 'forgeax.ecs.debug',
    displayName: 'ECS Debug Helper',
    realm: 'world',
  },
  { name: 'forgeax.ecs.debug', apply() {} },
);\n`,
      );

      const catalog = discoverEnginePluginCatalog(engDir);
      const byId = new Map(catalog.plugins.map((p) => [p.id, p]));
      expect(byId.get('forgeax.ecs.world')?.tier).toBe('kernel');
      expect(byId.get('forgeax.ecs.scheduler')?.tier).toBe('kernel');
      expect(byId.get('forgeax.ecs.debug')?.tier).toBe('domain');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

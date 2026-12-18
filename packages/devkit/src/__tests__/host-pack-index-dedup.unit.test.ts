import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { EngineConfigurationError, withEngineSettings } from '@forgeax/engine-app';
import { createBrowserConfigurationHost } from '@forgeax/engine-app/browser';
import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import { forgeaxShader } from '@forgeax/engine-vite-plugin-shader';
import { transformWithOxc, build as viteBuild } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { createViteConfig } from '../host.js';
import { readProjectFacts } from '../project.js';
import { generatedPlayerQueries } from './generated-player-queries.js';

describe('generated Host pack-index.json deduplication (#7)', () => {
  it('fetches pack-index.json once and shares pre-enumerated entries across Worker createApp and frontendHost', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-pack-dedup-'));
    try {
      await mkdir(resolve(root, 'assets'));
      await writeFile(resolve(root, 'package.json'), '{"name":"pack-dedup","type":"module"}');
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          id: 'pack-dedup',
          name: 'Pack Dedup',
          schemaVersion: '3.0.0',
          roots: {},
        }),
      );
      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      const config = await createViteConfig(facts.value, 'build', '/');
      const generated = await readFile(resolve(config.root ?? '', 'main.ts'), 'utf8');
      const setupStart = generated.indexOf('const assetCatalog = createCatalogSource(');
      const prepEnd = generated.indexOf('function prepareAssetRegistry(assets)');
      const callStart = generated.indexOf('const result = await createApp(');
      const callEnd = generated.indexOf('if (!result.ok)', callStart);

      const shader = forgeaxShader() as unknown as {
        resolveId(id: string): string | null;
        load(id: string): string | null;
      };
      const entry = resolve(root, 'adapter-entry.ts');
      await writeFile(entry, "export { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';");
      const output = await viteBuild({
        configFile: false,
        root,
        base: '/',
        logLevel: 'silent',
        plugins: [
          {
            name: 'pack-dedup-adapter',
            resolveId: (id) => shader.resolveId(id),
            load: (id) => shader.load(id),
          },
        ],
        build: { write: false, minify: false, lib: { entry, name: 'Adapter', formats: ['iife'] } },
      });
      const bundle = Array.isArray(output) ? output[0] : output;
      if (bundle === undefined || !('output' in bundle)) throw new Error('expected Vite output');
      const chunk = bundle.output.find((item) => item.type === 'chunk');
      if (chunk?.type !== 'chunk') throw new Error('adapter chunk missing');

      const documentUrl = 'https://game.test/';
      const moduleUrl = 'https://game.test/assets/main.js';
      const typedSource =
        `${chunk.code}\nconst forgeaxBundlerAdapter = Adapter.forgeaxBundlerAdapter;
        (async () => {
          ${generatedPlayerQueries(generated)}
          ${generated.slice(setupStart, prepEnd)}
          ${generated.slice(callStart, callEnd)}
          const secondEnum = await assetCatalog.enumerate();
          return { ...result, secondEnum };
        })()`
          .replaceAll('import.meta.env.DEV', 'false')
          .replaceAll('import.meta.hot', 'undefined')
          .replaceAll('import.meta.url', JSON.stringify(moduleUrl));
      const source = (await transformWithOxc(typedSource, 'host-pack-dedup.ts', { lang: 'ts' }))
        .code;

      const fetchSpy = vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              {
                guid: '11111111-1111-4111-8111-111111111111',
                kind: 'mesh',
                packageUrl: 'assets/model.pack.json',
                sourcePath: 'assets/model.glb',
              },
            ]),
          ),
      );

      const captured = await runInNewContext(source, {
        URL,
        URLSearchParams,
        EngineConfigurationError,
        withEngineSettings,
        createBrowserConfigurationHost,
        location: new URL(documentUrl),
        bootstrapRoot: 'project-bootstrap',
        hostRoot: '62f18971-a9ff-584c-aa55-f695fefadba6',
        document: { baseURI: documentUrl, body: {}, querySelector: () => null },
        canvas: {},
        animation: {},
        workerExecution: true,
        executionWorkers: { engine: true, render: true, kernels: false },
        runtimeScopeBinding: { scopeId: 'pack-dedup', catalogUrl: '/__pack/catalog.json' },
        programDeliveryChannel: 'pack-dedup',
        gameChannel: undefined,
        pointerLockAllowed: undefined,
        createCatalogSource: (opts: Parameters<typeof createCatalogSource>[0]) =>
          createCatalogSource({ ...opts, fetch: fetchSpy }),
        createApp: (_canvas: unknown, options: unknown, bundler: unknown) => ({ options, bundler }),
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(captured.options.execution.assetCatalog.entries).toHaveLength(1);
      expect(captured.secondEnum.ok && captured.secondEnum.value).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

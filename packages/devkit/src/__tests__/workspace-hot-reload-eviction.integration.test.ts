import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { cloudMaterialDecoder, cloudMaterialKind } from '@forgeax/engine-render/authoring';
import { ShaderRegistry } from '@forgeax/engine-shader';
import type { CatalogDelta, createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { createViteConfig } from '../host.js';
import { materializeViteDevPort } from '../loopback.js';
import { readProjectFacts } from '../project.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

function cumulusPackSource(coverage: number, density: number): string {
  return `
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3200-7000-8000-00000000c10d'),
  name: 'Cumulus',
  build: () =>
    ok({
      'cloud/cumulus': {
        kind: 'cloud-material',
        execution: 'cooked',
        source: {
          version: 2,
          source: 'cumulus.wgsl',
          parameters: {
            coverage: { kind: 'scalar', unit: 'unitless', default: ${coverage}, range: [0, 1] },
            density: { kind: 'scalar', unit: 'm^-1', default: ${density}, range: [0, 0.08] },
          },
        },
      },
    }),
});
`;
}

const CUMULUS_WGSL = `fn evaluateVolume(context: VolumeContext, parameters: VolumeParameters, d: vec4f) -> VolumeSample {
  return VolumeSample(vec3f(parameters.density * parameters.coverage), vec3f(0.95), vec3f(0.0), 1.0);
}
`;

async function inspectCloudMaterial(assets: AssetRegistry, guid: string) {
  const entries = (await assets.enumerateCatalog()).unwrap();
  const entry = entries.find((row) => String(row.guid) === guid);
  if (!entry) throw new Error(`missing catalog entry for ${guid}`);
  const handle = (await assets.load(guid, cloudMaterialKind)).unwrap();
  try {
    const material = assets.read(handle).unwrap();
    const source = assets.source(handle).unwrap();
    return {
      cookIdentity: material.cookIdentity,
      publicationGeneration: source?.publication?.generation,
      coverage: material.parameters.coverage?.default,
      density: material.parameters.density?.default,
    };
  } finally {
    assets.release(handle);
  }
}

describe('Item 2 (R2-P1-03): pure-asset disk hot-reload evicts/reloads resident project and Play assets', () => {
  it('wires attachDevCatalogHotReload in generated host entries and refreshes resident cloud-material on gen 2 publication', async () => {
    const root = await makeTempDir('forgeax-r25-m2-hot-reload-');
    const backend = await createBackendHost();
    let server: ViteDevServer | undefined;
    let projectAssets: AssetRegistry | undefined;
    let playAssets: AssetRegistry | undefined;
    try {
      await mkdir(resolve(root, 'assets/clouds'), { recursive: true });
      await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '../../../engine'),
        resolve(root, 'node_modules/@forgeax/engine'),
        'dir',
      );
      await writeFile(resolve(root, 'package.json'), '{"name":"cloud-hot-reload","type":"module"}');
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'cloud-hot-reload',
          name: 'Cloud hot reload',
          assetRoots: ['assets'],
          roots: {},
        }),
      );
      const cumulusPath = resolve(root, 'assets/clouds/cumulus.pack.ts');
      await writeFile(resolve(root, 'assets/clouds/cumulus.wgsl'), CUMULUS_WGSL);
      await writeFile(cumulusPath, cumulusPackSource(0.62, 0.011));

      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      const config = await createViteConfig(facts.value, 'serve', '/', {
        server: { port: await materializeViteDevPort(), strictPort: true },
        host: {
          backend,
          workspace: {
            execution: 'preview',
            sessionId: 'session-hot',
            targetId: 'target-hot',
            admissionToken: 'token-hot',
          },
        },
      });
      server = await createServer(config);
      await server.listen();

      // Verify generated host entry wires dev catalog hot-reload for both editor and game pages.
      const mainTs = await readFile(resolve(server.config.root, 'main.ts'), 'utf8');
      expect(mainTs).toContain('attachDevCatalogHotReload');

      const pack = server.config.plugins.find(
        (plugin) => plugin.name === 'forgeax:pack',
      ) as unknown as {
        ready(): Promise<void>;
        runtimeBinding(): ReturnType<typeof createStandaloneRuntimeAssetBinding> | undefined;
        rebuildCatalogInPlace(paths: readonly string[]): Promise<boolean>;
        catalogSnapshot(): readonly { guid: string; sourceKey?: string }[];
      };
      await pack.ready();
      const binding = pack.runtimeBinding();
      if (!binding) throw new Error('expected active Pack runtime binding');
      const cumulusRow = pack.catalogSnapshot().find((row) => row.sourceKey === 'cloud/cumulus');
      if (!cumulusRow) throw new Error('expected cloud/cumulus catalog row');
      const baseUrl = server.resolvedUrls?.local?.[0];
      if (!baseUrl) throw new Error('expected Vite server URL');

      const { attachDevCatalogHotReload } = await import('../host/frontend.js');
      const deltaListeners = new Set<(delta: CatalogDelta) => void>();
      const makeRegistry = () => {
        const reg = new AssetRegistry({
          shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
        });
        reg.installDecoder(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
        reg.setCatalogSource(
          createCatalogSource({
            url: new URL(binding.catalogUrl, baseUrl).href,
            expectedScope: binding,
            subscribe: (listener) => {
              deltaListeners.add(listener);
              return () => deltaListeners.delete(listener);
            },
          }),
        );
        return reg;
      };

      projectAssets = makeRegistry();
      playAssets = makeRegistry();
      const detachProject = attachDevCatalogHotReload(projectAssets);
      const detachPlay = attachDevCatalogHotReload(playAssets);

      try {
        // 1. Initial gen 1 inspection on projectTarget (inspects & releases, leaving cache grant)
        //    and active live handle retained on play.target (simulating Play cloud rendering).
        const gen1Project = await inspectCloudMaterial(projectAssets, cumulusRow.guid);
        const livePlayHandle = (await playAssets.load(cumulusRow.guid, cloudMaterialKind)).unwrap();
        const gen1Play = await inspectCloudMaterial(playAssets, cumulusRow.guid);
        expect(gen1Project.coverage).toBe(0.62);
        expect(gen1Project.density).toBe(0.011);
        expect(gen1Play.coverage).toBe(0.62);
        expect(gen1Play.density).toBe(0.011);

        // 2. Edit cumulus.pack.ts on disk and rebuild catalog in place -> publishes gen 2.
        const sentDeltas: CatalogDelta[] = [];
        const origSend = server.ws.send.bind(server.ws);
        server.ws.send = ((payload: { type?: string; event?: string; data?: unknown }) => {
          if (payload?.type === 'custom' && payload.event === 'forgeax:catalog-delta') {
            sentDeltas.push(payload.data as CatalogDelta);
            for (const listener of deltaListeners) listener(payload.data as CatalogDelta);
          }
          return origSend(payload as never);
        }) as typeof server.ws.send;

        await writeFile(cumulusPath, cumulusPackSource(0.88, 0.032));
        expect(await pack.rebuildCatalogInPlace([cumulusPath])).toBe(true);
        expect(sentDeltas.length).toBeGreaterThan(0);

        // 3. Both projectTarget inspectAsset AND play.target live handle + inspectAsset reflect gen 2.
        const gen2Project = await inspectCloudMaterial(projectAssets, cumulusRow.guid);
        const gen2Play = await inspectCloudMaterial(playAssets, cumulusRow.guid);
        const livePayload = playAssets.read(livePlayHandle).unwrap();

        expect(gen2Project.coverage).toBe(0.88);
        expect(gen2Project.density).toBe(0.032);
        expect(gen2Project.cookIdentity).not.toBe(gen1Project.cookIdentity);
        expect(gen2Project.publicationGeneration).toBe(2);

        expect(gen2Play.coverage).toBe(0.88);
        expect(gen2Play.density).toBe(0.032);
        expect(gen2Play.cookIdentity).not.toBe(gen1Play.cookIdentity);
        expect(gen2Play.publicationGeneration).toBe(2);
        expect(livePayload.parameters.coverage?.default).toBe(0.88);
        expect(livePayload.parameters.density?.default).toBe(0.032);
      } finally {
        detachProject();
        detachPlay();
      }
    } finally {
      projectAssets?.dispose();
      playAssets?.dispose();
      await server?.close();
      await backend.dispose();
    }
  }, 60_000);

  it('reconciles resident assets via DEV_CATALOG_PUBLISHED_TOPIC over hostTransport even before Vite WS delta arrives', async () => {
    const root = await makeTempDir('forgeax-r25-m2-hot-reload-transport-');
    const backend = await createBackendHost();
    let server: ViteDevServer | undefined;
    let projectAssets: AssetRegistry | undefined;
    let playAssets: AssetRegistry | undefined;
    try {
      await mkdir(resolve(root, 'assets/clouds'), { recursive: true });
      await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '../../../engine'),
        resolve(root, 'node_modules/@forgeax/engine'),
        'dir',
      );
      await writeFile(
        resolve(root, 'package.json'),
        '{"name":"cloud-hot-reload-ws","type":"module"}',
      );
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'cloud-hot-reload-ws',
          name: 'Cloud hot reload transport',
          assetRoots: ['assets'],
          roots: {},
        }),
      );
      const cumulusPath = resolve(root, 'assets/clouds/cumulus.pack.ts');
      await writeFile(resolve(root, 'assets/clouds/cumulus.wgsl'), CUMULUS_WGSL);
      await writeFile(cumulusPath, cumulusPackSource(0.62, 0.011));

      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      const config = await createViteConfig(facts.value, 'serve', '/', {
        server: { port: await materializeViteDevPort(), strictPort: true },
        host: {
          backend,
          workspace: {
            execution: 'preview',
            sessionId: 'session-hot-ws',
            targetId: 'target-hot-ws',
            admissionToken: 'token-hot-ws',
          },
        },
      });
      server = await createServer(config);
      await server.listen();

      const pack = server.config.plugins.find(
        (plugin) => plugin.name === 'forgeax:pack',
      ) as unknown as {
        ready(): Promise<void>;
        runtimeBinding(): ReturnType<typeof createStandaloneRuntimeAssetBinding> | undefined;
        rebuildCatalogInPlace(paths: readonly string[]): Promise<boolean>;
        catalogSnapshot(): readonly { guid: string; sourceKey?: string }[];
      };
      await pack.ready();
      const binding = pack.runtimeBinding();
      if (!binding) throw new Error('expected active Pack runtime binding');
      const cumulusRow = pack.catalogSnapshot().find((row) => row.sourceKey === 'cloud/cumulus');
      if (!cumulusRow) throw new Error('expected cloud/cumulus catalog row');
      const baseUrl = server.resolvedUrls?.local?.[0];
      if (!baseUrl) throw new Error('expected Vite server URL');

      const { attachDevCatalogHotReload, DEV_CATALOG_PUBLISHED_TOPIC } = await import(
        '../host/frontend.js'
      );
      const transportListeners = new Map<string, Set<(payload: unknown) => void>>();
      const mockTransport = {
        subscribe(topic: string, listener: (payload: unknown) => void) {
          let set = transportListeners.get(topic);
          if (!set) {
            set = new Set();
            transportListeners.set(topic, set);
          }
          set.add(listener);
          return () => set.delete(listener);
        },
      } as unknown as import('../host/transport.js').HostTransportClient;

      // Simulate host.ts cached catalog enumerate wrapper WITHOUT Vite WS delta delivery.
      const makeRegistry = () => {
        const catalogSource = createCatalogSource({
          url: new URL(binding.catalogUrl, baseUrl).href,
          expectedScope: binding,
          subscribe: () => () => {},
        });
        const rawEnumerate = catalogSource.enumerate.bind(catalogSource);
        let cached: ReturnType<typeof catalogSource.enumerate> | undefined;
        catalogSource.enumerate = () => {
          cached ??= rawEnumerate();
          return cached;
        };
        const reg = new AssetRegistry({
          shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
        });
        reg.installDecoder(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
        reg.setCatalogSource(catalogSource);
        const detach = attachDevCatalogHotReload(reg, {
          transport: mockTransport,
          invalidateCatalogCache: () => {
            cached = undefined;
          },
        });
        return { reg, detach };
      };

      const project = makeRegistry();
      const play = makeRegistry();
      projectAssets = project.reg;
      playAssets = play.reg;

      try {
        await inspectCloudMaterial(projectAssets, cumulusRow.guid);
        const livePlayHandle = (await playAssets.load(cumulusRow.guid, cloudMaterialKind)).unwrap();
        expect(playAssets.read(livePlayHandle).unwrap().parameters.coverage?.default).toBe(0.62);

        await writeFile(cumulusPath, cumulusPackSource(0.88, 0.032));
        expect(await pack.rebuildCatalogInPlace([cumulusPath])).toBe(true);

        // Publish DEV_CATALOG_PUBLISHED_TOPIC (no Vite WS delta delivered!).
        for (const listener of transportListeners.get(DEV_CATALOG_PUBLISHED_TOPIC) ?? []) {
          listener({ catalogEpoch: 1 });
        }

        const gen2Project = await inspectCloudMaterial(projectAssets, cumulusRow.guid);
        const gen2Play = await inspectCloudMaterial(playAssets, cumulusRow.guid);
        expect(gen2Project.coverage).toBe(0.88);
        expect(gen2Project.density).toBe(0.032);
        expect(gen2Project.publicationGeneration).toBe(2);
        expect(gen2Play.coverage).toBe(0.88);
        expect(gen2Play.density).toBe(0.032);
        expect(gen2Play.publicationGeneration).toBe(2);
        expect(playAssets.read(livePlayHandle).unwrap().parameters.coverage?.default).toBe(0.88);
        expect(playAssets.read(livePlayHandle).unwrap().parameters.density?.default).toBe(0.032);
      } finally {
        project.detach();
        play.detach();
      }
    } finally {
      projectAssets?.dispose();
      playAssets?.dispose();
      await server?.close();
      await backend.dispose();
    }
  }, 60_000);

  it('retains resident runtime-pack entries until explicit reload instead of auto-evicting on catalog delta', async () => {
    const { attachDevCatalogHotReload } = await import('../host/frontend.js');
    const unloaded: string[] = [];
    const reloaded: number[] = [];
    let deltaListener: ((delta: unknown) => void) | undefined;
    const guid = '019fc0e7-2000-7000-8000-000000000001';
    const fakeAssets = {
      inspect: () => ({ assets: [{ guid, kind: 'mesh' }] }),
      catalogEntry: () => ({
        guid,
        kind: 'mesh',
        packageUrl: 'https://runtime-pack.invalid/pkg/box.runtime-pack.json',
        publication: { generation: 2, digest: 'sha256:new' },
      }),
      unload: (g: string) => {
        unloaded.push(g);
        return { ok: true, value: true };
      },
      load: async () => ({ ok: true, value: 1 }),
      source: () => ({ ok: true, value: { publication: { generation: 1, digest: 'sha256:old' } } }),
      reload: async (h: number) => {
        reloaded.push(h);
        return { ok: true, value: undefined };
      },
      release: () => {},
      subscribeCatalog: (fn: (delta: unknown) => void) => {
        deltaListener = fn;
        return () => {
          deltaListener = undefined;
        };
      },
      enumerateCatalog: async () => ({ ok: true, value: [] }),
      reconcileCatalog: async () => ({ ok: true, value: undefined }),
    } as unknown as AssetRegistry;

    const detach = attachDevCatalogHotReload(fakeAssets);
    try {
      deltaListener?.({
        authority: 'authoritative',
        added: [],
        changed: [
          {
            guid,
            kind: 'mesh',
            packageUrl: 'https://runtime-pack.invalid/pkg/box.runtime-pack.json',
          },
        ],
        removed: [],
      });
      await fakeAssets.enumerateCatalog();
      expect(unloaded).toEqual([]);
      expect(reloaded).toEqual([]);
    } finally {
      detach();
    }
  });
});

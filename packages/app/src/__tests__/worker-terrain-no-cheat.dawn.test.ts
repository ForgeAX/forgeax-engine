// Zero-cheat Dawn GPU end-to-end regression test for Worker-mode Terrain rendering.
// Deliberately does NOT call `installTerrainAssetHooks()` or `workerAssets.installDecoder(terrainContribution)`
// manually at module scope or on the receiver side: verifies the real Render Worker path
// (`resolveWorkerRendererDecoderOptions` + `createKernelCompatRenderer` + `mountRenderWorkerAssetPlugins`
// + `createKernelPublishedRendererAdapter`) admits and renders a Sim-published `TerrainAsset`.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  createKernelCompatRenderer,
  createRenderPublisher,
  defaultAssetDecoderContributions,
  installAssetDecoderContributions,
  renderPublicationTransfers,
} from '@forgeax/engine-runtime';
import { propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import { Terrain, terrainCorePlugin } from '@forgeax/engine-terrain';
import { terrainAssetPlugin, terrainContribution } from '@forgeax/engine-terrain/assets';
import {
  installTerrainRenderHostBridge,
  terrainRenderPlugin,
} from '@forgeax/engine-terrain/render';
import { type AssetDecoderContributionRef, standardSurfaceParameters } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { Camera, perspective } from '../../../render/src/index';
import type { PreparedExecutionBootstrap } from '../execution/bootstrap-entry';
import {
  mountRenderWorkerAssetPlugins,
  resolveWorkerRendererDecoderOptions,
} from '../execution/render-worker-asset-plugins';
import { createKernelPublishedRendererAdapter } from '../execution/worker-published-kernel-bridge';

vi.mock('@forgeax/engine-render', () => import('../../../render/src/index'));
vi.mock('@forgeax/engine-render/internal', () => import('../../../render/src/internal'));
vi.mock('@forgeax/engine-render/kernel', () => import('../../../render/src/kernel/index'));

const DOMAIN_HOOKS_KEY = Symbol.for('forgeax.engine.domainHooks.v1');

function clearTerrainDomainHooks(): void {
  const store = (
    globalThis as unknown as Record<
      PropertyKey,
      { assetDomains?: Map<string, unknown>; terrainHostBridge?: unknown }
    >
  )[DOMAIN_HOOKS_KEY];
  store?.assetDomains?.delete('terrain');
  if (store) store.terrainHostBridge = undefined;
}

async function createSourceTerrainWorld(): Promise<{
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly dispose: () => Promise<void>;
}> {
  const world = new World();
  const assets = new AssetRegistry();
  installAssetDecoderContributions(assets, defaultAssetDecoderContributions);
  world.bindAssets(assets).unwrap();
  const ctx = await createWorldContext(world, [
    {
      name: 'test-source-assets',
      provide: 'assets',
      apply(c) {
        (c as unknown as { provide(k: string, v: unknown): void }).provide('assets', assets);
      },
    },
    scenePlugin(),
    terrainCorePlugin(),
    terrainAssetPlugin(),
    terrainRenderPlugin(),
  ]);
  world
    .spawn(
      {
        component: Transform,
        data: { pos: [0, 3, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }),
          tonemap: 0,
          antialias: 0,
          clearColor: [0, 0, 1, 1],
        },
      },
    )
    .unwrap();
  const white = assets
    .create({
      kind: 'texture',
      format: 'rgba8unorm',
      colorSpace: 'linear',
      shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
      mips: { kind: 'none' },
      data: new Uint8Array([255, 255, 255, 255]),
    })
    .unwrap();
  const layer = assets
    .create({
      kind: 'material',
      parameters: standardSurfaceParameters([
        { name: 'baseColorTexture', type: 'texture' },
        { name: 'emissiveTexture', type: 'texture' },
      ]),
      colorSpace: 'linear',
      values: {
        baseColor: [1, 0, 0, 1],
        emissive: [1, 0, 0],
        emissiveIntensity: 1,
        baseColorTexture: white,
        emissiveTexture: white,
      },
      passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
    })
    .unwrap();
  const terrain = assets
    .create({
      kind: 'terrain',
      columns: 2,
      rows: 2,
      subsectionVertices: 2,
      spacing: 2,
      heights: new Float32Array(4),
      weights: new Float32Array([1, 1, 1, 1]),
      layers: [{ material: layer, blend: 'weight' as const }],
      materialEncoding: { kind: 'weights' },
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [-1, 0, -1] } },
      { component: Terrain, data: { asset: terrain, forcedLod: 0 } },
    )
    .unwrap();
  return {
    world,
    assets,
    dispose: async () => {
      await ctx.fiber.dispose();
      assets.dispose();
    },
  };
}

async function renderThroughRealRenderWorkerPath(
  prepared: Pick<
    PreparedExecutionBootstrap,
    'installTerrainRender' | 'plugins' | 'assetDecoders' | 'assetDecoderMode'
  >,
): Promise<Uint8Array> {
  const source = await createSourceTerrainWorld();
  // Simulate an isolated Render Worker thread where Sim's hooks have NOT run!
  clearTerrainDomainHooks();

  const identity = { source: 'worker-terrain-no-cheat', epoch: 1 } as const;
  prepared.installTerrainRender?.();
  const decoderOptions = resolveWorkerRendererDecoderOptions(prepared);
  const hostRes = await createKernelCompatRenderer(null, {
    renderPlugins: [standard3dBrowserPlugin()],
    width: 64,
    height: 64,
    outputFormat: 'rgba8unorm',
    ...decoderOptions,
  });
  if (!hostRes.ok) throw new Error(`createKernelCompatRenderer failed: ${hostRes.error.message}`);
  const baseHost = hostRes.value;
  const disposeAssetPlugins = await mountRenderWorkerAssetPlugins(
    baseHost.assets,
    prepared.plugins,
  );
  const adapter = createKernelPublishedRendererAdapter({
    baseRenderer: baseHost.renderer,
    assets: baseHost.assets,
    identity,
  });
  const publisher = createRenderPublisher(source.world, source.assets, identity);

  try {
    source.world.update(1 / 60).unwrap();
    propagateTransforms(source.world);
    const candidateRes = publisher.prepare(0.5, false);
    if (!candidateRes.ok)
      throw new Error(`publisher.prepare failed: ${candidateRes.error.message}`);
    const candidate = candidateRes.value;
    const message = candidate.message;
    candidate.accept();
    const armed = adapter.renderer.requestObservation?.(['final-display']);
    if (!armed?.ok) throw new Error('Worker renderer observation unavailable');
    const drawnRes = adapter.renderer.draw({ publication: message });
    if (!drawnRes.ok) throw new Error(`adapter.renderer.draw failed: ${drawnRes.error.message}`);
    const completed = await drawnRes.value.completed;
    if (!completed.ok)
      throw new Error(`worker frame completion failed: ${completed.error.message}`);
    const obsRes = await adapter.renderer.observe(drawnRes.value, { include: ['final-display'] });
    if (!obsRes.ok) throw new Error(`observe failed: ${obsRes.error.message}`);
    const displayObs = obsRes.value.observations?.find((o) => o.domain === 'final-display');
    if (displayObs === undefined || !(displayObs.bytes instanceof Uint8Array)) {
      throw new Error('display observation missing bytes');
    }
    publisher.recycle(message.revision, renderPublicationTransfers(message)).unwrap();
    return displayObs.bytes;
  } finally {
    publisher.dispose();
    await disposeAssetPlugins();
    adapter.renderer.dispose();
    await source.dispose();
  }
}

function countRedTerrainPixels(bytes: Uint8Array): number {
  let redCount = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i] ?? 0;
    const b = bytes[i + 2] ?? 0;
    if (r > 150 && b < 80) redCount += 1;
  }
  return redCount;
}

describe('Worker-mode Terrain rendering without manual test decoder/hook hacks (Dawn GPU)', () => {
  it('renders Terrain when DevKit-style bootstrap supplies terrainAssetPlugin() in plugins', {
    timeout: 60_000,
  }, async () => {
    const bytes = await renderThroughRealRenderWorkerPath({
      installTerrainRender: installTerrainRenderHostBridge,
      plugins: [terrainCorePlugin(), terrainAssetPlugin(), terrainRenderPlugin()],
    });
    expect(countRedTerrainPixels(bytes)).toBeGreaterThan(200);
  });

  it('renders Terrain when bootstrap supplies terrainAssetPlugin() + terrainRenderPlugin() without explicit installTerrainRender', {
    timeout: 60_000,
  }, async () => {
    const bytes = await renderThroughRealRenderWorkerPath({
      plugins: [terrainCorePlugin(), terrainAssetPlugin(), terrainRenderPlugin()],
    });
    expect(countRedTerrainPixels(bytes)).toBeGreaterThan(200);
  });

  it('renders Terrain when bootstrap supplies terrainContribution via default extend-mode assetDecoders', {
    timeout: 60_000,
  }, async () => {
    const bytes = await renderThroughRealRenderWorkerPath({
      installTerrainRender: installTerrainRenderHostBridge,
      assetDecoders: [terrainContribution as unknown as AssetDecoderContributionRef],
    });
    expect(countRedTerrainPixels(bytes)).toBeGreaterThan(200);
  });
});

import { animationClipsPlugin, animationPlugin } from '@forgeax/engine-animation';
import { AssetRegistry, assetDecoderPlugin } from '@forgeax/engine-assets-runtime';
import { audioPlugin } from '@forgeax/engine-audio';
import { audioDecoderPlugin } from '@forgeax/engine-audio/decoder';
import { physicsComponentsPlugin } from '@forgeax/engine-physics';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { glyphGeometryPlugin } from '@forgeax/engine-render/glyph';
import {
  defaultAssetDecoderContributions,
  installAssetDecoderContributions,
} from '@forgeax/engine-runtime';
import { terrainCorePlugin } from '@forgeax/engine-terrain';
import {
  createTerrainContribution,
  terrainAssetPlugin,
  terrainContribution,
} from '@forgeax/engine-terrain/assets';
import { terrainRenderPlugin } from '@forgeax/engine-terrain/render';
import {
  type AssetDecoderContributionRef,
  type AssetKind,
  ok,
  standardSurfaceParameters,
} from '@forgeax/engine-types';
import {
  getAssetDomainHandler,
  getKernelTerrainHostBridge,
} from '@forgeax/engine-types/internal/domain-hooks';
import { waterAssetDecoderContributions } from '@forgeax/engine-water';
import { waterScenePlugin } from '@forgeax/engine-water/scene';
import { describe, expect, it } from 'vitest';
import {
  isRenderWorkerAssetPlugin,
  isRenderWorkerRenderWorldPlugin,
  mountRenderWorkerAssetPlugins,
  resolveWorkerRendererDecoderOptions,
  selectSimWorkerSharedRenderPlugins,
} from '../execution/render-worker-asset-plugins';

const DOMAIN_HOOKS_KEY = Symbol.for('forgeax.engine.domainHooks.v1');

function clearTerrainDomainHook(): void {
  const store = (
    globalThis as unknown as Record<PropertyKey, { assetDomains?: Map<string, unknown> }>
  )[DOMAIN_HOOKS_KEY];
  store?.assetDomains?.delete('terrain');
}

function createSampleTerrainInput(assets: AssetRegistry) {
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
  return {
    kind: 'terrain' as const,
    columns: 2,
    rows: 2,
    subsectionVertices: 2,
    spacing: 2,
    heights: new Float32Array(4),
    weights: new Float32Array([1, 1, 1, 1]),
    layers: [{ material: layer, blend: 'weight' as const }],
    materialEncoding: { kind: 'weights' as const },
  };
}

describe('Render Worker asset plugin & decoder symmetry', () => {
  it('reproduces terrain refusal before mounting and admits terrain via mountRenderWorkerAssetPlugins', async () => {
    clearTerrainDomainHook();
    const workerAssets = new AssetRegistry();
    installAssetDecoderContributions(workerAssets, defaultAssetDecoderContributions);
    try {
      // Simulate Render Worker before mounting shared asset plugins: Terrain creation is refused.
      expect(getAssetDomainHandler('terrain')).toBeUndefined();
      const before = workerAssets.create(createSampleTerrainInput(workerAssets));
      expect(before.ok).toBe(false);

      let worldPluginMounted = false;
      const worldOnlyPlugin: Plugin = {
        name: 'test-world-plugin',
        inject: ['world', 'assets'],
        apply() {
          worldPluginMounted = true;
        },
      };

      const dispose = await mountRenderWorkerAssetPlugins(workerAssets, [
        terrainCorePlugin(),
        terrainAssetPlugin(),
        terrainRenderPlugin(),
        worldOnlyPlugin,
      ]);
      try {
        expect(worldPluginMounted).toBe(false);
        expect(getAssetDomainHandler('terrain')).toBeDefined();
        const after = workerAssets.create(createSampleTerrainInput(workerAssets));
        expect(after.ok).toBe(true);
      } finally {
        await dispose();
      }
    } finally {
      workerAssets.dispose();
    }
  });

  it('installs terrain domain hooks automatically via AssetDecoder.onInstall and keeps default contribution idempotent', async () => {
    clearTerrainDomainHook();
    const assets = new AssetRegistry();
    installAssetDecoderContributions(assets, defaultAssetDecoderContributions);
    try {
      expect(getAssetDomainHandler('terrain')).toBeUndefined();
      // Default createTerrainContribution() returns the exact same terrainContribution instance.
      expect(createTerrainContribution()).toBe(terrainContribution);

      // Clear again because createTerrainContribution() installed hooks, then verify decoder.onInstall restores it.
      clearTerrainDomainHook();
      expect(getAssetDomainHandler('terrain')).toBeUndefined();

      const lease = assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      try {
        expect(getAssetDomainHandler('terrain')).toBeDefined();
        // Mounting terrainAssetPlugin() on top of an already-installed terrainContribution must not throw duplicate decoder error.
        const dispose = await mountRenderWorkerAssetPlugins(assets, [terrainAssetPlugin()]);
        try {
          const created = assets.create(createSampleTerrainInput(assets));
          expect(created.ok).toBe(true);
        } finally {
          await dispose();
        }
      } finally {
        lease.dispose();
      }
    } finally {
      assets.dispose();
    }
  });

  it('installs water payload preparers via onInstall when water decoders are installed directly', () => {
    const assets = new AssetRegistry();
    const leases = waterAssetDecoderContributions.map((contribution) =>
      assets.installDecoder(
        contribution.kind as AssetKind<unknown>,
        contribution.decoder as Parameters<AssetRegistry['installDecoder']>[1],
      ),
    );
    try {
      for (const contribution of waterAssetDecoderContributions) {
        expect(typeof contribution.decoder.onInstall).toBe('function');
      }
    } finally {
      for (const lease of leases.reverse()) lease.dispose();
      assets.dispose();
    }
  });

  it('preserves explicit and extend decoder modes in resolveWorkerRendererDecoderOptions with zero overhead when omitted', () => {
    expect(resolveWorkerRendererDecoderOptions({})).toEqual({});
    expect(resolveWorkerRendererDecoderOptions({ assetDecoders: [] })).toEqual({});
    const decoders = [terrainContribution as unknown as AssetDecoderContributionRef];
    expect(resolveWorkerRendererDecoderOptions({ assetDecoders: decoders })).toEqual({
      assetDecoderMode: 'extend',
      assetDecoderContributions: decoders,
    });
    expect(
      resolveWorkerRendererDecoderOptions({
        assetDecoderMode: 'explicit',
        assetDecoders: decoders,
      }),
    ).toEqual({
      assetDecoderMode: 'explicit',
      assetDecoderContributions: decoders,
    });
    expect(resolveWorkerRendererDecoderOptions({ assetDecoderMode: 'explicit' })).toEqual({
      assetDecoderMode: 'explicit',
      assetDecoderContributions: [],
    });
  });

  it('classifies all shared asset-only engine plugins accurately and rejects world/host plugins', async () => {
    const customDecoderPlugin = assetDecoderPlugin({
      kind: { kind: 'custom-test-kind' } as AssetKind<unknown, 'custom-test-kind'>,
      consumer: 'Test',
      decoder: {
        async decode() {
          return ok({});
        },
      },
    });
    const hostOnlyPlugin = definePlugin(
      { id: 'test:host-only', displayName: 'Host Only', realm: 'host' },
      { name: 'test-host-only', inject: ['assets'], apply() {} },
    );

    const eligible: readonly Plugin[] = [
      terrainAssetPlugin(),
      audioDecoderPlugin(),
      animationClipsPlugin(),
      customDecoderPlugin,
    ];
    for (const plugin of eligible) {
      expect(isRenderWorkerAssetPlugin(plugin), String(plugin.name)).toBe(true);
    }

    const ineligible: readonly Plugin[] = [
      terrainCorePlugin(),
      terrainRenderPlugin(),
      audioPlugin(),
      animationPlugin(),
      physicsComponentsPlugin(),
      waterScenePlugin(),
      hostOnlyPlugin,
    ];
    for (const plugin of ineligible) {
      expect(isRenderWorkerAssetPlugin(plugin), String(plugin.name)).toBe(false);
    }

    // Explicit realm:'render' world-only host-bridge plugins (like terrainRenderPlugin) are
    // mounted separately via isRenderWorkerRenderWorldPlugin, while world/shared plugins are excluded.
    expect(isRenderWorkerRenderWorldPlugin(terrainRenderPlugin())).toBe(true);
    expect(isRenderWorkerRenderWorldPlugin(terrainCorePlugin())).toBe(false);
    expect(isRenderWorkerRenderWorldPlugin(physicsComponentsPlugin())).toBe(false);
    expect(isRenderWorkerRenderWorldPlugin(waterScenePlugin())).toBe(false);

    // Clear terrain host bridge and confirm terrainRenderPlugin() restores it automatically even without installTerrainRender.
    const store = (globalThis as unknown as Record<PropertyKey, { terrainHostBridge?: unknown }>)[
      DOMAIN_HOOKS_KEY
    ];
    if (store) store.terrainHostBridge = undefined;
    expect(getKernelTerrainHostBridge()).toBeUndefined();

    const assets = new AssetRegistry();
    const dispose = await mountRenderWorkerAssetPlugins(assets, [
      ...eligible,
      terrainRenderPlugin(),
    ]);
    expect(getKernelTerrainHostBridge()).toBeDefined();
    await dispose();
    assets.dispose();

    // Shared CPU-usable render plugins (glyphGeometryPlugin) are forwarded to Sim Worker in split mode,
    // while GPU-only render plugins (realm: 'render') are not.
    const gpuOnlyRenderPlugin = definePlugin(
      { id: 'test:gpu-only-render', displayName: 'GPU Only Render', realm: 'render' },
      { name: 'test-gpu-only-render', inject: ['renderPluginSlots'], apply() {} },
    );
    expect(
      selectSimWorkerSharedRenderPlugins([glyphGeometryPlugin, gpuOnlyRenderPlugin]).map(
        (plugin) => plugin.name,
      ),
    ).toEqual([glyphGeometryPlugin.name]);
  });
});

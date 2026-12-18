import type { World } from '@forgeax/engine-ecs';
import { type KernelSceneSource, ok, type TextureId } from '@forgeax/engine-render-kernel';
import type { AssetHandle, TextureAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { EcsAssetBridge as EcsAssetSync } from '../bridge/asset-bridge';
import { Materials } from '../index';

const texture = (): TextureAsset => ({
  kind: 'texture',
  shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
  format: 'rgba8unorm',
  colorSpace: 'linear',
  mips: { kind: 'none' },
  data: new Uint8Array(16),
});

// A streamed scene replaces one texture while many materials stay resident.
it('rebuilds only the materials that sample a replaced texture', () => {
  const [rock, bark] = [7, 8];
  const [rockMaterial, barkMaterial] = [20, 21];
  const held = new Map<number, { asset: unknown; revision: number }>([
    [rock, { asset: texture(), revision: 1 }],
    [bark, { asset: texture(), revision: 1 }],
    [
      rockMaterial,
      {
        asset: Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: rock }),
        revision: 1,
      },
    ],
    [
      barkMaterial,
      {
        asset: Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: bark }),
        revision: 1,
      },
    ],
  ]);
  const source = {
    ensureTexture: vi.fn(() => ok(1 as TextureId)),
    ensureMaterial: vi.fn(() => ok(undefined)),
    removeTexture: vi.fn(),
    removeMaterial: vi.fn(),
  } as unknown as KernelSceneSource;
  const assets = {
    revision: (handle: AssetHandle) => {
      const entry = held.get(Number(handle));
      return entry === undefined
        ? ({ ok: false } as const)
        : ({ ok: true, value: entry.revision } as const);
    },
    snapshot: (handle: AssetHandle) =>
      ({
        ok: true,
        value: {
          read<T>() {
            return { ok: true, value: held.get(Number(handle))?.asset as T } as const;
          },
          dispose() {},
        },
      }) as const,
  };
  const world = { assets, getResource: () => undefined } as unknown as World;
  const sync = new EcsAssetSync(source);
  sync.ensureMaterial(world, rockMaterial as AssetHandle);
  sync.ensureMaterial(world, barkMaterial as AssetHandle);
  sync.syncTrackedRevisions(world);
  sync.consumeReplacedMaterialKeys();

  (held.get(rock) as { revision: number }).revision = 2;
  sync.syncTrackedRevisions(world);
  expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([rockMaterial]);

  // Nothing replaced: nothing rebuilt.
  sync.syncTrackedRevisions(world);
  expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([]);
});

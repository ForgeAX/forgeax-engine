import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  type KernelSceneSource,
  type KernelTextureRegionUpdateInput,
  kernelErr,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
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

it('updates 2d-array texture layers in place across merged AssetRegistry.writeRange spans without material rebuild', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const width = 256;
  const height = 256;
  const layers = 25;
  const layerBytes = width * height * 4;
  const texHandle = assets
    .createOwned({
      kind: 'texture',
      shape: { viewDimension: '2d-array', extent: { width, height, layers } },
      format: 'rgba8unorm',
      colorSpace: 'srgb',
      mips: { kind: 'none' },
      data: new Uint8Array(layerBytes * layers),
    })
    .unwrap();
  const matHandle = assets
    .createOwned(Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: texHandle }))
    .unwrap();

  const regionWrites: { key: unknown; region: KernelTextureRegionUpdateInput }[] = [];
  let failRegionUpdate = false;
  const ensureTexture = vi.fn(() => ok(1 as TextureId));
  const removeTexture = vi.fn(() => true);
  const ensureMaterial = vi.fn(() => ok(undefined));
  const source = {
    ensureTexture,
    updateTextureRegion: vi.fn((key: unknown, region: KernelTextureRegionUpdateInput) => {
      if (failRegionUpdate) {
        return kernelErr('kernel-invalid-state', 'test', 'ok', 'injected region failure');
      }
      regionWrites.push({ key, region: { ...region, data: region.data.slice() } });
      return ok(true);
    }),
    ensureMaterial,
    removeTexture,
    removeMaterial: vi.fn(),
  } as unknown as KernelSceneSource;

  const sync = new EcsAssetSync(source);
  try {
    sync.ensureMaterial(world, matHandle);
    sync.syncTrackedRevisions(world);
    sync.consumeReplacedMaterialKeys();
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    expect(removeTexture).toHaveBeenCalledTimes(0);

    // 1. Single 256x256 layer write (z=12) stays in place.
    assets
      .writeRange(texHandle, {
        origin: { x: 0, y: 0, z: 12 },
        size: { width, height, depthOrArrayLayers: 1 },
        data: new Uint8Array(layerBytes).fill(0xab),
      })
      .unwrap();
    sync.syncTrackedRevisions(world);
    expect(removeTexture).toHaveBeenCalledTimes(0);
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    expect(regionWrites).toHaveLength(1);
    expect(regionWrites[0]?.region.origin).toEqual([0, 0, 12]);
    expect(regionWrites[0]?.region.size).toEqual([256, 256, 1]);
    expect(regionWrites[0]?.region.data[0]).toBe(0xab);
    expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([]);

    // 2. Adjacent layers 4 and 5 written before sync: AssetRecords.changed() merges them into
    //    one cross-layer byte range; buildTextureRegionUpdatesFromRanges splits & coalesces cleanly.
    assets
      .writeRange(texHandle, {
        origin: { x: 0, y: 0, z: 4 },
        size: { width, height, depthOrArrayLayers: 1 },
        data: new Uint8Array(layerBytes).fill(0x44),
      })
      .unwrap();
    assets
      .writeRange(texHandle, {
        origin: { x: 0, y: 0, z: 5 },
        size: { width, height, depthOrArrayLayers: 1 },
        data: new Uint8Array(layerBytes).fill(0x55),
      })
      .unwrap();
    sync.syncTrackedRevisions(world);
    expect(removeTexture).toHaveBeenCalledTimes(0);
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    expect(regionWrites).toHaveLength(2);
    expect(regionWrites[1]?.region.origin).toEqual([0, 0, 4]);
    expect(regionWrites[1]?.region.size).toEqual([256, 256, 2]);
    expect(regionWrites[1]?.region.data[0]).toBe(0x44);
    expect(regionWrites[1]?.region.data[layerBytes]).toBe(0x55);
    expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([]);

    // 3. Adjacent cross-layer partial sub-rects (bottom of layer 6 + top of layer 7, same x/width)
    //    also merge in AssetRecords.changed() and must split into two in-place per-layer updates.
    assets
      .writeRange(texHandle, {
        origin: { x: 16, y: 240, z: 6 },
        size: { width: 64, height: 16, depthOrArrayLayers: 1 },
        data: new Uint8Array(64 * 16 * 4).fill(0x66),
      })
      .unwrap();
    assets
      .writeRange(texHandle, {
        origin: { x: 16, y: 0, z: 7 },
        size: { width: 64, height: 32, depthOrArrayLayers: 1 },
        data: new Uint8Array(64 * 32 * 4).fill(0x77),
      })
      .unwrap();
    sync.syncTrackedRevisions(world);
    expect(removeTexture).toHaveBeenCalledTimes(0);
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    expect(regionWrites).toHaveLength(4);
    expect(regionWrites[2]?.region.origin).toEqual([16, 240, 6]);
    expect(regionWrites[2]?.region.size).toEqual([64, 16, 1]);
    expect(regionWrites[2]?.region.data[0]).toBe(0x66);
    expect(regionWrites[3]?.region.origin).toEqual([16, 0, 7]);
    expect(regionWrites[3]?.region.size).toEqual([64, 32, 1]);
    expect(regionWrites[3]?.region.data[0]).toBe(0x77);
    expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([]);

    // 4. Failed in-place region update falls back cleanly to removeTexture + ensureTexture + material rebuild.
    failRegionUpdate = true;
    assets
      .writeRange(texHandle, {
        origin: { x: 0, y: 0, z: 1 },
        size: { width: 32, height: 16, depthOrArrayLayers: 1 },
        data: new Uint8Array(32 * 16 * 4).fill(0x11),
      })
      .unwrap();
    sync.syncTrackedRevisions(world);
    expect(removeTexture).toHaveBeenCalledTimes(1);
    expect(ensureTexture).toHaveBeenCalledTimes(2);
    expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([Number(matHandle)]);

    // 5. Full replacement (dimension change) recreates texture and invalidates sampling material.
    failRegionUpdate = false;
    assets
      .replace(texHandle, {
        kind: 'texture',
        shape: { viewDimension: '2d-array', extent: { width: 128, height: 128, layers } },
        format: 'rgba8unorm',
        colorSpace: 'srgb',
        mips: { kind: 'none' },
        data: new Uint8Array(128 * 128 * 4 * layers),
      })
      .unwrap();
    sync.syncTrackedRevisions(world);
    expect(removeTexture).toHaveBeenCalledTimes(2);
    expect(ensureTexture).toHaveBeenCalledTimes(3);
    expect([...(sync.consumeReplacedMaterialKeys() ?? [])]).toEqual([Number(matHandle)]);
  } finally {
    sync.clear();
    assets.dispose();
  }
});

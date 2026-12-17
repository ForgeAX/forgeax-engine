import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Asset, AssetHandle, FontAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Materials } from '../../index';
import { receivedAssetRank, remapReceivedAsset } from '../received-assets';

function textureOf(value: Asset): unknown {
  const values = (value as { readonly values?: Record<string, unknown> }).values;
  const field = values?.baseColorTexture;
  return field !== null && typeof field === 'object'
    ? (field as { readonly texture?: unknown }).texture
    : field;
}

describe('received asset references', () => {
  it('binds a published texture to the handle this side holds for it', () => {
    const assets = new AssetRegistry();
    const material = Materials.unlit([1, 1, 1, 1], {
      baseColorTexture: { texture: 41 as never },
    }) as unknown as Asset;
    expect(textureOf(material)).toBe(41);
    const local = new Map<number, AssetHandle>([[41, 5 as AssetHandle]]);
    expect(textureOf(remapReceivedAsset(assets, material, local))).toBe(5);
    assets.dispose();
  });

  it('drops a texture this side does not hold instead of keeping the source handle', () => {
    const assets = new AssetRegistry();
    const material = Materials.unlit([1, 1, 1, 1], {
      baseColorTexture: { texture: 41 as never },
    }) as unknown as Asset;
    // 41 names nothing here; kept as a number it would bind whatever local asset owns handle 41.
    const remapped = remapReceivedAsset(assets, material, new Map());
    expect(textureOf(remapped)).toBeUndefined();
    assets.dispose();
  });

  it('orders fonts after textures and samplers and remaps atlas and sampler handles', () => {
    const assets = new AssetRegistry();
    const font: FontAsset = {
      kind: 'font',
      atlas: 41 as AssetHandle<'texture'>,
      sampler: 42 as AssetHandle<'sampler'>,
      glyphs: {},
      common: {
        lineHeight: 1,
        base: 0,
        distanceRange: 1,
        pxRange: 1,
        atlasWidth: 1,
        atlasHeight: 1,
      },
    };
    expect(receivedAssetRank({ kind: 'texture' } as Asset)).toBeLessThan(
      receivedAssetRank(font as unknown as Asset),
    );
    expect(receivedAssetRank({ kind: 'sampler' } as Asset)).toBeLessThan(
      receivedAssetRank(font as unknown as Asset),
    );
    const local = new Map<number, AssetHandle>([
      [41, 5 as AssetHandle],
      [42, 6 as AssetHandle],
    ]);
    const remapped = remapReceivedAsset(
      assets,
      font as unknown as Asset,
      local,
    ) as unknown as FontAsset;
    expect(remapped.atlas).toBe(5);
    expect(remapped.sampler).toBe(6);

    const missing = remapReceivedAsset(
      assets,
      font as unknown as Asset,
      new Map(),
    ) as unknown as FontAsset;
    expect(missing.atlas).toBe(0);
    expect(missing.sampler).toBe(0);
    assets.dispose();
  });
});

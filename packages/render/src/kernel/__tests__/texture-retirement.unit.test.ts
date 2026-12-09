import type { World } from '@forgeax/engine-ecs';
import { type KernelSceneSource, ok, type TextureId } from '@forgeax/engine-render-kernel';
import type { AssetHandle, TextureAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { EcsAssetSync } from '../ecs-asset-sync';

const handle = 7 as AssetHandle;
const asset: TextureAsset = {
  kind: 'texture',
  shape: { viewDimension: '2d', extent: { width: 2, height: 2, layers: 1 } },
  format: 'rgba8unorm',
  colorSpace: 'linear',
  mips: { kind: 'none' },
  data: new Uint8Array(16),
};

// A texture a feature resolved by handle, with no mesh or material tracked beside it.
it('frees the device texture of a retired asset when only textures are tracked', () => {
  let held = true;
  const removeTexture = vi.fn();
  const source = {
    ensureTexture: vi.fn(() => ok(1 as TextureId)),
    removeTexture,
  } as unknown as KernelSceneSource;
  const assets = {
    revision: () => (held ? ({ ok: true, value: 1 } as const) : ({ ok: false } as const)),
    snapshot: () =>
      ({
        ok: true,
        value: {
          read<T>() {
            return { ok: true, value: asset as T } as const;
          },
          dispose() {},
        },
      }) as const,
  };
  const world = { assets, getResource: () => undefined } as unknown as World;
  const sync = new EcsAssetSync(source);

  expect(sync.ensureTextureHandle(world, handle)).toBe(Number(handle));
  sync.syncTrackedRevisions(world);
  expect(removeTexture).not.toHaveBeenCalled();

  held = false;
  sync.syncTrackedRevisions(world);
  expect(removeTexture).toHaveBeenCalledExactlyOnceWith(Number(handle));
  sync.syncTrackedRevisions(world);
  expect(removeTexture).toHaveBeenCalledOnce();
});

it('uploads a cooked BGRA volume as RGBA without changing the published texels', () => {
  const data = new Uint8Array([83, 27, 11, 255, 64, 32, 16, 127]);
  const volume: TextureAsset = {
    ...asset,
    data,
    format: 'bgra8unorm',
    shape: { viewDimension: '3d', extent: { width: 1, height: 1, depth: 2 } },
  };
  const ensureTexture = vi.fn(() => ok(1 as TextureId));
  const sync = new EcsAssetSync({ ensureTexture } as unknown as KernelSceneSource);
  const assets = {
    revision: () => ({ ok: true, value: 1 }),
    snapshot: () => ({
      ok: true,
      value: { read: () => ({ ok: true, value: volume }), dispose() {} },
    }),
  };
  const world = { assets, getResource: () => undefined } as unknown as World;

  expect(sync.ensureTextureHandle(world, handle)).toBe(Number(handle));
  expect(sync.ensureTextureHandle(world, handle)).toBe(Number(handle));
  expect(ensureTexture).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      format: 'rgba8unorm',
      dimension: '3d',
      arrayLayerCount: 2,
      data: new Uint8Array([11, 27, 83, 255, 16, 32, 64, 127]),
    }),
  );
  expect(data).toEqual(new Uint8Array([83, 27, 11, 255, 64, 32, 16, 127]));
});

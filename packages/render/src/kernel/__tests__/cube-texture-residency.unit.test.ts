import {
  type KernelSceneSource,
  type KernelStandardTextureInput,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { EcsAssetSync } from '../ecs-asset-sync';

const handle = 1 as AssetHandle;

function fixture(asset: TextureAsset) {
  const ensureTexture = vi.fn<KernelSceneSource['ensureTexture']>(() => ok(1 as TextureId));
  const source = { ensureTexture, removeTexture: vi.fn() } as unknown as KernelSceneSource;
  const registry = {
    revision: () => ({ ok: true, value: 1 }) as const,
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
  const sync = new EcsAssetSync(source);
  return { ensureTexture, upload: () => sync.ensureTexture(registry, handle) };
}

function cube(mips: TextureAsset['mips'], data: Uint8Array): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: 'cube', extent: { width: 4, height: 4, layers: 6 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips,
    data,
  };
}

describe('Kernel texture residency for native cubes', () => {
  it('ships every face in its original order and preserves an authored mip chain', () => {
    const data = new Uint8Array((4 * 4 + 2 * 2) * 4 * 6);
    for (let face = 0; face < 6; face++) {
      data.fill(face + 1, face * 64, (face + 1) * 64);
      data.fill(face + 7, 384 + face * 16, 384 + (face + 1) * 16);
    }
    const { ensureTexture, upload } = fixture(cube({ kind: 'packed', levelCount: 2 }, data));
    expect(upload()).toBe(Number(handle));
    expect(ensureTexture).toHaveBeenCalledOnce();
    const input = ensureTexture.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      width: 4,
      height: 4,
      arrayLayerCount: 6,
      mipLevelCount: 2,
      textureBindingViewDimension: 'cube',
    } satisfies Partial<KernelStandardTextureInput>);
    expect(input?.data).toBe(data);
  });

  it('requests generated mips only after uploading the base level of all six faces', () => {
    const { ensureTexture, upload } = fixture(cube({ kind: 'generate' }, new Uint8Array(384)));
    expect(upload()).toBe(Number(handle));
    expect(ensureTexture).toHaveBeenCalledWith(
      expect.objectContaining({ arrayLayerCount: 6, generateMips: true }),
    );
  });

  it.each([
    { width: 4, height: 2, layers: 6 },
    { width: 4, height: 4, layers: 4 },
  ])('rejects a malformed authored cube with extent %j', (extent) => {
    const asset = {
      ...cube({ kind: 'none' }, new Uint8Array(384)),
      shape: { viewDimension: 'cube', extent },
    } as TextureAsset;
    const { ensureTexture, upload } = fixture(asset);
    expect(upload()).toBeUndefined();
    expect(ensureTexture).not.toHaveBeenCalled();
  });
});

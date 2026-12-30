import { describe, expect, it } from 'vitest';
import { createAtmosphereSkyKernelFeature } from '../features/atmosphere-sky-feature.js';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../kernel-interfaces.js';
import type { BufferId, ShaderProgramId, TextureId } from '../kernel-primitives.js';
import { ok } from '../kernel-primitives.js';

function createMockSkyAssets() {
  let nextTex = 1;
  let nextBuf = 1;
  let nextShader = 1;
  const liveTextures = new Map<
    number,
    { width: number; height: number; mipLevelCount: number; label?: string }
  >();
  const destroyedTextures: number[] = [];

  const assets = {
    registerShaderProgram: () => ok(nextShader++ as ShaderProgramId),
    unregisterShaderProgram: () => undefined,
    destroyShaderProgram: () => undefined,
    createTexture: (desc: {
      width: number;
      height: number;
      mipLevelCount?: number;
      label?: string;
    }) => {
      const id = nextTex++;
      liveTextures.set(id, {
        width: desc.width,
        height: desc.height,
        mipLevelCount: desc.mipLevelCount ?? 1,
        label: desc.label,
      });
      return ok(id as TextureId);
    },
    destroyTexture: (id: TextureId) => {
      destroyedTextures.push(Number(id));
      liveTextures.delete(Number(id));
    },
    createBuffer: () => ok(nextBuf++ as BufferId),
    destroyBuffer: () => undefined,
    writeBuffer: () => undefined,
    writeTexture: () => undefined,
  } as unknown as KernelAssetApi & Partial<KernelOwnedAssetApi>;

  return { assets, liveTextures, destroyedTextures };
}

describe('physical sky capture cubemapResolution', () => {
  it('defaults to 128/8 mips, rebuilds at 256/9 and 64/7 mips, and updates topologyKey and mipCount', () => {
    const { assets, liveTextures, destroyedTextures } = createMockSkyAssets();
    const handle = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    try {
      const sync = (cubemapResolution?: number) =>
        handle.syncIbl?.(true, 'sky:v1', false, {
          realTimeCapture: false,
          timeSlice: false,
          cloudResolutionDivider: 2,
          cubemapResolution,
          lowerHemisphereColor: [0, 0, 0],
          position: [0, 0, 0],
        });

      const first = sync(undefined);
      expect(first?.binding?.mipCount).toBe(8);
      const firstCube = liveTextures.get(Number(first?.binding?.textureId));
      expect(firstCube).toMatchObject({ width: 128, height: 128, mipLevelCount: 8 });
      const key128 = handle.iblFeature?.topologyKey?.();
      expect(key128).toMatch(/^128:64:/);

      const second = sync(256);
      expect(second?.binding?.mipCount).toBe(9);
      const secondCube = liveTextures.get(Number(second?.binding?.textureId));
      expect(secondCube).toMatchObject({ width: 256, height: 256, mipLevelCount: 9 });
      expect(destroyedTextures).toContain(Number(first?.binding?.textureId));
      expect(handle.iblFeature?.topologyKey?.()).toMatch(/^256:128:/);
      expect(handle.iblFeature?.topologyKey?.()).not.toBe(key128);

      const third = sync(64);
      expect(third?.binding?.mipCount).toBe(7);
      const thirdCube = liveTextures.get(Number(third?.binding?.textureId));
      expect(thirdCube).toMatchObject({ width: 64, height: 64, mipLevelCount: 7 });
      expect(destroyedTextures).toContain(Number(second?.binding?.textureId));
      expect(handle.iblFeature?.topologyKey?.()).toMatch(/^64:32:/);

      const fourth = sync(1024);
      expect(fourth?.binding?.mipCount).toBe(10);
      const fourthCube = liveTextures.get(Number(fourth?.binding?.textureId));
      expect(fourthCube).toMatchObject({ width: 512, height: 512, mipLevelCount: 10 });
      expect(destroyedTextures).toContain(Number(third?.binding?.textureId));
      expect(handle.iblFeature?.topologyKey?.()).toMatch(/^512:256:/);

      const fifth = sync(0);
      expect(fifth?.binding?.mipCount).toBe(8);
      const fifthCube = liveTextures.get(Number(fifth?.binding?.textureId));
      expect(fifthCube).toMatchObject({ width: 128, height: 128, mipLevelCount: 8 });
      expect(destroyedTextures).toContain(Number(fourth?.binding?.textureId));
      expect(handle.iblFeature?.topologyKey?.()).toMatch(/^128:64:/);

      const sixth = sync(32);
      expect(sixth?.binding?.mipCount).toBe(7);
      const sixthCube = liveTextures.get(Number(sixth?.binding?.textureId));
      expect(sixthCube).toMatchObject({ width: 64, height: 64, mipLevelCount: 7 });
      expect(destroyedTextures).toContain(Number(fifth?.binding?.textureId));
      expect(handle.iblFeature?.topologyKey?.()).toMatch(/^64:32:/);
    } finally {
      handle.dispose();
    }
  });
});

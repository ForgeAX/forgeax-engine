import {
  type KernelStandardSceneRenderer,
  type KernelStandardTextureInput,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { DataTexture, RGBAFormat, UnsignedByteType } from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge';

function createMockTextureRenderer() {
  let nextTexId = 100;
  const keyToId = new Map<string, TextureId>();
  const ensureCalls: KernelStandardTextureInput[] = [];
  const updateCalls: KernelStandardTextureInput[] = [];
  const removeCalls: string[] = [];

  const renderer = {
    ensureTexture(input: KernelStandardTextureInput) {
      ensureCalls.push(input);
      const existing = keyToId.get(String(input.key));
      if (existing !== undefined) return ok(existing);
      const id = ++nextTexId as TextureId;
      keyToId.set(String(input.key), id);
      return ok(id);
    },
    updateTexture(input: KernelStandardTextureInput) {
      updateCalls.push(input);
      const existing = keyToId.get(String(input.key));
      if (existing !== undefined) return ok(existing);
      const id = ++nextTexId as TextureId;
      keyToId.set(String(input.key), id);
      return ok(id);
    },
    removeTexture(key: string) {
      removeCalls.push(String(key));
      keyToId.delete(String(key));
    },
    ensureSampler() {
      return ok(1 as never);
    },
    getSamplerId() {
      return 1 as never;
    },
  } as unknown as KernelStandardSceneRenderer;

  return { renderer, ensureCalls, updateCalls, removeCalls };
}

describe('ThinThreeAssetBridge in-place texture updates', () => {
  it('reuses key and TextureId via updateTexture when a DataTexture mutates across frames', () => {
    const { renderer, ensureCalls, updateCalls, removeCalls } = createMockTextureRenderer();
    const cache = new ThinThreeAssetBridge(renderer);

    const pixels = new Uint8Array(16 * 16 * 4).fill(255);
    const tex = new DataTexture(pixels, 16, 16, RGBAFormat, UnsignedByteType);
    tex.needsUpdate = true;

    cache.beginFrame();
    const first = cache.ensureRuntimeTexture(tex);
    expect(first).toBeDefined();
    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);

    for (let frame = 0; frame < 5; frame++) {
      pixels[0] = frame;
      tex.needsUpdate = true;
      cache.beginFrame();
      const updated = cache.ensureRuntimeTexture(tex);
      expect(updated?.key).toBe(first?.key);
      expect(updated?.textureId).toBe(first?.textureId);
    }

    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(5);
    expect(removeCalls).toHaveLength(0);
  });
});

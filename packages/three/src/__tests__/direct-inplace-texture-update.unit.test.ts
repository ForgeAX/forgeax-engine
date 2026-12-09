import {
  type KernelStandardSceneRenderer,
  type KernelStandardTextureInput,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { DataTexture, RGBAFormat, UnsignedByteType } from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';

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
  } as unknown as KernelStandardSceneRenderer;

  return { renderer, ensureCalls, updateCalls, removeCalls };
}

describe('ThreeDirectAssetCache in-place texture updates (R4-B)', () => {
  it('reuses key and TextureId via updateTexture when a DataTexture mutates across frames', () => {
    const { renderer, ensureCalls, updateCalls, removeCalls } = createMockTextureRenderer();
    const cache = new ThreeDirectAssetCache(renderer);

    const pixels = new Uint8Array(16 * 16 * 4).fill(255);
    const tex = new DataTexture(pixels, 16, 16, RGBAFormat, UnsignedByteType);
    tex.needsUpdate = true;

    cache.beginFrameEpoch();
    const first = cache.ensureTexture(tex);
    expect(first).toBeDefined();
    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);

    // Mutate pixel data on subsequent frames: must reuse the exact same key and TextureId.
    for (let frame = 0; frame < 5; frame++) {
      pixels[0] = frame;
      tex.needsUpdate = true;
      cache.beginFrameEpoch();
      const updated = cache.ensureTexture(tex);
      expect(updated?.key).toBe(first?.key);
      expect(updated?.textureId).toBe(first?.textureId);
    }

    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(5);
    expect(removeCalls).toHaveLength(0);
  });

  it('reuses key and TextureId via updateTexture on repeated uploadExternalTexturePixels', () => {
    const { renderer, ensureCalls, updateCalls, removeCalls } = createMockTextureRenderer();
    const cache = new ThreeDirectAssetCache(renderer);

    const pixels = new Uint8Array(8 * 8 * 4).fill(128);
    const tex = new DataTexture(pixels, 8, 8, RGBAFormat, UnsignedByteType);

    cache.beginFrameEpoch();
    cache.uploadExternalTexturePixels(tex, 8, 8, pixels, false);
    const first = cache.ensureTexture(tex);
    expect(first).toBeDefined();
    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(0);

    for (let i = 0; i < 3; i++) {
      cache.beginFrameEpoch();
      cache.uploadExternalTexturePixels(tex, 8, 8, pixels, false);
    }

    const after = cache.ensureTexture(tex);
    expect(after?.key).toBe(first?.key);
    expect(after?.textureId).toBe(first?.textureId);
    expect(ensureCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(3);
    expect(removeCalls).toHaveLength(0);
  });
});

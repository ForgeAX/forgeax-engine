import { CanvasTexture, SRGBColorSpace } from 'three/src/Three.Core.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasTextures } from '../canvas-textures';
import { WebGLRenderer } from '../webgl-renderer';

describe('multipass Three.js compatibility regressions', () => {
  const originalOffscreen = globalThis.OffscreenCanvas;
  const originalVideoFrame = globalThis.VideoFrame;

  afterEach(() => {
    globalThis.OffscreenCanvas = originalOffscreen;
    globalThis.VideoFrame = originalVideoFrame;
  });

  it('retains static CanvasTexture across offscreen passes until display sweep', () => {
    class MockOffscreenCanvas {
      width = 16;
      height = 16;
    }
    globalThis.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
    globalThis.VideoFrame = class MockVideoFrame {
      close(): void {}
    } as unknown as typeof VideoFrame;

    const canvas = new MockOffscreenCanvas() as unknown as OffscreenCanvas;
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    const store = new CanvasTextures();
    try {
      // Offscreen pass 1 creates and pins the binding without sweeping.
      store.begin();
      const first = store.prepare(texture, () => false);
      expect(first).toBeDefined();
      store.commit(false);

      // Offscreen pass 2 (e.g. post-processing quad) does not touch the texture, then display sweeps.
      store.begin();
      store.commit(true);

      // Next frame's pass 1 must reuse the exact same native source (no destroy/re-upload churn).
      store.begin();
      const reused = store.prepare(texture, () => false);
      expect(reused).toBe(first);
      store.commit(false);

      // A full display sweep after an unused pass retires the entry once it is truly absent.
      store.begin();
      store.commit(true);
      store.begin();
      store.commit(true);
      store.begin();
      const recreated = store.prepare(texture, () => false);
      expect(recreated).toBeDefined();
      expect(recreated).not.toBe(first);
      store.commit(false);
    } finally {
      store.dispose();
      texture.dispose();
    }
  });

  it('exposes r187 WebGLRenderer capabilities and debug surface', async () => {
    const renderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    try {
      expect(renderer.capabilities.isWebGL2).toBe(true);
      expect(renderer.capabilities.maxTextureSize).toBe(8192);
      expect(renderer.capabilities.precision).toBe('highp');
      expect(renderer.capabilities.floatFragmentTextures).toBe(true);
      expect(renderer.capabilities.getMaxAnisotropy()).toBe(16);
      expect(renderer.debug).toEqual({ checkShaderErrors: true, onShaderError: null });
      const handler = vi.fn();
      renderer.debug.onShaderError = handler;
      expect(renderer.debug.onShaderError).toBe(handler);
    } finally {
      await renderer.dispose();
    }
  });
});

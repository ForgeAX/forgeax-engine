import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Color, NoToneMapping, OrthographicCamera, Scene, Vector4 } from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { WebGPURenderer } from '../index';

describe('WebGPURenderer fractional-DPR viewport and scissor clamping', () => {
  it.skipIf(!isNativeRenderKernelAvailable())(
    'clamps sub-pixel fractional-DPR viewport/scissor overflow (density=2.8125, 2392x1080) without throwing while rejecting >=1px OOB',
    async () => {
      const physW = 2392;
      const physH = 1080;
      const dpr = 2.8125;
      const cssW = physW / dpr; // 850.4888888888889
      const cssH = physH / dpr; // 384

      const kernel = createNativeRenderKernel({ width: 256, height: 128 }).unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
        antialias: false,
      });
      await renderer.init();
      renderer.setPixelRatio(dpr);
      renderer.setSize(cssW, cssH, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x112233);
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      camera.position.set(0, 0, 2);
      camera.lookAt(0, 0, 0);

      try {
        // 1) Simulate floating-point ULP + Taffy sub-pixel layout overshoot (e.g. 850.5 / 851 vs 850.4888...)
        renderer.setViewport(100.3, 12.1, cssW - 100.3 + 0.511, cssH - 12.1 + 0.25);
        renderer.setScissor(100.3, 12.1, cssW - 100.3 + 0.511, cssH - 12.1 + 0.25);
        renderer.setScissorTest(true);
        expect(() => renderer.render(scene, camera)).not.toThrow();

        const clampedVp = renderer.getViewport(new Vector4());
        expect(clampedVp.x + clampedVp.z).toBeLessThanOrEqual(cssW + 1e-9);
        expect(clampedVp.y + clampedVp.w).toBeLessThanOrEqual(cssH + 1e-9);

        const pixelRects = (
          renderer as unknown as {
            resolveDirectViewRectangles(
              width: number,
              height: number,
            ): {
              viewport?: readonly [number, number, number, number];
              scissor?: readonly [number, number, number, number];
            };
          }
        ).resolveDirectViewRectangles(physW, physH);
        expect(pixelRects.viewport).toEqual([282, 0, physW - 282, 1046]);
        expect(pixelRects.scissor).toEqual(pixelRects.viewport);

        // 2) Slight negative sub-pixel origin (-0.001) also clamps safely to 0.
        renderer.setScissorTest(false);
        renderer.setViewport(-0.001, -0.001, cssW + 0.002, cssH + 0.002);
        expect(() => renderer.render(scene, camera)).not.toThrow();
        const clampedNeg = renderer.getViewport(new Vector4());
        expect(clampedNeg.x).toBe(0);
        expect(clampedNeg.y).toBe(0);
        expect(clampedNeg.z).toBeLessThanOrEqual(cssW + 1e-9);
        expect(clampedNeg.w).toBeLessThanOrEqual(cssH + 1e-9);

        renderer.setViewport(0, 0, cssW + 0.99995, cssH);
        expect(() => renderer.render(scene, camera)).not.toThrow();

        // 3) Genuine >= 1px out-of-bounds, non-positive size, and NaN still throw cleanly.
        renderer.setViewport(1, 0, cssW, cssH);
        expect(() => renderer.render(scene, camera)).toThrow('within the canvas');

        renderer.setViewport(0, 0, 0, cssH);
        expect(() => renderer.render(scene, camera)).toThrow('within the canvas');

        renderer.setViewport(0, 0, Number.NaN, cssH);
        expect(() => renderer.render(scene, camera)).toThrow('within the canvas');
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    },
  );
});

import {
  AmbientLight,
  BoxGeometry,
  Color,
  DirectionalLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardNodeMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGPURenderer,
} from '@forgeax/engine/three';
import { reflector } from '@forgeax/engine/three/tsl';
import { describe, expect, it } from 'vitest';

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

describe('Same-frame native planar reflection Dawn GPU verification', () => {
  it('renders planar reflector() in a single frame with zero GPU errors, honors virtualCamera.layers, and preserves cached reflection on updateBefore skip', {
    timeout: 60000,
  }, async () => {
    const gpuErrors: string[] = [];
    const renderer = new WebGPURenderer({
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        shadowMapSize: 256,
        onError: (info) => {
          gpuErrors.push(`${info.type}: ${info.message}`);
        },
      },
    });
    renderer.setSize(64, 64, false);
    renderer.shadowMap.enabled = true;

    try {
      await renderer.init();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.add(new AmbientLight(0xffffff, 0.8));
      const sun = new DirectionalLight(0xffffff, 1.0);
      sun.position.set(4, 8, 4);
      sun.castShadow = true;
      scene.add(sun);

      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 2.2, 5.2);
      camera.lookAt(0, -0.4, 0);
      camera.layers.enable(2);

      const refl = reflector({
        resolutionScale: 0.5,
        bounces: false,
        generateMipmaps: true,
      });
      refl.reflector.getVirtualCamera(camera).layers.set(0);

      let skipCapture = false;
      const origUpdateBefore = refl.reflector.updateBefore.bind(refl.reflector);
      refl.reflector.updateBefore = (frame: unknown) => {
        if (skipCapture) return;
        return origUpdateBefore(frame as Parameters<typeof origUpdateBefore>[0]);
      };

      const mirrorMat = new MeshStandardNodeMaterial({
        roughness: 0.0,
        metalness: 0.0,
      });
      mirrorMat.colorNode = refl;
      mirrorMat.emissiveNode = refl;

      const mirror = new Mesh(new PlaneGeometry(12, 12), mirrorMat);
      mirror.rotation.x = -Math.PI / 2;
      mirror.position.set(0, 0, 0);
      mirror.add(refl.target);
      scene.add(mirror);

      // Large bright green block on Layer 0 above the mirror: MUST appear in the reflection.
      const greenAbove = new Mesh(
        new BoxGeometry(4.0, 2.5, 4.0),
        new MeshBasicMaterial({ color: 0x00ff00 }),
      );
      greenAbove.position.set(0, 1.6, 0);
      greenAbove.layers.set(0);
      scene.add(greenAbove);

      // Bright red block on Layer 2 closer to mirror: MUST be excluded by virtualCamera.layers.set(0).
      const redExcluded = new Mesh(
        new BoxGeometry(4.4, 0.6, 4.4),
        new MeshBasicMaterial({ color: 0xff0000 }),
      );
      redExcluded.position.set(0, 0.35, 0);
      redExcluded.layers.set(2);
      scene.add(redExcluded);

      // Frame 1: active planar capture + shadow atlas creation.
      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      await renderer.waitForGPU();
      expect(gpuErrors).toEqual([]);

      // Lower half of frame looks directly at the mirror plane reflecting the green block.
      const px1 = sampleRgba(rb1.pixels, 64, 32, 52);
      expect(px1[1]).toBeGreaterThan(150);
      expect(px1[0]).toBeLessThan(60);

      // Frame 2: active capture with cached shadow atlas ready.
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      await renderer.waitForGPU();
      expect(gpuErrors).toEqual([]);
      const px2 = sampleRgba(rb2.pixels, 64, 32, 52);
      expect(px2[1]).toBeGreaterThan(150);
      expect(px2[0]).toBeLessThan(60);

      // Frame 3: game-side updateBefore skips capture; cached reflection remains intact.
      skipCapture = true;
      const rb3 = await renderer.renderAndReadbackDirect(scene, camera);
      await renderer.waitForGPU();
      expect(gpuErrors).toEqual([]);
      const px3 = sampleRgba(rb3.pixels, 64, 32, 52);
      expect(px3[1]).toBeGreaterThan(150);
      expect(px3[0]).toBeLessThan(60);
    } finally {
      renderer.dispose();
    }
  });
});

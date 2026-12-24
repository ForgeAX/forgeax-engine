import {
  KernelStandardSceneRenderer,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
} from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  BoxGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync';

describe('ThinThreeSceneSync OBJ_FLAG_MASKED for alphaHash and discard-capable materials', () => {
  it('marks alphaHash and alphaTest materials with OBJ_FLAG_MASKED while keeping pure opaque and transparent separate across initial and steady-state sync', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const kernel = createNativeRenderKernel().unwrap();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
    }).unwrap();
    const source = renderer.createSceneSource('test-masked').unwrap();
    const assets = new ThinThreeAssetBridge(renderer);
    const sink = new ThinThreeSceneSync(source, assets);
    try {
      const scene = new Scene();
      const camera = new PerspectiveCamera(50, 1, 0.1, 100);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld();

      const geom = new BoxGeometry(1, 1, 1);
      const opaqueMesh = new Mesh(geom, new MeshStandardMaterial({ color: 0x888888 }));
      const alphaTestMesh = new Mesh(
        geom,
        new MeshStandardMaterial({ color: 0x228822, alphaTest: 0.5 }),
      );
      const alphaHashMesh = new Mesh(
        geom,
        new MeshStandardMaterial({ color: 0x22aa44, alphaHash: true }),
      );
      const transparentMesh = new Mesh(
        geom,
        new MeshStandardMaterial({ color: 0x2244aa, transparent: true, opacity: 0.5 }),
      );
      scene.add(opaqueMesh, alphaTestMesh, alphaHashMesh, transparentMesh);

      const syncOnce = () => {
        assets.beginFrame();
        const out = sink.syncScene(scene, {
          shadowMapEnabled: false,
          shadowMapAutoUpdate: false,
          updateMatrices: true,
        });
        expect(out.ok).toBe(true);
      };

      syncOnce();
      syncOnce();

      const tracked = (
        sink as unknown as {
          tracked: Map<number, { rows: { readonly objFlags: number }[] }>;
        }
      ).tracked;
      const flagsOf = (m: Mesh) => tracked.get(m.id)?.rows[0]?.objFlags ?? -1;

      expect(flagsOf(opaqueMesh) & OBJ_FLAG_MASKED).toBe(0);
      expect(flagsOf(opaqueMesh) & OBJ_FLAG_TRANSPARENT).toBe(0);
      expect(flagsOf(alphaTestMesh) & OBJ_FLAG_MASKED).toBe(OBJ_FLAG_MASKED);
      expect(flagsOf(alphaHashMesh) & OBJ_FLAG_MASKED).toBe(OBJ_FLAG_MASKED);
      expect(flagsOf(transparentMesh) & OBJ_FLAG_TRANSPARENT).toBe(OBJ_FLAG_TRANSPARENT);
      expect(flagsOf(transparentMesh) & OBJ_FLAG_MASKED).toBe(0);
    } finally {
      sink.dispose();
      assets.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});

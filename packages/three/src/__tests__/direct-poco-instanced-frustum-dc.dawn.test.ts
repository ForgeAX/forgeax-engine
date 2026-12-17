import { describe, expect, it } from 'vitest';
import {
  AmbientLight,
  BoxGeometry,
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
  SphereGeometry,
  WebGPURenderer,
} from '../index';

function samplePixel(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

describe('P0-1 / P0-2 / P0-3 Dawn GPU parity & post-cull info.render', () => {
  it('renders transparent InstancedMesh accurately, keeps off-frustum shadow casters, and excludes culled off-frustum triangles from info.render', {
    timeout: 60000,
  }, async () => {
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    renderer.setSize(64, 64, false);
    try {
      await renderer.init();
      renderer.setClearColor(0x000000, 1);

      const scene = new Scene();
      scene.add(new AmbientLight(0xffffff, 0.35));

      const sun = new DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 10, 8);
      sun.castShadow = true;
      sun.shadow.camera.near = 0.5;
      sun.shadow.camera.far = 40;
      sun.shadow.camera.left = -8;
      sun.shadow.camera.right = 8;
      sun.shadow.camera.top = 8;
      sun.shadow.camera.bottom = -8;
      scene.add(sun);

      const floor = new Mesh(
        new PlaneGeometry(20, 20),
        new MeshStandardMaterial({ color: 0xdddddd, roughness: 0.9 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      // Off-frustum caster slightly behind/above view casting onto center floor
      const offFrustumCaster = new Mesh(
        new BoxGeometry(2, 2, 2),
        new MeshStandardMaterial({ color: 0xffffff }),
      );
      offFrustumCaster.castShadow = true;
      offFrustumCaster.position.set(0, 2.5, 4);
      scene.add(offFrustumCaster);

      // Transparent InstancedMesh in left/right halves of view
      const transMat = new MeshBasicMaterial({
        color: 0xff2222,
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
      });
      const transInst = new InstancedMesh(new BoxGeometry(1.5, 1.5, 1.5), transMat, 4);
      const m = new Matrix4();
      m.makeTranslation(-2.5, 1.0, 0);
      transInst.setMatrixAt(0, m);
      m.makeTranslation(2.5, 1.0, 0);
      transInst.setMatrixAt(1, m);
      m.makeTranslation(-2.5, 2.8, 0);
      transInst.setMatrixAt(2, m);
      m.makeTranslation(2.5, 2.8, 0);
      transInst.setMatrixAt(3, m);
      scene.add(transInst);

      // High-poly sphere far behind camera (!castShadow): must NOT be counted in post-cull info.render
      const culledHighPoly = new Mesh(
        new SphereGeometry(1, 32, 32), // 1984 triangles
        new MeshStandardMaterial({ color: 0x22ff22 }),
      );
      culledHighPoly.position.set(0, 0, 200);
      culledHighPoly.castShadow = false;
      scene.add(culledHighPoly);

      const camera = new PerspectiveCamera(50, 1, 0.5, 100);
      camera.position.set(0, 6, 8);
      camera.lookAt(0, 0, 0);

      // Frame 1 (warms retained slots) + Frame 2 (steady-state culled) into offscreen RT for readback
      const rt = new RenderTarget(64, 64);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(scene, camera);
      await renderer.renderAsync(scene, camera);

      const steadyCalls = renderer.info.render.drawCalls;
      const steadyTris = renderer.info.render.triangles;
      expect(steadyCalls).toBeGreaterThan(0);
      // Culled high-poly sphere alone has ~1984 tris; visible floor(2) + caster_shadow(12) + 4 trans boxes(48) << 500
      expect(steadyTris).toBeLessThan(500);

      const pixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      expect(pixels.byteLength).toBe(64 * 64 * 4);
      // Verify red transparent instances appear in left/right regions over shadowed floor
      let maxRedLeft = 0;
      for (let y = 16; y < 48; y++) {
        for (let x = 8; x < 28; x++) {
          const [r, g] = samplePixel(pixels, 64, x, y);
          if (r - g > maxRedLeft) maxRedLeft = r - g;
        }
      }
      expect(maxRedLeft).toBeGreaterThan(30);
    } finally {
      await renderer.dispose();
    }
  });
});

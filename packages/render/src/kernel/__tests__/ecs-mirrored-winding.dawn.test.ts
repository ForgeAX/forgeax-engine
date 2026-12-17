// Real-GPU Dawn verification for native ECS negative-scale mirroring:
// verifies single-sided culling survival, mirrored outward normal lighting,
// and runtime positive<->negative determinant sign flips on shared meshes/materials.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder } from '@forgeax/engine-geometry';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Skylight } from '../../components/skylight';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function avgRgb(pixels: Uint8Array, width: number, x0: number, y0: number, x1: number, y1: number) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += pixels[i] ?? 0;
      g += pixels[i + 1] ?? 0;
      b += pixels[i + 2] ?? 0;
      n += 1;
    }
  }
  return [r / Math.max(1, n), g / Math.max(1, n), b / Math.max(1, n)] as const;
}

describe('EcsSceneSource negative-scale mirrored winding real-GPU [dawn]', () => {
  it('renders single-sided mirrored ECS entities right-side-out with mirrored lighting and handles runtime sign flips', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const c of [Transform, Camera, DirectionalLight, Skylight, MeshFilter, MeshRenderer]) {
        world.components.register(c);
      }

      // Single-sided CCW quad whose outward normal points slightly left-front: [-0.45, 0, 0.893].
      // Under scale [-1, 1, 1], its mirrored outward normal points right-front: [+0.45, 0, 0.893].
      const nx = -0.45;
      const nz = Math.sqrt(1 - nx * nx);
      const mesh = createMeshBuilder({
        attributes: {
          position: Float32Array.of(-0.7, -0.7, 0, 0.7, -0.7, 0, 0.7, 0.7, 0, -0.7, 0.7, 0),
          normal: Float32Array.of(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz),
          uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
          tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        },
        indices: Uint16Array.of(0, 1, 2, 0, 2, 3),
      })
        .build()
        .unwrap();
      const meshHandle = assets.create(mesh).unwrap();
      // Default single-sided back-face culled material shared by both original and mirrored entities.
      const matHandle = assets
        .create(
          Materials.standard({
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.9,
            metallic: 0,
          }),
        )
        .unwrap();

      // Light travels along [-0.85, 0, -0.527], i.e., arrives FROM front-right [+0.85, 0, +0.527].
      // Original normal dot L = -0.45*0.85 + 0.893*0.527 ≈ +0.088 (dim, not culled).
      // Mirrored normal dot L = +0.45*0.85 + 0.893*0.527 ≈ +0.853 (bright, not culled).
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.85, 0, -0.527]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.15, 0.15, 0.15]), intensity: 0.2 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4.5]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              tonemap: 0,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();

      const leftEntity = world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([-1.1, 0, 0]), scale: new Float32Array([1, 1, 1]) },
          },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      const rightEntity = world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([1.1, 0, 0]), scale: new Float32Array([-1, 1, 1]) },
          },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();

      propagateTransforms(world);
      // Frame 1: left = original (+1, dim), right = mirrored (-1, bright).
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7201 }).unwrap();
      const frame1 = (await host.readbackTicket(7201)).unwrap();
      const f1Left = avgRgb(frame1.pixels, 96, 18, 38, 34, 58);
      const f1Right = avgRgb(frame1.pixels, 96, 62, 38, 78, 58);
      const f1Bg = avgRgb(frame1.pixels, 96, 44, 4, 52, 12);

      // Frame 2: dynamically swap signs at runtime (left -> -1 bright, right -> +1 dim).
      world.set(leftEntity, Transform, { scale: new Float32Array([-1, 1, 1]) }).unwrap();
      world.set(rightEntity, Transform, { scale: new Float32Array([1, 1, 1]) }).unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7202 }).unwrap();
      const frame2 = (await host.readbackTicket(7202)).unwrap();
      const f2Left = avgRgb(frame2.pixels, 96, 18, 38, 34, 58);
      const f2Right = avgRgb(frame2.pixels, 96, 62, 38, 78, 58);

      expect(uncapturedErrors).toEqual([]);
      const diag = JSON.stringify({ f1Left, f1Right, f1Bg, f2Left, f2Right });
      // Frame 1: mirrored right quad is bright and not back-face culled; left is visible above bg but dimmer.
      expect(f1Right[0], diag).toBeGreaterThan(150);
      expect(f1Right[0], diag).toBeGreaterThan(f1Left[0] * 1.8);
      expect(f1Left[0], diag).toBeGreaterThan(f1Bg[0] + 15);
      // Frame 2: after runtime determinant flip, left is now bright and right is dimmer.
      expect(f2Left[0], diag).toBeGreaterThan(150);
      expect(f2Left[0], diag).toBeGreaterThan(f2Right[0] * 1.8);
      expect(f2Right[0], diag).toBeGreaterThan(f1Bg[0] + 15);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});

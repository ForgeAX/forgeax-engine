// Real-GPU Dawn verification that vertex-colored Cloth meshes deform in place and preserve
// their linear RGBA vertex colors on screen (regression for #2170 checkerboard flag).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder, withVertexColors } from '@forgeax/engine-geometry';
import { Cloth, propagateTransforms, Transform } from '@forgeax/engine-scene';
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

describe('EcsDeformationSync vertex-colored Cloth real-GPU [dawn]', () => {
  it('renders a vertex-colored Cloth mesh in its deformed pose while preserving linear vertex colors', async () => {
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
      for (const c of [
        Transform,
        Camera,
        DirectionalLight,
        Skylight,
        MeshFilter,
        MeshRenderer,
        Cloth,
      ]) {
        world.components.register(c);
      }

      // 2x2 cloth quad initially centered on the LEFT half of the view (x in [-1.8, -0.2], y in [-0.8, 0.8]).
      const rest = [-1.8, -0.8, 0, -0.2, -0.8, 0, -1.8, 0.8, 0, -0.2, 0.8, 0];
      const triangles = [0, 1, 3, 0, 3, 2];
      const baseMesh = createMeshBuilder({
        attributes: {
          position: Float32Array.from(rest),
          normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
          uv: Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1),
          tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        },
        indices: Uint16Array.from(triangles),
      })
        .build()
        .unwrap();
      // Paint bright crimson vertex color across all 4 vertices so color preservation is unambiguous.
      const coloredMesh = withVertexColors(
        baseMesh,
        Float32Array.of(1, 0.05, 0.05, 1, 1, 0.05, 0.05, 1, 1, 0.05, 0.05, 1, 1, 0.05, 0.05, 1),
      ).unwrap();
      const clothAsset = bakeClothSurface('display', coloredMesh, rest, triangles).unwrap();
      const meshHandle = assets.create(coloredMesh).unwrap();
      const clothHandle = assets.create(clothAsset).unwrap();
      const matHandle = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.9,
            metallic: 0,
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.2 },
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
      const flag = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
          { component: Cloth, data: { asset: clothHandle as never } },
        )
        .unwrap();

      propagateTransforms(world);
      // Frame 1 (rest pose): cloth sits on the LEFT half, crimson; right half is dark background.
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7101 }).unwrap();
      const restImg = (await host.readbackTicket(7101)).unwrap();
      const restLeft = avgRgb(restImg.pixels, 96, 16, 36, 36, 60);
      const restRight = avgRgb(restImg.pixels, 96, 60, 36, 80, 60);

      // Frame 2 (deformed pose): shift cloth nodes +2.0m in +X so it now occupies the RIGHT half!
      const rev = assets.revision(clothHandle).unwrap();
      const moved = Float32Array.from(rest.map((v, i) => (i % 3 === 0 ? v + 2.0 : v)));
      world.set(flag, Cloth, { positions: moved, poseRevision: rev, sequence: 1 }).unwrap();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7102 }).unwrap();
      const movedImg = (await host.readbackTicket(7102)).unwrap();
      const movedLeft = avgRgb(movedImg.pixels, 96, 16, 36, 36, 60);
      const movedRight = avgRgb(movedImg.pixels, 96, 60, 36, 80, 60);

      expect(uncapturedErrors).toEqual([]);
      const diag = JSON.stringify({ restLeft, restRight, movedLeft, movedRight });
      // Frame 1: red cloth on left, empty on right.
      expect(restLeft[0], diag).toBeGreaterThan(120);
      expect(restLeft[0], diag).toBeGreaterThan(restLeft[1] * 3);
      expect(restRight[0], diag).toBeLessThan(60);
      // Frame 2: cloth moved to right half and preserved crimson vertex colors!
      expect(movedRight[0], diag).toBeGreaterThan(120);
      expect(movedRight[0], diag).toBeGreaterThan(movedRight[1] * 3);
      expect(movedLeft[0], diag).toBeLessThan(60);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});

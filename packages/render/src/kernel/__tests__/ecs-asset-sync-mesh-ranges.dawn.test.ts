// Dawn GPU end-to-end verification of procedural mesh range edits:
// Proves AssetRegistry.createOwned -> writeRange -> EcsAssetSync in-place GPU vertex update
// updates both entities sharing the mesh (positions, normals, bounds) without recreating GPU
// buffers, keeps failed multi-range edits atomic on screen, falls back cleanly on topology
// replacement, and frees GPU resources after the last reader retires.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder } from '@forgeax/engine-geometry';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../../components/index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel as createDawnKernel } from './owned-kernel.fixture';

function buildQuadGrid(
  cols: number,
  rows: number,
  halfExtent: number,
  colorRgba?: readonly [number, number, number, number],
): MeshAsset {
  const count = cols * rows;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const tangent = new Float32Array(count * 4);
  const color = colorRgba ? new Float32Array(count * 4) : undefined;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const u = c / Math.max(1, cols - 1);
      const v = r / Math.max(1, rows - 1);
      position[i * 3] = (u * 2 - 1) * halfExtent;
      position[i * 3 + 1] = (v * 2 - 1) * halfExtent;
      position[i * 3 + 2] = 0;
      normal[i * 3] = 0;
      normal[i * 3 + 1] = 0;
      normal[i * 3 + 2] = 1;
      uv[i * 2] = u;
      uv[i * 2 + 1] = v;
      tangent[i * 4] = 1;
      tangent[i * 4 + 1] = 0;
      tangent[i * 4 + 2] = 0;
      tangent[i * 4 + 3] = 1;
      if (color && colorRgba) {
        color[i * 4] = colorRgba[0];
        color[i * 4 + 1] = colorRgba[1];
        color[i * 4 + 2] = colorRgba[2];
        color[i * 4 + 3] = colorRgba[3];
      }
    }
  }
  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      indices.push(a, a + 1, a + cols + 1, a, a + cols + 1, a + cols);
    }
  }
  return createMeshBuilder({
    attributes: { position, normal, uv, tangent, ...(color ? { color } : {}) },
    indices: Uint16Array.from(indices),
  })
    .build()
    .unwrap();
}

function regionStats(
  pixels: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): {
  readonly meanR: number;
  readonly meanG: number;
  readonly meanB: number;
  readonly meanLuma: number;
} {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let lSum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * width + x) * 4;
      const r = pixels[off] ?? 0;
      const g = pixels[off + 1] ?? 0;
      const b = pixels[off + 2] ?? 0;
      rSum += r;
      gSum += g;
      bSum += b;
      lSum += r * 0.2126 + g * 0.7152 + b * 0.0722;
      n++;
    }
  }
  return {
    meanR: n > 0 ? rSum / n : 0,
    meanG: n > 0 ? gSum / n : 0,
    meanB: n > 0 ? bSum / n : 0,
    meanLuma: n > 0 ? lSum / n : 0,
  };
}

function regionMeanAbsDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): number {
  let diff = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * width + x) * 4;
      diff +=
        Math.abs((a[off] ?? 0) - (b[off] ?? 0)) +
        Math.abs((a[off + 1] ?? 0) - (b[off + 1] ?? 0)) +
        Math.abs((a[off + 2] ?? 0) - (b[off + 2] ?? 0));
      n += 3;
    }
  }
  return n > 0 ? diff / n : 0;
}

describe('EcsAssetSync procedural mesh range edits [dawn-gpu]', () => {
  it('updates two shared-mesh entities in place on GPU, preserves atomicity on invalid edits, falls back on topology change, and retires on release', async () => {
    const kernel = await createDawnKernel();
    const createMeshSpy = vi.spyOn(kernel.assets, 'createMesh');
    const destroyMeshSpy = vi.spyOn(kernel.assets, 'destroyMesh');
    const updateMeshVerticesSpy =
      kernel.assets.updateMeshVertices !== undefined
        ? vi.spyOn(kernel.assets, 'updateMeshVertices')
        : undefined;

    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const W = 96;
    const H = 96;

    try {
      const initialMesh = buildQuadGrid(16, 16, 0.75); // 256 vertices, 1350 indices
      const meshHandle = assets.createOwned(initialMesh).unwrap();
      const matHandle = assets
        .create(
          Materials.standard({
            baseColor: [0.92, 0.22, 0.18, 1],
            roughness: 0.45,
            metallic: 0.0,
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
            castShadow: false,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 12,
          },
        })
        .unwrap();

      const entityLeft = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-1.15, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      const entityRight = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([1.15, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4.2]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (50 * Math.PI) / 180, aspect: 1, near: 0.1, far: 50 }),
              clearColor: new Float32Array([0.02, 0.02, 0.04, 1]),
            },
          },
        )
        .unwrap();

      // Frame 1: Initial render of both entities sharing the procedural mesh.
      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 0,
          readbackTicketId: 9101,
        })
        .unwrap();
      const rb1 = (await host.readbackTicket(9101)).unwrap();
      const left1 = regionStats(rb1.pixels, W, 8, 44, 24, 72);
      const right1 = regionStats(rb1.pixels, W, 52, 88, 24, 72);
      expect(left1.meanR).toBeGreaterThan(40);
      expect(right1.meanR).toBeGreaterThan(40);

      const createsAfterInit = createMeshSpy.mock.calls.length;
      const destroysAfterInit = destroyMeshSpy.mock.calls.length;
      const updatesAfterInit = updateMeshVerticesSpy?.mock.calls.length ?? 0;

      // Frame 2: Sub-range writeRange editing ONLY rows 8..15 (128 vertices = half the quad):
      // Flip normals away from the directional light AND stretch positions upward (+0.35 in Y).
      const editedCount = 128;
      const editedPos = new Float32Array(editedCount * 3);
      const editedNorm = new Float32Array(editedCount * 3);
      for (let i = 0; i < editedCount; i++) {
        const v = 128 + i;
        const r = Math.floor(v / 16);
        const c = v % 16;
        editedPos[i * 3] = ((c / 15) * 2 - 1) * 0.75;
        editedPos[i * 3 + 1] = ((r / 15) * 2 - 1) * 0.75 + 0.35;
        editedPos[i * 3 + 2] = 0;
        editedNorm[i * 3] = 0;
        editedNorm[i * 3 + 1] = 0;
        editedNorm[i * 3 + 2] = -1;
      }
      assets
        .writeRange(meshHandle, [
          { attribute: 'position', first: 128, values: editedPos },
          { attribute: 'normal', first: 128, values: editedNorm },
        ])
        .unwrap();

      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 1 / 60,
          readbackTicketId: 9102,
        })
        .unwrap();
      const rb2 = (await host.readbackTicket(9102)).unwrap();

      // Verify ZERO GPU buffer destroy/reallocate — updated in place via updateMeshVertices!
      expect(createMeshSpy.mock.calls.length).toBe(createsAfterInit);
      expect(destroyMeshSpy.mock.calls.length).toBe(destroysAfterInit);
      if (updateMeshVerticesSpy !== undefined) {
        expect(updateMeshVerticesSpy.mock.calls.length).toBe(updatesAfterInit + 1);
      }
      // Verify BOTH sharing entities visually changed (top-half darkened + shifted upward).
      const leftDiff = regionMeanAbsDiff(rb1.pixels, rb2.pixels, W, 8, 44, 10, 72);
      const rightDiff = regionMeanAbsDiff(rb1.pixels, rb2.pixels, W, 52, 88, 10, 72);
      expect(leftDiff).toBeGreaterThan(5);
      expect(rightDiff).toBeGreaterThan(5);
      // Updated bounds reflect the +0.35 Y expansion.
      const aabb = assets.read(meshHandle).unwrap().aabb;
      expect(aabb?.[4]).toBeCloseTo(1.1, 4);

      // Frame 3: Failed atomic multi-range edit leaves GPU buffer & rendered pixels identical.
      const bad = assets.writeRange(meshHandle, [
        { attribute: 'position', first: 0, values: Float32Array.of(0, 0, 0) },
        { attribute: 'normal', first: 0, values: Float32Array.of(0, Number.NaN, 1) },
      ]);
      expect(bad.ok).toBe(false);

      const updatesBeforeBad = updateMeshVerticesSpy?.mock.calls.length ?? 0;
      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 2 / 60,
          readbackTicketId: 9103,
        })
        .unwrap();
      const rb3 = (await host.readbackTicket(9103)).unwrap();
      expect(createMeshSpy.mock.calls.length).toBe(createsAfterInit);
      if (updateMeshVerticesSpy !== undefined) {
        expect(updateMeshVerticesSpy.mock.calls.length).toBe(updatesBeforeBad);
      }
      expect(regionMeanAbsDiff(rb2.pixels, rb3.pixels, W, 0, W, 0, H)).toBeLessThan(0.5);

      // Frame 4: Topology change (4x4 grid, 16 vertices) triggers clean full fallback replacement.
      assets.replace(meshHandle, buildQuadGrid(4, 4, 0.75)).unwrap();
      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 3 / 60,
          readbackTicketId: 9104,
        })
        .unwrap();
      const rb4 = (await host.readbackTicket(9104)).unwrap();
      expect(createMeshSpy.mock.calls.length).toBe(createsAfterInit + 1);
      expect(destroyMeshSpy.mock.calls.length).toBe(destroysAfterInit + 1);
      // Both entities are bright again with front-facing normals on the replaced mesh.
      expect(regionStats(rb4.pixels, W, 8, 44, 24, 72).meanR).toBeGreaterThan(40);
      expect(regionStats(rb4.pixels, W, 52, 88, 24, 72).meanR).toBeGreaterThan(40);

      // Frame 5: Release caller handle + despawn last readers frees GPU storage cleanly.
      const destroysBeforeRetire = destroyMeshSpy.mock.calls.length;
      assets.release(meshHandle).unwrap();
      world.despawn(entityLeft);
      world.despawn(entityRight);
      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 4 / 60,
          readbackTicketId: 9105,
        })
        .unwrap();
      const rb5 = (await host.readbackTicket(9105)).unwrap();
      expect(destroyMeshSpy.mock.calls.length).toBeGreaterThan(destroysBeforeRetire);
      // Both red meshes are gone from the framebuffer; only neutral/blue clear background remains.
      const left5 = regionStats(rb5.pixels, W, 8, 44, 24, 72);
      const right5 = regionStats(rb5.pixels, W, 52, 88, 24, 72);
      expect(left5.meanR - left5.meanB).toBeLessThan(2);
      expect(right5.meanR - right5.meanB).toBeLessThan(2);
      expect(regionMeanAbsDiff(rb4.pixels, rb5.pixels, W, 8, 88, 24, 72)).toBeGreaterThan(10);
    } finally {
      host.dispose();
      kernel.dispose();
      assets.dispose();
    }
  });

  it('preserves mesh COLOR_0 vertex colors on triplanar and diffuseTransmission standard material variants on GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const greenMesh = assets
        .createOwned(buildQuadGrid(3, 3, 0.75, [0.05, 0.75, 0.08, 1]))
        .unwrap();
      const flatNormalTex = assets
        .createOwned({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array([128, 128, 255, 255]),
        })
        .unwrap();
      const triplanarMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.9,
            metallic: 0,
            normalTexture: flatNormalTex,
            triplanar: { space: 'world', scale: 0.35, sharpness: 4 },
          }),
        )
        .unwrap();
      const dtMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.9,
            metallic: 0,
            diffuseTransmission: 0.35,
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
            castShadow: false,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 12,
          },
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-1.15, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: greenMesh } },
          { component: MeshRenderer, data: { materials: [triplanarMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([1.15, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: greenMesh } },
          { component: MeshRenderer, data: { materials: [dtMat] } },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4.2]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (50 * Math.PI) / 180, aspect: 1, near: 0.1, far: 50 }),
              clearColor: new Float32Array([0.02, 0.02, 0.04, 1]),
            },
          },
        )
        .unwrap();

      const W = 96;
      const H = 96;
      host
        .renderWorld(world, {
          width: W,
          height: H,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 0,
          readbackTicketId: 9201,
        })
        .unwrap();
      const rb = (await host.readbackTicket(9201)).unwrap();
      const leftStats = regionStats(rb.pixels, W, 12, 40, 28, 68);
      const rightStats = regionStats(rb.pixels, W, 56, 84, 28, 68);

      // Both quads have linear green COLOR_0 [0.05, 0.75, 0.08] with white baseColor [1, 1, 1].
      // Without vertexColors propagation, both render neutral white/gray (meanG ~= meanR ~= meanB).
      expect(leftStats.meanG).toBeGreaterThan(80);
      expect(leftStats.meanG).toBeGreaterThan(leftStats.meanR * 1.8);
      expect(leftStats.meanG).toBeGreaterThan(leftStats.meanB * 1.8);
      expect(rightStats.meanG).toBeGreaterThan(80);
      expect(rightStats.meanG).toBeGreaterThan(rightStats.meanR * 1.8);
      expect(rightStats.meanG).toBeGreaterThan(rightStats.meanB * 1.8);
    } finally {
      host.dispose();
      kernel.dispose();
      assets.dispose();
    }
  });
});

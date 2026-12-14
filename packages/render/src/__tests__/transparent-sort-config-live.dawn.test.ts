import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { Transform } from '@forgeax/engine-scene';
import { RenderQueue } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { EcsSceneSource } from '../kernel/ecs-scene-source';
import { Materials, STRAIGHT_ALPHA_BLEND } from '../materials';
import {
  setTransparentSortConfig,
  TRANSPARENT_SORT_MODE_DISTANCE,
  TRANSPARENT_SORT_MODE_LAYER_Y,
  TRANSPARENT_SORT_MODE_LAYER_YZ,
  TRANSPARENT_SORT_MODE_LAYER_Z,
} from '../systems/transparent-sort-config';

function buildCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

function readCenterRgba(
  pixels: Uint8Array,
  size: number,
): readonly [number, number, number, number] {
  const half = size >>> 1;
  const off = (half * size + half) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

describe('GAP-1: TransparentSortConfig live ECS -> FXK1 header byte 56 -> Dawn GPU draw order', () => {
  it('flips GPU blended pixel colors across layer-z, layer-y, layer-yz, and distance on 0-op frames', async () => {
    const wasmMod = (await ensureReady()) as unknown as WasmWgpuKernelModule;
    const kernel = await WasmWgpuRenderKernel.createForCanvas(wasmMod, null, 'webgpu');
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const ecsSource = EcsSceneSource.create(renderer).unwrap();
    const size = 64;

    try {
      const assets = new AssetRegistry();
      // Large 3.5x3.5 flat slabs so both quads overlap screen center (32, 32) even with +/-0.30 Y offsets.
      const slabMesh = assets.create(createBoxGeometry(3.5, 3.5, 0.02).unwrap()).unwrap();
      const redMat = assets
        .create(
          Materials.unlit([1.0, 0.0, 0.0, 0.85], {
            queue: RenderQueue.Transparent,
            renderState: {
              blend: STRAIGHT_ALPHA_BLEND,
              depthWriteEnabled: false,
              cullMode: 'none',
            },
          }),
        )
        .unwrap();
      const blueMat = assets
        .create(
          Materials.unlit([0.0, 0.0, 1.0, 0.85], {
            queue: RenderQueue.Transparent,
            renderState: {
              blend: STRAIGHT_ALPHA_BLEND,
              depthWriteEnabled: false,
              cullMode: 'none',
            },
          }),
        )
        .unwrap();

      const world = new World({ assets });
      // Red slab: higher Y (+0.30), larger Z (+0.20, closer to +Z camera).
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0.3, 0.2] } },
          { component: MeshFilter, data: { assetHandle: slabMesh } },
          { component: MeshRenderer, data: { materials: [redMat] } },
        )
        .unwrap();
      // Blue slab: lower Y (-0.30), smaller Z (-0.80, farther from +Z camera).
      world
        .spawn(
          { component: Transform, data: { pos: [0, -0.3, -0.8] } },
          { component: MeshFilter, data: { assetHandle: slabMesh } },
          { component: MeshRenderer, data: { materials: [blueMat] } },
        )
        .unwrap();

      let ticket = 9100;
      const renderAndSample = async (eyeZ: number) => {
        const syncRes = ecsSource.sync(world);
        expect(syncRes.ok).toBe(true);
        const cam = buildCamera([0, 0, eyeZ], [0, 0, -0.3]);
        const tid = ticket++;
        renderer
          .renderExternalSceneFrame({
            width: size,
            height: size,
            camera: {
              ...cam,
              position: [0, 0, eyeZ],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            hasTransparent: true,
            readbackTicketId: tid,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(tid)).unwrap();
        return { rgba: readCenterRgba(rb.pixels, size), stats: ecsSource.lastSyncStats };
      };

      // Frame 1: Mode 0 = layer-z (ascending posZ: Blue -0.8 drawn first, Red +0.2 drawn on top -> Red dominant).
      setTransparentSortConfig(world, {
        mode: TRANSPARENT_SORT_MODE_LAYER_Z,
        yzAlpha: 1.0,
      }).unwrap();
      const f1 = await renderAndSample(4.0);
      expect(f1.rgba[0]).toBeGreaterThan(f1.rgba[2] + 80);

      // Frame 2: Dynamic switch to Mode 1 = layer-y with ZERO entity/transform edits!
      // Ascending -footY => higher Y (Red +0.3) drawn first, lower Y (Blue -0.3) drawn on top -> Blue dominant!
      setTransparentSortConfig(world, {
        mode: TRANSPARENT_SORT_MODE_LAYER_Y,
        yzAlpha: 1.0,
      }).unwrap();
      const f2 = await renderAndSample(4.0);
      expect(f2.stats.upserts).toBe(0);
      expect(f2.stats.dirtyTransforms).toBe(0);
      expect(f2.rgba[2]).toBeGreaterThan(f2.rgba[0] + 80);

      // Frame 3: Dynamic switch to Mode 2 = layer-yz (yzAlpha = 1.0) on 0-op frame -> Red (+0.5 > -1.1) on top!
      setTransparentSortConfig(world, {
        mode: TRANSPARENT_SORT_MODE_LAYER_YZ,
        yzAlpha: 1.0,
      }).unwrap();
      const f3 = await renderAndSample(4.0);
      expect(f3.stats.upserts).toBe(0);
      expect(f3.stats.dirtyTransforms).toBe(0);
      expect(f3.rgba[0]).toBeGreaterThan(f3.rgba[2] + 80);

      // Frame 4: Keep Mode 2 = layer-yz, flip yzAlpha to -2.0 on 0-op frame -> Blue (-0.3 + 1.6 = +1.3 > -0.1) on top!
      setTransparentSortConfig(world, {
        mode: TRANSPARENT_SORT_MODE_LAYER_YZ,
        yzAlpha: -2.0,
      }).unwrap();
      const f4 = await renderAndSample(4.0);
      expect(f4.stats.upserts).toBe(0);
      expect(f4.stats.dirtyTransforms).toBe(0);
      expect(f4.rgba[2]).toBeGreaterThan(f4.rgba[0] + 80);

      // Frame 5 & 6: Dynamic switch to Mode 3 = distance (back-to-front by camera distance).
      // From eyeZ = +4.0, Red (+0.2) is closer -> Red on top; from eyeZ = -4.0, Blue (-0.8) is closer -> Blue on top!
      setTransparentSortConfig(world, {
        mode: TRANSPARENT_SORT_MODE_DISTANCE,
        yzAlpha: 1.0,
      }).unwrap();
      const f5 = await renderAndSample(4.0);
      expect(f5.rgba[0]).toBeGreaterThan(f5.rgba[2] + 80);
      const f6 = await renderAndSample(-4.0);
      expect(f6.rgba[2]).toBeGreaterThan(f6.rgba[0] + 80);
    } finally {
      ecsSource.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});

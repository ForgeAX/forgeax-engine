// Dual-backend E2E verification for `createKernelRenderer` + automatic `AssetRegistry` sync
// (MeshAsset / MaterialAsset / TextureAsset + live revision re-upload) + automatic ECS component
// RenderPath feature synchronization (Atmosphere, AmbientOcclusion -> GTAO, ScreenSpaceReflection -> SSR).

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  AmbientOcclusion,
  Atmosphere,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  orthographic,
  perspective,
  ScreenSpaceReflection,
  Skylight,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createKernelRenderer } from '../createKernelRenderer';

describe('createKernelRenderer zero-boilerplate ECS + AssetRegistry + RenderPath cutover (Dawn WebGPU)', () => {
  it('renders a 56-sphere Bevy PBR metallic-roughness grid + unlit sphere with zero manual mesh/material registration', async () => {
    const renderer = (
      await createKernelRenderer(null, {
        renderBackend: 'webgpu',
        width: 160,
        height: 90,
        shadowMapSize: 256,
      })
    ).unwrap();
    const world = new World({ assets: renderer.assets });

    try {
      const sphereHandle = renderer.assets.create(createPrimitiveMesh('sphere').unwrap()).unwrap();
      const gold: [number, number, number, number] = [1.0, 0.847, 0.569, 1.0];
      for (let y = -2; y <= 2; y++) {
        for (let x = -5; x <= 5; x++) {
          const mat = renderer.assets
            .create(
              Materials.standard({
                baseColor: gold,
                metallic: (y + 2) / 4,
                roughness: (x + 5) / 10,
              }),
            )
            .unwrap();
          world.spawn(
            { component: Transform, data: { pos: new Float32Array([x, y + 0.5, 0]) } },
            { component: MeshFilter, data: { assetHandle: sphereHandle } },
            { component: MeshRenderer, data: { materials: [mat] } },
          );
        }
      }
      const unlitMat = renderer.assets.create(Materials.unlit(gold)).unwrap();
      world.spawn(
        { component: Transform, data: { pos: new Float32Array([-5, -2.5, 0]) } },
        { component: MeshFilter, data: { assetHandle: sphereHandle } },
        { component: MeshRenderer, data: { materials: [unlitMat] } },
      );
      world.spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -0.7, -0.7]),
          color: new Float32Array([1, 1, 1]),
          intensity: 5,
          castShadow: false,
          mapSize: 256,
        },
      });
      world.spawn({
        component: Skylight,
        data: { color: new Float32Array([0.2, 0.22, 0.25]), intensity: 0.6 },
      });
      world.spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 8]) } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -7.11, right: 7.11, bottom: -4, top: 4 }),
            clearColor: new Float32Array([0.02, 0.02, 0.04, 1]),
          },
        },
      );

      const img = (await renderer.readback(world)).unwrap();
      expect(img.width).toBe(160);
      expect(img.height).toBe(90);

      let litWarmPixels = 0;
      for (let i = 0; i < img.pixels.length; i += 4) {
        const r = img.pixels[i] ?? 0;
        const g = img.pixels[i + 1] ?? 0;
        const b = img.pixels[i + 2] ?? 0;
        if (r > 70 && r >= g && r > b + 10) litWarmPixels++;
      }
      expect(litWarmPixels).toBeGreaterThan(800);
      expect(renderer.host.ecsSource.lastSyncStats.trackedEntities).toBe(56);
    } finally {
      renderer.dispose();
    }
  });

  it('auto-drives AtmosphereSky, GTAO, and SSR from ECS components and re-uploads live material revisions', async () => {
    const renderer = (
      await createKernelRenderer(null, {
        renderBackend: 'webgpu',
        width: 96,
        height: 96,
        shadowMapSize: 256,
        renderPlugins: [standard3dBrowserPlugin()],
      })
    ).unwrap();
    const world = new World({ assets: renderer.assets });

    try {
      const boxHandle = renderer.assets.create(createBoxGeometry(1.6, 1.6, 1.6).unwrap()).unwrap();
      const matHandle = renderer.assets
        .create(Materials.standard({ baseColor: [0.92, 0.12, 0.12, 1], roughness: 0.3 }))
        .unwrap();

      world.spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0.4, 4.2]) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: (50 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.01, 0.01, 0.02, 1]),
          },
        },
      );
      world.spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.5, -0.8]),
          color: new Float32Array([1, 1, 1]),
          intensity: 3.0,
          castShadow: false,
          mapSize: 256,
        },
      });
      world.spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      );
      // Spawn ECS effect components — KernelRenderHost must auto-install AtmosphereSky, GTAO, SSR
      world.spawn({ component: Atmosphere, data: {} });
      world.spawn({
        component: AmbientOcclusion,
        data: { enabled: true, radius: 0.7, intensity: 1.2 },
      });
      world.spawn({
        component: ScreenSpaceReflection,
        data: { maxDistance: 10, thickness: 0.08, maxRoughness: 0.5 },
      });

      const redImg = (await renderer.readback(world)).unwrap();
      const graphInfo = renderer.host.inspectGraph();
      const installedIds = graphInfo?.installedFeatures.map((f) => f.name) ?? [];
      expect(installedIds).toContain('kernel.atmosphere-sky');
      expect(installedIds).toContain('kernel.gtao');
      expect(installedIds).toContain('kernel.ssr');

      const centerOff = (48 * 96 + 48) * 4;
      expect(redImg.pixels[centerOff] as number).toBeGreaterThan(
        (redImg.pixels[centerOff + 2] as number) + 40,
      );

      // Mutate MaterialAsset in-place via AssetRegistry.replace -> auto revision re-upload!
      renderer.assets
        .replace(matHandle, Materials.standard({ baseColor: [0.1, 0.2, 0.95, 1], roughness: 0.3 }))
        .unwrap();
      // Mark MeshRenderer entity metadata touched so EcsSceneSource visits upsert row
      const blueImg = (await renderer.readback(world)).unwrap();
      // Even without touching MeshRenderer, asset revision check on tracked handles should update!
      expect(blueImg.pixels[centerOff + 2] as number).toBeGreaterThan(
        (blueImg.pixels[centerOff] as number) + 40,
      );
    } finally {
      renderer.dispose();
    }
  });
});

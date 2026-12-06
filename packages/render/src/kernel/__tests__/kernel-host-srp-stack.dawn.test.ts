// Dual-backend E2E integration test for unified KernelRenderHost + full SRP feature stack
// (AtmosphereSky, GTAO, SSR, VolumetricFog, VFX multi-emitter, DebugDrawSource bridge, TAA, SMAA)
// driving a real ECS World across BOTH Dawn WebGPU (`rhi-replay`) and Native Rust wgpu (Metal).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  createRenderKernel,
  type RenderKernelExecutionTarget,
} from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';

interface BackendFixture {
  readonly kind: 'dawn' | 'native';
  readonly kernel: RenderKernelExecutionTarget;
  dispose(): void;
}

async function createDawnFixture(): Promise<BackendFixture> {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  return {
    kind: 'dawn',
    kernel,
    dispose() {
      kernel.dispose();
    },
  };
}

async function createNativeFixture(): Promise<BackendFixture | undefined> {
  if (!isNativeRenderKernelAvailable()) return undefined;
  const nk = createNativeRenderKernel({ headless: true });
  if (!nk.ok) return undefined;
  return {
    kind: 'native',
    kernel: nk.value,
    dispose() {
      nk.value.dispose();
    },
  };
}

const BACKENDS = [
  { label: 'dawn-rhi-replay', create: createDawnFixture },
  { label: 'native-rust-wgpu', create: createNativeFixture },
] as const;

for (const backend of BACKENDS) {
  describe(`KernelRenderHost full SRP stack E2E [${backend.label}]`, () => {
    it('drives ECS World + AtmosphereSky + GTAO + SSR + VolFog + VFX + DebugDrawSource + TAA + SMAA cleanly', async () => {
      const fixture = await backend.create();
      if (!fixture) return;

      const host = KernelRenderHost.create(fixture.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });

      try {
        const boxAsset = createBoxGeometry(1, 1, 1).unwrap();
        const boxHandle = assets.create(boxAsset).unwrap();
        const floorMatHandle = assets
          .create(
            Materials.standard({
              baseColor: [0.35, 0.4, 0.48, 1],
              roughness: 0.12,
              metallic: 0.1,
            }),
          )
          .unwrap();
        const heroMatHandle = assets
          .create(
            Materials.standard({
              baseColor: [0.85, 0.2, 0.18, 1],
              roughness: 0.35,
              metallic: 0.05,
            }),
          )
          .unwrap();
        host
          .registerMesh({
            key: Number(boxHandle),
            vertices: boxAsset.vertices,
            indices: boxAsset.indices,
          })
          .unwrap();
        host
          .registerMaterial({
            key: Number(floorMatHandle),
            baseColor: [0.35, 0.4, 0.48, 1],
            roughness: 0.12,
            metallic: 0.1,
          })
          .unwrap();
        host
          .registerMaterial({
            key: Number(heroMatHandle),
            baseColor: [0.85, 0.2, 0.18, 1],
            roughness: 0.35,
            metallic: 0.05,
          })
          .unwrap();

        // Install complete unified SRP feature stack through KernelRenderHost first-class API
        host.enableAtmosphereSky({ sunDirection: [0.4, 0.6, -0.7], sunIntensity: 2.0 }).unwrap();
        host.enableGtao({ radius: 0.6, intensity: 1.1 }).unwrap();
        host.enableSsr({ maxDistance: 12, maxRoughness: 0.45, intensity: 0.9 }).unwrap();
        host.enableVolumetricFog({ density: 0.02, far: 40 }).unwrap();
        const vfx = host.enableVfx({ maxParticles: 64, gravity: [0, 0.2, 0] }).unwrap();
        vfx.addEmitter({
          position: [0.8, 0.8, 0],
          velocity: [0, 0.4, 0],
          color: [1, 0.85, 0.2, 1],
          size: 0.2,
          lifetime: 1.5,
          ratePerSecond: 60,
        });
        host.enableTaa({ blendFactor: 0.8 }).unwrap();
        host.enableSmaa({ outputFormat: 'rgba8unorm' }).unwrap();

        // Bind DebugDrawSource-compatible batch producer
        const dbgBytes = new Uint8Array(2 * 16);
        const dv = new DataView(dbgBytes.buffer);
        dv.setFloat32(0, -1.2, true);
        dv.setFloat32(4, 1.1, true);
        dv.setFloat32(8, 0, true);
        dbgBytes.set([0, 255, 128, 255], 12);
        dv.setFloat32(16, 1.2, true);
        dv.setFloat32(20, 1.1, true);
        dv.setFloat32(24, 0, true);
        dbgBytes.set([0, 255, 128, 255], 28);
        host
          .bindOverlayLineSource({
            take: () => ({ bytes: dbgBytes, vertexCount: 2 }),
          })
          .unwrap();

        // Spawn ECS Camera, DirectionalLight, Floor, and Hero Box
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 1.6, 5.2]) } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: (50 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
                clearColor: new Float32Array([0.02, 0.03, 0.05, 1]),
              },
            },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.4, -0.6, 0.7]),
              color: new Float32Array([1, 0.95, 0.88]),
              intensity: 2.5,
              castShadow: true,
              cascadeCount: 1,
              mapSize: 256,
              shadowDistance: 16,
            },
          })
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, -0.25, 0]),
                scale: new Float32Array([8, 0.5, 8]),
              },
            },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [floorMatHandle] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0.5, 0]),
                quat: new Float32Array([0, 0.3, 0, 0.9539]),
                scale: new Float32Array([1, 1, 1]),
              },
            },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [heroMatHandle] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        for (let f = 0; f < 4; f++) {
          host
            .renderWorld(world, {
              width: 96,
              height: 96,
              deltaSeconds: 1 / 60,
              elapsedSeconds: f / 60,
              ...(f === 3 ? { readbackTicketId: 3101 } : {}),
            })
            .unwrap();
        }

        const graphInfo = host.inspectGraph();
        expect(graphInfo).toBeDefined();
        expect(graphInfo?.installedFeatures.length).toBeGreaterThanOrEqual(8);

        const img = (await host.readbackTicket(3101)).unwrap();
        expect(img.width).toBe(96);
        expect(img.height).toBe(96);
        // Verify non-blank multi-feature image with lit sky at top AND red hero geometry near center
        let nonBlack = 0;
        let redDominant = 0;
        for (let i = 0; i < img.pixels.length; i += 4) {
          const r = img.pixels[i] ?? 0;
          const g = img.pixels[i + 1] ?? 0;
          const b = img.pixels[i + 2] ?? 0;
          if (r > 10 || g > 10 || b > 10) {
            nonBlack++;
          }
          if (r > g + 25 && r > b + 25) {
            redDominant++;
          }
        }
        expect(nonBlack).toBeGreaterThan(96 * 96 * 0.7);
        expect(redDominant).toBeGreaterThan(25);
      } finally {
        host.dispose();
        fixture.dispose();
      }
    });
  });
}

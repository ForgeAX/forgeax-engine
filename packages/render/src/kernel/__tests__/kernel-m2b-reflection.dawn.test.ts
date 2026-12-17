// Wave M2B-2 Dawn Metal GPU E2E parity tests for PlanarReflection, CubeCamera, and ReflectionProbe
// on KernelRenderHost + PlanarReflectionKernelFeature:
//   1. PlanarReflection captures mirrored emissive hero geometry above a smooth floor and
//      composites measurable reflected radiance onto floor pixels vs no-PlanarReflection baseline.
//   2. CubeCamera & ReflectionProbe execute 6-face GPU captures, asynchronously promote GGX PMREM
//      cubemaps, and bind the active probe cubemap into KernelRenderHost IBL cleanly.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { CUBE_CAMERA_UPDATE_ONCE, CubeCamera } from '../../components/cube-camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PlanarReflection } from '../../components/planar-reflection';
import { REFLECTION_PROBE_UPDATE_ONCE, ReflectionProbe } from '../../components/reflection-probe';
import { Skylight } from '../../components/skylight';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel as createDawnKernel } from './owned-kernel.fixture';

function measureLowerHalfRedness(pixels: Uint8Array, width: number, height: number): number {
  let redScore = 0;
  let count = 0;
  const startY = Math.floor(height * 0.55);
  const endY = Math.floor(height * 0.92);
  const startX = Math.floor(width * 0.25);
  const endX = Math.floor(width * 0.75);
  for (let y = startY; y < endY; y++) {
    for (let x = startX; x < endX; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      redScore += Math.max(0, r - Math.max(g, b));
      count += 1;
    }
  }
  return count > 0 ? redScore / count : 0;
}

describe('KernelRenderHost Wave M2B-2 Planar & Cube Reflections [dawn-metal-gpu]', () => {
  it('captures and composites PlanarReflection onto a mirror floor on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const mirrorFloorMat = assets
        .create(
          Materials.standard({
            baseColor: [0.08, 0.1, 0.14, 1],
            roughness: 0.03,
            metallic: 0.9,
          }),
        )
        .unwrap();
      const brightRedMat = assets
        .create(
          Materials.standard({
            baseColor: [1.0, 0.05, 0.04, 1],
            emissive: [2.4, 0.06, 0.04],
            roughness: 0.4,
            metallic: 0.0,
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.8, -0.4]),
            color: new Float32Array([1, 1, 1]),
            intensity: 1.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.15, 0.2, 0.3]), intensity: 0.4 },
        })
        .unwrap();
      // Mirror floor top surface lies exactly on y = 0.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, -0.1, 0]),
              scale: new Float32Array([10, 0.2, 10]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mirrorFloorMat] } },
        )
        .unwrap();
      // Emissive red monolith hovering above the mirror plane.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 1.3, 0]),
              scale: new Float32Array([2.2, 1.8, 1.0]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [brightRedMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 1.6, 5.2];
      const target: [number, number, number] = [0, 0.15, 0];
      const camEntity = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (50 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.02, 0.03, 0.05, 1]),
            },
          },
        )
        .unwrap();

      // Baseline without PlanarReflection.
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 4201 }).unwrap();
      const baseImg = (await host.readbackTicket(4201)).unwrap();
      const baseRed = measureLowerHalfRedness(baseImg.pixels, 96, 96);

      // Attach PlanarReflection at y = 0 to the camera.
      world
        .addComponent(camEntity, {
          component: PlanarReflection,
          data: {
            normal: new Float32Array([0, 1, 0]),
            distance: 0,
            clipBias: 0.01,
            resolutionScale: 0.5,
            distanceFadeStartM: 0.35,
            distanceFadeEndM: 0.85,
            angleFadeStartDegrees: 25,
            angleFadeEndDegrees: 40,
            updateIntervalFrames: 1,
          },
        })
        .unwrap();

      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 4202 }).unwrap();
      const reflImg = (await host.readbackTicket(4202)).unwrap();
      const reflRed = measureLowerHalfRedness(reflImg.pixels, 96, 96);

      const status = host.getReflectionStatus();
      expect(status.planarActive).toBe(true);
      expect(status.planarCaptureCount).toBeGreaterThanOrEqual(1);
      expect(status.planarWidth).toBe(48);
      expect(status.planarHeight).toBe(48);
      // Reflected red monolith significantly increases red radiance on the mirror floor.
      expect(reflRed).toBeGreaterThan(baseRed + 15);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('executes 6-face CubeCamera and ReflectionProbe captures and promotes GPU PMREM cubemaps', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 128,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const warmMat = assets
        .create(
          Materials.standard({
            baseColor: [0.95, 0.55, 0.15, 1],
            emissive: [1.2, 0.6, 0.1],
            roughness: 0.3,
          }),
        )
        .unwrap();
      const metalSphereMat = assets
        .create(
          Materials.standard({
            baseColor: [0.9, 0.9, 0.95, 1],
            roughness: 0.1,
            metallic: 1.0,
          }),
        )
        .unwrap();

      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.4, 0.55, 0.8]), intensity: 0.8 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([3, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [warmMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, 0]), scale: new Float32Array([1.8, 1.8, 1.8]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [metalSphereMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          {
            component: CubeCamera,
            data: {
              near: 0.1,
              far: 50,
              updateIntent: CUBE_CAMERA_UPDATE_ONCE,
              faceBudget: 6,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          {
            component: ReflectionProbe,
            data: {
              halfExtents: new Float32Array([12, 12, 12]),
              priority: 2,
              intensity: 1.4,
              resolution: 32,
              updateIntent: REFLECTION_PROBE_UPDATE_ONCE,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0.4, 3.2]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.2, 0.32, 0.5, 1]),
            },
          },
        )
        .unwrap();

      // First render captures CubeCamera faces and advances the GPU ReflectionProbe by one bounded step.
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 4203 }).unwrap();
      (await host.readbackTicket(4203)).unwrap();

      // Advance bounded per-frame probe capture/PMREM steps and let async CubeCamera readbacks settle.
      for (let i = 0; i < 40; i++) {
        const st = host.getReflectionStatus();
        if (st.cubeCaptures.every((c) => c.completedGeneration >= 1)) break;
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
        await new Promise((r) => setTimeout(r, 15));
      }

      const status = host.getReflectionStatus();
      expect(status.cubeCaptures.length).toBe(2);
      for (const cap of status.cubeCaptures) {
        expect(cap.capturedFaceMask).toBe(0x3f);
        expect(cap.completedGeneration).toBeGreaterThanOrEqual(1);
        expect(cap.textureId).toBeDefined();
      }
      expect(status.activeProbeTextureId).toBeDefined();

      // Render a subsequent frame consuming the live promoted ReflectionProbe PMREM cubemap.
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 4204 }).unwrap();
      const litImg = (await host.readbackTicket(4204)).unwrap();
      let litPixels = 0;
      for (let i = 0; i < litImg.pixels.length; i += 4) {
        if (
          (litImg.pixels[i] ?? 0) + (litImg.pixels[i + 1] ?? 0) + (litImg.pixels[i + 2] ?? 0) >
          20
        ) {
          litPixels += 1;
        }
      }
      expect(litPixels).toBeGreaterThan(200);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('binds two simultaneous ReflectionProbes into one PMREM texture array with per-pixel box projection on Forward and Deferred paths', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 128,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const chromeMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            metallic: 1.0,
            roughness: 0.05,
          }),
        )
        .unwrap();
      const redEmitter = assets
        .create(
          Materials.standard({
            baseColor: [0, 0, 0, 1],
            emissive: [4.0, 0.1, 0.1],
            roughness: 1,
          }),
        )
        .unwrap();
      const blueEmitter = assets
        .create(
          Materials.standard({
            baseColor: [0, 0, 0, 1],
            emissive: [0.1, 0.1, 4.0],
            roughness: 1,
          }),
        )
        .unwrap();

      // Dark global Skylight so reflections come strictly from the two local ReflectionProbes.
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.02, 0.02, 0.02]), intensity: 0.02 },
        })
        .unwrap();

      // Left room (x < 0): wide red emissive wall BEHIND the main camera (z = 10)
      // covering the box-projected reflection ray (-9, 0, 10) from the left chrome receiver.
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([-7, 0, 10.0]), scale: new Float32Array([12, 12, 0.2]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [redEmitter] } },
        )
        .unwrap();
      // Right room (x > 0): wide blue emissive wall BEHIND the main camera (z = 10)
      // covering the box-projected reflection ray (+9, 0, 10) from the right chrome receiver.
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([7, 0, 10.0]), scale: new Float32Array([12, 12, 0.2]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [blueEmitter] } },
        )
        .unwrap();

      // Two chrome receivers at x = -4 (inside red probe) and x = +4 (inside blue probe).
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([-4, 0, 0]), scale: new Float32Array([2.2, 2.2, 0.5]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [chromeMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([4, 0, 0]), scale: new Float32Array([2.2, 2.2, 0.5]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [chromeMat] } },
        )
        .unwrap();

      // Probe B (right, blue room, boxProjection = true, non-overlapping X bounds [+0.5, +7.5])
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([4, 0, 1.0]) } },
          {
            component: ReflectionProbe,
            data: {
              halfExtents: new Float32Array([3.5, 4.0, 10.0]),
              priority: 2,
              intensity: 1.5,
              boxProjection: true,
              resolution: 32,
              updateIntent: REFLECTION_PROBE_UPDATE_ONCE,
            },
          },
        )
        .unwrap();
      // Probe A (left, red room, boxProjection = true, non-overlapping X bounds [-7.5, -0.5])
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-4, 0, 1.0]) } },
          {
            component: ReflectionProbe,
            data: {
              halfExtents: new Float32Array([3.5, 4.0, 10.0]),
              priority: 2,
              intensity: 1.5,
              boxProjection: true,
              resolution: 32,
              updateIntent: REFLECTION_PROBE_UPDATE_ONCE,
            },
          },
        )
        .unwrap();

      // Main camera at z = 8 looking toward -Z; red/blue walls at z = 10 stay behind the camera.
      const cam = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 8.0]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 2, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.02, 0.02, 0.02, 1]),
            },
          },
        )
        .unwrap();
      expect(cam).toBeDefined();

      // Each frame completes at most one probe capture face or PMREM filter step so Frame 0
      // stays bounded; two 32x32 probes settle within 60 frames (2 * (6 capture + 24 filter)).
      host.renderWorld(world, { width: 128, height: 64, readbackTicketId: 4301 }).unwrap();
      (await host.readbackTicket(4301)).unwrap();
      expect(host.getReflectionStatus().activeProbeCount).toBe(0);
      for (let frame = 1; frame < 70; frame++) {
        host.renderWorld(world, { width: 128, height: 64 }).unwrap();
        if (host.getReflectionStatus().activeProbeCount === 2) break;
      }

      const status = host.getReflectionStatus();
      expect(status.activeProbeCount).toBe(2);
      expect(status.probeTable?.rows.length).toBe(2);
      expect(status.pmremArrays?.classes.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(status.pmremArrays?.classes[0]?.leasedLayers).toBe(2);

      // Verify both Forward and Deferred render paths sample both distinct probe array layers simultaneously.
      for (const [idx, renderPath] of (['forward', 'deferred'] as const).entries()) {
        const ticket = 4302 + idx;
        host
          .renderWorld(world, {
            width: 128,
            height: 64,
            renderPath,
            readbackTicketId: ticket,
          })
          .unwrap();
        const img = (await host.readbackTicket(ticket)).unwrap();
        const sampleBox = (cx: number, cy: number) => {
          let r = 0;
          let b = 0;
          let n = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const off = ((cy + dy) * 128 + (cx + dx)) * 4;
              r += img.pixels[off] ?? 0;
              b += img.pixels[off + 2] ?? 0;
              n += 1;
            }
          }
          return { r: r / n, b: b / n };
        };
        const left = sampleBox(35, 32);
        const right = sampleBox(93, 32);
        expect(
          left.r,
          `${renderPath} left chrome box should reflect red probe (got R=${left.r.toFixed(1)}, B=${left.b.toFixed(1)})`,
        ).toBeGreaterThan(left.b + 20);
        expect(
          right.b,
          `${renderPath} right chrome box should reflect blue probe (got R=${right.r.toFixed(1)}, B=${right.b.toFixed(1)})`,
        ).toBeGreaterThan(right.r + 20);
      }
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});

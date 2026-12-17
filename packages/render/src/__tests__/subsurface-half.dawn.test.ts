// Restored from 9f09ae2490~1 & adapted to live KernelRenderHost Dawn Metal GPU execution (NO offline cook mock!)
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createSphereGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { Camera, perspective } from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

// Odd dimensions matching 9f09ae2490~1 (35x67) to stress-test half/odd Burley SSS bounds & Compact vs Full GBuffer
const WIDTH = 35;
const HEIGHT = 67;

it.each([
  false,
  true,
])('executes live Deferred Burley SSS on odd 35x67 resolution and preserves profile boundaries & emission (compact=%s)', async (compact) => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });

  try {
    const sphere = assets.create(createSphereGeometry(0.9, 24, 16).unwrap()).unwrap();
    const sssMat = assets
      .create(
        Materials.standard({
          baseColor: [0.92, 0.52, 0.38, 1],
          roughness: 0.45,
          metallic: 0.0,
          profileShapeMm: [9.0, 3.5, 1.8],
          scatterMask: 1.0,
        }),
      )
      .unwrap();
    const emissiveNonSss = assets
      .create(
        Materials.standard({
          baseColor: [0.05, 0.05, 0.05, 1],
          emissiveColor: [0.0, 2.0, 0.0],
          roughness: 0.8,
          scatterMask: 0.0,
        }),
      )
      .unwrap();

    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.8, -0.4, -0.4]),
          color: new Float32Array([1, 0.96, 0.9]),
          intensity: 3.2,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-0.7, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: sphere } },
        { component: MeshRenderer, data: { materials: [sssMat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0.9, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: sphere } },
        { component: MeshRenderer, data: { materials: [emissiveNonSss] } },
      )
      .unwrap();

    const eye: [number, number, number] = [0, 0, 3.4];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: WIDTH / HEIGHT, near: 0.1, far: 50 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
          },
        },
      )
      .unwrap();

    const ticket = compact ? 7102 : 7101;
    host
      .renderWorld(world, {
        width: WIDTH,
        height: HEIGHT,
        renderPath: 'deferred',
        subsurfaceQuality: 'high',
        ...(compact ? { compactGbuffer: true } : { compactGbuffer: false }),
        readbackTicketId: ticket,
      } as never)
      .unwrap();

    const img = (await host.readbackTicket(ticket)).unwrap();
    expect([img.width, img.height]).toEqual([WIDTH, HEIGHT]);
    // Left sphere (SSS skin): warm red/orange diffusion > blue; right sphere: crisp green emission preserved without SSS bleed
    const leftIdx = (Math.floor(HEIGHT / 2) * WIDTH + 9) * 4;
    const rightIdx = (Math.floor(HEIGHT / 2) * WIDTH + 26) * 4;
    expect(img.pixels[leftIdx] ?? 0).toBeGreaterThan(img.pixels[leftIdx + 2] ?? 0);
    expect(img.pixels[rightIdx + 1] ?? 0).toBeGreaterThan(120);
    expect(img.pixels[rightIdx] ?? 0).toBeLessThan(45);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60_000);

// Restored from 9f09ae2490~1 & adapted to live KernelRenderHost Dawn Metal GPU vertex texture displacement
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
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

it('admits explicit-LOD vertex displacement texture sampling in live Tier-1 @group(1) without WebGPU validation errors', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });

  try {
    const heightTex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        mips: { kind: 'none' },
        data: new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]),
      })
      .unwrap();
    const plane = assets.create(createPlaneGeometry(2, 2, 8, 8).unwrap()).unwrap();
    const flatMat = assets.create(Materials.unlit([1, 0.2, 0.1, 1])).unwrap();
    const dispMat = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.2, 0.1, 1],
          roughness: 0.7,
          displacementTexture: heightTex,
          displacementScale: 0.85,
          displacementBias: 0.0,
        }),
      )
      .unwrap();

    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -0.7, -0.7]),
          color: new Float32Array([1, 1, 1]),
          intensity: 3.0,
        },
      })
      .unwrap();
    const meshEnt = world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, -0.6, 0]),
            quat: quat.fromEuler(quat.create(), -1.31, 0, 0, 'XYZ'),
          },
        },
        { component: MeshFilter, data: { assetHandle: plane } },
        { component: MeshRenderer, data: { materials: [flatMat] } },
      )
      .unwrap();
    const eye: [number, number, number] = [0, 0.2, 2.5];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 0.2, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
          },
        },
      )
      .unwrap();

    host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 7301 }).unwrap();
    const flatCenterR = (await host.readbackTicket(7301)).unwrap().pixels[(16 * 32 + 16) * 4] ?? 0;

    world.set(meshEnt, MeshRenderer, { materials: [dispMat] }).unwrap();
    host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 7302 }).unwrap();
    const dispCenterR = (await host.readbackTicket(7302)).unwrap().pixels[(16 * 32 + 16) * 4] ?? 0;

    expect(dispCenterR).toBeGreaterThan(flatCenterR + 40);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60_000);

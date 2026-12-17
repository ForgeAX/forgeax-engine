// Restored from 9f09ae2490~1 & adapted to live KernelRenderHost Dawn Metal GPU Tier-0 <-> Tier-1 material replacement lifecycle
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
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

it('preserves native @group(1) material bind-group layout across Tier-0 -> Tier-1 replacement and return to earlier publication', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });

  try {
    const texGreen = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'srgb',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        mips: { kind: 'none' },
        data: new Uint8Array([0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255]),
      })
      .unwrap();
    const texCoat = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        mips: { kind: 'none' },
        data: new Uint8Array([
          255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255,
        ]),
      })
      .unwrap();

    const matTier0 = assets
      .create(Materials.standard({ baseColor: [0.9, 0.02, 0.02, 1], roughness: 1.0 }))
      .unwrap();
    const matTier1 = assets
      .create(
        Materials.standard({
          staticSwitches: { clearcoat: true },
          baseColor: [1, 1, 1, 1],
          baseColorTexture: texGreen,
          clearcoat: 1.0,
          clearcoatTexture: texCoat,
          clearcoatRoughnessTexture: texCoat,
        }),
      )
      .unwrap();

    const box = assets.create(createBoxGeometry(1.8, 1.8, 1.8).unwrap()).unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -0.3, -0.95]),
          color: new Float32Array([1, 1, 1]),
          intensity: 2.8,
        },
      })
      .unwrap();
    const ent = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [matTier0] } },
      )
      .unwrap();
    const eye: [number, number, number] = [0, 0, 3.2];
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
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
          },
        },
      )
      .unwrap();

    // Frame 1: Tier-0 red
    host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 7401 }).unwrap();
    const px1 = (await host.readbackTicket(7401)).unwrap().pixels;
    const cIdx = (16 * 32 + 16) * 4;
    expect(px1[cIdx] ?? 0).toBeGreaterThan(100);
    expect(px1[cIdx + 1] ?? 0).toBeLessThan(50);

    // Frame 2: Replace with Tier-1 extended clearcoat green
    world.set(ent, MeshRenderer, { materials: [matTier1] }).unwrap();
    host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 7402 }).unwrap();
    const px2 = (await host.readbackTicket(7402)).unwrap().pixels;
    expect(px2[cIdx + 1] ?? 0).toBeGreaterThan(100);

    // Frame 3: Return to original Tier-0 publication — must match Frame 1 bit-for-bit without BGL mismatch
    world.set(ent, MeshRenderer, { materials: [matTier0] }).unwrap();
    host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 7403 }).unwrap();
    const px3 = (await host.readbackTicket(7403)).unwrap().pixels;
    expect([px3[cIdx], px3[cIdx + 1], px3[cIdx + 2]]).toEqual([
      px1[cIdx],
      px1[cIdx + 1],
      px1[cIdx + 2],
    ]);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60_000);

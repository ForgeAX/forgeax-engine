import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PointLight } from '../../components/point-light';
import { PointLightShadow } from '../../components/point-light-shadow';
import { ShadowParticipation } from '../../components/shadow-participation';
import { Materials } from '../../materials';
import { createKernelRenderHost } from '../kernel-render-host';

const FLAT_QUAT: readonly [number, number, number, number] = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];

function averagePatchLuma(
  pixels: Uint8Array,
  width: number,
  cx: number,
  cy: number,
  halfSize = 2,
): number {
  let sum = 0;
  let count = 0;
  for (let y = cy - halfSize; y <= cy + halfSize; y++) {
    for (let x = cx - halfSize; x <= cx + halfSize; x++) {
      const i = (y * width + x) * 4;
      sum += ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0)) / 3;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

describe.skipIf(!isNativeRenderKernelAvailable())(
  'Wave 7 KernelRenderHost receiveShadow parity (Metal GPU)',
  () => {
    it('toggles ShadowParticipation.receive on DirectionalLight shadows', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const assets = new AssetRegistry();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(16, 16, 1, 1).unwrap()).unwrap();
        const cube = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
        const whiteMat = assets
          .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1 }))
          .unwrap();
        const casterMat = assets
          .create(
            Materials.standard({ baseColor: [0.8, 0.2, 0.2, 1], metallic: 0, roughness: 0.8 }),
          )
          .unwrap();

        const ground = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0], quat: FLAT_QUAT, scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [whiteMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
          )
          .unwrap();
        // Elevated caster positioned off camera axis so it casts a shadow onto (0, 0, 0)
        // without occluding the camera view of the ground center.
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 2.0, -2.0], quat: [0, 0, 0, 1], scale: [1.6, 1.6, 1.6] },
            },
            { component: MeshFilter, data: { assetHandle: cube } },
            { component: MeshRenderer, data: { materials: [casterMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [0, -Math.SQRT1_2, Math.SQRT1_2],
              color: [1, 1, 1],
              intensity: 3.2,
              castShadow: true,
              shadowDistance: 20,
            },
          })
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 4.5, 0], quat: FLAT_QUAT, scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 40 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        // 1. receive=true -> ground center is inside caster shadow.
        const r1 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 701 });
        if (!r1.ok) throw new Error(`render1 failed: ${JSON.stringify(r1.error)}`);
        const pxOn = (await host.readbackTicket(701)).unwrap().pixels;
        const shadowedLuma = averagePatchLuma(pxOn, 128, 64, 64);

        // 2. receive=false -> ground ignores shadow map and stays fully lit.
        world.set(ground, ShadowParticipation, { cast: false, receive: false }).unwrap();
        const r2 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 702 });
        if (!r2.ok) throw new Error(`render2 failed: ${JSON.stringify(r2.error)}`);
        const pxOff = (await host.readbackTicket(702)).unwrap().pixels;
        const unshadowedLuma = averagePatchLuma(pxOff, 128, 64, 64);

        // 3. receive=true again -> shadow returns.
        world.set(ground, ShadowParticipation, { cast: false, receive: true }).unwrap();
        const r3 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 703 });
        if (!r3.ok) throw new Error(`render3 failed: ${JSON.stringify(r3.error)}`);
        const pxBack = (await host.readbackTicket(703)).unwrap().pixels;
        const reShadowedLuma = averagePatchLuma(pxBack, 128, 64, 64);

        expect(shadowedLuma).toBeLessThan(120);
        expect(unshadowedLuma).toBeGreaterThan(200);
        expect(unshadowedLuma - shadowedLuma).toBeGreaterThan(100);
        expect(reShadowedLuma).toBeLessThan(120);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('toggles ShadowParticipation.receive on PointLight shadows', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const assets = new AssetRegistry();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(16, 16, 1, 1).unwrap()).unwrap();
        const cube = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
        const whiteMat = assets
          .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1 }))
          .unwrap();
        const casterMat = assets
          .create(
            Materials.standard({ baseColor: [0.2, 0.4, 0.8, 1], metallic: 0, roughness: 0.8 }),
          )
          .unwrap();

        const ground = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0], quat: FLAT_QUAT, scale: [1, 1, 1] } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [whiteMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
          )
          .unwrap();
        // Point light at (0, 4, -4), caster halfway at (0, 2, -2) -> casts shadow on (0, 0, 0).
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 2.0, -2.0], quat: [0, 0, 0, 1], scale: [1.4, 1.4, 1.4] },
            },
            { component: MeshFilter, data: { assetHandle: cube } },
            { component: MeshRenderer, data: { materials: [casterMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 4.0, -4.0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: PointLight,
              data: { color: [1, 1, 1], intensity: 120, range: 30 },
            },
            {
              component: PointLightShadow,
              data: { mapSize: 512, farPlane: 30 },
            },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 4.5, 0], quat: FLAT_QUAT, scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 40 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        const r1 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 704 });
        if (!r1.ok) throw new Error(`pt render1 failed: ${JSON.stringify(r1.error)}`);
        const pxOn = (await host.readbackTicket(704)).unwrap().pixels;
        const shadowedLuma = averagePatchLuma(pxOn, 128, 64, 64);

        world.set(ground, ShadowParticipation, { cast: false, receive: false }).unwrap();
        const r2 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 705 });
        if (!r2.ok) throw new Error(`pt render2 failed: ${JSON.stringify(r2.error)}`);
        const pxOff = (await host.readbackTicket(705)).unwrap().pixels;
        const unshadowedLuma = averagePatchLuma(pxOff, 128, 64, 64);

        expect(shadowedLuma).toBeLessThan(120);
        expect(unshadowedLuma).toBeGreaterThan(170);
        expect(unshadowedLuma - shadowedLuma).toBeGreaterThan(80);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

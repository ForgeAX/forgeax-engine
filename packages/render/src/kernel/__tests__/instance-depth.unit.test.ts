import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  DynamicResolution,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_NONE,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';

it.skipIf(!isNativeRenderKernelAvailable())(
  'only real instance members occlude the forward TemporalUpscaler background',
  async () => {
    const width = 160;
    const height = 90;
    const kernel = createNativeRenderKernel({ maxInFlight: 1 }).unwrap();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const cube = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
      const red = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();
      const green = assets.create(Materials.unlit([0, 1, 0, 1])).unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          {
            component: Camera,
            data: {
              fov: 1,
              aspect: width / height,
              near: 0.1,
              far: 100,
              clearColor: [0, 0, 1, 1],
              antialias: ANTIALIAS_TEMPORAL_UPSCALER,
              tonemap: TONEMAP_NONE,
            },
          },
          {
            component: DynamicResolution,
            data: { minScale: 0.5, maxScale: 0.5, targetGpuMs: 16.67 },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -6], scale: [16, 10, 1] } },
          { component: MeshFilter, data: { assetHandle: cube } },
          { component: MeshRenderer, data: { materials: [red] } },
        )
        .unwrap();
      // The holder covers the center but the real foreground member is on the left.
      const transforms = new Float32Array(33 * 16);
      for (let i = 0; i < 33; i++) {
        transforms.set(
          [0.25, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.25, 0, i === 0 ? -0.65 : 10 + i, 0, 0, 1],
          i * 16,
        );
      }
      const holder = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -2], scale: [2, 2, 1] } },
          { component: MeshFilter, data: { assetHandle: cube } },
          { component: MeshRenderer, data: { materials: [green] } },
          { component: Instances, data: { transforms } },
        )
        .unwrap();
      let ticket = 0;
      for (const count of [33, 32, 33]) {
        world.set(holder, Instances, { transforms: transforms.slice(0, 16 * count) }).unwrap();
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'forward',
            mrtGBuffer: true,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        const { pixels } = (await host.readbackTicket(ticket)).unwrap();
        const pixel = (x: number) =>
          Array.from(pixels.slice((45 * width + x) * 4, (45 * width + x) * 4 + 3));
        expect(pixel(80)).toEqual([255, 0, 0]);
        expect(pixel(26)).toEqual([0, 255, 0]);
        expect(host.getExecutedPassNames()).toEqual(
          expect.arrayContaining([
            'standard-depth-prepass',
            'standard-depth-velocity',
            'standard-forward-opaque',
            'standard-gbuffer',
            'temporal-upscaler-reconstruct',
          ]),
        );
      }
    } finally {
      host.dispose();
      kernel.dispose();
    }
  },
);

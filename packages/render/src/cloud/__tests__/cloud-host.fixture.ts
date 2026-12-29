import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { ANTIALIAS_NONE, Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { createOwnedHeadlessKernelWithDevice } from '../../kernel/__tests__/owned-kernel.fixture';
import { cloudSyncPlugin } from '../plugin';

export async function cloudScene(assets: AssetRegistry) {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
  }).unwrap();
  const world = new World({ assets });
  const eye: [number, number, number] = [0, 2, 0];
  const camera = world
    .spawn(
      {
        component: Transform,
        data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [0, 15, -10], [0, 1, 0]) },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100000 }),
          clearColor: [0.02, 0.04, 0.08, 1],
          antialias: ANTIALIAS_NONE,
          bloom: 0,
          exposure: 1,
          tonemap: TONEMAP_NONE,
        },
      },
    )
    .unwrap();
  propagateTransforms(world).unwrap();
  let ticket = 6100;
  return {
    world,
    camera,
    host,
    async draw(width = 96, height = 96) {
      for (let attempt = 0; attempt < 16; attempt++) {
        const id = ++ticket;
        const receipt = host.renderWorld(world, { width, height, readbackTicketId: id }).unwrap();
        const output = await host.readbackTicket(id);
        if (receipt.status === 'ready') return output.unwrap().pixels;
      }
      throw new Error('The volume draw never reached a ready frame receipt');
    },
    status: () => host.getSubsystemsStatus().volumetricCloud,
    view: () => Object.values(host.getSubsystemsStatus().volumetricCloud.feature?.views ?? {})[0],
    async dispose() {
      try {
        const error = await native.popErrorScope();
        if (error) throw error;
      } finally {
        host.dispose();
        assets.dispose();
        kernel.dispose();
      }
    },
  };
}

export function meanRed(pixels: Uint8Array, width: number, start = 0, end = width): number {
  let sum = 0;
  const height = pixels.length / (width * 4);
  for (let y = 0; y < height; y++)
    for (let x = start; x < end; x++) sum += pixels[(y * width + x) * 4] ?? 0;
  return sum / (height * (end - start));
}

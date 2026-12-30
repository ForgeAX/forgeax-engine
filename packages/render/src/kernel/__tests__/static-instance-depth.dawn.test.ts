import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { expect, it, vi } from 'vitest';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight, Instances, Materials, MeshFilter, MeshRenderer } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

async function depthCounts(device: GPUDevice, buffer: GPUBuffer | undefined) {
  if (!buffer) throw new Error('Missing instance depth stream');
  const out = device.createBuffer({ size: 64, usage: 9 });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 288 * 144, out, 0, 64);
    device.queue.submit([encoder.finish()]);
    await out.mapAsync(1);
    const u = new Uint32Array(out.getMappedRange());
    expect([u[0], u[8]]).toEqual([36, 36]);
    return [u[1], u[9]];
  } finally {
    out.destroy();
  }
}

async function uncover(draw: boolean) {
  let stream: GPUBuffer | undefined;
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    validation: true,
    deviceCreated(device) {
      const create = device.createBuffer.bind(device);
      device.createBuffer = (desc) => {
        const buffer = create(desc);
        if (desc.label === 'static-depth.stream') stream = buffer;
        return buffer;
      };
    },
  });
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  try {
    host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();
    host.enableOcclusionCull({ draw: true }).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 10] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, aspect: 2, near: 0.1, far: 100 }),
            clearColor: Float32Array.of(0, 0, 0, 1),
          },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: Float32Array.of(0, 0, -1), intensity: 3, castShadow: true },
      })
      .unwrap();
    const material = assets.create(Materials.standard({ baseColor: [0.9, 0.4, 0.1, 1] })).unwrap();
    const renderer = { component: MeshRenderer, data: { materials: [material] } };
    const tile = assets.create(createBoxGeometry(0.5, 0.5, 0.2).unwrap()).unwrap();
    const wall = assets.create(createBoxGeometry(24, 14, 0.2).unwrap()).unwrap();
    const blocker = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        { component: MeshFilter, data: { assetHandle: wall } },
        renderer,
      )
      .unwrap();
    const mesh = createCurvedIrregularBridgeMesh({ spanSegments: 40, crossSegments: 8 });
    const built = buildClusterLod(mesh, {
      maxClusterTriangles: 48,
      maxGroupClusters: 12,
    });
    if (!built.ok) throw Error('cluster build failed');
    const cl = assets.create({ ...mesh, clusterLod: built.value.bytes }).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, -3], scale: [0.12, 0.12, 0.12] } },
        { component: MeshFilter, data: { assetHandle: cl } },
        renderer,
      )
      .unwrap();
    const transforms = new Float32Array(300 * 16);
    for (let i = 0; i < 300; i++) {
      const x = i < 12 ? 100 : ((i % 20) - 9.5) * 0.8;
      const y = (Math.floor(i / 20) - 7) * 0.65;
      transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1], 16 * i);
    }
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: tile } },
        renderer,
        { component: Instances, data: { transforms } },
      )
      .unwrap();
    async function render(ticket: number) {
      const previous = host.occlusionStatistics();
      host
        .renderWorld(world, {
          width: 256,
          height: 128,
          renderPath: 'deferred',
          cullInstanceDepth: true,
          occludeStaticInstanceDepth: draw,
          clusterLod: {
            enabled: true,
            targetPixelsPerEdge: 1,
            gpuTraversalMode: 'hierarchy-frustum',
            twoPassOcclusion: true,
            compactVisibleReferences: true,
            motionHistoryMode: 'rigid-transform',
          },
          // Casting streams use per-member scene rows shared with the opaque draw list.
          virtualShadowMap: {
            enabled: true,
            clipmapLevels: 3,
            maxPhysicalPages: 64,
            firstLevelExtent: 32,
            maxRasterWindows: 16,
          },
          deltaSeconds: 1 / 60,
          elapsedSeconds: ticket / 60,
          readbackTicketId: ticket,
        })
        .unwrap();
      const pixels = (await host.readbackTicket(ticket)).unwrap().pixels;
      // Color and statistics use separate readbacks. Finish both before requesting the next frame.
      await vi.waitFor(() => expect(host.occlusionStatistics()).not.toBe(previous), {
        timeout: 5000,
      });
      return pixels;
    }
    await render(1);
    expect(stream).toBeUndefined();
    await render(2);
    if (draw) expect(await depthCounts(native, stream)).toEqual([0, 0]);
    world.despawn(blocker).unwrap();
    const pixels = (await render(3)).slice();
    if (draw) expect(await depthCounts(native, stream)).toEqual([0, 288]);
    await render(4);
    if (draw) expect(await depthCounts(native, stream)).toEqual([288, 0]);
    else expect(stream).toBeUndefined();
    expect(host.getExecutedPassNames()).toContain('standard-gbuffer-retest');
    expect(await native.popErrorScope()).toBeNull();
    return pixels;
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

it.skipIf(process.env.FORGEAX_SKIP_DAWN === '1')(
  'recovers static stream depth on the frame a wall disappears alongside clustered geometry',
  async () => {
    const direct = await uncover(false);
    const split = await uncover(true);
    expect(Buffer.from(direct).equals(Buffer.from(split))).toBe(true);
  },
  60000,
);

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  buildFrameModel,
  decodeEncodedVelocityWord,
  decodeTape,
  kernelDeviceRecorder,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TAA,
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_NONE,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('preserves rigid velocity on retry after submit failure, nested batch abort, and multi-view batch', async () => {
  let reject = false;
  const recording = kernelDeviceRecorder();
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    validation: true,
    deviceCreated: recording.observer.deviceCreated,
    submitFault: () => (reject ? { code: 'rejected-velocity-frame' } : undefined),
  });
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    autoSyncAssets: true,
    autoSyncEcsFeatures: true,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const material = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();
    const mainCam = world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: {
            fov: 1,
            aspect: 1,
            near: 0.1,
            far: 100,
            clearColor: [0, 0, 0, 1],
            antialias: ANTIALIAS_TAA,
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    const auxCam = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 2] } },
        {
          component: Camera,
          data: {
            fov: 1,
            aspect: 1,
            near: 0.1,
            far: 100,
            clearColor: [0, 0, 0, 1],
            antialias: ANTIALIAS_NONE,
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    const cube = world
      .spawn(
        { component: Transform, data: { pos: [-0.5, 0, -3] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    let ticket = 500;
    const render = (readVelocity = false, cameraEntity = mainCam) => {
      const textureId = host.getSceneVelocityTextureId();
      const extraReadbacks =
        readVelocity && textureId !== undefined
          ? [{ textureId, ticketId: ++ticket, format: 'r32uint' as const }]
          : undefined;
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return host.renderWorld(world, {
        width: 64,
        height: 64,
        cameraEntity,
        renderPath: 'forward',
        deltaSeconds: 1 / 60,
        extraReadbacks,
      });
    };
    const checkMotion = async (direction: -1 | 0 | 1) => {
      expect(host.getSceneVelocityTextureId()).toBeDefined();
      const pending = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      const receipt = render(true).unwrap();
      expect(receipt.status).toBe('ready');
      (await recording.recorder.frameBoundary()).unwrap();
      const tape = decodeTape((await pending).unwrap().bytes).unwrap();
      const pixels = (await host.readbackTicket(ticket)).unwrap().pixels;
      const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
      let movingPixels = 0;
      for (const word of words) {
        const motion = decodeEncodedVelocityWord(word);
        if (!motion || Math.abs(motion[0]) < 0.01) continue;
        expect(Math.sign(motion[0])).toBe(direction);
        movingPixels++;
      }
      expect(movingPixels > 0).toBe(direction !== 0);
      const model = buildFrameModel(tape);
      const counts = new Map<string, number>();
      for (const p of model.passes) {
        const label = (tape.events[p.beginEventIndex] as { desc?: { label?: string } })?.desc
          ?.label;
        if (label) counts.set(label, model.works.filter((w) => w.passIndex === p.passIndex).length);
      }
      expect(counts.get('standard-depth-prepass')).toBe(direction === 0 ? 1 : 0);
      expect(counts.get('standard-depth-velocity')).toBe(direction === 0 ? 0 : 1);
      expect(counts.get('standard-forward-opaque')).toBe(1);
    };

    // Warmup & stationary baseline
    expect(render().unwrap().status).toBe('ready');
    await checkMotion(0);

    // 1. Move right, inject submit failure, retry -> motion must be preserved (+1)
    world.set(cube, Transform, { pos: [0.5, 0, -3] }).unwrap();
    reject = true;
    const rejected = render();
    expect(rejected.ok).toBe(false);
    reject = false;
    await checkMotion(1);
    await checkMotion(0);

    // 2. Move left, nested batch inner-end + outer-abort, retry -> motion must be preserved (-1)
    world.set(cube, Transform, { pos: [-0.5, 0, -3] }).unwrap();
    host.beginFrameBatch();
    host.beginFrameBatch();
    expect(render().unwrap().status).toBe('ready');
    host.endFrameBatch().unwrap();
    host.abortFrameBatch();
    await checkMotion(-1);
    await checkMotion(0);

    // 3. Multi-view batch: View 1 (TAA) moves right + View 2 (non-TAA) in same batch -> commit settles View 1
    world.set(cube, Transform, { pos: [0.5, 0, -3] }).unwrap();
    host.beginFrameBatch();
    expect(render(false, mainCam).unwrap().status).toBe('ready');
    expect(render(false, auxCam).unwrap().status).toBe('ready');
    host.endFrameBatch().unwrap();
    // Next frame at same position [0.5] must now be stationary (0 moving pixels)
    await checkMotion(0);

    await native.queue.onSubmittedWorkDone();
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    await recording.dispose();
    host.dispose();
    kernel.dispose();
  }
}, 60_000);

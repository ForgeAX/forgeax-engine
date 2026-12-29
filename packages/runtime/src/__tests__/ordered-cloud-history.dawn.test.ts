import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine-render';
import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constantVolume } from './helpers/volume-material';
import {
  countRgbDifferences,
  createGpuRendererFixture,
  readGpuPixels,
} from './post-process-gpu-fixture';

it('submits current cloud transport and history through ordered Forward and Deferred views', {
  timeout: 180_000,
}, async () => {
  cloudSyncPlugin.install();
  const width = 64;
  const height = 48;
  const fixture = await createGpuRendererFixture({ width, height });
  const { renderer, device } = fixture;
  const { assets, material } = await constantVolume(0.0006, [0.0008, 0.0004, 0.0002]);
  const world = new World({ assets });
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    const source = renderer.attach(world).unwrap();
    const cloud = world
      .spawn(
        {
          component: VolumetricCloudLayer,
          data: { material, bottomMeters: 25, thicknessMeters: 2500 },
        },
        { component: VolumetricCloudRendering, data: { mode: 0 } },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, -0.48, -0.87], intensity: 0.15, castShadow: false },
      })
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 100, 0], quat: [0.382683, 0, 0, 0.92388] } },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: width / height, near: 1, far: 20000 },
        },
      )
      .unwrap();
    const mesh = assets.create(createBoxGeometry(80, 80, 80).unwrap()).unwrap();
    const surface = assets.create(Materials.standard({ baseColor: [0.1, 0.6, 0.3, 1] })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 200, -100] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [surface] } },
      )
      .unwrap();

    const draw = async () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawReadyFrame(renderer, { source, geometryLane: 'direct' });
      expect(receipt.presentation).toBe('ready');
      expect(errors).toEqual([]);
      return receipt;
    };
    const history = () =>
      Object.values(renderer.inspect({ fields: ['cloudLayer'] }).cloudLayer ?? {})[0];
    const pixels = () => readGpuPixels(device, fixture.renderTarget, width, height);
    const original = renderer.inspect().profile;

    for (const renderPath of ['forward', 'deferred'] as const) {
      renderer
        .setProfile({ ...original, renderPath, ambientOcclusion: { enabled: false } })
        .unwrap();
      world.set(cloud, VolumetricCloudLayer, { enabled: true, thicknessMeters: 2500 }).unwrap();
      await draw();
      await draw();
      const start = await draw();
      expect(history()?.historyUsed).toBe(true);
      expect(history()?.frame).toBeDefined();
      const phase = history()?.pixelOffset;
      const withCloud = await pixels();

      for (const x of [2, 5, 8]) {
        world.set(camera, Transform, { pos: [x, 100, 0] }).unwrap();
        world.set(cloud, VolumetricCloudRendering, { timeSeconds: x }).unwrap();
        const receipt = await draw();
        expect(
          receipt.graphGeneration,
          JSON.stringify(renderer.inspect({ fields: ['featureGraph'] }).featureGraph),
        ).toBe(start.graphGeneration);
        expect(history()?.historyUsed).toBe(true);
      }
      expect(history()?.pixelOffset).not.toEqual(phase);

      world.set(cloud, VolumetricCloudLayer, { enabled: false }).unwrap();
      await draw();
      expect(history()).toBeUndefined();
      world.set(cloud, VolumetricCloudLayer, { enabled: true }).unwrap();
      await draw();
      expect(history()?.historyUsed).toBe(false);
      expect(history()?.pixelOffset).toEqual([0, 1]);
      const reenabled = await draw();
      expect(history()?.resetReasons).toEqual([]);
      expect(history()?.historyUsed).toBe(true);
      const beforeEdit = await pixels();
      world.set(cloud, VolumetricCloudLayer, { thicknessMeters: 100 }).unwrap();
      expect((await draw()).graphGeneration).toBe(reenabled.graphGeneration);
      const afterEdit = await pixels();
      expect(
        countRgbDifferences(beforeEdit, afterEdit),
        `${renderPath} cloud thickness, first pixel ${beforeEdit.slice(0, 4)} to ${afterEdit.slice(0, 4)}`,
      ).toBeGreaterThan((width * height) / 4);

      world.set(cloud, VolumetricCloudLayer, { enabled: false }).unwrap();
      await draw();
      expect(history()).toBeUndefined();
      expect(countRgbDifferences(withCloud, await pixels())).toBeGreaterThan((width * height) / 4);
    }
  } finally {
    unsubscribe();
    renderer.dispose();
    assets.dispose();
    device.destroy();
  }
});

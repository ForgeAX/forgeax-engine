import { createBoxGeometry } from '@forgeax/engine-geometry';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { constantVolume } from '../../../../runtime/src/__tests__/helpers/volume-material';
import { Camera } from '../../components/camera';
import { MeshFilter, MeshRenderer } from '../../components/index';
import { Materials } from '../../index';
import { VolumetricCloudLayer, VolumetricCloudRendering } from '../component';
import { cloudScene, meanRed } from './cloud-host.fixture';

it('draws the cooked volume in all VRT modes, retires resources and resumes with cold history', async () => {
  const { assets, material } = await constantVolume(0.003, [0.002, 0, 0]);
  const scene = await cloudScene(assets);
  try {
    const clear = meanRed(await scene.draw(), 96);
    expect(scene.status().active).toBe(false);
    const owner = scene.world
      .spawn(
        {
          component: VolumetricCloudLayer,
          data: { material, bottomMeters: 800, thicknessMeters: 2500 },
        },
        { component: VolumetricCloudRendering, data: { disableCompute: true } },
      )
      .unwrap();
    for (const mode of [0, 1, 2, 3, 0]) {
      scene.world.set(owner, VolumetricCloudRendering, { mode }).unwrap();
      const first = await scene.draw();
      const view = scene.view();
      expect(view?.traceSize).toEqual(
        [
          [24, 24],
          [48, 48],
          [24, 24],
          [96, 96],
        ][mode],
      );
      expect(view?.historyUsed).toBe(false);
      expect(view?.path).toBe('raster');
      expect(meanRed(first, 96)).toBeGreaterThan(clear + 30);
      const passNames = scene.host.getExecutedPassNames();
      expect(passNames.filter((name) => name === 'cloud-layer-trace')).toHaveLength(1);
      expect(passNames.includes('cloud-layer-transport')).toBe(mode === 0 || mode === 2);
      expect(passNames).toContain('cloud-layer-resolve');
      await scene.draw();
      expect(scene.view()?.historyUsed).toBe(mode === 0 || mode === 2);
    }
    scene.world.set(owner, VolumetricCloudRendering, { timeSeconds: 2.5 }).unwrap();
    await scene.draw();
    expect(scene.view()?.rendering.timeSeconds).toBe(2.5);
    expect(scene.view()?.historyUsed).toBe(true);
    scene.world.set(owner, VolumetricCloudLayer, { enabled: false }).unwrap();
    expect(meanRed(await scene.draw(), 96)).toBeCloseTo(clear, 2);
    expect(scene.status().feature).toMatchObject({
      active: false,
      programCount: 0,
      historyBytes: 0,
    });
    expect(scene.host.getExecutedPassNames().some((p) => p.startsWith('cloud-'))).toBe(false);
    scene.world.set(owner, VolumetricCloudLayer, { enabled: true }).unwrap();
    await scene.draw();
    expect(scene.view()).toMatchObject({ historyUsed: false, pixelOffset: [0, 1] });
    scene.world.set(owner, VolumetricCloudRendering, { volumetricRenderTarget: false }).unwrap();
    expect(meanRed(await scene.draw(), 96)).toBeGreaterThan(clear + 30);
    expect(scene.view()?.mode).toBe('direct');
    expect(scene.host.getExecutedPassNames()).not.toContain('cloud-layer-resolve');
    expect(scene.status().feature?.historyBytes).toBe(0);
  } finally {
    await scene.dispose();
  }
}, 120000);

it('renders sky clouds and preserves near occlusion when finite Camera.far is below bottomMeters', async () => {
  const { assets, material } = await constantVolume(0.003, [0.002, 0, 0]);
  const scene = await cloudScene(assets);
  try {
    scene.world.set(scene.camera, Camera, { far: 400, infiniteFarPlane: false }).unwrap();
    const clear = meanRed(await scene.draw(), 96);
    const owner = scene.world
      .spawn(
        {
          component: VolumetricCloudLayer,
          data: { material, bottomMeters: 1350, thicknessMeters: 3200 },
        },
        { component: VolumetricCloudRendering, data: { mode: 0, disableCompute: true } },
      )
      .unwrap();

    // Mode 0 cold frame and temporal warm frame must both render clouds despite far=400 < bottomMeters=1350.
    const cold = await scene.draw();
    expect(meanRed(cold, 96)).toBeGreaterThan(clear + 30);
    const warm = await scene.draw();
    expect(scene.view()?.historyUsed).toBe(true);
    expect(meanRed(warm, 96)).toBeGreaterThan(clear + 30);

    // Direct mode must also render full sky clouds with finite far.
    scene.world.set(owner, VolumetricCloudRendering, { volumetricRenderTarget: false }).unwrap();
    const direct = await scene.draw();
    expect(meanRed(direct, 96)).toBeGreaterThan(clear + 30);

    // A near opaque occluder covering the left half of the view must still block clouds behind it,
    // while open sky on the right half keeps rendering full clouds.
    scene.world
      .set(owner, VolumetricCloudRendering, { volumetricRenderTarget: true, mode: 0 })
      .unwrap();
    const mesh = assets.create(createBoxGeometry(8, 20, 1).unwrap()).unwrap();
    const mat = assets
      .create(Materials.standard({ baseColor: [0, 0, 0, 1], roughness: 1, metallic: 0 }))
      .unwrap();
    scene.world
      .spawn(
        { component: Transform, data: { pos: [-4.5, 11, -6] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    propagateTransforms(scene.world).unwrap();
    await scene.draw();
    const occluded = await scene.draw();
    expect(meanRed(occluded, 96, 0, 32)).toBeLessThan(clear + 15);
    expect(meanRed(occluded, 96, 64, 96)).toBeGreaterThan(clear + 30);
  } finally {
    await scene.dispose();
  }
}, 120000);

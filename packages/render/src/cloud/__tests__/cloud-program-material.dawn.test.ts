import { expect, it } from 'vitest';
import {
  instanceGuid,
  materialGuid,
  programFixture,
} from '../../../../runtime/src/__tests__/helpers/volume-material';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { VolumetricCloudLayer, VolumetricCloudRendering } from '../component';
import { cloudScene, meanRed } from './cloud-host.fixture';

it('moves an authored emissive region with the material clock and switches the live static permutation', async () => {
  const { assets } = await programFixture(
    {
      speed: { kind: 'scalar', unit: 'm/s', default: 5000 },
      flip: { kind: 'static', default: false },
    },
    {},
    `
  fn evaluateVolume(ctx: VolumeContext,p: VolumeParameters,density:vec4f)->VolumeSample {
    let side=ctx.positionMeters.x-p.speed*ctx.timeSeconds;
    let visible=select(side>0.0,side<0.0,flip);
    let extinction=select(0.0,0.003,visible);
    return VolumeSample(vec3f(extinction),vec3f(0.0),vec3f(extinction*0.8,0.0,0.0),1.0);
  }`,
  );
  const material = (await assets.load(materialGuid, cloudMaterialKind)).unwrap();
  const preset = (await assets.load(instanceGuid, cloudMaterialInstanceKind)).unwrap();
  const instance = assets.create(cloudMaterialInstanceKind, assets.read(preset).unwrap()).unwrap();
  const scene = await cloudScene(assets);
  try {
    const layer = scene.world
      .spawn(
        {
          component: VolumetricCloudLayer,
          data: { material, materialInstance: instance, bottomMeters: 800, thicknessMeters: 2500 },
        },
        { component: VolumetricCloudRendering, data: { mode: 3, timeSeconds: 0 } },
      )
      .unwrap();
    const initial = await scene.draw();
    const original = scene.view()?.programIdentity;
    const left = meanRed(initial, 96, 0, 48),
      right = meanRed(initial, 96, 48, 96);
    expect(Math.abs(right - left)).toBeGreaterThan(30);
    scene.world.set(layer, VolumetricCloudRendering, { timeSeconds: 2 }).unwrap();
    const advected = await scene.draw();
    expect(meanRed(advected, 96)).toBeLessThan(meanRed(initial, 96) - 20);
    expect(scene.view()?.programIdentity).toBe(original);
    assets.update(instance, { overrides: { speed: 0, flip: true } }).unwrap();
    const flipped = await scene.draw();
    const opposite = meanRed(flipped, 96, 48, 96) - meanRed(flipped, 96, 0, 48);
    expect((right - left) * opposite).toBeLessThan(0);
    expect(scene.view()?.programIdentity).not.toBe(original);
    expect(scene.view()?.materialValues).toMatchObject({ speed: 0, flip: true });
    const changed = scene.view()?.programIdentity;
    assets.update(instance, { overrides: { speed: 5000, flip: true } }).unwrap();
    expect(meanRed(await scene.draw(), 96)).toBeGreaterThan(meanRed(flipped, 96) + 20);
    expect(scene.view()?.programIdentity).toBe(changed);
  } finally {
    await scene.dispose();
  }
}, 120000);

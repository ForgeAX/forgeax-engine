import { quat } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  perspective,
  VolumetricCloudLayer,
} from '@forgeax/engine-render';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '@forgeax/engine-render/authoring';
import { Transform } from '@forgeax/engine-scene';
import { EngineContent } from '../content/index';

export const cloudTiersPlugin: Plugin = {
  name: 'cloud-tiers-fixture',
  inject: ['world', 'assets'],
  async apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (assets === undefined) throw Error('Missing runtime asset owner');
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.85, -0.4]),
          color: new Float32Array([1, 0.98, 0.92]),
          intensity: 2.5,
        },
      })
      .unwrap();
    const eye: [number, number, number] = [0, 2, 0];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 6, -10], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100_000 }),
        },
      )
      .unwrap();
    const atmosphere = world.spawn({ component: Atmosphere, data: {} }).unwrap();
    await ctx.effect(async function* () {
      const material = (
        await assets.load(EngineContent.clouds.material, cloudMaterialKind)
      ).unwrap();
      yield () => assets.release(material).unwrap();
      const instance = (
        await assets.load(EngineContent.clouds.stratocumulus, cloudMaterialInstanceKind)
      ).unwrap();
      yield () => assets.release(instance).unwrap();
      world
        .addComponent(atmosphere, {
          component: VolumetricCloudLayer,
          data: { material, materialInstance: instance, bottomMeters: 1200, thicknessMeters: 800 },
        })
        .unwrap();
    });
  },
};

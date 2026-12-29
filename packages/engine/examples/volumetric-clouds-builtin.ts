import type {} from '@forgeax/engine/app';
import { EngineContent, SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS } from '@forgeax/engine/content';
import type { Plugin } from '@forgeax/engine/plugin';
import { Materials, VolumetricCloudLayer, VolumetricCloudRendering } from '@forgeax/engine/render';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '@forgeax/engine/render/authoring';

// Add to a scene with a camera, atmosphere and directional light.
export const presetCloudLayer: Plugin.Object<Record<string, never>> = {
  name: 'example/clouds',
  inject: ['world', 'assets'],
  async apply(ctx) {
    const { world, assets } = ctx;
    if (!assets) throw new Error('Missing asset service');
    await ctx.effect(async function* () {
      const material = (await assets.load(EngineContent.clouds.material, cloudMaterialKind)).unwrap();
      yield () => assets.release(material).unwrap();
      const materialInstance = (
        await assets.load(EngineContent.clouds.stratocumulus, cloudMaterialInstanceKind)
      ).unwrap();
      yield () => assets.release(materialInstance).unwrap();
      const layer = world
        .spawn(
          {
            component: VolumetricCloudLayer,
            data: { material, materialInstance, bottomMeters: 1500, thicknessMeters: 1800 },
          },
          { component: VolumetricCloudRendering, data: { mode: 0 } },
        )
        .unwrap();
      yield () => world.despawn(layer).unwrap();
    });
  },
};

// Alternative Pack output. Load the resulting instance GUID in place of stratocumulus.
export const customCloudInstance = Materials.volume.cloudInstance({
  material: EngineContent.clouds.material,
  parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  overrides: {
    coverage: 0.58,
    extinctionPerMeter: 0.0055,
    anvilBias: 0.3,
    erosionStrength: 0.42,
    windVelocity: [15, 0, 0],
  },
});

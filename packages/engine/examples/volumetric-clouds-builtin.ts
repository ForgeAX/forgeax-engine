import type {} from '@forgeax/engine/app';
import { EngineContent, VOLUMETRIC_CLOUD_PARAMETERS } from '@forgeax/engine/content';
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

// Alternative Pack output. Any parameter or any of the four texture slots can be overridden.
export const customCloudInstance = Materials.volume.cloudInstance({
  material: EngineContent.clouds.material,
  parameters: VOLUMETRIC_CLOUD_PARAMETERS,
  overrides: {
    layoutScaleMeters: 86_000,
    coverageBias: -0.06,
    extinctionPerMeter: 0.024,
    erosionWeight: 0.54,
    wind: [18, 0, -10],
    layoutPattern: EngineContent.clouds.textures.layoutCirrus,
    heightProfile: EngineContent.clouds.textures.profileCirrus,
  },
});

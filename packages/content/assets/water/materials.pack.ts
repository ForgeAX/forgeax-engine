import { AssetGuid } from '@forgeax/engine-pack/guid';
import { definePack } from '@forgeax/engine-pack/source';
import { type MaterialAsset, ok, type SamplerAsset } from '@forgeax/engine-types';
import { buildWaterMaterialFamily } from '@forgeax/engine-water';
import { CONTENT_PACKAGE_IDS, CONTENT_SOURCE_KEYS, contentGuid, contentWaterTextureGuid } from '../../src/ids.ts';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: CONTENT_PACKAGE_IDS.water,
  name: 'Engine Content / Water',
  build: () => {
    const sampler = contentGuid(CONTENT_PACKAGE_IDS.water, CONTENT_SOURCE_KEYS.waterSampler);
    const texture = (name: Parameters<typeof CONTENT_SOURCE_KEYS.waterTexture>[0]) => ({
      texture: contentWaterTextureGuid(name), sampler,
    });
    const family = buildWaterMaterialFamily(CONTENT_PACKAGE_IDS.water, 'material/water', {
      waterNormalTexture: texture('normal'),
      waterFlowTexture: texture('river-diffuse'),
      waterFlowNormalTexture: texture('river-normal'),
      waterFoamTexture: texture('foam'),
      waterFoamNormalTexture: texture('foam-normal'),
      waterNoiseTexture: texture('noise'),
      waterVolumeNoiseTexture: texture('volume-noise'),
    });
    const oceanSurfKey = CONTENT_SOURCE_KEYS.waterMaterial('ocean-surf');
    return ok({
      ...family.outputs,
      [oceanSurfKey]: {
        kind: 'material',
        parent: family.guids.ocean,
        values: {
          absorptionPerM: [0.26, 0.085, 0.045],
          scatteringPerM: [0.005, 0.016, 0.028],
          waterAlbedo: [0.85, 0.9, 0.93],
          roughness: 0.055,
          fresnelRoughness: 0.4,
          normalTilingM: 2.8,
          distantNormalTilingM: 18,
          normalStrength: 0.4,
          distantNormalStrength: 0.36,
          foamTilingM: 15.36,
          waterFoamTexture: texture('surf-foam'),
          foamScatteringFollowsCoverage: 1,
          surfaceCrestFoamAmount: 0.18,
          surfaceCrestFoamPersistenceSeconds: 0.8,
        },
      } satisfies MaterialAsset,
      [CONTENT_SOURCE_KEYS.waterMaterial('ocean-surf-lod')]: {
        kind: 'material',
        parent: AssetGuid.format(contentGuid(CONTENT_PACKAGE_IDS.water, oceanSurfKey)),
        staticSwitches: { waterInfo: false, waterVertexMapping: false },
      } satisfies MaterialAsset,
      [CONTENT_SOURCE_KEYS.waterSampler]: {
        kind: 'sampler', addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
        minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16,
      } satisfies SamplerAsset,
    });
  },
});

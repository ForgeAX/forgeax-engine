import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { Atmosphere, Materials, VolumetricCloudLayer } from '@forgeax/engine/render';
import { Name } from '@forgeax/engine/scene';
import { referenceTexture } from './reference-textures.ts';
import { cloudPackageId as packageId, cloudGuid as guid, proceduralCloudVariants, referenceParameters, textureParameters } from './identity.ts';
export {
  analyticUniformCloudRef, referenceCloudRef, bandCloudRef, bandWideInstanceRef,
} from './identity.ts';

const analyticUniformKey = 'material/analytic-uniform';
const referenceMaterialKey = 'material/reference-layout';

const bandParameters = {
  centerMeters: { kind: 'scalar', default: 0, unit: 'm', range: [-100_000, 100_000] },
  halfWidthMeters: { kind: 'scalar', default: 800, unit: 'm', range: [1, 100_000] },
  extinctionPerMeter: { kind: 'scalar', default: 0.002, unit: 'm^-1', range: [0, 1] },
} as const;

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  sceneComponents: [Name, Atmosphere, VolumetricCloudLayer],
  parameters: textureParameters,
  build: ({ values }) => ok({
    'scene/sky': {
      kind: 'scene',
      entities: {
        atmosphere: { components: {
          Name: { value: 'Cloud Atmosphere' },
          Atmosphere: { backgroundOnly: false },
        } },
        clouds: { components: {
          Name: { value: 'Procedural Volumetric Clouds' },
          VolumetricCloudLayer: {
            material: guid(referenceMaterialKey),
          },
        } },
      },
    },
    'texture/layout-pattern': referenceTexture('pattern', values),
    'texture/layout-mask': referenceTexture('mask', values),
    'texture/height-profile': referenceTexture('profile', values),
    'texture/body-noise': referenceTexture('body', values),
    [analyticUniformKey]: Materials.volume.cloud({
      source: 'uniform.wgsl',
      parameters: { extinctionPerMeter: { kind: 'scalar', default: 0.00012, unit: 'm^-1', range: [0, 1] } },
    }),
    ...Object.fromEntries(proceduralCloudVariants.map(({ key, octaves, raymarchShadow }) => [
      key, Materials.volume.cloud({
        source: 'reference-layout.wgsl',
        settings: { advanced: true, conservative: true, overrideAO: true, raymarchShadow, octaves },
        parameters: referenceParameters,
      }),
    ])),
    'instance/reference-default': Materials.volume.cloudInstance({
      material: guid(referenceMaterialKey), parameters: referenceParameters,
    }),
    'instance/reference-detail': Materials.volume.cloudInstance({
      material: guid(referenceMaterialKey), parameters: referenceParameters, overrides: { useDetail: true },
    }),
    'material/cloud-band': Materials.volume.cloud({
      source: 'cloud-band.wgsl', parameters: bandParameters,
    }),
    'instance/cloud-band-wide': Materials.volume.cloudInstance({
      material: guid('material/cloud-band'), parameters: bandParameters, overrides: { halfWidthMeters: 1600 },
    }),
  }),
});

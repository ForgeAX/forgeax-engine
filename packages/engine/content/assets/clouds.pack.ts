import { AssetGuid, definePack } from '@forgeax/engine-pack/source';
import { Materials } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import {
  CONTENT_CLOUD_PRESET_NAMES,
  CONTENT_PACKAGE_IDS,
  CONTENT_SOURCE_KEYS,
  contentGuid,
  SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  SIMPLE_VOLUMETRIC_CLOUD_PRESETS,
} from '@forgeax/engine/content';

const simpleCloudMaterialGuid = AssetGuid.format(
  contentGuid(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudMaterial),
);

export default definePack({
  schemaVersion: '2.0.0',
  packageId: CONTENT_PACKAGE_IDS.clouds,
  name: 'Engine Content / Volumetric Clouds',
  build: () =>
    ok({
      [CONTENT_SOURCE_KEYS.cloudMaterial]: Materials.volume.cloud({
        source: 'simple-volumetric-cloud.wgsl',
        settings: { overrideAO: true },
        parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
      }),
      ...Object.fromEntries(
        CONTENT_CLOUD_PRESET_NAMES.map((name) => [
          CONTENT_SOURCE_KEYS.cloudPreset(name),
          Materials.volume.cloudInstance({
            material: simpleCloudMaterialGuid,
            parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
            overrides: SIMPLE_VOLUMETRIC_CLOUD_PRESETS[name],
          }),
        ]),
      ),
    }),
});

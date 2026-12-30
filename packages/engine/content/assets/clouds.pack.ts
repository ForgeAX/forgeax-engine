import { AssetGuid, definePack, gpuTextureOutputs } from '@forgeax/engine-pack/source';
import { Materials } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import {
  CONTENT_CLOUD_PRESET_NAMES,
  CONTENT_PACKAGE_IDS,
  CONTENT_SOURCE_KEYS,
  contentGuid,
  VOLUMETRIC_CLOUD_PARAMETERS,
  VOLUMETRIC_CLOUD_PRESETS,
} from '@forgeax/engine/content';

const volumetricCloudMaterialGuid = AssetGuid.format(
  contentGuid(CONTENT_PACKAGE_IDS.clouds, CONTENT_SOURCE_KEYS.cloudMaterial),
);

export default definePack({
  schemaVersion: '2.0.0',
  packageId: CONTENT_PACKAGE_IDS.clouds,
  name: 'Engine Content / Volumetric Clouds',
  build: () =>
    ok({
      ...gpuTextureOutputs(CONTENT_PACKAGE_IDS.clouds, 'volumetric-clouds', {
        values: {},
        inputs: {},
        transient: {},
        outputs: {
          'layout-pattern': {
            shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
            format: 'rgba16float',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
          'layout-mask': {
            shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
          'height-profile': {
            shape: { viewDimension: '2d', extent: { width: 256, height: 256 } },
            format: 'rgba16float',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
          'body-noise': {
            shape: { viewDimension: '3d', extent: { width: 128, height: 128, depth: 128 } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
        },
        passes: [
          {
            kind: 'raster',
            program: {
              module: 'forgeax::cloud_layout_pattern',
              fragmentEntry: 'fs_layout_pattern',
            },
            reads: {},
            writes: ['layout-pattern'],
          },
          {
            kind: 'raster',
            program: {
              module: 'forgeax::cloud_layout_mask',
              fragmentEntry: 'fs_layout_mask',
            },
            reads: { patternTex: { kind: 'local', name: 'layout-pattern' } },
            writes: ['layout-mask'],
          },
          {
            kind: 'raster',
            program: {
              module: 'forgeax::cloud_height_profile',
              fragmentEntry: 'fs_height_profile',
            },
            reads: {},
            writes: ['height-profile'],
          },
          {
            kind: 'compute-volume',
            program: { module: 'forgeax::cloud_body_noise_volume' },
            reads: {},
            writes: ['body-noise'],
          },
        ],
      }),
      ...gpuTextureOutputs(CONTENT_PACKAGE_IDS.clouds, 'volumetric-clouds-cirrus', {
        values: {},
        inputs: {},
        transient: {},
        outputs: {
          'layout-cirrus': {
            shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
            format: 'rgba16float',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
          'profile-cirrus': {
            shape: { viewDimension: '2d', extent: { width: 256, height: 256 } },
            format: 'rgba16float',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
        },
        passes: [
          {
            kind: 'raster',
            program: {
              module: 'forgeax::cloud_layout_cirrus',
              fragmentEntry: 'fs_layout_cirrus',
            },
            reads: {},
            writes: ['layout-cirrus'],
          },
          {
            kind: 'raster',
            program: {
              module: 'forgeax::cloud_profile_cirrus',
              fragmentEntry: 'fs_profile_cirrus',
            },
            reads: {},
            writes: ['profile-cirrus'],
          },
        ],
      }),
      [CONTENT_SOURCE_KEYS.cloudMaterial]: Materials.volume.cloud({
        source: 'volumetric-cloud.wgsl',
        settings: {
          advanced: true,
          conservative: true,
          overrideAO: true,
          octaves: 2,
          raymarchShadow: true,
        },
        parameters: VOLUMETRIC_CLOUD_PARAMETERS,
      }),
      ...Object.fromEntries(
        CONTENT_CLOUD_PRESET_NAMES.map((name) => [
          CONTENT_SOURCE_KEYS.cloudPreset(name),
          Materials.volume.cloudInstance({
            material: volumetricCloudMaterialGuid,
            parameters: VOLUMETRIC_CLOUD_PARAMETERS,
            overrides: VOLUMETRIC_CLOUD_PRESETS[name],
          }),
        ]),
      ),
    }),
});

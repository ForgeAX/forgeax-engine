import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import { referenceParameters } from '@forgeax-assets/volumetric-clouds/references';
import { Materials } from '@forgeax/engine/render';
import type { CloudParameterValue } from '@forgeax/engine/render/authoring';
import { ok } from '@forgeax/engine/types';
import { CLOUD_GUIDS, PACKAGE_IDS, getSkyPreset, cloudPresetInputs, type SkyPresetId } from './shared/presets.ts';

const cloudParameters = {
  phase: referenceParameters.phase, scattering: referenceParameters.scattering,
  wind: referenceParameters.wind,
  bodyFrequency: { kind: 'vector', default: [4.167, 4.444, 9.091] },
  layoutScaleMeters: referenceParameters.layoutScaleMeters,
  coverageBias: referenceParameters.coverageBias,
  extinctionPerMeter: referenceParameters.extinctionPerMeter,
  albedo: referenceParameters.albedo,
  maskWeight: referenceParameters.maskWeight,
  bodyWeight: referenceParameters.bodyWeight,
  erosionWeight: referenceParameters.erosionWeight,
  useDetail: referenceParameters.useDetail,
  layoutPattern: { ...referenceParameters.layoutPattern, default: CLOUD_GUIDS.layoutPattern },
  layoutMask: { ...referenceParameters.layoutMask, default: CLOUD_GUIDS.layoutMask },
  heightProfile: { ...referenceParameters.heightProfile, default: CLOUD_GUIDS.heightProfile },
  bodyNoise: { ...referenceParameters.bodyNoise, default: CLOUD_GUIDS.bodyNoise },
} as const;

function heroCloudMaterial(raymarchShadow: boolean) {
  return Materials.volume.cloud({
    source: 'reference-layout.wgsl', parameters: cloudParameters,
    settings: { advanced: true, conservative: true, overrideAO: true, octaves: 2, raymarchShadow },
  });
}

function cloudInstance(id: SkyPresetId, overrides: Record<string, CloudParameterValue>) {
  return Materials.volume.cloudInstance({
    material: CLOUD_GUIDS.material, parameters: cloudParameters,
    overrides: { ...cloudPresetInputs(getSkyPreset(id)).parameters, ...overrides },
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  name: 'hero-volumetric-clouds',
  packageId: PACKAGE_IDS.clouds,
  build: () =>
    ok({
      ...gpuTextureOutputs(PACKAGE_IDS.clouds, 'hero-clouds', {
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
              module: 'volumetric_clouds::layout_pattern',
              fragmentEntry: 'fs_layout_pattern',
            },
            reads: {},
            writes: ['layout-pattern'],
          },
          {
            kind: 'raster',
            program: {
              module: 'volumetric_clouds::layout_mask',
              fragmentEntry: 'fs_layout_mask',
            },
            reads: { patternTex: { kind: 'local', name: 'layout-pattern' } },
            writes: ['layout-mask'],
          },
          {
            kind: 'raster',
            program: {
              module: 'volumetric_clouds::height_profile',
              fragmentEntry: 'fs_height_profile',
            },
            reads: {},
            writes: ['height-profile'],
          },
          {
            kind: 'raster',
            program: {
              module: 'volumetric_clouds::layout_cirrus',
              fragmentEntry: 'fs_layout_cirrus',
            },
            reads: {},
            writes: ['layout-cirrus'],
          },
          {
            kind: 'raster',
            program: {
              module: 'volumetric_clouds::profile_cirrus',
              fragmentEntry: 'fs_profile_cirrus',
            },
            reads: {},
            writes: ['profile-cirrus'],
          },
          {
            kind: 'compute-volume',
            program: { module: 'volumetric_clouds::body_noise_volume' },
            reads: {},
            writes: ['body-noise'],
          },
        ],
      }),
      'material/hero-clouds': heroCloudMaterial(true),
      'material/hero-clouds-beer': heroCloudMaterial(false),
      'instance/golden-cumulus': cloudInstance('golden-cumulus', {
        layoutScaleMeters: 78_000,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.52,
        useDetail: true,
      }),
      'instance/golden-cumulus-base': cloudInstance('golden-cumulus', {
        layoutScaleMeters: 78_000,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.85,
        useDetail: false,
      }),
      'instance/alpine-midday': cloudInstance('alpine-midday', {
        layoutScaleMeters: 72_000,
        extinctionPerMeter: 0.032,
        albedo: [0.995, 0.995, 1.0, 0.46],
        maskWeight: 0.45,
        bodyWeight: 1.0,
        erosionWeight: 0.5,
        useDetail: true,
      }),
      // Dedicated GPU-generated cirrus texture override via cloud-material-instance.
      'instance/sunrise-cirrus': cloudInstance('sunrise-cirrus', {
        layoutPattern: CLOUD_GUIDS.layoutCirrus,
        heightProfile: CLOUD_GUIDS.profileCirrus,
        layoutScaleMeters: 145_000,
        extinctionPerMeter: 0.0095,
        albedo: [1.0, 0.96, 0.92, 0.72],
        maskWeight: 0.0,
        bodyWeight: 0.85,
        erosionWeight: 0.82,
        useDetail: false,
      }),
      'instance/storm-break': cloudInstance('storm-break', {
        layoutScaleMeters: 84_000,
        extinctionPerMeter: 0.038,
        albedo: [0.9, 0.91, 0.95, 0.34],
        maskWeight: 0.95,
        bodyWeight: 1.0,
        erosionWeight: 0.48,
        useDetail: true,
      }),
    }),
});

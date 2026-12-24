import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import type { CloudMaterialSource, CloudParameter } from '@forgeax/engine/render/authoring';
import { ok } from '@forgeax/engine/types';
import { CLOUD_GUIDS, PACKAGE_IDS } from './shared/presets.ts';

const cloudParameters: Record<string, CloudParameter> = {
  layoutScaleMeters: { kind: 'scalar', default: 160_000, unit: 'm', range: [1, 1_000_000] },
  coverageBias: { kind: 'scalar', default: -0.14, unit: 'unitless', range: [-1, 1] },
  extinctionPerMeter: { kind: 'scalar', default: 0.011, unit: 'm^-1', range: [0, 1] },
  albedo: { kind: 'vector', default: [0.99, 0.985, 0.975, 0.56] },
  layoutWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  maskWeight: { kind: 'scalar', default: 0.75, unit: 'unitless', range: [0, 1] },
  profileWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  bodyWeight: { kind: 'scalar', default: 1, unit: 'unitless', range: [0, 1] },
  erosionWeight: { kind: 'scalar', default: 0.95, unit: 'unitless', range: [0, 1] },
  useDetail: { kind: 'static', default: true },
  layoutPattern: {
    kind: 'texture',
    default: CLOUD_GUIDS.layoutPattern,
    dimension: '2d',
    colorSpace: 'linear',
    mipLevels: 1,
  },
  layoutMask: {
    kind: 'texture',
    default: CLOUD_GUIDS.layoutMask,
    dimension: '2d',
    colorSpace: 'linear',
    mipLevels: 1,
  },
  heightProfile: {
    kind: 'texture',
    default: CLOUD_GUIDS.heightProfile,
    dimension: '2d',
    colorSpace: 'linear',
    mipLevels: 1,
  },
  bodyNoise: {
    kind: 'texture',
    default: CLOUD_GUIDS.bodyNoise,
    dimension: '3d',
    colorSpace: 'linear',
    mipLevels: 1,
  },
};

const heroCloudMaterial: CloudMaterialSource = {
  version: 1,
  model: { kind: 'program', source: 'reference-layout.wgsl' },
  parameters: cloudParameters,
};

function cloudInstance(overrides: Record<string, unknown>) {
  return {
    kind: 'cloud-material-instance',
    execution: 'cooked',
    source: {
      version: 1,
      material: CLOUD_GUIDS.material,
      parameters: cloudParameters,
      overrides,
    },
  } as const;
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
      'material/hero-clouds': {
        kind: 'cloud-material',
        execution: 'cooked',
        source: heroCloudMaterial,
      },
      'instance/golden-cumulus': cloudInstance({
        layoutScaleMeters: 78_000,
        coverageBias: -0.1,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.52,
        useDetail: true,
      }),
      'instance/golden-cumulus-base': cloudInstance({
        layoutScaleMeters: 78_000,
        coverageBias: -0.1,
        extinctionPerMeter: 0.026,
        albedo: [0.99, 0.975, 0.955, 0.44],
        maskWeight: 0.65,
        bodyWeight: 1.0,
        erosionWeight: 0.85,
        useDetail: false,
      }),
      'instance/alpine-midday': cloudInstance({
        layoutScaleMeters: 72_000,
        coverageBias: -0.16,
        extinctionPerMeter: 0.032,
        albedo: [0.995, 0.995, 1.0, 0.46],
        maskWeight: 0.45,
        bodyWeight: 1.0,
        erosionWeight: 0.5,
        useDetail: true,
      }),
      // Dedicated GPU-generated cirrus texture override via cloud-material-instance.
      'instance/sunrise-cirrus': cloudInstance({
        layoutPattern: CLOUD_GUIDS.layoutCirrus,
        heightProfile: CLOUD_GUIDS.profileCirrus,
        layoutScaleMeters: 145_000,
        coverageBias: -0.02,
        extinctionPerMeter: 0.0095,
        albedo: [1.0, 0.96, 0.92, 0.72],
        maskWeight: 0.0,
        bodyWeight: 0.85,
        erosionWeight: 0.82,
        useDetail: false,
      }),
      'instance/storm-break': cloudInstance({
        layoutScaleMeters: 84_000,
        coverageBias: 0.02,
        extinctionPerMeter: 0.038,
        albedo: [0.9, 0.91, 0.95, 0.34],
        maskWeight: 0.95,
        bodyWeight: 1.0,
        erosionWeight: 0.48,
        useDetail: true,
      }),
    }),
});

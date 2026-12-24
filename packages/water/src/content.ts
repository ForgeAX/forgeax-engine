import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { definePack, gpuTextureOutputs } from '@forgeax/engine-pack/source';
import {
  type Asset,
  type AssetGuid as AssetGuidBytes,
  type GeneratedTextureDescriptor,
  type MaterialAsset,
  ok,
  type SamplerAsset,
  type TextureGenerationRasterPass,
  type TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { buildWaterMaterialFamily, WATER_MATERIAL_FAMILY_KEYS } from './material-family.js';

function packageId(text: string): PackageId {
  const parsed = PackageId.parse(text);
  if (!parsed.ok) throw new TypeError(`Water Content package id is invalid: ${text}`);
  return parsed.value;
}

/** Fixed Pack namespaces of the Water content library; GUIDs derive from these and source keys. */
export const WATER_CONTENT_PACKAGE_IDS = Object.freeze({
  water: packageId('019fc0e7-1000-7000-8000-000000000004'),
  waterVolume: packageId('019fc0e7-1000-7000-8000-000000000005'),
  waterImpulse: packageId('019fc0e7-1000-7000-8000-000000000006'),
  waterSurface: packageId('019fc0e7-1000-7000-8000-000000000007'),
});

export const WATER_CONTENT_MATERIAL_NAMES = [
  ...WATER_MATERIAL_FAMILY_KEYS,
  'ocean-surf',
  'ocean-surf-lod',
] as const;
export type WaterContentMaterialName = (typeof WATER_CONTENT_MATERIAL_NAMES)[number];

export const WATER_CONTENT_TEXTURE_NAMES = [
  'normal',
  'river-diffuse',
  'river-normal',
  'foam',
  'foam-normal',
  'surf-foam',
  'noise',
  'volume-noise',
  'impulse-noise',
] as const;
export type WaterContentTextureName = (typeof WATER_CONTENT_TEXTURE_NAMES)[number];

export const WATER_CONTENT_SOURCE_KEYS = Object.freeze({
  material: (name: WaterContentMaterialName) => `material/water/${name}`,
  texture: (name: WaterContentTextureName) => `texture/water/${name}`,
  sampler: 'sampler/water-repeat',
});

export function waterContentGuid(packageIdValue: PackageId, sourceKey: string): AssetGuidBytes {
  return AssetGuid.derive(packageIdValue, sourceKey) as AssetGuidBytes;
}

export function waterContentMaterialGuid(name: WaterContentMaterialName): AssetGuidBytes {
  return waterContentGuid(
    WATER_CONTENT_PACKAGE_IDS.water,
    WATER_CONTENT_SOURCE_KEYS.material(name),
  );
}

export function waterContentTextureGuid(name: WaterContentTextureName): AssetGuidBytes {
  return waterContentGuid(
    name === 'volume-noise'
      ? WATER_CONTENT_PACKAGE_IDS.waterVolume
      : name === 'impulse-noise'
        ? WATER_CONTENT_PACKAGE_IDS.waterImpulse
        : WATER_CONTENT_PACKAGE_IDS.waterSurface,
    WATER_CONTENT_SOURCE_KEYS.texture(name),
  );
}

export function waterContentSamplerGuid(): AssetGuidBytes {
  return waterContentGuid(WATER_CONTENT_PACKAGE_IDS.water, WATER_CONTENT_SOURCE_KEYS.sampler);
}

/** Stable GUID strings for all Water library assets, usable without eager Engine Content coupling. */
export const WaterContent = Object.freeze({
  materials: Object.freeze(
    Object.fromEntries(
      WATER_CONTENT_MATERIAL_NAMES.map((name) => [
        name,
        AssetGuid.format(waterContentMaterialGuid(name)),
      ]),
    ) as Record<WaterContentMaterialName, string>,
  ),
  textures: Object.freeze(
    Object.fromEntries(
      WATER_CONTENT_TEXTURE_NAMES.map((name) => [
        name,
        AssetGuid.format(waterContentTextureGuid(name)),
      ]),
    ) as Record<WaterContentTextureName, string>,
  ),
  sampler: AssetGuid.format(waterContentSamplerGuid()),
});

type SurfaceTextureName = Exclude<WaterContentTextureName, 'volume-noise' | 'impulse-noise'>;
type SurfaceRecipe = Omit<TextureGeneratorAsset, 'kind' | 'outputs' | 'inputs'> & {
  readonly outputs: Readonly<Partial<Record<SurfaceTextureName, GeneratedTextureDescriptor>>>;
};

const shape2d = (size: number) =>
  ({ viewDimension: '2d', extent: { width: size, height: size } }) as const;

const surfaceOutput = (
  size: number,
  colorSpace: 'srgb' | 'linear' = 'linear',
): GeneratedTextureDescriptor => ({
  shape: shape2d(size),
  format: colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
  colorSpace,
  mips: { kind: 'generate' },
});

const scalarField = (size: number) => ({ shape: shape2d(size), format: 'r32float' }) as const;

function rasterPass(
  module: string,
  fragmentEntry: string,
  writes: readonly string[],
  field?: string,
): TextureGenerationRasterPass {
  return {
    kind: 'raster',
    program: { module: `forgeax::${module}`, fragmentEntry },
    reads: field === undefined ? {} : { sourceField: { kind: 'local', name: field } },
    writes,
  };
}

const softenPasses: readonly TextureGenerationRasterPass[] = [
  rasterPass('water_field_blur', 'blur', ['scratch'], 'field'),
  rasterPass('water_field_blur', 'blur', ['field'], 'scratch'),
  rasterPass('water_field_blur', 'blur', ['scratch'], 'field'),
  rasterPass('water_field_blur', 'blur', ['field'], 'scratch'),
];

const SURFACE_TEXTURE_RECIPES: Readonly<Record<string, SurfaceRecipe>> = {
  foam: {
    values: {
      radius: 8,
      strength: 9,
      _blurPad: 0,
      _padding: [0, 0],
      mean: [127.500418, 127.499643],
      deviation: [6.80428636, 6.72820384],
      center: [127.51, 127.51],
      spread: [17.28, 16.36],
    },
    outputs: { foam: surfaceOutput(2048, 'srgb'), 'foam-normal': surfaceOutput(2048) },
    transient: { field: scalarField(2048), scratch: scalarField(2048) },
    passes: [
      rasterPass('water_foam_field', 'foamField', ['field', 'foam']),
      ...softenPasses,
      rasterPass('water_field_normal', 'fieldNormal', ['foam-normal'], 'field'),
    ],
  },
  'surf-foam': {
    values: { seed: 619 },
    outputs: { 'surf-foam': surfaceOutput(512, 'srgb') },
    transient: { relief: { shape: shape2d(512), format: 'rgba16float' } },
    passes: [
      rasterPass('water_surf_foam', 'surfFoamRelief', ['relief']),
      {
        kind: 'raster',
        program: { module: 'forgeax::water_surf_foam', fragmentEntry: 'surfFoamMask' },
        reads: { reliefTexture: { kind: 'local', name: 'relief' } },
        writes: ['surf-foam'],
      },
    ],
  },
  river: {
    values: {
      strength: 4,
      _padding: [0, 0],
      mean: [127.498538, 127.502481],
      deviation: [13.329364, 13.509888],
      center: [126.97, 126.85],
      spread: [22.39, 30.17],
    },
    outputs: { 'river-diffuse': surfaceOutput(512, 'srgb'), 'river-normal': surfaceOutput(512) },
    transient: { field: scalarField(512) },
    passes: [
      rasterPass('water_river_field', 'riverField', ['field', 'river-diffuse']),
      rasterPass('water_field_normal', 'fieldNormal', ['river-normal'], 'field'),
    ],
  },
  normal: {
    values: { radius: 3, _blurPad: 0, _padding: [0, 0] },
    outputs: { normal: surfaceOutput(1024) },
    transient: { field: scalarField(1024), scratch: scalarField(1024) },
    passes: [
      rasterPass('water_normal_field', 'normalField', ['field']),
      ...softenPasses,
      rasterPass('water_tiling_texture', 'tilingNormal', ['normal'], 'field'),
    ],
  },
  noise: {
    values: {},
    outputs: { noise: surfaceOutput(64) },
    transient: {},
    passes: [rasterPass('water_flow_noise', 'flowNoise', ['noise'])],
  },
};

export function createWaterContentMaterialsPack() {
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.water,
    name: 'Engine Content / Water',
    build: () => {
      const sampler = waterContentSamplerGuid();
      const texture = (name: WaterContentTextureName) => ({
        texture: waterContentTextureGuid(name),
        sampler,
      });
      const family = buildWaterMaterialFamily(WATER_CONTENT_PACKAGE_IDS.water, 'material/water', {
        waterNormalTexture: texture('normal'),
        waterFlowTexture: texture('river-diffuse'),
        waterFlowNormalTexture: texture('river-normal'),
        waterFoamTexture: texture('foam'),
        waterFoamNormalTexture: texture('foam-normal'),
        waterNoiseTexture: texture('noise'),
        waterVolumeNoiseTexture: texture('volume-noise'),
      });
      const oceanBase = family.outputs['material/water/ocean'];
      if (oceanBase === undefined) throw new Error('Missing stock ocean water material');
      const oceanSurfKey = WATER_CONTENT_SOURCE_KEYS.material('ocean-surf');
      const oceanSurf: MaterialAsset = {
        ...oceanBase,
        values: {
          ...oceanBase.values,
          absorptionPerM: [0.26, 0.085, 0.045],
          scatteringPerM: [0.005, 0.016, 0.028],
          waterAlbedo: [0.85, 0.9, 0.93],
          roughness: 0.055,
          fresnelRoughness: 0.4,
          normalTilingM: 5.12,
          distantNormalTilingM: 120,
          normalStrength: 0.35,
          distantNormalStrength: 0.12,
          foamTilingM: 15.36,
          waterFoamTexture: texture('surf-foam'),
          foamScatteringFollowsCoverage: 1,
          surfaceCrestFoamAmount: 0.18,
          surfaceCrestFoamPersistenceSeconds: 0.8,
        },
      };
      const oceanSurfLod: MaterialAsset = {
        ...oceanSurf,
        staticSwitches: {
          ...oceanSurf.staticSwitches,
          waterInfo: false,
          waterVertexMapping: false,
        },
      };
      return ok({
        ...family.outputs,
        [oceanSurfKey]: oceanSurf,
        [WATER_CONTENT_SOURCE_KEYS.material('ocean-surf-lod')]: oceanSurfLod,
        [WATER_CONTENT_SOURCE_KEYS.sampler]: {
          kind: 'sampler',
          addressModeU: 'repeat',
          addressModeV: 'repeat',
          addressModeW: 'repeat',
          minFilter: 'linear',
          magFilter: 'linear',
          mipmapFilter: 'linear',
          maxAnisotropy: 16,
        } satisfies SamplerAsset,
      });
    },
  });
}

export function createWaterContentSurfaceTexturesPack() {
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.waterSurface,
    name: 'Engine Content / Water Surface Textures',
    build: () => {
      const assets: Record<string, Asset> = {};
      for (const [name, recipe] of Object.entries(SURFACE_TEXTURE_RECIPES)) {
        const generated = gpuTextureOutputs(
          WATER_CONTENT_PACKAGE_IDS.waterSurface,
          `water-surface-${name}`,
          { ...recipe, inputs: {} },
        );
        for (const [key, asset] of Object.entries(generated)) {
          const sourceKey =
            asset.kind === 'gpu-texture'
              ? WATER_CONTENT_SOURCE_KEYS.texture(asset.source.output as SurfaceTextureName)
              : key;
          assets[sourceKey] = asset;
        }
      }
      return ok(assets);
    },
  });
}

export function createWaterContentVolumeNoisePack() {
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.waterVolume,
    name: 'Engine Content / Water Volume Noise',
    build: () => {
      const generated = gpuTextureOutputs(
        WATER_CONTENT_PACKAGE_IDS.waterVolume,
        'water-volume-noise',
        {
          values: {},
          inputs: {},
          transient: {},
          outputs: {
            noise: {
              shape: { viewDimension: '3d', extent: { width: 128, height: 128, depth: 128 } },
              format: 'r8unorm',
              colorSpace: 'linear',
              mips: { kind: 'none' },
            },
          },
          passes: [
            {
              kind: 'compute-volume',
              program: { module: 'forgeax::water_volume_noise' },
              reads: {},
              writes: ['noise'],
            },
          ],
        },
      );
      const generatorKey = 'generator/water-volume-noise';
      const generator = generated[generatorKey];
      const texture = generated['gpu-texture/water-volume-noise/noise'];
      if (generator === undefined || texture === undefined)
        throw new Error('Water volume generator declaration is incomplete');
      return ok({
        [generatorKey]: generator,
        [WATER_CONTENT_SOURCE_KEYS.texture('volume-noise')]: texture,
      });
    },
  });
}

export function createWaterContentImpulseNoisePack() {
  const size = 256;
  const levelCount = 9;
  const shape = shape2d(size);
  const mips = { kind: 'custom', levelCount } as const;
  const writes = ['noise', 'average'];
  const passes: TextureGenerationRasterPass[] = [
    {
      kind: 'raster',
      program: { module: 'forgeax::water_impulse_field', fragmentEntry: 'impulseField' },
      reads: {},
      writes,
    },
  ];
  for (let mipLevel = 1; mipLevel < levelCount; mipLevel++)
    passes.push({
      kind: 'raster',
      mipLevel,
      program: { module: 'forgeax::water_impulse_mip', fragmentEntry: 'impulseMip' },
      reads: { previous: { kind: 'local', name: 'average', mipLevel: mipLevel - 1 } },
      writes,
    });
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.waterImpulse,
    name: 'Engine Content / Default Fluid Impulse Noise',
    build: () => {
      const generated = gpuTextureOutputs(WATER_CONTENT_PACKAGE_IDS.waterImpulse, 'impulse', {
        values: {},
        inputs: {},
        outputs: { noise: { shape, mips, format: 'rgba8unorm-srgb', colorSpace: 'srgb' } },
        transient: { average: { shape, mips, format: 'r32float' } },
        passes,
      });
      return ok(
        Object.fromEntries(
          Object.entries(generated).map(([key, asset]) => [
            asset.kind === 'gpu-texture' ? WATER_CONTENT_SOURCE_KEYS.texture('impulse-noise') : key,
            asset,
          ]),
        ),
      );
    },
  });
}

/** Lazy factory for all four Water library packs; keeps base content independent of water. */
export function createWaterContentPacks() {
  return Object.freeze([
    createWaterContentMaterialsPack(),
    createWaterContentSurfaceTexturesPack(),
    createWaterContentVolumeNoisePack(),
    createWaterContentImpulseNoisePack(),
  ] as const);
}

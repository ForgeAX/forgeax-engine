// SI-metric (m, m/s, m^-1) Water Content catalog & Pack definitions:

import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { definePack, gpuTextureOutputs } from '@forgeax/engine-pack/source';
import {
  type Asset,
  type AssetGuid as AssetGuidBytes,
  assertMaterialAsset,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialValue,
  ok,
  type TextureGenerationRasterPass,
} from '@forgeax/engine-types';
import {
  createWaterMaterialAsset,
  createWaterSurfaceTextureGeneratorRecipe,
  WATER_LINEAR_REPEAT_SAMPLER_ASSET,
  WATER_PROCEDURAL_GENERATOR_NAME,
  type WaterMaterialKind,
  type WaterProceduralTextureBindings,
} from './material-family.js';

function parsePackageId(text: string): PackageId {
  const parsed = PackageId.parse(text);
  if (!parsed.ok) throw new TypeError(`Water Content package id is invalid: ${text}`);
  return parsed.value;
}

/** Fixed Pack namespaces of the Water content library; GUIDs derive from these and source keys (ABI-5). */
export const WATER_CONTENT_PACKAGE_IDS = Object.freeze({
  water: parsePackageId('019fc0e7-1000-7000-8000-000000000004'),
  waterImpulse: parsePackageId('019fc0e7-1000-7000-8000-000000000006'),
  waterSurface: parsePackageId('019fc0e7-1000-7000-8000-000000000007'),
});

export const WATER_CONTENT_MATERIAL_NAMES = [
  'ocean',
  'lake',
  'river',
  'custom',
  'river-to-lake-transition',
  'river-to-ocean-transition',
  'far-mesh',
  'water-info',
  'underwater',
] as const;
export type WaterContentMaterialName = (typeof WATER_CONTENT_MATERIAL_NAMES)[number];

export const WATER_CONTENT_SURFACE_TEXTURE_NAMES = [
  'tiling-normal-height',
  'river-flow-normal',
  'foam-tiled',
  'low-res-noise',
] as const;
export type WaterContentSurfaceTextureName = (typeof WATER_CONTENT_SURFACE_TEXTURE_NAMES)[number];

export const WATER_CONTENT_TEXTURE_NAMES = [
  ...WATER_CONTENT_SURFACE_TEXTURE_NAMES,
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
  const pkg =
    name === 'impulse-noise'
      ? WATER_CONTENT_PACKAGE_IDS.waterImpulse
      : WATER_CONTENT_PACKAGE_IDS.waterSurface;
  return waterContentGuid(pkg, WATER_CONTENT_SOURCE_KEYS.texture(name));
}

export function waterContentSamplerGuid(): AssetGuidBytes {
  return waterContentGuid(WATER_CONTENT_PACKAGE_IDS.water, WATER_CONTENT_SOURCE_KEYS.sampler);
}

/** Stable GUID strings for all Water library assets, usable without eager Engine Content coupling (ABI-5). */
export const WaterContent = Object.freeze({
  materials: Object.freeze(
    Object.fromEntries(
      WATER_CONTENT_MATERIAL_NAMES.map((n) => [n, AssetGuid.format(waterContentMaterialGuid(n))]),
    ) as Record<WaterContentMaterialName, string>,
  ),
  textures: Object.freeze(
    Object.fromEntries(
      WATER_CONTENT_TEXTURE_NAMES.map((n) => [n, AssetGuid.format(waterContentTextureGuid(n))]),
    ) as Record<WaterContentTextureName, string>,
  ),
  sampler: AssetGuid.format(waterContentSamplerGuid()),
});

export const WATER_CONTENT_TEXTURE_BINDINGS: WaterProceduralTextureBindings = Object.freeze({
  waterNormalTexture: WaterContent.textures['tiling-normal-height'],
  riverFlowNormalTexture: WaterContent.textures['river-flow-normal'],
  waterFoamTexture: WaterContent.textures['foam-tiled'],
  riverTimeNoiseTexture: WaterContent.textures['low-res-noise'],
  linearRepeatSampler: WaterContent.sampler,
});

export type WaterContentMaterialSlots = Readonly<{
  surfaceMaterialGuid: string;
  waterInfoMaterialGuid: string;
  underwaterPostProcessMaterialGuid: string;
  riverToLakeTransitionMaterialGuid?: string;
  riverToOceanTransitionMaterialGuid?: string;
}>;

/** Stock  Water material GUID slot assignment per WaterBody type. */
export function waterContentMaterialSlots(
  bodyType: 'river' | 'lake' | 'ocean' | 'custom',
): WaterContentMaterialSlots {
  return Object.freeze({
    surfaceMaterialGuid: WaterContent.materials[bodyType],
    waterInfoMaterialGuid: WaterContent.materials['water-info'],
    underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
    ...(bodyType === 'river'
      ? {
          riverToLakeTransitionMaterialGuid: WaterContent.materials['river-to-lake-transition'],
          riverToOceanTransitionMaterialGuid: WaterContent.materials['river-to-ocean-transition'],
        }
      : {}),
  });
}

const f32Param = (name: string, def: number): MaterialParameter => ({
  name,
  type: 'f32',
  default: def,
});
const vec3Param = (name: string, def: readonly [number, number, number]): MaterialParameter => ({
  name,
  type: 'vec3',
  default: Object.freeze([...def]),
});

//  underwater post-process volume material V7 binary byte-truth parameters in SI units (m, m/s, m^-1).
const UNDERWATER_POST_PROCESS_PARAMETERS: readonly MaterialParameter[] = Object.freeze([
  vec3Param('absorptionPerM', [1 / 3, 1 / 15, 2 / 75]),
  f32Param('fogPerM', 0.02),
  vec3Param('fogScatterColor', [1.5, 3.0, 2.25]),
  vec3Param('fogAmbientColor', [0.025, 0.1, 0.1875]),
  vec3Param('bandColor', [0.08, 1.6, 2.4]),
  f32Param('bandOpacity', 1.0),
  f32Param('bandWidthM', 0.01),
  f32Param('bandOffset', 0.5),
  f32Param('wetAlphaM', 0.002),
  f32Param('wetRadiusM', 0.01),
  f32Param('wetHardness', 0.25),
  f32Param('nearPlaneM', 0.1),
  f32Param('scatteringAniso', 0.2),
  f32Param('maxDepthM', 2500.0),
  f32Param('fixedWaterDepthM', 5.12),
  f32Param('targetWaveMaskDepthM', 20.48),
  f32Param('velocityToMaskWavesMps', 1.0),
]);

/**  `DrawWaterInfo` orthographic WaterInfo capture material asset. */
export function buildWaterInfoMaterialAsset(): MaterialAsset {
  const asset: MaterialAsset = {
    kind: 'material',
    colorSpace: 'linear',
    passes: [
      {
        name: 'water-info',
        program: { module: 'forgeax_material::water_info_raster_water', bindings: 'group-0' },
        outputs: [{ name: 'waterInfo', format: 'rgba16float' }],
        renderState: {
          tags: { LightMode: 'WaterInfo' },
          cullMode: 'none',
          depthCompare: 'greater-equal',
          depthWriteEnabled: true,
        },
      },
    ],
  };
  assertMaterialAsset(asset, 'water-info');
  return asset;
}

/**  `underwater post-process volume material` post-process volume material asset (V7 byte-truth). */
export function buildUnderwaterPostProcessMaterialAsset(): MaterialAsset {
  const values: Record<string, MaterialValue> = {};
  for (const param of UNDERWATER_POST_PROCESS_PARAMETERS) {
    if (param.default !== undefined) {
      values[param.name] = Array.isArray(param.default) ? [...param.default] : param.default;
    }
  }
  const asset: MaterialAsset = {
    kind: 'material',
    domain: 'post-process',
    colorSpace: 'linear',
    parameters: UNDERWATER_POST_PROCESS_PARAMETERS,
    values,
    passes: [
      {
        name: 'underwater',
        program: {
          module: 'forgeax_material::water_underwater',
          bindings: 'post-process',
          sceneDepth: 'before-pass',
          postProcess: {
            placement: 'after-transparent',
            input: 'current-output',
            output: 'current-output',
          },
        },
        outputs: [{ name: 'color', format: 'rgba16float', writeMask: 7 }],
        renderState: {
          tags: { LightMode: 'PostProcess' },
          cullMode: 'none',
          depthWriteEnabled: false,
        },
      },
    ],
  };
  assertMaterialAsset(asset, 'water-underwater');
  return asset;
}

const SURFACE_MATERIAL_KINDS: readonly WaterMaterialKind[] = Object.freeze([
  'ocean',
  'lake',
  'river',
  'custom',
  'river-to-lake-transition',
  'river-to-ocean-transition',
  'far-mesh',
]);

export function createWaterContentMaterialsPack() {
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.water,
    name: 'Engine Content / Water',
    build: () => {
      const textures = WATER_CONTENT_TEXTURE_BINDINGS;
      const outputs: Record<string, Asset> = {
        [WATER_CONTENT_SOURCE_KEYS.sampler]: WATER_LINEAR_REPEAT_SAMPLER_ASSET,
        [WATER_CONTENT_SOURCE_KEYS.material('water-info')]: buildWaterInfoMaterialAsset(),
        [WATER_CONTENT_SOURCE_KEYS.material('underwater')]:
          buildUnderwaterPostProcessMaterialAsset(),
      };
      for (const kind of SURFACE_MATERIAL_KINDS) {
        outputs[WATER_CONTENT_SOURCE_KEYS.material(kind)] = createWaterMaterialAsset({
          kind,
          textures,
        });
      }
      return ok(outputs);
    },
  });
}

export function createWaterContentSurfaceTexturesPack() {
  return definePack({
    schemaVersion: '2.0.0',
    packageId: WATER_CONTENT_PACKAGE_IDS.waterSurface,
    name: 'Engine Content / Water Surface Textures',
    build: () => {
      const generated = gpuTextureOutputs(
        WATER_CONTENT_PACKAGE_IDS.waterSurface,
        WATER_PROCEDURAL_GENERATOR_NAME,
        createWaterSurfaceTextureGeneratorRecipe(),
      );
      const assets: Record<string, Asset> = {};
      for (const [key, asset] of Object.entries(generated)) {
        const outKey =
          asset.kind === 'gpu-texture'
            ? WATER_CONTENT_SOURCE_KEYS.texture(
                asset.source.output as WaterContentSurfaceTextureName,
              )
            : key;
        assets[outKey] = asset;
      }
      return ok(assets);
    },
  });
}

export function createWaterContentImpulseNoisePack() {
  const shape = { viewDimension: '2d', extent: { width: 256, height: 256 } } as const;
  const mips = { kind: 'custom', levelCount: 9 } as const;
  const writes = ['noise', 'average'];
  const passes: TextureGenerationRasterPass[] = [
    {
      kind: 'raster',
      program: { module: 'forgeax::water_impulse_field', fragmentEntry: 'impulseField' },
      reads: {},
      writes,
    },
  ];
  for (let mipLevel = 1; mipLevel < 9; mipLevel++) {
    passes.push({
      kind: 'raster',
      mipLevel,
      program: { module: 'forgeax::water_impulse_mip', fragmentEntry: 'impulseMip' },
      reads: { previous: { kind: 'local', name: 'average', mipLevel: mipLevel - 1 } },
      writes,
    });
  }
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

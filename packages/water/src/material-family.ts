// SI-metric (m, m/s, m^-1) implementation of Water surface material family & procedural textures:

import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { gpuTextureOutputs } from '@forgeax/engine-pack/source';
import {
  type Asset,
  type AssetGuid as AssetGuidBytes,
  assertMaterialAsset,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialStaticSwitches,
  type MaterialTextureReference,
  type MaterialValue,
  type SamplerAsset,
  type TextureGeneratorAsset,
  WATER_DEFORMATION_INPUTS,
  WATER_DEFORMATION_VERSION,
} from '@forgeax/engine-types';

export type TextureGeneratorRecipe = Omit<TextureGeneratorAsset, 'kind'>;

/** Root pass program identifier matched by `packages/shader-compiler/src/material/cook.ts:871`. */
export const SINGLE_LAYER_WATER_PASS_MODULE = 'forgeax::single-layer-water' as const;

/** Authoritative SLW surface slot WGSL module (`ABI-3` whitelist `water-surface.wgsl`). */
export const WATER_SURFACE_SHADER_MODULE = 'forgeax_material::water_surface' as const;

/** Authoritative SLW vertex deformation slot WGSL module (`ABI-3` whitelist `water-deformation-default.wgsl`). */
export const WATER_DEFAULT_DEFORMATION_MODULE =
  'forgeax_material::water_deformation_default' as const;

/** Zero-byte GPU procedural water detail normal/foam/noise generator shader module. */
export const WATER_NORMAL_FIELD_SHADER_MODULE = 'forgeax_material::water_normal_field' as const;

/** Deterministic procedural texture generator identifier for `gpuTextureOutputs`. */
export const WATER_PROCEDURAL_GENERATOR_NAME = 'water-surface-fields' as const;

/** Default Pack namespace UUID for standalone Water material family closures. */
export const DEFAULT_WATER_MATERIAL_PACKAGE_ID_STRING =
  '019fc0e7-1000-7000-8000-000000000004' as const;

/**
 * Queue >= 3000 prevents `ecs-scene-velocity-sync.ts:741` from routing `WaterBodyCustom` static meshes
 * into the pre-opaque `scene-velocity` depth prepass (`V6-NEW-13a`), while `slw-material-lowering.ts`
 * lowers runtime SLW draws onto dedicated `SINGLE_LAYER_WATER_KERNEL_QUEUE = 2550`.
 */
export const WATER_MATERIAL_ASSET_RENDER_QUEUE = 3000;

/**
 *  `Water_Material` (`@ 0x8f7b`): `TwoSided = true`, `depthWriteEnabled = true`.
 * Explicit `cullMode: 'none'` ensures underwater upward views rasterize the water backface and
 * trigger `Water_Underside` Snell's Window & TIR (`V8-101`).
 */
export const WATER_SURFACE_FORWARD_PASSES: NonNullable<MaterialAsset['passes']> = Object.freeze([
  Object.freeze({
    name: 'forward',
    program: Object.freeze({ module: SINGLE_LAYER_WATER_PASS_MODULE }),
    renderState: Object.freeze({
      tags: Object.freeze({ LightMode: 'Forward' }),
      queue: WATER_MATERIAL_ASSET_RENDER_QUEUE,
      cullMode: 'none' as const,
      depthWriteEnabled: true,
    }),
  }),
]);

/** Unified trilinear repeat sampler shared by Water Content and Pack closures (`V8-101`). */
export const WATER_LINEAR_REPEAT_SAMPLER_ASSET: SamplerAsset = Object.freeze({
  kind: 'sampler',
  magFilter: 'linear',
  minFilter: 'linear',
  mipmapFilter: 'linear',
  addressModeU: 'repeat',
  addressModeV: 'repeat',
  addressModeW: 'repeat',
  maxAnisotropy: 8,
});

export type WaterMaterialKind =
  | 'ocean'
  | 'lake'
  | 'river'
  | 'custom'
  | 'river-to-lake-transition'
  | 'river-to-ocean-transition'
  | 'far-mesh';

export interface WaterSurfaceNumericParameters {
  // WaterAttributes (@ 0x2e49..0x43ce)
  readonly waterAlbedo: readonly [number, number, number];
  readonly waterRoughness: number;
  readonly waterFresnelRoughness: number;
  readonly waterSpecular: number;
  readonly fresnelSpecular: number;
  readonly waterFresnelExponent: number;
  readonly refractionNear: number;
  readonly refractionFar: number;
  readonly refractionDistanceM: number;
  readonly refractionDepthBiasM: number;
  // Water_Material participating medium (@ 0x1415d, 0x157ac..0x15b93)
  readonly absorptionDistanceM: readonly [number, number, number];
  readonly absorptionScale: number;
  readonly scatteringColor: readonly [number, number, number];
  readonly scatteringScalePerM: number;
  readonly foamScatteringColor: readonly [number, number, number];
  readonly foamScatteringScalePerM: number;
  readonly anisotropy: number;
  readonly colorScaleBehindWater: readonly [number, number, number];
  // WaterOpacityMaskFromDepth (@ 0x4f1c: -24.0 cm -> -0.24 m)
  readonly waterOpacityMaskOffsetM: number;
  // WaterTextureSurface (@ 0x16949..0x170e1) & Water_Material (@ 0x143a9..0x144cd)
  readonly nearWaterScaleM: number;
  readonly distantWaterScaleM: number;
  readonly distantWaterSpeed: number;
  readonly nearNormalStrength: number;
  readonly distantNormalStrength: number;
  readonly distantNormalStrengthB: number;
  readonly farNormalFresnelPower: number;
  readonly waterDistantNormalOffsetM: number;
  readonly waterDistantNormalLengthM: number;
  // Grid2D_OceanPatch (@ 0x24f6b1: 150.0 cm -> 1.50 m)
  readonly oceanPatchDomainSizeM: number;
  // Static-equivalent preset switches & WaveVelocityMask (@ 0x1ae2e: 100.0 cm/s -> 1.0 m/s)
  readonly enableWaves: number;
  readonly enableRiver: number;
  readonly enableOceanFoam: number;
  readonly enableWaveVelocityMask: number;
  readonly velocityToMaskWavesMps: number;
  // WaterRiverFlowmaps (@ 0xab77..0xb30f)
  readonly riverTimeModulationSizeM: number;
  readonly riverNormalFlatness: number;
  readonly riverFlowmapDepthDensityPerM: number;
  readonly riverFlowmapDepthBiasM: number;
  readonly riverFlowmapSpeedPerMps: number;
  readonly riverFlowmapDetectionVelocityMps: number;
  readonly riverFoamScaleM: number;
  // BeachFoam (@ 0x27121..0x29de0)
  readonly foamDistanceM: number;
  readonly depthForDfFoamM: number;
  readonly foamDepthMinM: number;
  readonly foamMacroScaleM: number;
  readonly frontFoamScaleM: number;
  readonly foamAttachment: number;
  readonly foamContrast: number;
  readonly foamPower: number;
  readonly foamBoost: number;
  readonly foamHeightBias: number;
  readonly frontFoamHeightBias: number;
  readonly foamScatterBias: number;
  readonly foamTextureBlendMin: number;
  readonly foamTextureBlendWidth: number;
  readonly foamRoughness: number;
  readonly foamOpacity: number;
  readonly foamNormalIntensity: number;
  readonly foamWaveNormalZ: number;
  readonly foamEmissive: readonly [number, number, number];
  // SampleFluidSimulation (@ 0x1d96d..0x20dcd)
  readonly simFoamScaleM: number;
  readonly simFoamContrast: number;
  readonly simFoamDepthMinM: number;
  readonly simFlowmapDetection: number;
  readonly simulationFlowmapSpeed: number;
  // Water_Underside (@ 0x1c155..0x1c665 V7 byte truth)
  readonly criticalAngleDot: number;
  readonly criticalAngleWidth: number;
  readonly criticalAngleBendWidth: number;
  readonly refractionBottomAmount: number;
  readonly lipRefraction: number;
  readonly causticsMaxIntensity: number;
}

/**
 *  `Water_Material` + `Water_Material_Inst` binary byte-truth defaults in SI meters.
 */
export const WATER_BASE_PARAMETERS: Readonly<WaterSurfaceNumericParameters> = Object.freeze({
  waterAlbedo: Object.freeze([0.85, 0.85, 0.85] as const),
  waterRoughness: 0.02,
  waterFresnelRoughness: 0.1,
  waterSpecular: 0.225,
  fresnelSpecular: 0.225,
  waterFresnelExponent: 5.0,
  refractionNear: 1.15,
  refractionFar: 1.02,
  refractionDistanceM: 50.0,
  refractionDepthBiasM: 0.0,

  absorptionDistanceM: Object.freeze([0.1, 1.5, 3.5] as const),
  absorptionScale: 8.0,
  scatteringColor: Object.freeze([1.0, 1.0, 1.0] as const),
  scatteringScalePerM: 0.05,
  foamScatteringColor: Object.freeze([1.0, 1.0, 1.0] as const),
  foamScatteringScalePerM: 0.5,
  anisotropy: 0.1,
  colorScaleBehindWater: Object.freeze([1.0, 1.0, 1.0] as const),

  waterOpacityMaskOffsetM: -0.24,

  nearWaterScaleM: 5.12,
  distantWaterScaleM: 35.0,
  distantWaterSpeed: 0.75,
  nearNormalStrength: 0.25,
  distantNormalStrength: 0.3,
  distantNormalStrengthB: 0.25,
  farNormalFresnelPower: 9.0,
  waterDistantNormalOffsetM: 50.0,
  waterDistantNormalLengthM: 100.0,
  oceanPatchDomainSizeM: 1.5,

  enableWaves: 1.0,
  enableRiver: 0.0,
  enableOceanFoam: 0.0,
  enableWaveVelocityMask: 0.0,
  velocityToMaskWavesMps: 1.0,

  riverTimeModulationSizeM: 27.5,
  riverNormalFlatness: 0.5,
  riverFlowmapDepthDensityPerM: 0.3,
  riverFlowmapDepthBiasM: 0.64,
  riverFlowmapSpeedPerMps: 0.3,
  riverFlowmapDetectionVelocityMps: 0.64,
  riverFoamScaleM: 5.12,

  foamDistanceM: 2.56,
  depthForDfFoamM: 0.64,
  foamDepthMinM: 0.64,
  foamMacroScaleM: 15.36,
  frontFoamScaleM: 6.54,
  foamAttachment: 0.4,
  foamContrast: 1.0,
  foamPower: 0.2,
  foamBoost: 1.0,
  foamHeightBias: -1.0,
  frontFoamHeightBias: -0.5,
  foamScatterBias: 0.25,
  foamTextureBlendMin: 0.4,
  foamTextureBlendWidth: 0.4,
  foamRoughness: 0.4,
  foamOpacity: 1.0,
  foamNormalIntensity: 0.5,
  foamWaveNormalZ: 2.0,
  foamEmissive: Object.freeze([0.0, 0.0, 0.0] as const),

  simFoamScaleM: 3.5,
  simFoamContrast: 0.0,
  simFoamDepthMinM: 0.08,
  simFlowmapDetection: 1.5,
  simulationFlowmapSpeed: 0.75,

  // Water_Underside V7 binary truth:
  // CriticalAngleDot @ 0x1c155 = 0.225 (6666663e)
  // CriticalAngleWidth @ 0x1c299 = 0.01 (0ad7233c)
  // CriticalAngleBendWidth @ 0x1c521 = -0.75 (000040bf)
  // RefractionBottomAmount @ 0x1c3dd = 1.0 (0000803f)
  // LipRefraction @ 0x1c665 = 0.95 (3333733f)
  criticalAngleDot: 0.225,
  criticalAngleWidth: 0.01,
  criticalAngleBendWidth: -0.75,
  refractionBottomAmount: 1.0,
  lipRefraction: 0.95,
  causticsMaxIntensity: 0.4,
});

/**  `Water_Material_CustomMesh`: inherits `Water_Material` base defaults directly. */
export const WATER_CUSTOM_PARAMETERS: Readonly<WaterSurfaceNumericParameters> =
  WATER_BASE_PARAMETERS;

/**  `Water_Material_Ocean` (`@ 0x158ec..0x15b48`). */
export const WATER_OCEAN_PARAMETERS: Readonly<WaterSurfaceNumericParameters> = Object.freeze({
  ...WATER_BASE_PARAMETERS,
  refractionDepthBiasM: 0.0,
  enableWaves: 1.0,
  enableOceanFoam: 1.0,
});

/**  `Water_Material_Lake` (`@ 0x15918..0x15e9a`). */
export const WATER_LAKE_PARAMETERS: Readonly<WaterSurfaceNumericParameters> = Object.freeze({
  ...WATER_BASE_PARAMETERS,
  enableWaves: 1.0,
  enableOceanFoam: 0.0,
  simFoamScaleM: 15.36,
  simFoamContrast: 0.2,
});

/**  `Water_Material_River` (`@ 0x14e16..0x15ce1`). */
export const WATER_RIVER_PARAMETERS: Readonly<WaterSurfaceNumericParameters> = Object.freeze({
  ...WATER_BASE_PARAMETERS,
  enableRiver: 1.0,
  enableWaves: 0.0,
  enableOceanFoam: 0.0,
  riverFlowmapDepthBiasM: 0.96,
  riverFlowmapDepthDensityPerM: 0.5,
  riverFlowmapDetectionVelocityMps: 0.64,
  riverFlowmapSpeedPerMps: 0.2,
  riverFoamScaleM: 15.36,
  riverNormalFlatness: 0.5,
});

/**  `Water_Material_River_To_Lake_Transition` (`@ 0x15b78`). */
export const WATER_RIVER_TO_LAKE_TRANSITION_PARAMETERS: Readonly<WaterSurfaceNumericParameters> =
  Object.freeze({
    ...WATER_RIVER_PARAMETERS,
    enableWaves: 1.0,
    enableOceanFoam: 0.0,
    enableWaveVelocityMask: 1.0,
  });

/**  `Water_Material_River_To_Ocean_Transition` (`@ 0x15c78..0x15eb2`). */
export const WATER_RIVER_TO_OCEAN_TRANSITION_PARAMETERS: Readonly<WaterSurfaceNumericParameters> =
  Object.freeze({
    ...WATER_RIVER_PARAMETERS,
    enableWaves: 1.0,
    enableOceanFoam: 1.0,
    enableWaveVelocityMask: 1.0,
  });

/**
 *  `Water_FarMesh` (`@ 0x22e8..0x2a5f`):
 * `Parent = Water_Material`, `RefractionDepthBias = 0.0`, `EnableWaves = false`, `EnableWaterVSMapping = false`.
 */
export const WATER_FAR_MESH_PARAMETERS: Readonly<WaterSurfaceNumericParameters> = Object.freeze({
  ...WATER_BASE_PARAMETERS,
  refractionDepthBiasM: 0.0,
  enableWaves: 0.0,
  enableRiver: 0.0,
  enableOceanFoam: 0.0,
  enableWaveVelocityMask: 0.0,
  causticsMaxIntensity: 0.0,
});

export function getWaterPresetParameters(
  kind: WaterMaterialKind,
): Readonly<WaterSurfaceNumericParameters> {
  switch (kind) {
    case 'ocean':
      return WATER_OCEAN_PARAMETERS;
    case 'lake':
      return WATER_LAKE_PARAMETERS;
    case 'river':
      return WATER_RIVER_PARAMETERS;
    case 'custom':
      return WATER_CUSTOM_PARAMETERS;
    case 'river-to-lake-transition':
      return WATER_RIVER_TO_LAKE_TRANSITION_PARAMETERS;
    case 'river-to-ocean-transition':
      return WATER_RIVER_TO_OCEAN_TRANSITION_PARAMETERS;
    case 'far-mesh':
      return WATER_FAR_MESH_PARAMETERS;
  }
}

export const WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA: readonly MaterialParameter[] = Object.freeze([
  { name: 'waterAlbedo', type: 'vec3', default: [...WATER_BASE_PARAMETERS.waterAlbedo] },
  { name: 'waterRoughness', type: 'f32', default: WATER_BASE_PARAMETERS.waterRoughness },
  {
    name: 'waterFresnelRoughness',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.waterFresnelRoughness,
  },
  { name: 'waterSpecular', type: 'f32', default: WATER_BASE_PARAMETERS.waterSpecular },
  { name: 'fresnelSpecular', type: 'f32', default: WATER_BASE_PARAMETERS.fresnelSpecular },
  {
    name: 'waterFresnelExponent',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.waterFresnelExponent,
  },
  { name: 'refractionNear', type: 'f32', default: WATER_BASE_PARAMETERS.refractionNear },
  { name: 'refractionFar', type: 'f32', default: WATER_BASE_PARAMETERS.refractionFar },
  {
    name: 'refractionDistanceM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.refractionDistanceM,
  },
  {
    name: 'refractionDepthBiasM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.refractionDepthBiasM,
  },
  {
    name: 'absorptionDistanceM',
    type: 'vec3',
    default: [...WATER_BASE_PARAMETERS.absorptionDistanceM],
  },
  { name: 'absorptionScale', type: 'f32', default: WATER_BASE_PARAMETERS.absorptionScale },
  {
    name: 'scatteringColor',
    type: 'vec3',
    default: [...WATER_BASE_PARAMETERS.scatteringColor],
  },
  {
    name: 'scatteringScalePerM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.scatteringScalePerM,
  },
  {
    name: 'foamScatteringColor',
    type: 'vec3',
    default: [...WATER_BASE_PARAMETERS.foamScatteringColor],
  },
  {
    name: 'foamScatteringScalePerM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.foamScatteringScalePerM,
  },
  { name: 'anisotropy', type: 'f32', default: WATER_BASE_PARAMETERS.anisotropy },
  {
    name: 'colorScaleBehindWater',
    type: 'vec3',
    default: [...WATER_BASE_PARAMETERS.colorScaleBehindWater],
  },
  {
    name: 'waterOpacityMaskOffsetM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.waterOpacityMaskOffsetM,
  },
  { name: 'nearWaterScaleM', type: 'f32', default: WATER_BASE_PARAMETERS.nearWaterScaleM },
  {
    name: 'distantWaterScaleM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.distantWaterScaleM,
  },
  { name: 'distantWaterSpeed', type: 'f32', default: WATER_BASE_PARAMETERS.distantWaterSpeed },
  {
    name: 'nearNormalStrength',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.nearNormalStrength,
  },
  {
    name: 'distantNormalStrength',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.distantNormalStrength,
  },
  {
    name: 'distantNormalStrengthB',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.distantNormalStrengthB,
  },
  {
    name: 'farNormalFresnelPower',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.farNormalFresnelPower,
  },
  {
    name: 'waterDistantNormalOffsetM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.waterDistantNormalOffsetM,
  },
  {
    name: 'waterDistantNormalLengthM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.waterDistantNormalLengthM,
  },
  {
    name: 'oceanPatchDomainSizeM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.oceanPatchDomainSizeM,
  },
  { name: 'enableWaves', type: 'f32', default: WATER_BASE_PARAMETERS.enableWaves },
  { name: 'enableRiver', type: 'f32', default: WATER_BASE_PARAMETERS.enableRiver },
  { name: 'enableOceanFoam', type: 'f32', default: WATER_BASE_PARAMETERS.enableOceanFoam },
  {
    name: 'enableWaveVelocityMask',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.enableWaveVelocityMask,
  },
  {
    name: 'velocityToMaskWavesMps',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.velocityToMaskWavesMps,
  },
  {
    name: 'riverTimeModulationSizeM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverTimeModulationSizeM,
  },
  {
    name: 'riverNormalFlatness',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverNormalFlatness,
  },
  {
    name: 'riverFlowmapDepthDensityPerM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverFlowmapDepthDensityPerM,
  },
  {
    name: 'riverFlowmapDepthBiasM',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverFlowmapDepthBiasM,
  },
  {
    name: 'riverFlowmapSpeedPerMps',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverFlowmapSpeedPerMps,
  },
  {
    name: 'riverFlowmapDetectionVelocityMps',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.riverFlowmapDetectionVelocityMps,
  },
  { name: 'riverFoamScaleM', type: 'f32', default: WATER_BASE_PARAMETERS.riverFoamScaleM },
  { name: 'foamDistanceM', type: 'f32', default: WATER_BASE_PARAMETERS.foamDistanceM },
  { name: 'depthForDfFoamM', type: 'f32', default: WATER_BASE_PARAMETERS.depthForDfFoamM },
  { name: 'foamDepthMinM', type: 'f32', default: WATER_BASE_PARAMETERS.foamDepthMinM },
  { name: 'foamMacroScaleM', type: 'f32', default: WATER_BASE_PARAMETERS.foamMacroScaleM },
  { name: 'frontFoamScaleM', type: 'f32', default: WATER_BASE_PARAMETERS.frontFoamScaleM },
  { name: 'foamAttachment', type: 'f32', default: WATER_BASE_PARAMETERS.foamAttachment },
  { name: 'foamContrast', type: 'f32', default: WATER_BASE_PARAMETERS.foamContrast },
  { name: 'foamPower', type: 'f32', default: WATER_BASE_PARAMETERS.foamPower },
  { name: 'foamBoost', type: 'f32', default: WATER_BASE_PARAMETERS.foamBoost },
  { name: 'foamHeightBias', type: 'f32', default: WATER_BASE_PARAMETERS.foamHeightBias },
  {
    name: 'frontFoamHeightBias',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.frontFoamHeightBias,
  },
  { name: 'foamScatterBias', type: 'f32', default: WATER_BASE_PARAMETERS.foamScatterBias },
  {
    name: 'foamTextureBlendMin',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.foamTextureBlendMin,
  },
  {
    name: 'foamTextureBlendWidth',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.foamTextureBlendWidth,
  },
  { name: 'foamRoughness', type: 'f32', default: WATER_BASE_PARAMETERS.foamRoughness },
  { name: 'foamOpacity', type: 'f32', default: WATER_BASE_PARAMETERS.foamOpacity },
  {
    name: 'foamNormalIntensity',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.foamNormalIntensity,
  },
  { name: 'foamWaveNormalZ', type: 'f32', default: WATER_BASE_PARAMETERS.foamWaveNormalZ },
  { name: 'foamEmissive', type: 'vec3', default: [...WATER_BASE_PARAMETERS.foamEmissive] },
  { name: 'simFoamScaleM', type: 'f32', default: WATER_BASE_PARAMETERS.simFoamScaleM },
  { name: 'simFoamContrast', type: 'f32', default: WATER_BASE_PARAMETERS.simFoamContrast },
  { name: 'simFoamDepthMinM', type: 'f32', default: WATER_BASE_PARAMETERS.simFoamDepthMinM },
  {
    name: 'simFlowmapDetection',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.simFlowmapDetection,
  },
  {
    name: 'simulationFlowmapSpeed',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.simulationFlowmapSpeed,
  },
  { name: 'criticalAngleDot', type: 'f32', default: WATER_BASE_PARAMETERS.criticalAngleDot },
  {
    name: 'criticalAngleWidth',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.criticalAngleWidth,
  },
  {
    name: 'criticalAngleBendWidth',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.criticalAngleBendWidth,
  },
  {
    name: 'refractionBottomAmount',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.refractionBottomAmount,
  },
  { name: 'lipRefraction', type: 'f32', default: WATER_BASE_PARAMETERS.lipRefraction },
  { name: 'waterNormalTexture', type: 'texture' },
  { name: 'riverFlowNormalTexture', type: 'texture' },
  { name: 'waterFoamTexture', type: 'texture' },
  { name: 'riverTimeNoiseTexture', type: 'texture' },
  {
    name: 'waterOceanPatchTexture',
    type: 'texture',
    sampleType: 'unfilterable-float',
    optional: true,
  },
  {
    name: 'causticsMaxIntensity',
    type: 'f32',
    default: WATER_BASE_PARAMETERS.causticsMaxIntensity,
  },
]);

export interface WaterProceduralTextureBindings {
  readonly waterNormalTexture: MaterialTextureReference;
  readonly riverFlowNormalTexture: MaterialTextureReference;
  readonly waterFoamTexture: MaterialTextureReference;
  readonly riverTimeNoiseTexture: MaterialTextureReference;
  readonly linearRepeatSampler?: AssetGuidBytes | string | undefined;
  readonly waterOceanPatchTexture?: MaterialTextureReference | undefined;
}

export interface CreateWaterMaterialOptions {
  readonly kind: WaterMaterialKind;
  readonly textures?: WaterProceduralTextureBindings | undefined;
  readonly overrides?: Partial<WaterSurfaceNumericParameters> | undefined;
  readonly staticSwitches?:
    | Pick<
        MaterialStaticSwitches,
        'waterBakedSimulation' | 'waterFluidSimulation' | 'waterOceanPatch'
      >
    | undefined;
}

function numericParametersToValues(
  preset: Readonly<WaterSurfaceNumericParameters>,
  overrides?: Partial<WaterSurfaceNumericParameters>,
): Record<string, MaterialValue> {
  const merged = overrides === undefined ? preset : { ...preset, ...overrides };
  const out: Record<string, MaterialValue> = {};
  for (const [key, val] of Object.entries(merged)) {
    if (val === undefined) continue;
    out[key] = Array.isArray(val) ? [...val] : (val as number);
  }
  return out;
}

function attachTextureBindings(
  values: Record<string, MaterialValue>,
  textures: WaterProceduralTextureBindings | undefined,
  includeOceanPatch: boolean,
): void {
  if (textures === undefined) return;
  const samplerField =
    textures.linearRepeatSampler === undefined ? {} : { sampler: textures.linearRepeatSampler };
  values.waterNormalTexture = { texture: textures.waterNormalTexture, ...samplerField };
  values.riverFlowNormalTexture = { texture: textures.riverFlowNormalTexture, ...samplerField };
  values.waterFoamTexture = { texture: textures.waterFoamTexture, ...samplerField };
  values.riverTimeNoiseTexture = { texture: textures.riverTimeNoiseTexture, ...samplerField };
  if (includeOceanPatch && textures.waterOceanPatchTexture !== undefined) {
    values.waterOceanPatchTexture = { texture: textures.waterOceanPatchTexture };
  }
}

/**
 * Constructs a validated Single-Layer Water `MaterialAsset` with explicit two-sided
 * `renderState: { cullMode: 'none', depthWriteEnabled: true, queue: 3000 }`.
 */
export function createWaterMaterialAsset(options: CreateWaterMaterialOptions): MaterialAsset {
  const preset = getWaterPresetParameters(options.kind);
  const isFarMesh = options.kind === 'far-mesh';
  const staticSwitches: MaterialStaticSwitches = {
    waterBakedSimulation: options.staticSwitches?.waterBakedSimulation === true,
    waterFluidSimulation: options.staticSwitches?.waterFluidSimulation === true,
    waterOceanPatch: options.staticSwitches?.waterOceanPatch === true,
  };
  const values = numericParametersToValues(preset, options.overrides);
  attachTextureBindings(values, options.textures, staticSwitches.waterOceanPatch === true);

  const asset: MaterialAsset = {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    parameters: WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA,
    staticSwitches,
    surface: {
      model: 'single-layer-water',
      module: WATER_SURFACE_SHADER_MODULE,
      ...(isFarMesh
        ? {}
        : {
            deformation: {
              module: WATER_DEFAULT_DEFORMATION_MODULE,
              version: WATER_DEFORMATION_VERSION,
              inputs: WATER_DEFORMATION_INPUTS,
            },
          }),
    },
    passes: WATER_SURFACE_FORWARD_PASSES,
    values,
  };
  assertMaterialAsset(asset, `water-${options.kind}`);
  return asset;
}

export function createOceanWaterMaterialAsset(
  textures?: WaterProceduralTextureBindings,
  overrides?: Partial<WaterSurfaceNumericParameters>,
  staticSwitches?: CreateWaterMaterialOptions['staticSwitches'],
): MaterialAsset {
  return createWaterMaterialAsset({ kind: 'ocean', textures, overrides, staticSwitches });
}

export function createLakeWaterMaterialAsset(
  textures?: WaterProceduralTextureBindings,
  overrides?: Partial<WaterSurfaceNumericParameters>,
  staticSwitches?: CreateWaterMaterialOptions['staticSwitches'],
): MaterialAsset {
  return createWaterMaterialAsset({ kind: 'lake', textures, overrides, staticSwitches });
}

export function createRiverWaterMaterialAsset(
  textures?: WaterProceduralTextureBindings,
  overrides?: Partial<WaterSurfaceNumericParameters>,
  staticSwitches?: CreateWaterMaterialOptions['staticSwitches'],
): MaterialAsset {
  return createWaterMaterialAsset({ kind: 'river', textures, overrides, staticSwitches });
}

export function createCustomWaterMaterialAsset(
  textures?: WaterProceduralTextureBindings,
  overrides?: Partial<WaterSurfaceNumericParameters>,
  staticSwitches?: CreateWaterMaterialOptions['staticSwitches'],
): MaterialAsset {
  return createWaterMaterialAsset({ kind: 'custom', textures, overrides, staticSwitches });
}

export function createFarMeshWaterMaterialAsset(
  textures?: WaterProceduralTextureBindings,
  overrides?: Partial<WaterSurfaceNumericParameters>,
  staticSwitches?: CreateWaterMaterialOptions['staticSwitches'],
): MaterialAsset {
  return createWaterMaterialAsset({
    kind: 'far-mesh',
    textures,
    overrides: { refractionDepthBiasM: 0.0, ...overrides, causticsMaxIntensity: 0.0 },
    staticSwitches,
  });
}

export interface WaterSurfaceTextureGeneratorOptions {
  readonly normalResolution?: number | undefined;
  readonly noiseResolution?: number | undefined;
}

/**
 * Zero-byte GPU procedural texture recipe generating the 4 tileable water detail maps:
 * - `tiling-normal-height` (`T_Water_TilingNormal_With_Height_02_Softened`)
 * - `river-flow-normal` (`RiverFlowmap_Normal`)
 * - `foam-tiled` (`T_WaterFlow_01_Foam_Tiled` + `_N`)
 * - `low-res-noise` (`LowResBlurredNoise`)
 */
export function createWaterSurfaceTextureGeneratorRecipe(
  options: WaterSurfaceTextureGeneratorOptions = {},
): TextureGeneratorRecipe {
  const detailSize = Math.max(64, Math.trunc(options.normalResolution ?? 512));
  const noiseSize = Math.max(32, Math.trunc(options.noiseResolution ?? 128));
  const detailShape = {
    viewDimension: '2d' as const,
    extent: { width: detailSize, height: detailSize },
  };
  const noiseShape = {
    viewDimension: '2d' as const,
    extent: { width: noiseSize, height: noiseSize },
  };
  const fullMips = { kind: 'generate' as const };

  return {
    values: {},
    inputs: {},
    outputs: {
      'tiling-normal-height': {
        shape: detailShape,
        mips: fullMips,
        format: 'rgba8unorm',
        colorSpace: 'linear',
      },
      'river-flow-normal': {
        shape: detailShape,
        mips: fullMips,
        format: 'rgba8unorm',
        colorSpace: 'linear',
      },
      'foam-tiled': {
        shape: detailShape,
        mips: fullMips,
        format: 'rgba8unorm',
        colorSpace: 'linear',
      },
      'low-res-noise': {
        shape: noiseShape,
        mips: fullMips,
        format: 'rgba8unorm',
        colorSpace: 'linear',
      },
    },
    transient: {},
    passes: [
      {
        kind: 'raster',
        program: {
          module: WATER_NORMAL_FIELD_SHADER_MODULE,
          fragmentEntry: 'fs_water_normal_field',
        },
        reads: {},
        writes: ['tiling-normal-height'],
      },
      {
        kind: 'raster',
        program: {
          module: WATER_NORMAL_FIELD_SHADER_MODULE,
          fragmentEntry: 'fs_water_flow_normal',
        },
        reads: {},
        writes: ['river-flow-normal'],
      },
      {
        kind: 'raster',
        program: {
          module: WATER_NORMAL_FIELD_SHADER_MODULE,
          fragmentEntry: 'fs_water_foam_field',
        },
        reads: {},
        writes: ['foam-tiled'],
      },
      {
        kind: 'raster',
        program: {
          module: WATER_NORMAL_FIELD_SHADER_MODULE,
          fragmentEntry: 'fs_water_low_res_noise',
        },
        reads: {},
        writes: ['low-res-noise'],
      },
    ],
  };
}

export const WATER_MATERIAL_SOURCE_KEYS = Object.freeze({
  sampler: 'sampler/water-repeat',
  generator: `generator/${WATER_PROCEDURAL_GENERATOR_NAME}`,
  tilingNormalHeight: 'texture/water/tiling-normal-height',
  riverFlowNormal: 'texture/water/river-flow-normal',
  foamTiled: 'texture/water/foam-tiled',
  lowResNoise: 'texture/water/low-res-noise',
  ocean: 'material/water/ocean',
  lake: 'material/water/lake',
  river: 'material/water/river',
  custom: 'material/water/custom',
  riverToLakeTransition: 'material/water/river-to-lake-transition',
  riverToOceanTransition: 'material/water/river-to-ocean-transition',
  farMesh: 'material/water/far-mesh',
} as const);

export interface WaterMaterialFamilyGuids {
  readonly sampler: AssetGuidBytes;
  readonly generator: AssetGuidBytes;
  readonly tilingNormalHeight: AssetGuidBytes;
  readonly riverFlowNormal: AssetGuidBytes;
  readonly foamTiled: AssetGuidBytes;
  readonly lowResNoise: AssetGuidBytes;
  readonly ocean: AssetGuidBytes;
  readonly lake: AssetGuidBytes;
  readonly river: AssetGuidBytes;
  readonly custom: AssetGuidBytes;
  readonly riverToLakeTransition: AssetGuidBytes;
  readonly riverToOceanTransition: AssetGuidBytes;
  readonly farMesh: AssetGuidBytes;
}

export interface WaterMaterialFamilyClosure {
  readonly packageId: PackageId;
  readonly guids: WaterMaterialFamilyGuids;
  readonly assetsBySourceKey: Readonly<Record<string, Asset>>;
}

export function resolveWaterMaterialPackageId(packageId?: PackageId | string): PackageId {
  if (packageId instanceof Uint8Array) return packageId as PackageId;
  const raw = packageId ?? DEFAULT_WATER_MATERIAL_PACKAGE_ID_STRING;
  const parsed = PackageId.parse(raw);
  if (!parsed.ok) {
    throw new TypeError(`Invalid Water material PackageId: ${String(raw)}`);
  }
  return parsed.value;
}

export function deriveWaterMaterialFamilyGuids(
  packageIdInput?: PackageId | string,
): WaterMaterialFamilyGuids {
  const pkg = resolveWaterMaterialPackageId(packageIdInput);
  const derive = (key: string): AssetGuidBytes => AssetGuid.derive(pkg, key) as AssetGuidBytes;
  return Object.freeze({
    sampler: derive(WATER_MATERIAL_SOURCE_KEYS.sampler),
    generator: derive(WATER_MATERIAL_SOURCE_KEYS.generator),
    tilingNormalHeight: derive(WATER_MATERIAL_SOURCE_KEYS.tilingNormalHeight),
    riverFlowNormal: derive(WATER_MATERIAL_SOURCE_KEYS.riverFlowNormal),
    foamTiled: derive(WATER_MATERIAL_SOURCE_KEYS.foamTiled),
    lowResNoise: derive(WATER_MATERIAL_SOURCE_KEYS.lowResNoise),
    ocean: derive(WATER_MATERIAL_SOURCE_KEYS.ocean),
    lake: derive(WATER_MATERIAL_SOURCE_KEYS.lake),
    river: derive(WATER_MATERIAL_SOURCE_KEYS.river),
    custom: derive(WATER_MATERIAL_SOURCE_KEYS.custom),
    riverToLakeTransition: derive(WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition),
    riverToOceanTransition: derive(WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition),
    farMesh: derive(WATER_MATERIAL_SOURCE_KEYS.farMesh),
  });
}

export interface CreateWaterMaterialFamilyClosureOptions
  extends WaterSurfaceTextureGeneratorOptions {
  readonly staticSwitches?: CreateWaterMaterialOptions['staticSwitches'];
}

export function createWaterMaterialFamilyClosure(
  packageIdInput?: PackageId | string,
  options: CreateWaterMaterialFamilyClosureOptions = {},
): WaterMaterialFamilyClosure {
  const packageId = resolveWaterMaterialPackageId(packageIdInput);
  const guids = deriveWaterMaterialFamilyGuids(packageId);
  const generatedTextures = gpuTextureOutputs(
    packageId,
    WATER_PROCEDURAL_GENERATOR_NAME,
    createWaterSurfaceTextureGeneratorRecipe(options),
  );

  const assetsBySourceKey: Record<string, Asset> = {
    [WATER_MATERIAL_SOURCE_KEYS.sampler]: WATER_LINEAR_REPEAT_SAMPLER_ASSET,
  };

  for (const [rawKey, asset] of Object.entries(generatedTextures)) {
    if (asset.kind === 'texture-generator') {
      assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.generator] = asset;
    } else if (asset.kind === 'gpu-texture') {
      switch (asset.source.output) {
        case 'tiling-normal-height':
          assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.tilingNormalHeight] = asset;
          break;
        case 'river-flow-normal':
          assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.riverFlowNormal] = asset;
          break;
        case 'foam-tiled':
          assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.foamTiled] = asset;
          break;
        case 'low-res-noise':
          assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.lowResNoise] = asset;
          break;
        default:
          assetsBySourceKey[rawKey] = asset;
          break;
      }
    } else {
      assetsBySourceKey[rawKey] = asset;
    }
  }

  const textures: WaterProceduralTextureBindings = {
    waterNormalTexture: AssetGuid.format(guids.tilingNormalHeight),
    riverFlowNormalTexture: AssetGuid.format(guids.riverFlowNormal),
    waterFoamTexture: AssetGuid.format(guids.foamTiled),
    riverTimeNoiseTexture: AssetGuid.format(guids.lowResNoise),
    linearRepeatSampler: AssetGuid.format(guids.sampler),
  };

  const staticSwitches = options.staticSwitches;
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.ocean] = createOceanWaterMaterialAsset(
    textures,
    undefined,
    staticSwitches,
  );
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.lake] = createLakeWaterMaterialAsset(
    textures,
    undefined,
    staticSwitches,
  );
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.river] = createRiverWaterMaterialAsset(
    textures,
    undefined,
    staticSwitches,
  );
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.custom] = createCustomWaterMaterialAsset(
    textures,
    undefined,
    staticSwitches,
  );
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition] = createWaterMaterialAsset({
    kind: 'river-to-lake-transition',
    textures,
    staticSwitches,
  });
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition] = createWaterMaterialAsset({
    kind: 'river-to-ocean-transition',
    textures,
    staticSwitches,
  });
  assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.farMesh] = createFarMeshWaterMaterialAsset(textures);

  return Object.freeze({
    packageId,
    guids,
    assetsBySourceKey: Object.freeze(assetsBySourceKey),
  });
}

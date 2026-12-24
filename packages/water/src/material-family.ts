import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import {
  type MaterialAsset,
  type MaterialParameter,
  type MaterialStaticSwitches,
  type MaterialValue,
  WATER_DEFORMATION_INPUTS,
  WATER_DEFORMATION_VERSION,
} from '@forgeax/engine-types';

export const WATER_MATERIAL_FAMILY_KEYS = [
  'root',
  'instance',
  'river',
  'lake',
  'ocean',
  'custom',
  'river-to-lake',
  'river-to-ocean',
  'river-lod',
  'lake-lod',
  'ocean-lod',
  'custom-lod',
  'far',
  'hlod',
  'water-info',
  'underwater',
  'custom-underwater',
] as const;
export type WaterMaterialFamilyKey = (typeof WATER_MATERIAL_FAMILY_KEYS)[number];
export const DEFAULT_WATER_SURFACE_MODULE = 'forgeax_material::water_surface' as const;
export const DEFAULT_WATER_DEFORMATION_MODULE =
  'forgeax_material::water_deformation_default' as const;

export interface WaterMaterialBranchModules {
  readonly surfaceModule?: string;
  readonly deformationModule?: string;
}

export interface WaterMaterialFamilyOptions extends WaterMaterialBranchModules {
  readonly branchModules?: Partial<Record<WaterMaterialFamilyKey, WaterMaterialBranchModules>>;
  /** Auto-bind stock `WaterContent.textures` & `WaterContent.sampler` for any omitted texture keys. */
  readonly stockTextures?: boolean;
  /** Optional static-switch overrides applied on the shared `root` surface material (inherited by derived surface branches). */
  readonly staticSwitches?: MaterialStaticSwitches;
  /** Optional per-branch static-switch overrides applied after branch derivation (e.g. `{ far: { waterSsr: false, waterRefraction: false } }`). */
  readonly branchStaticSwitches?: Partial<Record<WaterMaterialFamilyKey, MaterialStaticSwitches>>;
  /** Optional per-branch parameter value overrides applied after branch derivation (e.g. `{ far: { roughness: 0.085 } }`). */
  readonly branchValues?: Partial<
    Record<WaterMaterialFamilyKey, Readonly<Record<string, MaterialValue>>>
  >;
}

export type WaterMaterialFamilySlots = Readonly<{
  surfaceMaterialGuid: string;
  waterInfoMaterialGuid: string;
  lodMaterialGuid: string;
  underwaterPostProcessMaterialGuid: string;
  riverToLakeTransitionMaterialGuid?: string;
  riverToOceanTransitionMaterialGuid?: string;
}>;

export interface WaterMaterialFamily {
  readonly guids: Readonly<Record<WaterMaterialFamilyKey, string>>;
  readonly outputs: Readonly<Record<string, MaterialAsset>>;
}

const param = (
  name: string,
  type: MaterialParameter['type'],
  value: MaterialValue,
): MaterialParameter => ({ name, type, default: value });

/** Author-time optical values are stored in inverse meters. */
export const WATER_SURFACE_PARAMETERS: readonly MaterialParameter[] = Object.freeze([
  param('absorptionPerM', 'vec3', [1.25, 1 / 12, 1 / 28]),
  param('scatteringPerM', 'vec3', [0.05, 0.05, 0.05]),
  param('foamScatteringPerM', 'vec3', [0.5, 0.5, 0.5]),
  param('coefficientMask', 'f32', 1),
  param('roughness', 'f32', 0.02),
  param('fresnelRoughness', 'f32', 0.12),
  param('specular', 'f32', 0.225),
  param('waterAlbedo', 'vec3', [0.85, 0.85, 0.85]),
  param('causticsMaxIntensity', 'f32', 1),
  param('criticalAngleDot', 'f32', 0.225),
  param('criticalAngleWidth', 'f32', 0.01),
  param('criticalAngleBendWidth', 'f32', -0.75),
  param('refractionBottomAmount', 'f32', 1),
  param('lipRefraction', 'f32', 0.95),
  param('opacityMaskDepthOffsetM', 'f32', 0.24),
  param('simulationWaterDepthM', 'f32', 0),
  param('fluidNormalStrength', 'f32', 1),
  param('fluidDisplacementMultiplier', 'f32', 1),
  param('maximumFluidDisplacementM', 'f32', 10.24),
  param('showFluidSimulation', 'f32', 1),
  param('phaseG', 'f32', 0.1),
  param('refractionPixelNormalStrength', 'f32', 1.15),
  param('distantRefractionPixelNormalStrength', 'f32', 1.02),
  param('refractionDistanceM', 'f32', 50),
  param('colorScaleBehindWater', 'vec3', [1, 1, 1]),
  param('maximumOpticalDistanceM', 'f32', 1000),
  param('maximumFlowVelocityMPerSec', 'f32', 10.24),
  param('waveVelocityMaskThresholdMPerSec', 'f32', 1),
  param('flowSpeed', 'f32', 1),
  param('flowMapTiling', 'f32', 1),
  param('flowmapDepthBiasM', 'f32', 0.64),
  param('flowmapDepthDensityPerM', 'f32', 0.3),
  param('flowmapDetectionVelocityMPerSec', 'f32', 0.64),
  param('flowmapSpeed', 'f32', 0.003),
  param('flowmapTimeModulationSizeM', 'f32', 27.5),
  param('flowmapFlip', 'vec4', [1, -1, 0, 0]),
  param('riverNormalTilingM', 'f32', 5.12),
  param('normalFlatness', 'f32', 0.5),
  param('normalTilingM', 'f32', 5.12),
  param('distantNormalTilingM', 'f32', 120),
  param('normalSpeed', 'f32', 0.75),
  param('normalStrength', 'f32', 0.25),
  param('distantNormalStrength', 'f32', 0.06),
  param('normalFarStartM', 'f32', 65),
  param('normalFarRangeM', 'f32', 200),
  param('foamTilingM', 'f32', 15.36),
  param('foamVelocityMPerSec', 'vec2', [0, 0]),
  param('foamDepthMinimumM', 'f32', 0.08),
  param('foamContrast', 'f32', 1),
  param('foamAmount', 'f32', 1),
  param('foamRoughness', 'f32', 0.4),
  param('foamAttachment', 'f32', 0.4),
  param('foamNormalIntensity', 'f32', 0.5),
  param('foamNormalUvOffset', 'f32', 0.0019529999699443579),
  param('foamNormalZ', 'f32', 2),
  param('foamNormalMultiplier', 'vec3', [0.5, 0.5, 1]),
  param('foamEmissiveColor', 'vec3', [0, 0, 0]),
  param('foamPower', 'f32', 0.2),
  param('foamBoost', 'f32', 1),
  param('foamHeightBias', 'f32', -1),
  param('foamFrontScaleM', 'f32', 6.54),
  param('foamFrontHeightBias', 'f32', -0.5),
  param('foamScatteringMip', 'f32', 8),
  param('foamScatteringFollowsCoverage', 'f32', 0),
  param('foamScatterBias', 'f32', 0.25),
  param('waveCaptureSizeM', 'f32', 100),
  param('fluidSimulationSizeM', 'f32', 20.48),
  param('simulationLocationM', 'vec3', [0, 0, 0]),
  param('simulationFoamContrast', 'f32', 0),
  param('oceanPatchDomainM', 'f32', 2.5),
  param('oceanPatchNormalStrength', 'f32', 1),
  param('oceanPatchAdvectionSpeed', 'f32', 1),
  param('WPOWaveScale', 'f32', 1),
  param('BakedWaterSimSize', 'f32', 256),
  param('oceanPatchPulseSeconds', 'f32', 1),
  param('oceanPatchBracketAngleDegrees', 'f32', 0),
  param('oceanPatchBracketSpeedMPerSec', 'f32', 0),
  param('refractionDepthBias', 'f32', 0),
  param('surfaceCrestFoamAmount', 'f32', 0),
  param('surfaceCrestFoamCompressionMinimum', 'f32', 0.12),
  param('surfaceCrestFoamCompressionRange', 'f32', 0.32),
  param('surfaceCrestFoamPersistenceSeconds', 'f32', 0),
  param('surfaceCrestFoamDriftMPerSec', 'vec2', [0.16, -0.38]),
  param('sceneDepthFoamAmount', 'f32', 0),
  param('sceneDepthFoamWidthM', 'f32', 1.2),
  param('contactFoamAmount', 'f32', 1),
  ...[
    'waterNormalTexture',
    'waterFlowTexture',
    'waterFoamTexture',
    'waterFlowNormalTexture',
    'waterFoamNormalTexture',
    'waterNoiseTexture',
  ].map((name): MaterialParameter => ({ name, type: 'texture' })),
  { name: 'waterVolumeNoiseTexture', type: 'texture_3d' },
  ...['waterOceanPatchTexture', 'NormalDetailTex'].map(
    (name): MaterialParameter => ({ name, type: 'texture', sampleType: 'unfilterable-float' }),
  ),
]);

export const WATER_UNDERWATER_PARAMETERS: readonly MaterialParameter[] = Object.freeze([
  param('underwaterAbsorptionPerM', 'vec3', [1 / 3, 1 / 15, 2 / 75]),
  param('underwaterFogPerM', 'f32', 0.02),
  param('underwaterMaximumDistanceM', 'f32', 2500),
  param('underwaterAmbientColor', 'vec3', [0.025, 0.1, 0.1875]),
  param('underwaterScatterColor', 'vec3', [1.5, 3, 2.25]),
  param('underwaterPhaseG', 'f32', 0.2),
  param('underwaterNearPlaneM', 'f32', 0.1),
  param('underwaterWetAlphaM', 'f32', 0.002),
  param('underwaterWetLocationM', 'f32', 0),
  param('underwaterWetRadiusM', 'f32', 0.01),
  param('underwaterWetHardness', 'f32', 0.25),
  param('underwaterBandWidthM', 'f32', 0.01),
  param('underwaterBandOffset', 'f32', 0.5),
  param('underwaterBandColor', 'vec3', [0.08, 1.6, 2.4]),
  param('underwaterBandOpacity', 'f32', 1),
  param('maximumFlowVelocityMPerSec', 'f32', 10.24),
]);

const WGSL_MODULE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]*(?:::[A-Za-z_][A-Za-z0-9_.-]*)*$/;
const NON_SURFACE_BRANCH_KEYS = new Set<WaterMaterialFamilyKey>([
  'water-info',
  'underwater',
  'custom-underwater',
]);

const FIXED_NO_INFO_SWITCHES: MaterialStaticSwitches = {
  waterVertexMapping: false,
  waterDynamicBoundsClip: false,
  waterInfo: false,
  waterFixedHeight: true,
  waterFixedDepth: true,
};

const DERIVED_BRANCH_SPECS: readonly [
  key: WaterMaterialFamilyKey,
  base: WaterMaterialFamilyKey,
  switches?: MaterialStaticSwitches,
  values?: Readonly<Record<string, MaterialValue>>,
][] = [
  ['instance', 'root', { waterWaves: true, waterInfo: true }],
  [
    'river',
    'instance',
    { waterWaves: false, waterRiver: true, waterFlowmap: true },
    {
      flowmapDepthBiasM: 0.96,
      flowmapDepthDensityPerM: 0.5,
      flowmapDetectionVelocityMPerSec: 0.64,
      flowmapSpeed: 0.002,
      riverNormalTilingM: 15.36,
      normalFlatness: 0.5,
      refractionDepthBias: 0,
      flowmapFlip: [1, -1, 0, 0],
    },
  ],
  [
    'lake',
    'instance',
    { waterWaves: true },
    { simulationFoamContrast: 0.2, refractionDepthBias: 0 },
  ],
  ['ocean', 'instance', { waterWaves: true }, { refractionDepthBias: 0 }],
  ['custom', 'root', { waterWaves: true, ...FIXED_NO_INFO_SWITCHES }],
  ['river-to-lake', 'river', { waterTransitionLake: true, waterInfo: true }],
  ['river-to-ocean', 'river', { waterTransitionOcean: true, waterInfo: true }],
  ['far', 'root', { waterWaves: false, ...FIXED_NO_INFO_SWITCHES }],
  ['hlod', 'far'],
  [
    'custom-underwater',
    'underwater',
    { waterInfo: false, waterFixedHeight: true, waterFixedDepth: true },
  ],
];

function validateWaterShaderModuleId(
  value: string | undefined,
  slot: 'surfaceModule' | 'deformationModule',
  scope: string,
): void {
  if (value === undefined) return;
  if (value.trim().length === 0 || value.trim() !== value || !WGSL_MODULE_ID_RE.test(value)) {
    const requiredFn =
      slot === 'surfaceModule'
        ? 'fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData'
        : 'fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput';
    throw new Error(
      `buildWaterMaterialFamily: invalid ${scope} ${slot} "${value}"; expected a non-empty WGSL #define_import_path module identifier exporting ${requiredFn}`,
    );
  }
}

function validateWaterMaterialFamilyOptions(options: WaterMaterialFamilyOptions): void {
  validateWaterShaderModuleId(options.surfaceModule, 'surfaceModule', 'root');
  validateWaterShaderModuleId(options.deformationModule, 'deformationModule', 'root');
  if (options.branchModules) {
    for (const [rawKey, branch] of Object.entries(options.branchModules)) {
      const key = rawKey as WaterMaterialFamilyKey;
      if (!WATER_MATERIAL_FAMILY_KEYS.includes(key) || NON_SURFACE_BRANCH_KEYS.has(key)) {
        throw new Error(
          `buildWaterMaterialFamily: branchModules key "${rawKey}" is not a Single-Layer Water surface branch`,
        );
      }
      if (!branch) continue;
      validateWaterShaderModuleId(branch.surfaceModule, 'surfaceModule', `branch "${key}"`);
      validateWaterShaderModuleId(branch.deformationModule, 'deformationModule', `branch "${key}"`);
    }
  }
  if (options.branchStaticSwitches) {
    for (const rawKey of Object.keys(options.branchStaticSwitches)) {
      if (!WATER_MATERIAL_FAMILY_KEYS.includes(rawKey as WaterMaterialFamilyKey)) {
        throw new Error(
          `buildWaterMaterialFamily: branchStaticSwitches key "${rawKey}" is not a valid water material family branch`,
        );
      }
    }
  }
  if (options.branchValues) {
    for (const rawKey of Object.keys(options.branchValues)) {
      if (!WATER_MATERIAL_FAMILY_KEYS.includes(rawKey as WaterMaterialFamilyKey)) {
        throw new Error(
          `buildWaterMaterialFamily: branchValues key "${rawKey}" is not a valid water material family branch`,
        );
      }
    }
  }
}

function applySurfaceBranchModules(
  asset: MaterialAsset,
  key: WaterMaterialFamilyKey,
  options: WaterMaterialFamilyOptions,
): MaterialAsset {
  if (!asset.surface || NON_SURFACE_BRANCH_KEYS.has(key)) return asset;
  const branch = options.branchModules?.[key];
  const surfaceModule =
    branch?.surfaceModule ?? options.surfaceModule ?? DEFAULT_WATER_SURFACE_MODULE;
  const isWaveDeformed =
    asset.staticSwitches?.waterWaves === true ||
    asset.staticSwitches?.waterTransitionLake === true ||
    asset.staticSwitches?.waterTransitionOcean === true;
  const defaultDeformation = isWaveDeformed
    ? (options.deformationModule ?? DEFAULT_WATER_DEFORMATION_MODULE)
    : DEFAULT_WATER_DEFORMATION_MODULE;
  const deformationModule = branch?.deformationModule ?? defaultDeformation;
  if (
    asset.surface.module === surfaceModule &&
    asset.surface.deformation?.module === deformationModule
  ) {
    return asset;
  }
  return {
    ...asset,
    surface: {
      ...asset.surface,
      module: surfaceModule,
      deformation: {
        module: deformationModule,
        version: WATER_DEFORMATION_VERSION,
        inputs: WATER_DEFORMATION_INPUTS,
      },
    },
  };
}

function stockWaterSurfaceTextureDefaults(): Readonly<Record<string, MaterialValue>> {
  const pkg = (suffix: string) => {
    const parsed = PackageId.parse(`019fc0e7-1000-7000-8000-00000000000${suffix}`);
    if (!parsed.ok) throw new TypeError(`Invalid stock Water package id suffix: ${suffix}`);
    return parsed.value;
  };
  const sampler = AssetGuid.format(AssetGuid.derive(pkg('4'), 'sampler/water-repeat'));
  const volumePkg = pkg('5');
  const surfacePkg = pkg('7');
  const entries = [
    ['waterNormalTexture', surfacePkg, 'normal'],
    ['waterFlowTexture', surfacePkg, 'river-diffuse'],
    ['waterFlowNormalTexture', surfacePkg, 'river-normal'],
    ['waterFoamTexture', surfacePkg, 'foam'],
    ['waterFoamNormalTexture', surfacePkg, 'foam-normal'],
    ['waterNoiseTexture', surfacePkg, 'noise'],
    ['waterVolumeNoiseTexture', volumePkg, 'volume-noise'],
  ] as const;
  return Object.fromEntries(
    entries.map(([slot, ownerPkg, name]) => [
      slot,
      { texture: AssetGuid.format(AssetGuid.derive(ownerPkg, `texture/water/${name}`)), sampler },
    ]),
  );
}

/** Ordinary root/child assets with consumer-authored Pack texture references. */
export function buildWaterMaterialFamily(
  packageId: PackageId,
  prefix = 'material/water',
  values: Readonly<Record<string, MaterialValue>> = {},
  options: WaterMaterialFamilyOptions = {},
): WaterMaterialFamily {
  validateWaterMaterialFamilyOptions(options);
  const rootValues: Record<string, MaterialValue> = {};
  const mergedInput = options.stockTextures
    ? { ...stockWaterSurfaceTextureDefaults(), ...values }
    : values;
  for (const [k, v] of Object.entries(mergedInput)) {
    if (v !== undefined) rootValues[k] = v;
  }

  const guids = Object.fromEntries(
    WATER_MATERIAL_FAMILY_KEYS.map((key) => [
      key,
      AssetGuid.format(AssetGuid.derive(packageId, `${prefix}/${key}`)),
    ]),
  ) as Record<WaterMaterialFamilyKey, string>;

  const assets: Partial<Record<WaterMaterialFamilyKey, MaterialAsset>> = {
    root: {
      kind: 'material',
      domain: 'surface',
      colorSpace: 'linear',
      parameters: WATER_SURFACE_PARAMETERS,
      values: rootValues,
      surface: {
        model: 'single-layer-water',
        module: DEFAULT_WATER_SURFACE_MODULE,
        deformation: {
          module: DEFAULT_WATER_DEFORMATION_MODULE,
          version: WATER_DEFORMATION_VERSION,
          inputs: WATER_DEFORMATION_INPUTS,
        },
      },
      staticSwitches: {
        waterWaves: true,
        waterVertexMapping: true,
        waterDynamicBoundsClip: true,
        waterInfo: true,
        waterBakedSimulation: false,
        waterOceanPatch: false,
        waterVisualNormalDetail: false,
        waterOceanDisplacement: false,
        waterFixedVelocity: false,
        waterFixedHeight: false,
        waterFixedDepth: false,
        waterFlowmap: rootValues.waterFlowNormalTexture !== undefined,
        waterNormalTexture: rootValues.waterNormalTexture !== undefined,
        waterRefraction: true,
        waterReflections: true,
        waterSsr: true,
        waterRiver: false,
        ...options.staticSwitches,
      },
      passes: [
        {
          name: 'forward',
          program: { module: 'forgeax::single-layer-water' },
          renderState: {
            tags: { LightMode: 'Forward' },
            queue: 2000,
            cullMode: 'none',
            depthWriteEnabled: true,
          },
        },
        {
          name: 'shadow',
          program: {
            module: 'forgeax::single-layer-water',
            vertexEntry: 'vs_water_shadow',
            fragmentEntry: 'fs_water_shadow',
          },
          renderState: {
            tags: { LightMode: 'ShadowCaster' },
            cullMode: 'none',
            depthWriteEnabled: true,
          },
        },
      ],
    },
    'water-info': {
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
            depthCompare: 'greater',
            depthWriteEnabled: true,
          },
        },
      ],
    },
    underwater: {
      kind: 'material',
      domain: 'post-process',
      colorSpace: 'linear',
      parameters: WATER_UNDERWATER_PARAMETERS,
      staticSwitches: {
        waterInfo: true,
        waterBakedSimulation: false,
        waterFixedVelocity: false,
        waterFixedHeight: false,
        waterFixedDepth: false,
      },
      passes: [
        {
          name: 'underwater',
          program: {
            module: 'forgeax_material::water_underwater',
            bindings: 'post-process',
            sceneDepth: 'before-pass',
            postProcess: {
              placement: 'after-tonemap',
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
    },
  };

  const derive = (
    baseKey: WaterMaterialFamilyKey,
    switches?: MaterialStaticSwitches,
    overrides?: Readonly<Record<string, MaterialValue>>,
  ): MaterialAsset => {
    const base = assets[baseKey];
    if (!base) throw new Error(`Missing base Water material family member ${baseKey}`);
    const mergedValues = { ...base.values, ...overrides };
    const mergedSwitches =
      base.staticSwitches === undefined && switches === undefined
        ? undefined
        : { ...base.staticSwitches, ...switches };
    return {
      ...base,
      ...(Object.keys(mergedValues).length === 0 ? {} : { values: mergedValues }),
      ...(mergedSwitches === undefined ? {} : { staticSwitches: mergedSwitches }),
    };
  };

  for (const [key, baseKey, switches, overrides] of DERIVED_BRANCH_SPECS) {
    assets[key] = derive(baseKey, switches, overrides);
  }
  for (const body of ['river', 'lake', 'ocean', 'custom'] as const) {
    assets[`${body}-lod`] = derive(body, { waterInfo: false, waterVertexMapping: false });
  }

  for (const key of WATER_MATERIAL_FAMILY_KEYS) {
    const asset = assets[key];
    if (!asset) continue;
    const extraSwitches = options.branchStaticSwitches?.[key];
    const extraValues = options.branchValues?.[key];
    if (extraSwitches === undefined && extraValues === undefined) continue;
    const mergedValues =
      extraValues === undefined ? asset.values : { ...asset.values, ...extraValues };
    const mergedSwitches =
      extraSwitches === undefined
        ? asset.staticSwitches
        : { ...asset.staticSwitches, ...extraSwitches };
    assets[key] = {
      ...asset,
      ...(mergedValues === undefined || Object.keys(mergedValues).length === 0
        ? {}
        : { values: mergedValues }),
      ...(mergedSwitches === undefined ? {} : { staticSwitches: mergedSwitches }),
    };
  }

  return Object.freeze({
    guids: Object.freeze(guids),
    outputs: Object.freeze(
      Object.fromEntries(
        WATER_MATERIAL_FAMILY_KEYS.map((key) => {
          const asset = assets[key];
          if (!asset) throw new Error(`Missing Water material family member ${key}`);
          return [`${prefix}/${key}`, applySurfaceBranchModules(asset, key, options)];
        }),
      ),
    ),
  });
}

/** Body slots keep independent material identities even when their roots are shared. */
export function waterMaterialFamilySlots(
  family: Pick<WaterMaterialFamily, 'guids'> | Readonly<Record<WaterMaterialFamilyKey, string>>,
  type: 'river' | 'lake' | 'ocean' | 'custom',
): WaterMaterialFamilySlots {
  const guids = 'guids' in family ? family.guids : family;
  return Object.freeze({
    surfaceMaterialGuid: guids[type],
    waterInfoMaterialGuid: guids['water-info'],
    lodMaterialGuid: guids[`${type}-lod`],
    underwaterPostProcessMaterialGuid:
      guids[type === 'custom' ? 'custom-underwater' : 'underwater'],
    ...(type === 'river'
      ? {
          riverToLakeTransitionMaterialGuid: guids['river-to-lake'],
          riverToOceanTransitionMaterialGuid: guids['river-to-ocean'],
        }
      : {}),
  });
}

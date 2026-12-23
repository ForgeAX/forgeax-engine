import {
  type MaterialAsset,
  type MaterialParameter,
  type MaterialRootAsset,
  type MaterialStaticSwitches,
  standardSurfaceParameters,
  WATER_DEFORMATION_INPUTS,
  WATER_DEFORMATION_VERSION,
  waterDeformationInputLayout,
  waterDeformationInputLayoutHash,
} from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import { cookMaterialAsset } from '../cook.js';
import { collectMaterialSources, materialShaderSourceRoots } from '../pack-cooker.js';
import { buildMaterialSourceCatalog, type MaterialSourceCatalog } from '../source-catalog.js';

const surface = `#define_import_path test::water_mapping_surface
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::water_waves::{waterBodyHeightDepth, waterBodyVelocity, waterMaterialDrawData}
fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
  let body = waterMaterialDrawData.bodyIndex;
  let heightDepth = waterBodyHeightDepth(body, input.positionWS.xz, vec3<f32>(0.0));
  let flow = waterBodyVelocity(body, input.positionWS.xz, input.vertexFlowXZ);
  return SingleLayerWaterSurfaceData(normalize(input.geometricNormalWS),
    clamp(abs(heightDepth.y) * 0.01, 0.02, 1.0), 1.0, 0.0,
    vec3<f32>(1.25, 0.0833333333, 0.0357142857), vec3<f32>(0.05 + length(flow) * 0.001),
    1.30990195, 0.1, 1.15, 0.0, vec3<f32>(1.0), vec3<f32>(0.85), 0.0, vec3<f32>(0.0));
}`;

const UE58_WATER_BASE_PARAMETERS = {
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
  foamEmissive: Object.freeze([0.2874409, 1.0, 0.1878208] as const),

  simFoamScaleM: 3.5,
  simFoamContrast: 0.0,
  simFoamDepthMinM: 0.08,
  simFlowmapDetection: 1.5,
  simulationFlowmapSpeed: 0.75,

  // Water_Underside.uasset V7 binary truth:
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
} as const;

const STOCK_WATER_SURFACE_PARAMETERS: readonly MaterialParameter[] = [
  { name: 'waterAlbedo', type: 'vec3', default: [...UE58_WATER_BASE_PARAMETERS.waterAlbedo] },
  { name: 'waterRoughness', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.waterRoughness },
  {
    name: 'waterFresnelRoughness',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.waterFresnelRoughness,
  },
  { name: 'waterSpecular', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.waterSpecular },
  { name: 'fresnelSpecular', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.fresnelSpecular },
  {
    name: 'waterFresnelExponent',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.waterFresnelExponent,
  },
  { name: 'refractionNear', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.refractionNear },
  { name: 'refractionFar', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.refractionFar },
  {
    name: 'refractionDistanceM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.refractionDistanceM,
  },
  {
    name: 'refractionDepthBiasM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.refractionDepthBiasM,
  },
  {
    name: 'absorptionDistanceM',
    type: 'vec3',
    default: [...UE58_WATER_BASE_PARAMETERS.absorptionDistanceM],
  },
  { name: 'absorptionScale', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.absorptionScale },
  {
    name: 'scatteringColor',
    type: 'vec3',
    default: [...UE58_WATER_BASE_PARAMETERS.scatteringColor],
  },
  {
    name: 'scatteringScalePerM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.scatteringScalePerM,
  },
  {
    name: 'foamScatteringColor',
    type: 'vec3',
    default: [...UE58_WATER_BASE_PARAMETERS.foamScatteringColor],
  },
  {
    name: 'foamScatteringScalePerM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.foamScatteringScalePerM,
  },
  { name: 'anisotropy', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.anisotropy },
  {
    name: 'colorScaleBehindWater',
    type: 'vec3',
    default: [...UE58_WATER_BASE_PARAMETERS.colorScaleBehindWater],
  },
  {
    name: 'waterOpacityMaskOffsetM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.waterOpacityMaskOffsetM,
  },
  { name: 'nearWaterScaleM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.nearWaterScaleM },
  {
    name: 'distantWaterScaleM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.distantWaterScaleM,
  },
  { name: 'distantWaterSpeed', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.distantWaterSpeed },
  {
    name: 'nearNormalStrength',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.nearNormalStrength,
  },
  {
    name: 'distantNormalStrength',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.distantNormalStrength,
  },
  {
    name: 'distantNormalStrengthB',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.distantNormalStrengthB,
  },
  {
    name: 'farNormalFresnelPower',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.farNormalFresnelPower,
  },
  {
    name: 'waterDistantNormalOffsetM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.waterDistantNormalOffsetM,
  },
  {
    name: 'waterDistantNormalLengthM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.waterDistantNormalLengthM,
  },
  {
    name: 'oceanPatchDomainSizeM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.oceanPatchDomainSizeM,
  },
  { name: 'enableWaves', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.enableWaves },
  { name: 'enableRiver', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.enableRiver },
  { name: 'enableOceanFoam', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.enableOceanFoam },
  {
    name: 'enableWaveVelocityMask',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.enableWaveVelocityMask,
  },
  {
    name: 'velocityToMaskWavesMps',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.velocityToMaskWavesMps,
  },
  {
    name: 'riverTimeModulationSizeM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverTimeModulationSizeM,
  },
  {
    name: 'riverNormalFlatness',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverNormalFlatness,
  },
  {
    name: 'riverFlowmapDepthDensityPerM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverFlowmapDepthDensityPerM,
  },
  {
    name: 'riverFlowmapDepthBiasM',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverFlowmapDepthBiasM,
  },
  {
    name: 'riverFlowmapSpeedPerMps',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverFlowmapSpeedPerMps,
  },
  {
    name: 'riverFlowmapDetectionVelocityMps',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.riverFlowmapDetectionVelocityMps,
  },
  { name: 'riverFoamScaleM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.riverFoamScaleM },
  { name: 'foamDistanceM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamDistanceM },
  { name: 'depthForDfFoamM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.depthForDfFoamM },
  { name: 'foamDepthMinM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamDepthMinM },
  { name: 'foamMacroScaleM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamMacroScaleM },
  { name: 'frontFoamScaleM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.frontFoamScaleM },
  { name: 'foamAttachment', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamAttachment },
  { name: 'foamContrast', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamContrast },
  { name: 'foamPower', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamPower },
  { name: 'foamBoost', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamBoost },
  { name: 'foamHeightBias', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamHeightBias },
  {
    name: 'frontFoamHeightBias',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.frontFoamHeightBias,
  },
  { name: 'foamScatterBias', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamScatterBias },
  {
    name: 'foamTextureBlendMin',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.foamTextureBlendMin,
  },
  {
    name: 'foamTextureBlendWidth',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.foamTextureBlendWidth,
  },
  { name: 'foamRoughness', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamRoughness },
  { name: 'foamOpacity', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamOpacity },
  {
    name: 'foamNormalIntensity',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.foamNormalIntensity,
  },
  { name: 'foamWaveNormalZ', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.foamWaveNormalZ },
  { name: 'foamEmissive', type: 'vec3', default: [...UE58_WATER_BASE_PARAMETERS.foamEmissive] },
  { name: 'simFoamScaleM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.simFoamScaleM },
  { name: 'simFoamContrast', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.simFoamContrast },
  { name: 'simFoamDepthMinM', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.simFoamDepthMinM },
  {
    name: 'simFlowmapDetection',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.simFlowmapDetection,
  },
  {
    name: 'simulationFlowmapSpeed',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.simulationFlowmapSpeed,
  },
  { name: 'criticalAngleDot', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.criticalAngleDot },
  {
    name: 'criticalAngleWidth',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.criticalAngleWidth,
  },
  {
    name: 'criticalAngleBendWidth',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.criticalAngleBendWidth,
  },
  {
    name: 'refractionBottomAmount',
    type: 'f32',
    default: UE58_WATER_BASE_PARAMETERS.refractionBottomAmount,
  },
  { name: 'lipRefraction', type: 'f32', default: UE58_WATER_BASE_PARAMETERS.lipRefraction },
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
];

type DeformationSelection = 'none' | 'default' | 'custom';

let sources: MaterialSourceCatalog;
beforeAll(async () => {
  const roots = materialShaderSourceRoots();
  const collected = await collectMaterialSources(roots, roots);
  sources = buildMaterialSourceCatalog({
    roots,
    engine: collected.engine,
    project: [
      ...collected.project,
      { source: surface, path: 'test/water_mapping_surface.wgsl' },
      {
        path: 'test/water_mapping_deformation.wgsl',
        source: `#define_import_path test::water_mapping_deformation
#import forgeax_material::water_deformation_v1::{WaterDeformationInput, WaterDeformationOutput}
fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput {
  return WaterDeformationOutput(input.positionM, input.previousPositionM, input.normalYUp,
    input.normalYUp, 1.0, input.bodyRenderIndex);
}`,
      },
    ],
  }).unwrap();
});

function material(
  switches: MaterialStaticSwitches = {},
  parameters: readonly MaterialParameter[] = [],
  deformation: DeformationSelection = 'default',
): MaterialRootAsset {
  return {
    kind: 'material',
    parameters,
    surface: {
      model: 'single-layer-water',
      module: 'test::water_mapping_surface',
      ...(deformation === 'none'
        ? {}
        : {
            deformation: {
              module:
                deformation === 'custom'
                  ? 'test::water_mapping_deformation'
                  : 'forgeax_material::water_deformation_default',
              version: WATER_DEFORMATION_VERSION,
              inputs: WATER_DEFORMATION_INPUTS,
            },
          }),
    },
    staticSwitches: {
      waterBakedSimulation: false,
      waterFluidSimulation: false,
      waterOceanPatch: false,
      ...switches,
    },
    passes: [{ name: 'forward', program: { module: 'forgeax::single-layer-water' } }],
  };
}

async function cook(
  switches: MaterialStaticSwitches,
  parameters: readonly MaterialParameter[] = [],
  deformation: Exclude<DeformationSelection, 'none'> = 'default',
) {
  const asset = material(switches, parameters, deformation);
  const result = await cookMaterialAsset({ material: 'root', table: { root: asset }, sources });
  expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
  if (!result.ok) throw result.error;
  const pass = result.value.passes.find((entry) => entry.pass === 'forward');
  if (pass === undefined) throw new Error('Missing compiled Water forward pass');
  expect(pass.abi.systemInputs).toEqual({ water: 'water-frame/3' });
  expect(pass.abi.surface?.deformation?.inputLayout).toEqual(waterDeformationInputLayout());
  expect(pass.abi.surface?.deformation?.inputLayoutHash).toBe(waterDeformationInputLayoutHash());
  return pass.compile.reflection.entryPoints ?? [];
}

describe('Single-Layer Water static switches and deformation contracts', () => {
  it.each([
    'none',
    'default',
    'custom',
  ] as const)('selects stock pixel deformation helpers from the resolved %s deformation', async (selection) => {
    const root: MaterialAsset = material({}, [], selection);
    await expect(
      cookMaterialAsset(
        {
          material: 'root',
          table: { root },
          sources,
        },
        async (_source, options) => {
          expect(options?.defines?.MATERIAL_WATER_DEFORMATION_AVAILABLE).toBe(selection !== 'none');
          expect(options?.defines?.WATER_DEFAULT_DEFORMATION_AVAILABLE).toBe(
            selection === 'default',
          );
          throw new Error('Resolved deformation define checked');
        },
      ),
    ).rejects.toThrow('Resolved deformation define checked');
  });

  it.each([
    {
      label: 'baseline SLW',
      switches: {
        waterBakedSimulation: false,
        waterFluidSimulation: false,
        waterOceanPatch: false,
      },
    },
    {
      label: 'baked simulation',
      switches: {
        waterBakedSimulation: true,
        waterFluidSimulation: false,
        waterOceanPatch: false,
      },
    },
    {
      label: 'fluid simulation',
      switches: {
        waterBakedSimulation: false,
        waterFluidSimulation: true,
        waterOceanPatch: false,
      },
    },
    {
      label: 'FFT ocean patch',
      switches: {
        waterBakedSimulation: false,
        waterFluidSimulation: false,
        waterOceanPatch: true,
      },
    },
  ] as const)('cooks stock single-layer-water surface for $label with the shared default deformation provider', async ({
    switches,
  }) => {
    const stock = material(switches, STOCK_WATER_SURFACE_PARAMETERS);
    if (stock.surface === undefined) throw new Error('Missing fixture Surface');
    const result = await cookMaterialAsset({
      material: 'stock-textured-deformation',
      table: {
        'stock-textured-deformation': {
          ...stock,
          surface: {
            ...stock.surface,
            model: 'single-layer-water',
            module: 'forgeax_material::water_surface',
          },
        },
      },
      sources,
    });
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
    if (!result.ok) return;
    const schemaNames = result.value.resolved.asset.parameters?.map((entry) => entry.name) ?? [];
    expect(schemaNames.includes('waterOceanPatchTexture')).toBe(switches.waterOceanPatch);
    const pass = result.value.passes[0];
    expect(pass?.sceneCompile).toBeDefined();
    expect(pass?.abi.positionBounds).toBeUndefined();
    expect(pass?.abi.systemInputs).toEqual({ water: 'water-frame/3' });
    if (pass?.sceneCompile === undefined) throw new Error('Missing stock scene-index program');
    for (const compiled of [pass.compile, pass.sceneCompile]) {
      const bindings = compiled.reflection.boundGlobals.map(
        (binding) => `${binding.group}:${binding.binding}`,
      );
      expect(new Set(bindings).size).toBe(bindings.length);
      expect(
        compiled.reflection.boundGlobals.some(
          (binding) => binding.group === 1 && binding.binding > 0,
        ),
      ).toBe(true);
      expect(compiled.wgsl).toContain('textureSample');
      expect(
        compiled.reflection.boundGlobals.some(
          (binding) => binding.group === 1 && binding.binding === 13,
        ),
      ).toBe(switches.waterFluidSimulation);
      expect(
        compiled.reflection.boundGlobals.some(
          (binding) => binding.group === 1 && binding.binding === 18,
        ),
      ).toBe(switches.waterFluidSimulation || switches.waterOceanPatch);
      expect(compiled.wgsl.includes('waterOceanPatchTexture')).toBe(switches.waterOceanPatch);
    }
  });

  it('rejects Water deformation on forgeax_material::standard after purging Standard PBR water variants', async () => {
    const stock = material();
    if (stock.surface === undefined) throw new Error('Missing fixture Surface');
    const result = await cookMaterialAsset({
      material: 'standard-water-deformation',
      table: {
        'standard-water-deformation': {
          ...stock,
          parameters: standardSurfaceParameters([{ name: 'normalTexture', type: 'texture' }]),
          surface: {
            ...stock.surface,
            model: 'standard',
            module: 'forgeax_material::default_standard_surface',
          },
          passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
        },
      },
      sources,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'material-surface-abi-mismatch' },
    });
  });

  it.each([
    {
      switches: {} as MaterialStaticSwitches,
      withFoam: true,
      expectedOceanPatch: false,
      expectedDynamicFoam: false,
    },
    {
      switches: { waterOceanPatch: false, waterFluidSimulation: true } as MaterialStaticSwitches,
      withFoam: false,
      expectedOceanPatch: false,
      expectedDynamicFoam: false,
    },
    {
      switches: { waterOceanPatch: true, waterFluidSimulation: true } as MaterialStaticSwitches,
      withFoam: true,
      expectedOceanPatch: true,
      expectedDynamicFoam: true,
    },
  ])('derives WaterAdvanced compile defines and prunes waterOceanPatchTexture when disabled: %j', async ({
    switches,
    withFoam,
    expectedOceanPatch,
    expectedDynamicFoam,
  }) => {
    const parameters = STOCK_WATER_SURFACE_PARAMETERS.filter(
      (parameter) => withFoam || parameter.name !== 'waterFoamTexture',
    );
    const asset: MaterialAsset = {
      kind: 'material',
      parameters,
      staticSwitches: switches,
      surface: {
        model: 'single-layer-water',
        module: 'forgeax_material::water_surface',
      },
      passes: [{ name: 'forward', program: { module: 'forgeax::single-layer-water' } }],
    };
    await expect(
      cookMaterialAsset(
        { material: 'root', table: { root: asset }, sources },
        async (_src, opt) => {
          expect(opt?.defines?.WATER_OCEAN_PATCH).toBe(expectedOceanPatch);
          expect(opt?.defines?.WATER_DYNAMIC_FOAM_AVAILABLE).toBe(expectedDynamicFoam);
          throw new Error('WaterAdvanced defines checked');
        },
      ),
    ).rejects.toThrow('WaterAdvanced defines checked');
  });

  it.each([
    {
      deformation: 'default' as const,
      waterFluidSimulation: false,
      vertexWaves: true,
      vertexInfo: true,
      vertexFluid: false,
    },
    {
      deformation: 'default' as const,
      waterFluidSimulation: true,
      vertexWaves: true,
      vertexInfo: true,
      vertexFluid: true,
    },
    {
      deformation: 'custom' as const,
      waterFluidSimulation: false,
      vertexWaves: false,
      vertexInfo: false,
      vertexFluid: false,
    },
    {
      deformation: 'custom' as const,
      waterFluidSimulation: true,
      vertexWaves: false,
      vertexInfo: false,
      vertexFluid: false,
    },
  ])('preserves fragment sampling and runtime WaterBodyData routing across deformation=$deformation (fluid=$waterFluidSimulation)', async ({
    deformation,
    waterFluidSimulation,
    vertexWaves,
    vertexInfo,
    vertexFluid,
  }) => {
    const points = await cook({ waterFluidSimulation }, [], deformation);
    const readsBinding = (stage: 'vertex' | 'fragment', binding: number) =>
      points.some(
        (point) =>
          point.stage === stage &&
          point.bindings.some((read) => read.group === 1 && read.binding === binding),
      );
    expect(readsBinding('vertex', 2)).toBe(vertexWaves);
    expect(readsBinding('vertex', 3)).toBe(vertexInfo);
    expect(readsBinding('vertex', 13)).toBe(vertexFluid);
    expect(readsBinding('fragment', 3)).toBe(true);
    expect(
      points.some(
        (point) =>
          point.stage === 'fragment' &&
          point.bindings.some(
            (read) =>
              read.group === 1 &&
              read.binding === 1 &&
              read.fields?.includes('depthsAndHeight') &&
              read.fields?.includes('fixedVelocityAndZOffset'),
          ),
      ),
    ).toBe(true);
  });
});

import { PackageId } from '@forgeax/engine-pack/source';
import {
  buildMaterialSourceCatalog,
  collectMaterialSources,
  cookMaterialAsset,
  createShaderProgramCompiler,
  materialShaderSourceRoots,
} from '@forgeax/engine-shader-compiler';
import { type MaterialAsset, resolveMaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createWaterContentMaterialsPack, WaterContent } from '../content.js';
import {
  buildWaterMaterialFamily,
  DEFAULT_WATER_DEFORMATION_MODULE,
  DEFAULT_WATER_SURFACE_MODULE,
  WATER_MATERIAL_FAMILY_KEYS,
  type WaterMaterialFamilyKey,
} from '../material-family.js';

function testPackageId() {
  const packageId = PackageId.parse('019fc0e7-1000-7000-8000-000000000004');
  if (!packageId.ok) throw packageId.error;
  return packageId.value;
}

function materialFamily() {
  return buildWaterMaterialFamily(testPackageId());
}

function resolvedFamily() {
  const family = materialFamily();
  const table = Object.fromEntries(
    WATER_MATERIAL_FAMILY_KEYS.map((key) => [
      family.guids[key],
      family.outputs[`material/water/${key}`],
    ]),
  );
  return Object.fromEntries(
    WATER_MATERIAL_FAMILY_KEYS.map((key) => [
      key,
      resolveMaterialAsset(family.guids[key], table).unwrap().asset,
    ]),
  ) as Readonly<Record<WaterMaterialFamilyKey, MaterialAsset>>;
}

function parameterValue(material: MaterialAsset, name: string) {
  return (
    material.values?.[name] ?? material.parameters?.find((entry) => entry.name === name)?.default
  );
}

describe('stock Water material family', () => {
  it('enables waves on the directly selected stock root and its near instance', () => {
    const family = buildWaterMaterialFamily(testPackageId());
    const root = family.outputs['material/water/root'];
    const instance = family.outputs['material/water/instance'];
    expect(root?.staticSwitches?.waterWaves).toBe(true);
    expect(instance?.staticSwitches?.waterWaves).toBe(true);
    expect(instance?.parent).toBeUndefined();
  });

  it('defaults foamEmissiveColor to neutral [0, 0, 0] and foamDepthMinimumM to UE SampleFluidSimulation 0.08 m across stock family and WaterContent pack', () => {
    const resolved = resolvedFamily();
    for (const key of ['root', 'instance', 'river', 'lake', 'ocean', 'custom'] as const) {
      expect(parameterValue(resolved[key], 'foamEmissiveColor'), key).toEqual([0, 0, 0]);
      expect(parameterValue(resolved[key], 'foamDepthMinimumM'), key).toBe(0.08);
      expect(parameterValue(resolved[key], 'distantNormalTilingM'), key).toBe(120);
      expect(parameterValue(resolved[key], 'distantNormalStrength'), key).toBe(0.06);
    }
    const contentPack = createWaterContentMaterialsPack();
    const built = contentPack.build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    for (const matKey of [
      'material/water/root',
      'material/water/lake',
      'material/water/ocean',
      'material/water/river',
      'material/water/ocean-surf',
      'material/water/ocean-surf-lod',
    ] as const) {
      const mat = built.value[matKey] as MaterialAsset | undefined;
      expect(mat, matKey).toBeDefined();
      if (mat) {
        expect(parameterValue(mat, 'foamEmissiveColor'), matKey).toEqual([0, 0, 0]);
        expect(parameterValue(mat, 'foamDepthMinimumM'), matKey).toBe(0.08);
      }
    }
  });

  it('keeps the fragment-only visual normal consumer opt-in with explicit mapping values', () => {
    const root = resolvedFamily().root;
    expect(root.staticSwitches?.waterVisualNormalDetail).toBe(false);
    expect(root.parameters?.find(({ name }) => name === 'NormalDetailTex')).toMatchObject({
      type: 'texture',
      sampleType: 'unfilterable-float',
    });
    expect(parameterValue(root, 'WPOWaveScale')).toBe(1);
    expect(parameterValue(root, 'BakedWaterSimSize')).toBe(256);
  });

  it('preserves the native effective source and vertex-mapping matrix through inheritance', () => {
    const resolved = resolvedFamily();
    const expected = {
      root: [true, true, false, false, true],
      instance: [true, true, false, false, true],
      river: [false, true, false, false, true],
      lake: [true, true, false, false, true],
      ocean: [true, true, false, false, true],
      custom: [true, false, true, true, false],
      'river-to-lake': [false, true, false, false, true],
      'river-to-ocean': [false, true, false, false, true],
      'river-lod': [false, false, false, false, false],
      'lake-lod': [true, false, false, false, false],
      'ocean-lod': [true, false, false, false, false],
      'custom-lod': [true, false, true, true, false],
      far: [false, false, true, true, false],
      hlod: [false, false, true, true, false],
    } satisfies Partial<Record<WaterMaterialFamilyKey, readonly boolean[]>>;
    for (const [key, row] of Object.entries(expected)) {
      const switches = resolved[key as WaterMaterialFamilyKey].staticSwitches;
      expect(
        [
          switches?.waterWaves,
          switches?.waterInfo,
          switches?.waterFixedHeight,
          switches?.waterFixedDepth,
          switches?.waterVertexMapping,
        ],
        key,
      ).toEqual(row);
      const rawSwitches = switches as Readonly<Record<string, unknown>> | undefined;
      expect(rawSwitches?.waterFoam, key).toBeUndefined();
      expect(rawSwitches?.waterOceanFoam, key).toBeUndefined();
      expect(rawSwitches?.waterShallowSimulation, key).toBeUndefined();
      expect(rawSwitches?.waterShallowAdditive, key).toBeUndefined();
      expect(switches?.waterBakedSimulation, key).toBe(false);
      expect(switches?.waterFixedVelocity, key).toBe(false);
      expect(switches?.waterDynamicBoundsClip, key).toBe(
        !['custom', 'custom-lod', 'far', 'hlod'].includes(key),
      );
    }
    const family = materialFamily();
    expect(family.outputs['material/water/far']?.parent).toBeUndefined();
    expect(family.outputs['material/water/hlod']?.parent).toBeUndefined();
    expect(family.outputs['material/water/custom-lod']?.parent).toBeUndefined();
    expect(resolved.underwater.staticSwitches).toMatchObject({
      waterInfo: true,
      waterFixedHeight: false,
      waterFixedDepth: false,
    });
    expect(resolved['custom-underwater'].staticSwitches).toMatchObject({
      waterInfo: false,
      waterFixedHeight: true,
      waterFixedDepth: true,
    });
  });

  it('keeps root defaults and River normal scale independent of Ocean foam scale', () => {
    const resolved = resolvedFamily();
    for (const [name, value] of Object.entries({
      flowmapDepthBiasM: 0.64,
      flowmapDepthDensityPerM: 0.3,
      flowmapSpeed: 0.003,
      waveVelocityMaskThresholdMPerSec: 1,
      riverNormalTilingM: 5.12,
      foamTilingM: 15.36,
      simulationFoamContrast: 0,
      criticalAngleDot: 0.225,
      refractionBottomAmount: 1,
    }))
      expect(parameterValue(resolved.root, name), name).toBe(value);
    for (const key of ['river', 'river-to-lake', 'river-to-ocean', 'river-lod'] as const) {
      expect(parameterValue(resolved[key], 'flowmapDepthBiasM'), key).toBe(0.96);
      expect(parameterValue(resolved[key], 'flowmapDepthDensityPerM'), key).toBe(0.5);
      expect(parameterValue(resolved[key], 'flowmapSpeed'), key).toBe(0.002);
      expect(parameterValue(resolved[key], 'riverNormalTilingM'), key).toBe(15.36);
      expect(parameterValue(resolved[key], 'foamTilingM'), key).toBe(15.36);
    }
    expect(parameterValue(resolved.lake, 'simulationFoamContrast')).toBe(0.2);
    expect(parameterValue(resolved['lake-lod'], 'simulationFoamContrast')).toBe(0.2);
  });

  it('inherits the underside threshold independently of specular overrides', () => {
    const family = buildWaterMaterialFamily(testPackageId(), 'material/water', {
      specular: 0.8,
      criticalAngleDot: 0.35,
      refractionBottomAmount: 0.25,
    });
    const table = Object.fromEntries(
      WATER_MATERIAL_FAMILY_KEYS.map((key) => [
        family.guids[key],
        family.outputs[`material/water/${key}`],
      ]),
    );
    for (const key of ['root', 'lake', 'ocean', 'custom', 'river-to-ocean'] as const) {
      const material = resolveMaterialAsset(family.guids[key], table).unwrap().asset;
      expect(material.parameters?.find(({ name }) => name === 'criticalAngleDot')?.type).toBe(
        'f32',
      );
      expect(parameterValue(material, 'specular'), key).toBe(0.8);
      expect(parameterValue(material, 'criticalAngleDot'), key).toBe(0.35);
      expect(parameterValue(material, 'refractionBottomAmount'), key).toBe(0.25);
    }
  });

  it('omits retired static-foam and advanced-shallow parameters while retaining ordinary surface textures and dynamic contact controls', () => {
    const root = resolvedFamily().root;
    const names = new Set((root.parameters ?? []).map((entry) => entry.name));
    for (const removed of [
      'foamTextureBlendMinimum',
      'foamTextureBlendWidth',
      'foamEraseNearFluidSize',
      'foamMaskNearFluid',
      'foamFluidEraseScale',
      'waterShallowGridTexture',
      'waterShallowNormalTexture',
      'waterShallowFoamTexture',
      'waterShallowMappingTexture',
    ])
      expect(names.has(removed), removed).toBe(false);
    for (const retained of [
      'waterFoamTexture',
      'waterFoamNormalTexture',
      'contactFoamAmount',
      'sceneDepthFoamAmount',
      'surfaceCrestFoamAmount',
      'waterOceanPatchTexture',
    ])
      expect(names.has(retained), retained).toBe(true);
  });

  it('applies custom surfaceModule, wave-branch deformationModule, and per-branch overrides cleanly', () => {
    const family = buildWaterMaterialFamily(
      testPackageId(),
      'material/water',
      {},
      {
        surfaceModule: 'game::custom_water_surface',
        deformationModule: 'game::custom_wave_deformation',
        branchModules: {
          ocean: {
            surfaceModule: 'game::ocean_storm_surface',
            deformationModule: 'game::ocean_storm_deformation',
          },
          river: {
            deformationModule: 'game::river_rapid_deformation',
          },
        },
      },
    );

    expect(family.outputs['material/water/lake']?.surface?.module).toBe(
      'game::custom_water_surface',
    );
    expect(family.outputs['material/water/lake']?.surface?.deformation?.module).toBe(
      'game::custom_wave_deformation',
    );
    expect(family.outputs['material/water/river-to-ocean']?.surface?.deformation?.module).toBe(
      'game::custom_wave_deformation',
    );
    expect(family.outputs['material/water/far']?.surface?.module).toBe(
      'game::custom_water_surface',
    );
    expect(family.outputs['material/water/far']?.surface?.deformation?.module).toBe(
      DEFAULT_WATER_DEFORMATION_MODULE,
    );
    expect(family.outputs['material/water/river-lod']?.surface?.deformation?.module).toBe(
      DEFAULT_WATER_DEFORMATION_MODULE,
    );
    expect(family.outputs['material/water/ocean']?.surface?.module).toBe(
      'game::ocean_storm_surface',
    );
    expect(family.outputs['material/water/ocean']?.surface?.deformation?.module).toBe(
      'game::ocean_storm_deformation',
    );
    expect(family.outputs['material/water/river']?.surface?.module).toBe(
      'game::custom_water_surface',
    );
    expect(family.outputs['material/water/river']?.surface?.deformation?.module).toBe(
      'game::river_rapid_deformation',
    );
    expect(family.outputs['material/water/water-info']?.surface).toBeUndefined();
    expect(family.outputs['material/water/underwater']?.surface).toBeUndefined();

    const withStockTextures = buildWaterMaterialFamily(
      testPackageId(),
      'material/water',
      { absorptionPerM: [0.42, 0.055, 0.048] },
      { stockTextures: true },
    );
    const stockLake = withStockTextures.outputs['material/water/lake'];
    const stockRiver = withStockTextures.outputs['material/water/river'];
    expect(stockLake?.staticSwitches?.waterNormalTexture).toBe(true);
    expect(stockLake?.values?.waterNormalTexture).toEqual({
      texture: WaterContent.textures.normal,
      sampler: WaterContent.sampler,
    });
    expect(stockLake?.values?.waterFoamTexture).toEqual({
      texture: WaterContent.textures.foam,
      sampler: WaterContent.sampler,
    });
    expect(stockRiver?.staticSwitches?.waterFlowmap).toBe(true);
    expect(stockRiver?.values?.waterFlowNormalTexture).toEqual({
      texture: WaterContent.textures['river-normal'],
      sampler: WaterContent.sampler,
    });
  });

  it('fails closed with actionable diagnostics for invalid shader module hooks and broken WGSL exports at cook time', async () => {
    const pkgId = testPackageId();
    expect(() =>
      buildWaterMaterialFamily(pkgId, 'material/water', {}, { surfaceModule: '' }),
    ).toThrow(/invalid root surfaceModule[\s\S]*evaluate_surface/);
    expect(() =>
      buildWaterMaterialFamily(pkgId, 'material/water', {}, { deformationModule: '   ' }),
    ).toThrow(/invalid root deformationModule[\s\S]*deform_water_vertex/);
    expect(() =>
      buildWaterMaterialFamily(
        pkgId,
        'material/water',
        {},
        { branchModules: { 'ocean-lod': { surfaceModule: 'fn broken() {}' } } },
      ),
    ).toThrow(/branch "ocean-lod" surfaceModule/);
    expect(() =>
      buildWaterMaterialFamily(
        pkgId,
        'material/water',
        {},
        { branchModules: { underwater: { surfaceModule: 'game::bad' } } },
      ),
    ).toThrow(/not a Single-Layer Water surface branch/);

    const roots = materialShaderSourceRoots();
    const collected = await collectMaterialSources(roots, roots);
    const compile = createShaderProgramCompiler();
    const sources = buildMaterialSourceCatalog({
      roots,
      engine: collected.engine,
      project: [
        ...collected.project,
        {
          path: 'test/valid_water_surface.wgsl',
          source: `#define_import_path test::valid_water_surface
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
  return SingleLayerWaterSurfaceData(normalize(input.geometricNormalWS), 0.04, 1.0, 0.0,
    vec3<f32>(0.4, 0.09, 0.04), vec3<f32>(0.02), 0.225, 0.1, 500.0, 1.1, 0.0,
    vec3<f32>(1.0), vec3<f32>(0.88), 0.0, vec3<f32>(0.0));
}`,
        },
        {
          path: 'test/valid_water_deformation.wgsl',
          source: `#define_import_path test::valid_water_deformation
#import forgeax_material::water_deformation_v1::{WaterDeformationInput, WaterDeformationOutput}
fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput {
  return WaterDeformationOutput(input.positionM, input.previousPositionM, input.normalYUp,
    input.normalYUp, 1.0, input.bodyRenderIndex);
}`,
        },
        {
          path: 'test/missing_surface_entry.wgsl',
          source: `#define_import_path test::missing_surface_entry
fn helper_only(x: f32) -> f32 { return x; }`,
        },
        {
          path: 'test/missing_deformation_entry.wgsl',
          source: `#define_import_path test::missing_deformation_entry
fn helper_only(x: f32) -> f32 { return x; }`,
        },
      ],
    }).unwrap();

    const validCustom = buildWaterMaterialFamily(
      pkgId,
      'material/water',
      {},
      {
        surfaceModule: 'test::valid_water_surface',
        deformationModule: 'test::valid_water_deformation',
      },
    );
    const validLake = validCustom.outputs['material/water/lake'];
    expect(validLake).toBeDefined();
    if (!validLake) return;
    const cookedValid = await cookMaterialAsset(
      { material: validCustom.guids.lake, table: { [validCustom.guids.lake]: validLake }, sources },
      compile,
    );
    expect(cookedValid.ok).toBe(true);

    const badSurface = buildWaterMaterialFamily(
      pkgId,
      'material/water',
      {},
      { surfaceModule: 'test::missing_surface_entry' },
    );
    const badSurfaceLake = badSurface.outputs['material/water/lake'];
    expect(badSurfaceLake).toBeDefined();
    if (!badSurfaceLake) return;
    const cookedBadSurface = await cookMaterialAsset(
      {
        material: badSurface.guids.lake,
        table: { [badSurface.guids.lake]: badSurfaceLake },
        sources,
      },
      compile,
    );
    expect(cookedBadSurface).toMatchObject({
      ok: false,
      error: { code: 'material-surface-abi-mismatch' },
    });

    const badDeformation = buildWaterMaterialFamily(
      pkgId,
      'material/water',
      {},
      {
        surfaceModule: DEFAULT_WATER_SURFACE_MODULE,
        deformationModule: 'test::missing_deformation_entry',
      },
    );
    const badDeformationLake = badDeformation.outputs['material/water/lake'];
    expect(badDeformationLake).toBeDefined();
    if (!badDeformationLake) return;
    const cookedBadDeformation = await cookMaterialAsset(
      {
        material: badDeformation.guids.lake,
        table: { [badDeformation.guids.lake]: badDeformationLake },
        sources,
      },
      compile,
    );
    expect(cookedBadDeformation).toMatchObject({
      ok: false,
      error: { code: 'material-surface-abi-mismatch' },
    });
  }, 30_000);
});

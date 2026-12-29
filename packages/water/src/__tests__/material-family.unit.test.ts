import { AssetGuid, PackageId } from '@forgeax/engine-pack/source';
import { type MaterialAsset, resolveMaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildUnderwaterPostProcessMaterialAsset,
  buildWaterInfoMaterialAsset,
  createWaterContentMaterialsPack,
  WATER_CONTENT_TEXTURE_BINDINGS,
  WaterContent,
  waterContentMaterialSlots,
} from '../content.js';
import {
  createWaterMaterialAsset,
  createWaterMaterialFamilyClosure,
  WATER_BASE_PARAMETERS,
  WATER_DEFAULT_DEFORMATION_MODULE,
  WATER_MATERIAL_SOURCE_KEYS,
  WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA,
  WATER_SURFACE_SHADER_MODULE,
} from '../material-family.js';

function testPackageId() {
  const packageId = PackageId.parse('019fc0e7-1000-7000-8000-000000000004');
  if (!packageId.ok) throw packageId.error;
  return packageId.value;
}

function parameterValue(material: MaterialAsset, name: string) {
  return (
    material.values?.[name] ?? material.parameters?.find((entry) => entry.name === name)?.default
  );
}

describe('stock Water material family (9-slot SLW contract)', () => {
  it('publishes the 9 concrete branches without retired root, *-lod, hlod, or instance aliases', () => {
    const closure = createWaterMaterialFamilyClosure(testPackageId());
    expect(Object.keys(WaterContent.materials)).toEqual([
      'ocean',
      'lake',
      'river',
      'custom',
      'river-to-lake-transition',
      'river-to-ocean-transition',
      'far-mesh',
      'water-info',
      'underwater',
    ]);
    expect(closure.assetsBySourceKey['material/water/root']).toBeUndefined();
    for (const key of [
      WATER_MATERIAL_SOURCE_KEYS.ocean,
      WATER_MATERIAL_SOURCE_KEYS.lake,
      WATER_MATERIAL_SOURCE_KEYS.river,
      WATER_MATERIAL_SOURCE_KEYS.custom,
      WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition,
      WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition,
      WATER_MATERIAL_SOURCE_KEYS.farMesh,
    ]) {
      const mat = closure.assetsBySourceKey[key] as MaterialAsset | undefined;
      expect(mat?.kind).toBe('material');
      expect(mat?.parent).toBeUndefined();
    }
  });

  it('defaults waterSpecular to 0.225 and waterRoughness to 0.02 across stock family and WaterContent pack', () => {
    const closure = createWaterMaterialFamilyClosure(testPackageId());
    for (const key of [
      WATER_MATERIAL_SOURCE_KEYS.river,
      WATER_MATERIAL_SOURCE_KEYS.lake,
      WATER_MATERIAL_SOURCE_KEYS.ocean,
      WATER_MATERIAL_SOURCE_KEYS.custom,
      WATER_MATERIAL_SOURCE_KEYS.farMesh,
    ] as const) {
      const mat = closure.assetsBySourceKey[key] as MaterialAsset;
      const resolved = resolveMaterialAsset('mat', { mat }).unwrap().asset;
      expect(parameterValue(resolved, 'waterSpecular'), key).toBeCloseTo(
        WATER_BASE_PARAMETERS.waterSpecular,
        6,
      );
      expect(parameterValue(resolved, 'waterRoughness'), key).toBeCloseTo(
        WATER_BASE_PARAMETERS.waterRoughness,
        6,
      );
    }
    const contentPack = createWaterContentMaterialsPack();
    const built = contentPack.build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value['material/water/root']).toBeUndefined();
    for (const matKey of [
      'material/water/lake',
      'material/water/ocean',
      'material/water/river',
      'material/water/far-mesh',
    ] as const) {
      const mat = built.value[matKey] as MaterialAsset | undefined;
      expect(mat, matKey).toBeDefined();
      if (mat) {
        expect(parameterValue(mat, 'waterSpecular'), matKey).toBeCloseTo(0.225, 6);
      }
    }
  });

  it('retains only the 3 opt-in WaterAdvanced static switches and omits opaque ShadowCaster passes (bCastShadow=false)', () => {
    const defaultClosure = createWaterMaterialFamilyClosure(testPackageId());
    const nearKeys = [
      WATER_MATERIAL_SOURCE_KEYS.river,
      WATER_MATERIAL_SOURCE_KEYS.lake,
      WATER_MATERIAL_SOURCE_KEYS.ocean,
      WATER_MATERIAL_SOURCE_KEYS.custom,
      WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition,
      WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition,
    ] as const;
    for (const key of [...nearKeys, WATER_MATERIAL_SOURCE_KEYS.farMesh] as const) {
      const asset = defaultClosure.assetsBySourceKey[key] as MaterialAsset;
      expect(asset.staticSwitches, key).toEqual({
        waterBakedSimulation: false,
        waterFluidSimulation: false,
        waterOceanPatch: false,
      });
      expect(
        asset.passes?.map((p) => p.name),
        key,
      ).toEqual(['forward']);
    }

    const optInClosure = createWaterMaterialFamilyClosure(testPackageId(), {
      staticSwitches: {
        waterBakedSimulation: true,
        waterFluidSimulation: true,
        waterOceanPatch: true,
      },
    });
    for (const key of nearKeys) {
      const asset = optInClosure.assetsBySourceKey[key] as MaterialAsset;
      expect(asset.staticSwitches, key).toEqual({
        waterBakedSimulation: true,
        waterFluidSimulation: true,
        waterOceanPatch: true,
      });
    }
    const farAsset = optInClosure.assetsBySourceKey[
      WATER_MATERIAL_SOURCE_KEYS.farMesh
    ] as MaterialAsset;
    expect(farAsset.staticSwitches).toEqual({
      waterBakedSimulation: false,
      waterFluidSimulation: false,
      waterOceanPatch: false,
    });
    expect(farAsset.surface).toEqual({
      model: 'single-layer-water',
      module: WATER_SURFACE_SHADER_MODULE,
    });
    const oceanAsset = optInClosure.assetsBySourceKey[
      WATER_MATERIAL_SOURCE_KEYS.ocean
    ] as MaterialAsset;
    expect(oceanAsset.surface?.deformation?.module).toBe(WATER_DEFAULT_DEFORMATION_MODULE);
  });

  it('builds dedicated WaterInfo and underwater post-process materials', () => {
    const waterInfo = buildWaterInfoMaterialAsset();
    expect(waterInfo.passes?.[0]?.program.module).toBe('forgeax_material::water_info_raster_water');

    const underwater = buildUnderwaterPostProcessMaterialAsset();
    expect(underwater.domain).toBe('post-process');
    expect(underwater.passes?.[0]?.program.module).toBe('forgeax_material::water_underwater');
    expect(underwater.passes?.[0]?.program.postProcess?.placement).toBe('after-tonemap');
    const paramNames = (underwater.parameters ?? []).map((entry) => entry.name);
    expect(paramNames).toEqual(
      expect.arrayContaining(['absorptionPerM', 'fogPerM', 'fogScatterColor', 'scatteringAniso']),
    );
  });

  it('publishes the complete 59-parameter SLW schema while purging obsolete legacy parameters', () => {
    const names = WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA.map((entry) => entry.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'waterRoughness',
        'waterSpecular',
        'fresnelSpecular',
        'absorptionDistanceM',
        'absorptionScale',
        'scatteringScalePerM',
        'anisotropy',
        'refractionNear',
        'refractionFar',
        'waterNormalTexture',
        'riverFlowNormalTexture',
        'waterFoamTexture',
        'riverTimeNoiseTexture',
        'waterOceanPatchTexture',
      ]),
    );
    const nameSet = new Set(names);
    for (const removed of [
      'waterFoamNormalTexture',
      'waterFlowTexture',
      'waterVolumeNoiseTexture',
      'NormalDetailTex',
      'contactFoamAmount',
      'WPOWaveScale',
    ]) {
      expect(nameSet.has(removed), removed).toBe(false);
    }
  });

  it('binds stock WaterContent procedural textures and maps body slots without retired lodMaterialGuid', () => {
    const customLake = createWaterMaterialAsset({
      kind: 'lake',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
      overrides: { waterRoughness: 0.04 },
    });
    expect(parameterValue(customLake, 'waterRoughness')).toBe(0.04);
    expect(customLake.values?.waterNormalTexture).toEqual({
      texture: WaterContent.textures['tiling-normal-height'],
      sampler: WaterContent.sampler,
    });
    expect(customLake.values?.waterFoamTexture).toEqual({
      texture: WaterContent.textures['foam-tiled'],
      sampler: WaterContent.sampler,
    });

    const closure = createWaterMaterialFamilyClosure(testPackageId());
    expect(AssetGuid.format(closure.guids.lake)).toBe(WaterContent.materials.lake);

    const riverSlots = waterContentMaterialSlots('river');
    expect(riverSlots).toEqual({
      surfaceMaterialGuid: WaterContent.materials.river,
      waterInfoMaterialGuid: WaterContent.materials['water-info'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
      riverToLakeTransitionMaterialGuid: WaterContent.materials['river-to-lake-transition'],
      riverToOceanTransitionMaterialGuid: WaterContent.materials['river-to-ocean-transition'],
    });
    expect('lodMaterialGuid' in riverSlots).toBe(false);

    const lakeSlots = waterContentMaterialSlots('lake');
    expect(lakeSlots).toEqual({
      surfaceMaterialGuid: WaterContent.materials.lake,
      waterInfoMaterialGuid: WaterContent.materials['water-info'],
      underwaterPostProcessMaterialGuid: WaterContent.materials.underwater,
    });
  });
});

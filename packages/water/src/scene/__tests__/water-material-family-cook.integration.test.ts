import { AssetGuid, PackageId } from '@forgeax/engine-pack/source';
import {
  buildMaterialSourceCatalog,
  collectMaterialSources,
  cookMaterialAsset,
  createShaderProgramCompiler,
  type MaterialSourceCatalog,
  materialShaderSourceRoots,
} from '@forgeax/engine-shader-compiler';
import type { MaterialAsset, MaterialTable } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildUnderwaterPostProcessMaterialAsset,
  buildWaterInfoMaterialAsset,
  WATER_CONTENT_MATERIAL_NAMES,
  type WaterContentMaterialName,
} from '../../content.js';
import { createWaterMaterialFamilyClosure, WATER_MATERIAL_SOURCE_KEYS } from '../../index.js';
import { WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';

const packageId = PackageId.parse('019fc0e7-1000-7000-8000-000000000004');
if (!packageId.ok) throw packageId.error;
const closure = createWaterMaterialFamilyClosure(packageId.value);
const sourceKeyByBranch: Readonly<Record<WaterContentMaterialName, string>> = {
  ocean: WATER_MATERIAL_SOURCE_KEYS.ocean,
  lake: WATER_MATERIAL_SOURCE_KEYS.lake,
  river: WATER_MATERIAL_SOURCE_KEYS.river,
  custom: WATER_MATERIAL_SOURCE_KEYS.custom,
  'river-to-lake-transition': WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition,
  'river-to-ocean-transition': WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition,
  'far-mesh': WATER_MATERIAL_SOURCE_KEYS.farMesh,
  'water-info': 'material/water/water-info',
  underwater: 'material/water/underwater',
};

const assetsByBranch: Readonly<Record<WaterContentMaterialName, MaterialAsset>> = {
  ocean: closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.ocean] as MaterialAsset,
  lake: closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.lake] as MaterialAsset,
  river: closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.river] as MaterialAsset,
  custom: closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.custom] as MaterialAsset,
  'river-to-lake-transition': closure.assetsBySourceKey[
    WATER_MATERIAL_SOURCE_KEYS.riverToLakeTransition
  ] as MaterialAsset,
  'river-to-ocean-transition': closure.assetsBySourceKey[
    WATER_MATERIAL_SOURCE_KEYS.riverToOceanTransition
  ] as MaterialAsset,
  'far-mesh': closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.farMesh] as MaterialAsset,
  'water-info': buildWaterInfoMaterialAsset(),
  underwater: buildUnderwaterPostProcessMaterialAsset(),
};

const guidByBranch = Object.fromEntries(
  WATER_CONTENT_MATERIAL_NAMES.map((name) => [
    name,
    AssetGuid.format(AssetGuid.derive(packageId.value, sourceKeyByBranch[name])),
  ]),
) as Readonly<Record<WaterContentMaterialName, string>>;

const table: MaterialTable = Object.fromEntries(
  WATER_CONTENT_MATERIAL_NAMES.map((name) => [guidByBranch[name], assetsByBranch[name]]),
);
const compile = createShaderProgramCompiler();
let sources: MaterialSourceCatalog;

const MATERIAL_COOK_BRANCH_KEYS: readonly WaterContentMaterialName[] = [
  'river',
  'lake',
  'ocean',
  'custom',
  'river-to-lake-transition',
  'river-to-ocean-transition',
];

beforeAll(async () => {
  const roots = materialShaderSourceRoots();
  const collected = await collectMaterialSources(roots, roots);
  sources = buildMaterialSourceCatalog({
    roots,
    engine: collected.engine,
    project: collected.project,
  }).unwrap();
});

describe('stock Water material family native cooking', () => {
  it.each(
    MATERIAL_COOK_BRANCH_KEYS,
  )('compiles the fully textured %s branch with its pass contract', async (key) => {
    const cooked = await cookMaterialAsset(
      { material: guidByBranch[key], table, sources },
      compile,
    );
    expect(
      cooked.ok,
      cooked.ok ? '' : `${cooked.error.message}\n${JSON.stringify(cooked.error.detail)}`,
    ).toBe(true);
    if (!cooked.ok) return;
    expect(cooked.value.passes.length).toBeGreaterThan(0);
    for (const pass of cooked.value.passes) {
      if (cooked.value.resolved.asset.surface?.model === 'single-layer-water') {
        expect(pass.pass).toBe('forward');
        expect(pass.sceneCompile, `${key}/${pass.pass}`).toBeDefined();
        expect(pass.abi.systemInputs).toEqual({ water: 'water-frame/3' });
      }
      for (const program of [
        pass.compile,
        ...(pass.sceneCompile === undefined ? [] : [pass.sceneCompile]),
      ]) {
        const bindings = program.reflection.boundGlobals.map(
          (binding) => `${binding.group}:${binding.binding}`,
        );
        expect(new Set(bindings).size, `${key}/${pass.pass}`).toBe(bindings.length);
        expect(program.reflection.entryPoints?.some((point) => point.stage === 'vertex')).toBe(
          true,
        );
      }
    }
  }, 30_000);

  it('publishes flat far-distance SLW descriptor and compiles underwater post-process WGSL', async () => {
    const far = assetsByBranch['far-mesh'];
    expect(far.surface).toEqual({
      model: 'single-layer-water',
      module: 'forgeax_material::water_surface',
    });
    expect(far.passes?.map((p) => p.name)).toEqual(['forward']);

    const underwater = assetsByBranch.underwater;
    expect(underwater.domain).toBe('post-process');
    expect(underwater.passes?.[0]?.program.module).toBe('forgeax_material::water_underwater');
    const compiledUnderwater = await compile(WATER_UNDERWATER_WGSL);
    expect(compiledUnderwater.ok).toBe(true);
  });
});

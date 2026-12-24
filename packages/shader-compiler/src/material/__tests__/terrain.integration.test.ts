import type { CookedMaterialRecord } from '@forgeax/engine-pack/material-cook';
import { type MaterialAsset, TERRAIN_MATERIAL_PARAMETERS } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createMaterialPackCooker } from '../pack-cooker.js';

it.each([
  'terrain_surface',
  'terrain_id_surface',
] as const)('cooks terrain geometry in every raster path: surface=%s', async (surface) => {
  const source: MaterialAsset = {
    kind: 'material',
    parameters: TERRAIN_MATERIAL_PARAMETERS,
    passes: [
      {
        name: 'forward',
        program: {
          module: 'forgeax_material::standard',
          moduleSlots: { surface: `forgeax_material::${surface}` },
        },
      },
      {
        name: 'deferred',
        program: {
          module: 'forgeax_material::standard',
          fragmentEntry: 'fs_gbuffer',
          moduleSlots: { surface: `forgeax_material::${surface}` },
        },
      },
      {
        name: 'shadow-caster',
        program: {
          module: 'forgeax::default-shadow-caster',
          moduleSlots: { surface: `forgeax_material::${surface}` },
        },
      },
    ],
  };
  const cooked = await createMaterialPackCooker().cook({
    guid: 'terrain-geometry',
    source,
  });
  const selections = (cooked.payload as { cooked: CookedMaterialRecord }).cooked.programs.flatMap(
    (program) => program.selections,
  );
  const direct = selections.filter((selection) => selection.context.pipeline !== 'ray');
  expect(direct.length).toBeGreaterThan(0);
  for (const selection of direct) {
    expect(selection.address).toBe('direct');
    expect(selection.context.geometry).toBe('terrain');
    expect(selection.abi?.directEntry).toBeDefined();
    expect(selection.abi?.sceneIndexEntry).toBeUndefined();
  }
  const texts = Object.values(cooked.artifacts).map((a) => new TextDecoder().decode(a.bytes));
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.some((text) => text.includes('pairWeights'))).toBe(surface === 'terrain_id_surface');
  expect(texts.some((t) => t.includes('terrainVertex'))).toBe(true);
  for (const t of texts.filter((t) => /fn vs_(?:main|temporal|shadow)/.test(t)))
    expect(t).toContain('terrainVertex');
}, 120_000);

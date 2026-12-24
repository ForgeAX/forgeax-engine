import { expect, it } from 'vitest';
import {
  loadEngineShaderEntries,
  loadPackageMaterialShaderEntries,
} from '../engine-inputs/load-engine-shader-entries.js';
import { engineManifestFiles, publishedVariantDefines } from '../index.js';

// Logical rows bound compiled publication work and storage. Native source
// publication composes only selected rows; these counts are not GPU prewarm.
// Independent alpha, LOD and clipping demand must survive the complete roster.
// Change the snapshot deliberately when an axis or permutation rule changes.
it('pins the published variant row count per engine material and program', async () => {
  const engine = await loadEngineShaderEntries();
  const cloudPrograms = engine.cloudAtmosphere.map((entry) => entry.reservedIdentifier);
  expect(cloudPrograms).toEqual(
    expect.arrayContaining([
      'forgeax::cloud-analytic-view',
      'forgeax::cloud-mode0-reconstruct',
      'forgeax::cloud-mode0-compose',
    ]),
  );
  expect(
    cloudPrograms.some((identifier) => identifier?.startsWith('forgeax::cloud-atmosphere-')),
  ).toBe(false);
  const particle = await loadPackageMaterialShaderEntries('@forgeax/engine-vfx');
  const rows: Record<string, number> = {};
  for (const file of engineManifestFiles(engine, particle)) {
    const variants = publishedVariantDefines(file.source);
    const rowCount = variants.length;
    if (rowCount <= 1) continue;
    const key = file.reservedIdentifier ?? file.id;
    rows[key] = (rows[key] ?? 0) + rowCount;
    if (key === 'forgeax::default-standard-pbr' || key === 'forgeax::default-shadow-caster') {
      for (const variant of variants) {
        expect(Object.hasOwn(variant, 'WATER_WAVES_AVAILABLE')).toBe(false);
        expect(Object.hasOwn(variant, 'WATER_INFO_RGBA16')).toBe(false);
      }
      expect(variants.filter((variant) => !variant.FORWARD_INLINE_SSR)).toHaveLength(
        key === 'forgeax::default-standard-pbr' ? 1992 : 224,
      );
    }
    if (key === 'forgeax::default-standard-pbr' || key === 'forgeax::pbr-skin') {
      expect(variants.filter((row) => row.COVERAGE_ONLY)).toHaveLength(
        key === 'forgeax::default-standard-pbr' ? 24 : 12,
      );
    }
    if (key === 'forgeax::engine-standard-deferred-lighting') {
      expect(
        variants.filter(
          (row) => !row.DEFERRED_SCREEN_AO_AVAILABLE && !row.DEFERRED_CAPSULE_SHADOW_AVAILABLE,
        ),
      ).toHaveLength(16);
    }
    if (
      key === 'forgeax::vfx-render.particles.mesh' ||
      key === 'forgeax::vfx-render.particles.mesh-inputs'
    ) {
      expect(variants.filter((row) => row.LEAN_LIGHTING === false)).toHaveLength(12);
      const modifierFree = variants.filter((row) => row.LEAN_LIGHTING === true);
      expect(modifierFree).toHaveLength(8);
      expect(modifierFree.every((row) => row.STORAGE_BUFFER_AVAILABLE === true)).toBe(true);
    }
    if (
      key === 'forgeax::standard-terrain' ||
      key === 'forgeax::standard-terrain-detail' ||
      key === 'forgeax::standard-terrain-ids'
    ) {
      const withoutSsr = variants.filter((row) => !row.FORWARD_INLINE_SSR);
      const added = withoutSsr.filter((row) => !row.DIRECTIONAL_SHADOW_SIMPLE && row.LEAN_LIGHTING);
      expect(added).toHaveLength(16);
      expect(withoutSsr.filter((row) => !added.includes(row))).toHaveLength(80);
    }
  }
  const total = Object.values(rows).reduce((sum, count) => sum + count, 0);
  // Portable inline SSR adds 64 rows each for Standard and Skin, plus eight per Terrain root.
  expect({ total, rows }).toMatchInlineSnapshot(`
    {
      "rows": {
        "forgeax::default-shadow-caster": 224,
        "forgeax::default-standard-pbr": 2352,
        "forgeax::default-unlit": 416,
        "forgeax::engine-ray-path-tracer": 2,
        "forgeax::engine-standard-deferred-lighting": 64,
        "forgeax::msdf-text": 6,
        "forgeax::pbr-skin": 844,
        "forgeax::standard-terrain": 124,
        "forgeax::standard-terrain-detail": 124,
        "forgeax::standard-terrain-detail-shadow": 16,
        "forgeax::standard-terrain-ids": 124,
        "forgeax::standard-terrain-ids-shadow": 16,
        "forgeax::standard-terrain-shadow": 16,
        "forgeax::vfx-render.particles.billboard": 3,
        "forgeax::vfx-render.particles.billboard-inputs": 3,
        "forgeax::vfx-render.particles.billboard-water-sphere": 3,
        "forgeax::vfx-render.particles.mesh": 20,
        "forgeax::vfx-render.particles.mesh-inputs": 20,
        "forgeax::vfx-render.particles.mesh-inputs-unlit": 3,
        "forgeax::vfx-render.particles.mesh-shadow": 2,
        "forgeax::vfx-render.particles.mesh-unlit": 3,
        "forgeax::vfx-render.particles.ribbon": 3,
        "forgeax::vfx-render.particles.ribbon-inputs": 3,
        "forgeax::vfx-render.particles.trail": 3,
        "forgeax::vfx-render.particles.trail-inputs": 3,
      },
      "total": 4397,
    }
  `);
});

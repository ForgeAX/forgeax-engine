import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { compileShader, reachableShaderImportIds } from '@forgeax/engine-shader-compiler';
import { describe, expect, it } from 'vitest';
import { loadEngineShaderEntries } from '../engine-inputs/load-engine-shader-entries';

describe('WaterInfo Engine composable raster shader module', () => {
  it('publishes forgeax_material::water_info_raster_water in engine imports and compiles group-0 bindings', async () => {
    const entries = await loadEngineShaderEntries();
    const source = entries.imports['forgeax_material::water_info_raster_water'];
    expect(source).toContain('#define_import_path forgeax_material::water_info_raster_water');
    expect(source).toContain('fn vs_main(');
    expect(source).toContain('fn fs_main(');

    const entrySource = source.replace(
      /^\s*#define_import_path\s+forgeax_material::water_info_raster_water\s*$/m,
      '',
    );
    const reachable = reachableShaderImportIds(entrySource, entries.imports);
    const result = await compileShader(entrySource, {
      id: 'water-info/stream-raster.wgsl',
      imports: Object.fromEntries(
        Object.entries(entries.imports).filter(([id]) => reachable.has(id)),
      ),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.bindings).toHaveLength(1);
      expect(result.value.bindings[0]?.entries.map((entry) => entry.binding)).toEqual([0]);
    }
  });

  it('can read a snapshot of standalone family entries before family templates existed', async () => {
    const current = await loadEngineShaderEntries();
    const historical = new Map(
      [current.depthOfField, current.depthOfFieldMsaa].map((file) => [
        basename(file.id),
        file.source,
      ]),
    );
    const loaded = await loadEngineShaderEntries(async (path) => {
      return historical.get(basename(path)) ?? readFile(path, 'utf8');
    });
    for (const key of ['depthOfField', 'depthOfFieldMsaa'] as const) {
      expect(loaded[key]).toEqual(current[key]);
    }
  });
});

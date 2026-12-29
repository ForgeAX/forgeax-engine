import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { loadEngineShaderEntries } from '../engine-inputs/load-engine-shader-entries.js';
import { engineManifestFiles } from '../index.js';

it('publishes the shared cloud shadow imports without registering any material permutations', async () => {
  const entries = await loadEngineShaderEntries(async (path) => {
    return `${await readFile(path, 'utf8')}\n// captured shader source`;
  });
  expect(entries.imports['forgeax_cloud::layer']).toContain('// captured shader source');
  expect(entries.imports['forgeax_cloud::shadow']).toContain('// captured shader source');
  expect(
    engineManifestFiles(entries, []).some((entry) =>
      entry.reservedIdentifier?.startsWith('forgeax::cloud-'),
    ),
  ).toBe(false);
});

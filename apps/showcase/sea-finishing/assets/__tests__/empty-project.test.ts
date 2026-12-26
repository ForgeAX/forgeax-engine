import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('sea-finishing project manifest', () => {
  it('roots the engine at the game pack', async () => {
    const manifest = JSON.parse(await readFile(resolve(root, 'forge.json'), 'utf8')) as {
      schemaVersion?: string;
      roots: { engine?: string };
    };
    expect(manifest.schemaVersion).toBe('3.0.0');
    const game = definePackageId('019fb7ce-1200-7000-8000-000000000000');
    expect(manifest.roots.engine).toBe(AssetGuid.format(AssetGuid.derive(game, 'plugin/engine')));
  });
});
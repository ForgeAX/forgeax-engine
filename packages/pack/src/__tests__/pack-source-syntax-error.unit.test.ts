import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCatalogProjection } from '../catalog-builder.js';
import { readPackAuthoringDeclaration } from '../pack-authoring-literals.js';
import { scanInventory } from '../scanner.js';
import { loadScriptablePack } from '../scriptable-pack-node.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('R3-03: .pack.ts syntax and load error classification', () => {
  it('classifies TypeScript syntax errors in .pack.ts as pack-source-syntax-error with exact file:line:col (never pack-malformed-meta)', async () => {
    const root = await makeTempDir('pack-syntax-r3-03-');
    const packPath = join(root, 'cumulus.pack.ts');
    const source = [
      "import { definePack, definePackageId } from '@forgeax/engine/pack/source';",
      'export default definePack({',
      "  schemaVersion: '2.0.0',",
      "  packageId: definePackageId('01900000-0000-7000-8000-000000000091'),",
      "  name: 'Cumulus',",
      '  parameters: [',
      "    { name: 'density', type: 'f32', default: @@@BROKEN_SYNTAX_ERROR },",
      '  ],',
      '  build: () => ({ ok: true, value: {} }),',
      '});',
      '',
    ].join('\n');
    await writeFile(packPath, source);

    // 1. Direct loader preserves structured syntax error with exact location.
    const loaded = await loadScriptablePack(packPath, { metadataOnly: true });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) throw new Error('expected loadScriptablePack failure');
    expect(loaded.error.code).toBe('pack-source-syntax-error');
    expect(loaded.error.detail).toMatchObject({
      filePath: packPath,
      sourcePath: packPath,
      line: 7,
      column: expect.any(Number),
      diagnostic: expect.stringContaining('Expression expected'),
    });
    expect(Number(loaded.error.detail.column)).toBeGreaterThan(1);
    expect(loaded.error.hint).not.toContain('meta.schema.json');

    // 2. Scanner emits pack-source-syntax-error (NEVER pack-malformed-meta).
    const scanned = await scanInventory([root], {
      scriptablePack: { metadataOnly: true },
    });
    expect(scanned.ok).toBe(false);
    if (scanned.ok) throw new Error('expected scanInventory failure');
    expect(scanned.error.code).toBe('pack-source-syntax-error');
    expect(scanned.error.code).not.toBe('pack-malformed-meta');
    expect(scanned.error.hint).not.toContain('meta.schema.json');
    expect(scanned.error.message).not.toContain('meta.schema.json');
    expect(scanned.error.message).toContain(`${packPath}:7:`);
    expect(scanned.error.message).toContain('Expression expected');
    expect(scanned.error.detail).toMatchObject({
      code: 'pack-source-syntax-error',
      filePath: packPath,
      sourcePath: packPath,
      line: 7,
      column: expect.any(Number),
      diagnostic: expect.stringContaining('Expression expected'),
    });

    // 3. Catalog projection preserves pack-source-syntax-error and source file path.
    const catalog = await buildCatalogProjection([root], {
      scanOptions: { scriptablePack: { metadataOnly: true } },
      importerPolicy: () => ({ disposition: 'publish', expected: 'fixture', hint: 'fixture' }),
    });
    expect(catalog.authority).toBe('degraded');
    expect(catalog.diagnostics).toHaveLength(1);
    expect(catalog.diagnostics[0]?.code).toBe('pack-source-syntax-error');
    expect(catalog.diagnostics[0]?.path).toBe(packPath);
    expect(catalog.diagnostics[0]?.hint).not.toContain('meta.schema.json');
    expect(catalog.diagnostics[0]?.message).toContain(`${packPath}:7:`);

    // 4. Static literal declaration parser also preserves pack-source-syntax-error + file:line:col.
    const parsed = readPackAuthoringDeclaration(packPath, source);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('expected declaration parse failure');
    expect(parsed.error.code).toBe('pack-source-syntax-error');
    expect(parsed.error.detail).toMatchObject({
      filePath: packPath,
      sourcePath: packPath,
      line: 7,
      column: expect.any(Number),
      diagnostic: expect.stringContaining('Expression expected'),
    });
    expect(parsed.error.hint).toContain(`${packPath}:7:`);
  }, 30_000);

  it('reports the imported helper file path and line when a relative TS module has a syntax error', async () => {
    const root = await makeTempDir('pack-helper-syntax-r3-03-');
    const helperPath = join(root, 'helper.ts');
    const packPath = join(root, 'entry.pack.ts');
    await writeFile(helperPath, 'export const okVal = 1;\nexport const badVal = {{{;\n');
    await writeFile(
      packPath,
      [
        "import { badVal } from './helper.ts';",
        'export default {',
        "  schemaVersion: '2.0.0',",
        '  packageId: new Uint8Array([1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,92]),',
        '  build: () => ({ ok: true, value: { badVal } }),',
        '};',
      ].join('\n'),
    );

    const scanned = await scanInventory([root], {
      scriptablePack: { metadataOnly: true },
    });
    expect(scanned.ok).toBe(false);
    if (scanned.ok) throw new Error('expected scanInventory failure');
    expect(scanned.error.code).toBe('pack-source-syntax-error');
    expect(scanned.error.detail).toMatchObject({
      code: 'pack-source-syntax-error',
      filePath: helperPath,
      sourcePath: packPath,
      line: 2,
      column: expect.any(Number),
    });
    expect(scanned.error.message).toContain(`${helperPath}:2:`);
    expect(scanned.error.hint).not.toContain('meta.schema.json');
  }, 30_000);

  it('classifies non-syntax .pack.ts module load failures as pack-source-load-failed (never pack-malformed-meta)', async () => {
    const root = await makeTempDir('pack-load-fail-r3-03-');
    const packPath = join(root, 'throws.pack.ts');
    await writeFile(
      packPath,
      ["throw new Error('top-level module init exploded');", 'export default {};'].join('\n'),
    );

    const scanned = await scanInventory([root], {
      scriptablePack: { metadataOnly: true },
    });
    expect(scanned.ok).toBe(false);
    if (scanned.ok) throw new Error('expected scanInventory failure');
    expect(scanned.error.code).toBe('pack-source-load-failed');
    expect(scanned.error.code).not.toBe('pack-malformed-meta');
    expect(scanned.error.hint).not.toContain('meta.schema.json');
    expect(scanned.error.message).toContain('top-level module init exploded');
    expect(scanned.error.detail).toMatchObject({
      code: 'pack-source-load-failed',
      sourcePath: packPath,
      diagnostic: expect.stringContaining('top-level module init exploded'),
    });
  }, 30_000);
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runtimeProgramIdentity } from '../pack-program-imports.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtimeProgramIdentity caching and invalidation', () => {
  it('returns identical digest on cached repeat and invalidates immediately when a dist .mjs file changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forgeax-rt-id-'));
    tempDirs.push(root);
    const engineDir = join(root, 'node_modules/@forgeax/engine');
    const subDir = join(root, 'node_modules/@forgeax/engine-ecs');
    mkdirSync(join(engineDir, 'dist'), { recursive: true });
    mkdirSync(join(subDir, 'dist'), { recursive: true });
    const manifest = join(engineDir, 'package.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        name: '@forgeax/engine',
        version: '0.9.0-test',
        dependencies: { '@forgeax/engine-ecs': '0.9.0-test' },
      }),
    );
    writeFileSync(join(engineDir, 'dist/index.mjs'), 'export const engine = 1;\n');
    writeFileSync(
      join(subDir, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine-ecs', version: '0.9.0-test' }),
    );
    const subEntry = join(subDir, 'dist/index.mjs');
    writeFileSync(subEntry, 'export const ecs = 1;\n');

    const first = await runtimeProgramIdentity(manifest);
    const second = await runtimeProgramIdentity(manifest);
    expect(first).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(second).toBe(first);

    // Mutating any dist .mjs must invalidate the stat-keyed cache immediately.
    writeFileSync(subEntry, 'export const ecs = 222;\n');
    const third = await runtimeProgramIdentity(manifest);
    expect(third).not.toBe(first);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function collectRuntimeSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectRuntimeSources(full));
    else if (/\.(?:ts|tsx|mts)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe('geometry dependency decoupling', () => {
  it('has zero @forgeax/engine-pack dependency or runtime imports', () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@forgeax/engine-pack']).toBeUndefined();

    const files = collectRuntimeSources(resolve(PKG_ROOT, 'src'));
    const offenders: string[] = [];
    for (const file of files) {
      if (readFileSync(file, 'utf8').includes('@forgeax/engine-pack')) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});

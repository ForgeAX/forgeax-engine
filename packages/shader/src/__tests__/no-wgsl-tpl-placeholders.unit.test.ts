import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const FORBIDDEN_TPL_RE = /__FX_R?TPL_\d+__|__FX_R?TPL_/;

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '__tests__' ||
      entry.name === 'fixtures' ||
      entry.name.startsWith('.')
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (
      entry.name.endsWith('.wgsl') ||
      (entry.name.endsWith('.ts') &&
        !entry.name.includes('.test.') &&
        !entry.name.includes('.bench.'))
    ) {
      out.push(full);
    }
  }
}

describe('repo-wide WGSL template placeholder guardrail', () => {
  it('forbids numbered __FX_TPL_*__ and __FX_RTPL_*__ placeholders in all package sources and WGSL assets', () => {
    const files: string[] = [];
    collectSourceFiles(PACKAGES_DIR, files);
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (FORBIDDEN_TPL_RE.test(content)) {
        offenders.push(relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

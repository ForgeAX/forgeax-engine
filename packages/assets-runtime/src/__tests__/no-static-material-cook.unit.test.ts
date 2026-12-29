import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createMaterialArtifactDigest,
  isStandardMaterialRecord,
  materialProgramContextKey,
} from '../material/cook-helpers.js';

const DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist');

function collectStaticLocalClosure(entryFile: string): string {
  const seen = new Set<string>();
  const queue = [resolve(DIST_DIR, entryFile)];
  let combined = '';
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    combined += `\n${source}`;
    for (const match of source.matchAll(/from\s+["'](\.[^"']+\.mjs)["']/g)) {
      if (match[1]) queue.push(resolve(dirname(file), match[1]));
    }
  }
  return combined;
}

describe('assets-runtime material-cook static decoupling', () => {
  it('excludes static @forgeax/engine-pack/material-cook imports from dist/index.mjs and dist/internal.mjs closures', () => {
    for (const entry of ['index.mjs', 'internal.mjs']) {
      const closure = collectStaticLocalClosure(entry);
      expect(closure).not.toMatch(/from\s+["']@forgeax\/engine-pack\/material-cook["']/);
    }
  });

  it('computes canonical digests and context keys via lightweight runtime helpers', () => {
    const digest = createMaterialArtifactDigest(new Uint8Array([1, 2, 3]));
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const keyA = materialProgramContextKey({
      backend: 'webgpu',
      capability: 'storage-buffer',
      pipeline: 'forward',
      geometry: 'mesh',
      pass: 'forward',
      profile: 'forgeax-material-wgsl-v1',
      toolchain: 'naga-oil',
      instrumentation: 'none',
    });
    const keyB = materialProgramContextKey({
      instrumentation: 'none',
      toolchain: 'naga-oil',
      profile: 'forgeax-material-wgsl-v1',
      pass: 'forward',
      geometry: 'mesh',
      pipeline: 'forward',
      capability: 'storage-buffer',
      backend: 'webgpu',
    });
    expect(keyA).toBe(keyB);

    expect(isStandardMaterialRecord({ resolved: { passes: [] } })).toBe(false);
  });
});

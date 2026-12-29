import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist');

function collectLocalClosure(entryFile) {
  const seen = new Set();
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

describe('fine-grained animation bundle isolation', () => {
  it('isolates dist/clip.mjs from sibling animation sub-plugins', () => {
    const closure = collectLocalClosure('clip.mjs');
    for (const forbidden of [
      'forgeax.animation.skeletal',
      'forgeax.animation.spline-ik',
      'forgeax.animation.morph',
      'skeletalAnimationPlugin',
      'splineIkPlugin',
      'morphAnimationPlugin',
    ]) {
      expect(closure).not.toContain(forbidden);
    }
  });
});

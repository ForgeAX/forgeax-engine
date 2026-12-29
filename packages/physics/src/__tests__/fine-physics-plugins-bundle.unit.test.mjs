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

describe('fine-grained physics bundle isolation', () => {
  it('isolates dist/rigid-body.mjs from sibling physics sub-plugins', () => {
    const closure = collectLocalClosure('rigid-body.mjs');
    for (const forbidden of [
      'forgeax.physics.character',
      'forgeax.physics.joints',
      'forgeax.physics.query',
      'forgeax.physics.debug',
      'physicsCharacterPlugin',
      'physicsJointsPlugin',
      'physicsQueryPlugin',
      'physicsDebugPlugin',
    ]) {
      expect(closure).not.toContain(forbidden);
    }
  });
});

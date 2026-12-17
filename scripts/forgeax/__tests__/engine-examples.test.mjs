import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkConsumerSkillCodeBlocks,
  extractExampleRegion,
  listExampleFiles,
} from '../check-engine-examples.mjs';

test('extractExampleRegion returns whole source or named region', () => {
  const source = [
    'const a = 1;',
    '// #region demo',
    'export const b = 2;',
    '// #endregion demo',
    'const c = 3;',
    '',
  ].join('\n');

  assert.equal(extractExampleRegion(source), source.trimEnd());
  assert.equal(extractExampleRegion(source, 'demo'), 'export const b = 2;');
  assert.equal(extractExampleRegion(source, 'missing'), undefined);
});

test('checkConsumerSkillCodeBlocks rejects unverified and drifted blocks, accepts exact match', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forgeax-examples-test-'));
  try {
    mkdirSync(join(dir, 'packages/engine/examples'), { recursive: true });
    mkdirSync(join(dir, 'skills/forgeax-engine-sample'), { recursive: true });
    mkdirSync(join(dir, 'skills/forgeax-engine-debug'), { recursive: true });

    const exampleSource = 'export const answer = 42;\n';
    writeFileSync(join(dir, 'packages/engine/examples/sample.ts'), exampleSource);

    // Contributor-only excluded skill is ignored by the consumer gate.
    writeFileSync(
      join(dir, 'skills/forgeax-engine-debug/SKILL.md'),
      '# rhi\n\n```ts\nconst internal = true;\n```\n',
    );

    // 1. Unverified block fails.
    writeFileSync(
      join(dir, 'skills/forgeax-engine-sample/SKILL.md'),
      '# sample\n\n```ts\nexport const answer = 42;\n```\n',
    );
    const unverified = checkConsumerSkillCodeBlocks(dir);
    assert.equal(unverified.length, 1);
    assert.match(unverified[0], /unverified TS\/JS code block/);

    // 2. Anchored but drifted block fails.
    writeFileSync(
      join(dir, 'skills/forgeax-engine-sample/SKILL.md'),
      [
        '# sample',
        '',
        '<!-- verified-example: packages/engine/examples/sample.ts -->',
        '```ts',
        'export const answer = 43;',
        '```',
        '',
      ].join('\n'),
    );
    const drifted = checkConsumerSkillCodeBlocks(dir);
    assert.equal(drifted.length, 1);
    assert.match(drifted[0], /inline snippet drifted/);

    // 3. Anchored exact match passes.
    writeFileSync(
      join(dir, 'skills/forgeax-engine-sample/SKILL.md'),
      [
        '# sample',
        '',
        '<!-- verified-example: packages/engine/examples/sample.ts -->',
        '```ts',
        'export const answer = 42;',
        '```',
        '',
      ].join('\n'),
    );
    assert.deepEqual(checkConsumerSkillCodeBlocks(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repository ships compiled examples and zero unverified consumer skill blocks', () => {
  assert.ok(listExampleFiles().length >= 15);
  assert.deepEqual(checkConsumerSkillCodeBlocks(), []);
});

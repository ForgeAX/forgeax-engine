import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';

const pkg = new URL('../../pkg/', import.meta.url);
const glue = new URL('basis_transcoder.mjs', pkg);
test.skipIf(!existsSync(glue))(
  'native projection rejects stale dynamic bindings paired with current WASM',
  (t) => {
    const root = mkdtempSync(new URL('../../node_modules/.native-basis-', import.meta.url));
    t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'pkg'));
    for (const script of [
      'build-native',
      'verify-transcoder',
      'content-key',
      'fetch-basis',
      'build-wasm',
    ]) {
      copyFileSync(
        new URL(`../${script}.mjs`, import.meta.url),
        join(root, 'scripts', `${script}.mjs`),
      );
    }
    copyFileSync(new URL('basis_transcoder.wasm', pkg), join(root, 'pkg/basis_transcoder.wasm'));
    // Reproduce the old Embind factory's need to construct an invoker at runtime.
    writeFileSync(
      join(root, 'pkg/basis_transcoder.mjs'),
      `Function('return 1')();\n${readFileSync(glue, 'utf8')}`,
    );
    const result = spawnSync(process.execPath, ['scripts/build-native.mjs'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /AOT transcoder.*fetch-wasm/);
    assert.equal(existsSync(join(root, 'dist/basis-native-factory.provenance.json')), false);
  },
);

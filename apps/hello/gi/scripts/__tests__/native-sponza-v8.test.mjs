import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeBase64Bytes, parseV8CliOptions } from '../native-sponza-v8-entry.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const rootScriptsDir = join(scriptsDir, '..');

test('pure-V8 Sponza runtime modules contain zero node:* imports', () => {
  const pureModules = [
    'native-sponza-v8-entry.mjs',
    'native-sponza-hud.mjs',
    'native-sponza-round1-scene.mjs',
    'native-sponza-orbs-scene.mjs',
    'native-sponza-controls.mjs',
    'native-sponza-presets.mjs',
    'native-sponza-startup.mjs',
  ];
  const nodeImportPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]node:([^'"]+)['"]/;
  for (const name of pureModules) {
    const source = readFileSync(join(rootScriptsDir, name), 'utf8');
    const match = nodeImportPattern.exec(source);
    assert.equal(match, null, `${name} must not import node:${match?.[1] ?? ''}`);
  }
});

test('parseV8CliOptions handles interactive auto-upscale, showcase preset, and camera overrides', () => {
  const interactive = parseV8CliOptions([
    '--width=3840',
    '--height=2019',
    '--preset=showcase',
    '--camera=pool',
    '--upscale-scale=auto',
  ]);
  assert.equal(interactive.headless, false);
  assert.equal(interactive.frames, Number.POSITIVE_INFINITY);
  assert.equal(interactive.upscaleAuto, true);
  assert.equal(interactive.upscaleScale, 0.5);
  assert.equal(interactive.initialPreset, 'showcase');
  assert.equal(interactive.initialCameraView, 'pool');

  const headless = parseV8CliOptions([
    '--headless',
    '--frames=60',
    '--width=1920',
    '--height=1080',
    '--shadows=vsm',
    '--camera-origin=-6.2,1.9,0.5',
    '--camera-target=1.5,1.2,-0.2',
  ]);
  assert.equal(headless.headless, true);
  assert.equal(headless.frames, 60);
  assert.equal(headless.shadowMode, 'vsm');
  assert.deepEqual(headless.cameraOrigin, [-6.2, 1.9, 0.5]);
  assert.deepEqual(headless.cameraTarget, [1.5, 1.2, -0.2]);
});

test('decodeBase64Bytes decodes PNG data URL payloads without Buffer', () => {
  const expected = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const decoded = decodeBase64Bytes('iVBORw0KGgo=');
  assert.deepEqual(decoded, expected);
});

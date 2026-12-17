import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const repoRoot = resolve(pkgRoot, '..', '..');
const scriptPath = join(pkgRoot, 'scripts', 'bake-aot-shader-library.mjs');
const diskCacheSourcePath = join(
  repoRoot,
  'packages',
  'three',
  'src',
  'direct',
  'direct-tsl-disk-cache.ts',
);

function readAuthoritativeTslCacheVersion(): number {
  const src = readFileSync(diskCacheSourcePath, 'utf8');
  const m = /\bexport\s+const\s+TSL_TEMPLATE_DISK_CACHE_VERSION\s*=\s*(\d+)\b/.exec(src);
  if (!m?.[1]) throw new Error(`Missing TSL_TEMPLATE_DISK_CACHE_VERSION in ${diskCacheSourcePath}`);
  return Number.parseInt(m[1], 10);
}

function makeSampleEntry(shaderKey: string) {
  return {
    shaderKey,
    attrSignature: 'normal:3|position:3|uv:2',
    wgsl: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } @fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    extraVec4Count: 0,
    maxTextureSlot: 0,
    uniformCount: 0,
    textureCount: 0,
    storageCount: 0,
    textureSpecs: [],
    storageSpecs: [],
    readerSpecs: [],
  };
}

describe('bake-aot-shader-library', () => {
  it('merges valid current-version TSL template caches and stays synced with direct-tsl-disk-cache.ts', () => {
    const expectedVersion = readAuthoritativeTslCacheVersion();
    const work = mkdtempSync(join(tmpdir(), 'forgeax-aot-bake-test-'));
    try {
      const in1 = join(work, 'c1.json');
      const in2 = join(work, 'c2.json');
      const outDir = join(work, 'out');
      writeFileSync(
        in1,
        JSON.stringify({
          v: expectedVersion,
          kernelShaderHash: 'deadbeef01234567',
          entries: { k1: makeSampleEntry('k1') },
        }),
      );
      writeFileSync(
        in2,
        JSON.stringify({
          v: expectedVersion,
          kernelShaderHash: 'deadbeef01234567',
          entries: { k2: makeSampleEntry('k2') },
        }),
      );

      const res = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--target',
          'ios',
          '--tsl-cache',
          in1,
          '--tsl-cache',
          in2,
          '--out-dir',
          outDir,
          '--strict',
        ],
        { encoding: 'utf8' },
      );
      expect(res.status, res.stderr).toBe(0);
      const summary = JSON.parse(res.stdout.trim());
      expect(summary.ok).toBe(true);
      expect(summary.tslTemplates.version).toBe(expectedVersion);
      expect(summary.tslTemplates.kernelShaderHash).toBe('deadbeef01234567');
      expect(summary.tslTemplates.entries).toBe(2);

      const baked = JSON.parse(readFileSync(join(outDir, 'tsl-plan-templates-v1.json'), 'utf8'));
      expect(baked.v).toBe(expectedVersion);
      expect(baked.kernelShaderHash).toBe('deadbeef01234567');
      expect(Object.keys(baked.entries).sort()).toEqual(['k1', 'k2']);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('warns and fails under --strict when only stale-version TSL caches are provided', () => {
    const expectedVersion = readAuthoritativeTslCacheVersion();
    const work = mkdtempSync(join(tmpdir(), 'forgeax-aot-bake-stale-'));
    try {
      const stale = join(work, 'stale.json');
      const outDir = join(work, 'out');
      writeFileSync(
        stale,
        JSON.stringify({
          v: 1,
          kernelShaderHash: 'deadbeef01234567',
          entries: { k1: makeSampleEntry('k1') },
        }),
      );
      const res = spawnSync(
        process.execPath,
        [scriptPath, '--target', 'ios', '--tsl-cache', stale, '--out-dir', outDir, '--strict'],
        { encoding: 'utf8' },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`expected=${expectedVersion}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

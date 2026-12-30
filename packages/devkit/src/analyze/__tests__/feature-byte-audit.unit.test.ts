import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditFeatureBytesFromFiles,
  OPTIONAL_RENDER_FEATURE_FINGERPRINTS,
  OPTIONAL_RENDER_FEATURE_IDS,
} from '../feature-byte-audit.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

function collectSourceText(roots: readonly string[]): string {
  const chunks: string[] = [];
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && /\.(?:ts|wgsl)$/.test(entry.name)) {
        chunks.push(readFileSync(full, 'utf8'));
      }
    }
  };
  for (const r of roots) visit(join(REPO_ROOT, r));
  return chunks.join('\n');
}

describe('feature byte zero-leak auditor', () => {
  it('defines ground-truth fingerprints for all 20 optional render features', () => {
    expect(OPTIONAL_RENDER_FEATURE_IDS).toHaveLength(20);
    for (const id of OPTIONAL_RENDER_FEATURE_IDS) {
      expect(OPTIONAL_RENDER_FEATURE_FINGERPRINTS[id].patterns.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('passes when forbidden features are 0 B and browser dual backends are present', () => {
    const report = auditFeatureBytesFromFiles(
      [{ path: 'assets/core-12345678.js', bytes: 42_000, content: 'export const ok = true;' }],
      [
        { path: 'assets/render_wasm_webgpu_bg-11111111.wasm', bytes: 980_000 },
        { path: 'assets/render_wasm_webgl2_bg-22222222.wasm', bytes: 3_340_000 },
      ],
      {
        target: 'browser',
        forbiddenFeatures: ['ssao', 'gtao', 'ssr', 'dynamic-gi', 'water'],
      },
    );
    expect(report.ok).toBe(true);
    expect(report.forbiddenViolations).toEqual([]);
    expect(report.dualBackend.ok).toBe(true);
    expect(report.dualBackend.hasWebGpu).toBe(true);
    expect(report.dualBackend.hasWebGl2).toBe(true);
    expect(report.features.every((hit) => hit.matchedFileBytes === 0)).toBe(true);
  });

  it('fails when any forbidden feature WGSL/pass fingerprint leaks into dist JS', () => {
    const report = auditFeatureBytesFromFiles(
      [
        {
          path: 'assets/leaked-abcdef12.js',
          bytes: 12_345,
          content:
            'const wgsl = "struct SsaoUniform { radius: f32 };"; const p = "forgeax.render.dynamic-gi";',
        },
      ],
      [
        { path: 'assets/render_wasm_webgpu_bg-11111111.wasm', bytes: 980_000 },
        { path: 'assets/render_wasm_webgl2_bg-22222222.wasm', bytes: 3_340_000 },
      ],
      {
        target: 'browser',
        forbiddenFeatures: ['ssao', 'dynamic-gi', 'bloom'],
      },
    );
    expect(report.ok).toBe(false);
    expect(report.forbiddenViolations).toHaveLength(2);
    expect(report.forbiddenViolations[0]).toContain('ssao');
    expect(report.forbiddenViolations[0]).toContain('12345 B');
    expect(report.forbiddenViolations[1]).toContain('dynamic-gi');
  });

  it('flags missing WebGL2 or WebGPU WASM peer in browser builds', () => {
    const missingWebGl2 = auditFeatureBytesFromFiles(
      [],
      [{ path: 'assets/render_wasm_webgpu_bg-11111111.wasm', bytes: 980_000 }],
      { target: 'browser' },
    );
    expect(missingWebGl2.ok).toBe(false);
    expect(missingWebGl2.dualBackend.ok).toBe(false);
    expect(missingWebGl2.dualBackend.hasWebGpu).toBe(true);
    expect(missingWebGl2.dualBackend.hasWebGl2).toBe(false);

    const hashOnlyDual = auditFeatureBytesFromFiles(
      [],
      [
        { path: 'assets/render_wasm_bg-11111111.wasm', bytes: 980_000 },
        { path: 'assets/render_wasm_bg-22222222.wasm', bytes: 3_340_000 },
      ],
      { target: 'browser' },
    );
    expect(hashOnlyDual.ok).toBe(true);
    expect(hashOnlyDual.dualBackend.ok).toBe(true);
  });

  it('ignores core graph label strings without bloom or volumetric-fog WGSL symbols', () => {
    const labelOnly = auditFeatureBytesFromFiles(
      [
        {
          path: 'assets/core-labels.js',
          bytes: 512,
          content: 'const names = ["bloom-prefilter", "volumetric-fog-integrated-3d"];',
        },
      ],
      [
        { path: 'assets/render_wasm_webgpu_bg-11111111.wasm', bytes: 980_000 },
        { path: 'assets/render_wasm_webgl2_bg-22222222.wasm', bytes: 3_340_000 },
      ],
      { target: 'browser', forbiddenFeatures: ['bloom', 'volumetric-fog'] },
    );
    expect(labelOnly.ok).toBe(true);
    expect(labelOnly.forbiddenViolations).toEqual([]);

    const realWgsl = auditFeatureBytesFromFiles(
      [
        {
          path: 'assets/real-wgsl.js',
          bytes: 2048,
          content:
            'const b = "struct BloomHorizontalParams { level: f32 };"; const v = "fn froxel_slice_distance() {}";',
        },
      ],
      [
        { path: 'assets/render_wasm_webgpu_bg-11111111.wasm', bytes: 980_000 },
        { path: 'assets/render_wasm_webgl2_bg-22222222.wasm', bytes: 3_340_000 },
      ],
      { target: 'browser', forbiddenFeatures: ['bloom', 'volumetric-fog'] },
    );
    expect(realWgsl.ok).toBe(false);
    expect(realWgsl.forbiddenViolations).toHaveLength(2);
    expect(realWgsl.forbiddenViolations[0]).toContain('bloom');
    expect(realWgsl.forbiddenViolations[1]).toContain('volumetric-fog');
  });

  it('keeps at least one live non-plugin-ID WGSL/shader fingerprint for every feature', () => {
    const shaderAndKernelSrc = collectSourceText([
      'packages/shader/src',
      'packages/render-kernel/src',
      'packages/water/src',
    ]);
    const dead: string[] = [];
    for (const id of OPTIONAL_RENDER_FEATURE_IDS) {
      const fp = OPTIONAL_RENDER_FEATURE_FINGERPRINTS[id];
      const wgslPatterns = fp.patterns.filter((re) => !re.source.includes('forgeax\\.'));
      expect(wgslPatterns.length, `${id} should declare non-plugin-ID WGSL tokens`).toBeGreaterThan(
        0,
      );
      if (!wgslPatterns.some((re) => re.test(shaderAndKernelSrc))) {
        dead.push(`${id}: ${wgslPatterns.map((r) => r.source).join(', ')}`);
      }
    }
    expect(dead).toEqual([]);
  });
});

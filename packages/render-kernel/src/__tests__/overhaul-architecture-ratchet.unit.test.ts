import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../../..');
const PIPELINE_DIR = resolve(REPO_ROOT, 'packages/render-kernel/src/pipeline');

const WGSL_TOKEN_RE =
  /@(?:group|binding|vertex|fragment|compute|location|builtin)\b|\bvar<uniform>|\bvar<storage/g;

/**
 * Frozen Stage-0 allowlist of pipeline TS files that still embed inline WGSL.
 * No new files may be added here; each Stage-2 migration into `packages/shader`
 * must remove its file from this allowlist to permanently ratchet inline WGSL down.
 */
const LEGACY_INLINE_WGSL_ALLOWLIST = new Set<string>([
  'analytic-fog-pass.ts',
  'bloom-kernels.ts',
  'cluster-lighting.ts',
  'deferred-lighting-shader.ts',
  'deferred-visible-surface.ts',
  'depth-pyramid.ts',
  'direct-row-indirect.ts',
  'features/atmosphere-sky-feature.ts',
  'features/baked-field-feature.ts',
  'features/capsule-shadow-feature.ts',
  'features/depth-pyramid-feature.ts',
  'features/froxel-volumetric-fog-feature.ts',
  'features/gtao-feature.ts',
  'features/lumen-radiance-cache.ts',
  'features/lumen-screen-probe-shaders.ts',
  'features/occlusion-cull-feature.ts',
  'features/planar-reflection-feature.ts',
  'features/projected-decal-feature.ts',
  'features/ssgi-feature.ts',
  'features/ssgi-shaders.ts',
  'features/taa-feature.ts',
  'features/tsr-feature.ts',
  'features/vfx-feature.ts',
  'forward-screen-data.ts',
  'forward-screen-shadow-receiver.ts',
  'forward-screen-shadow.ts',
  'hdrp-ao.ts',
  'hzb-ssr.ts',
  'lens-post.ts',
  'motion-blur.ts',
  'oit-pbr-shaders.ts',
  'shaders.ts',
  'shared-shaders.ts',
  'standard-material-contract.ts',
  'standard-material-shader-lobes.ts',
  'standard-material-shader.ts',
  'standard-renderer-wave-e.ts',
  'types.ts',
]);

function walkProdTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      walkProdTsFiles(full, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test-d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function countNonTestTsLines(dir: string): number {
  let total = 0;
  for (const file of walkProdTsFiles(dir)) {
    const text = readFileSync(file, 'utf8');
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) count += 1;
    }
    total += count;
  }
  return total;
}

describe('architecture overhaul Stage-0 ratchet', () => {
  it('forbids introducing new inline WGSL files under render-kernel/src/pipeline', () => {
    const violations: string[] = [];
    for (const file of walkProdTsFiles(PIPELINE_DIR)) {
      const rel = relative(PIPELINE_DIR, file).replace(/\\/g, '/');
      const text = readFileSync(file, 'utf8');
      const matches = text.match(WGSL_TOKEN_RE);
      if ((matches?.length ?? 0) >= 2 && !LEGACY_INLINE_WGSL_ALLOWLIST.has(rel)) {
        violations.push(`${rel} (${matches?.length ?? 0} WGSL tokens)`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('enforces non-increasing production TS line ceilings across overhaul targets', () => {
    const pipelineLines = countNonTestTsLines(PIPELINE_DIR);
    const threeLines = countNonTestTsLines(resolve(REPO_ROOT, 'packages/three/src'));
    const renderLines = countNonTestTsLines(resolve(REPO_ROOT, 'packages/render/src'));

    // Ceilings strictly ratchet down at each stage (Stage 4 + Wave-0 #6006/#6010/#6008/#6009 base; Cutover #2 drops legacy direct-*).
    expect(pipelineLines).toBeLessThanOrEqual(87_000);
    expect(threeLines).toBeLessThanOrEqual(51_000);
    expect(renderLines).toBeLessThanOrEqual(142_500);
  });
});

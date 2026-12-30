import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../../..');
const PIPELINE_DIR = resolve(REPO_ROOT, 'packages/render-kernel/src/pipeline');
const RENDER_PATH_DIR = resolve(REPO_ROOT, 'packages/render-kernel/src/render-paths');

const WGSL_TOKEN_RE =
  /@(?:group|binding|vertex|fragment|compute|location|builtin)\b|\bvar<uniform>|\bvar<storage/g;
const RUNTIME_WGSL_TEMPLATE_RE = /__FX_TPL_|PIPELINE_WGSL_ASSETS\b/g;

/**
 * Cutover #2 (Shaders + RenderPath Takeover): All pipeline WGSL assets are externalized
 * into `packages/shader/src/kernel/**`, and zero inline WGSL or runtime WGSL
 * template assembly is permitted anywhere in `render-kernel/src/{pipeline,render-paths}/`.
 */
const LEGACY_INLINE_WGSL_ALLOWLIST = new Set<string>([]);

function walkProdTsFiles(
  dir: string,
  out: string[] = [],
  excludeTopDirs?: ReadonlySet<string>,
  rootDir = dir,
): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const relTop = relative(rootDir, full).replace(/\\/g, '/');
      if (
        entry.name === '__tests__' ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        excludeTopDirs?.has(relTop)
      ) {
        continue;
      }
      walkProdTsFiles(full, out, excludeTopDirs, rootDir);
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

function countNonTestTsLines(dir: string, excludeTopDirs?: ReadonlySet<string>): number {
  let total = 0;
  for (const file of walkProdTsFiles(dir, [], excludeTopDirs)) {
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
  it('forbids inline WGSL and runtime WGSL template assembly under render-kernel/src/{pipeline,render-paths}', () => {
    expect(LEGACY_INLINE_WGSL_ALLOWLIST.size).toBe(0);
    const violations: string[] = [];
    for (const [label, dir] of [
      ['pipeline', PIPELINE_DIR],
      ['render-paths', RENDER_PATH_DIR],
    ] as const) {
      for (const file of walkProdTsFiles(dir)) {
        const rel = `${label}/${relative(dir, file).replace(/\\/g, '/')}`;
        const text = readFileSync(file, 'utf8');
        const matches = text.match(WGSL_TOKEN_RE);
        if ((matches?.length ?? 0) >= 2 && !LEGACY_INLINE_WGSL_ALLOWLIST.has(rel)) {
          violations.push(`${rel} (${matches?.length ?? 0} WGSL tokens)`);
        }
        const tplMatches = text.match(RUNTIME_WGSL_TEMPLATE_RE);
        if ((tplMatches?.length ?? 0) > 0) {
          violations.push(`${rel} (${tplMatches?.length ?? 0} runtime WGSL template ops)`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids reintroducing retired or duplicate directories (three/src/direct, scripts/ray-query/global-sdf)', () => {
    expect(existsSync(resolve(REPO_ROOT, 'packages/three/src/direct'))).toBe(false);
    expect(
      existsSync(resolve(REPO_ROOT, 'packages/render-kernel/scripts/ray-query/global-sdf')),
    ).toBe(false);
  });

  it('enforces non-increasing production TS line ceilings across overhaul targets', () => {
    const pipelineLines = countNonTestTsLines(PIPELINE_DIR);
    const renderPathLines = countNonTestTsLines(RENDER_PATH_DIR);
    const hostBridgeLines = countNonTestTsLines(
      resolve(REPO_ROOT, 'packages/render-kernel/src/host-bridge'),
    );
    const threeLines = countNonTestTsLines(resolve(REPO_ROOT, 'packages/three/src'));
    const renderDir = resolve(REPO_ROOT, 'packages/render/src');
    const totalRenderLines = countNonTestTsLines(renderDir);
    const coreRenderLines = countNonTestTsLines(renderDir, new Set(['water', 'cloud']));
    const bridgeRenderLines = countNonTestTsLines(resolve(renderDir, 'bridge'));

    // Cutover #1 + #2 + #3 combined architecture ratchets:
    expect(pipelineLines + renderPathLines).toBeLessThanOrEqual(20_000);
    expect(hostBridgeLines).toBeLessThanOrEqual(63_200);
    expect(threeLines).toBeLessThanOrEqual(8_000);
    expect(totalRenderLines).toBeLessThanOrEqual(17_200);
    expect(coreRenderLines).toBeLessThanOrEqual(8_000);
    expect(bridgeRenderLines).toBeLessThan(3_000);
  });
});

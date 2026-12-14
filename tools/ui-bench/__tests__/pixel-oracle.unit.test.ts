import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { UiWasmHost } from '@forgeax/engine-ui-blitz';
import { describe, expect, it } from 'vitest';
import { CATALOG_CASES } from '../src/catalog/index.ts';
import { createWasmHostFromBytes } from '../src/harness/assets.ts';
import { compareRgba } from '../src/harness/diff-oracle.ts';
import { runBlitzCase } from '../src/harness/runner.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WASM_PATH = resolve(REPO_ROOT, 'packages/ui-blitz/pkg/ui_blitz_bg.wasm');
const FONT_PATH = resolve(
  REPO_ROOT,
  'third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf',
);

async function loadNodeBlitzAssets(): Promise<{ wasm: UiWasmHost; font: Uint8Array }> {
  const [wasmBytes, fontBytes] = await Promise.all([readFile(WASM_PATH), readFile(FONT_PATH)]);
  return {
    wasm: createWasmHostFromBytes(new Uint8Array(wasmBytes)),
    font: new Uint8Array(fontBytes),
  };
}

describe('Blitz Bench Pixel-Level Verification Oracle', () => {
  it('verifies non-blank rendering, deterministic reproducibility, and visual toggle deltas', async () => {
    const { wasm, font } = await loadNodeBlitzAssets();

    for (const benchCase of CATALOG_CASES) {
      const runA = await runBlitzCase(benchCase, {
        wasm,
        font,
        fontFamily: 'DejaVu Sans',
        pixelRatio: 1,
        runStress: false,
        includeGpu: false,
        includeSelfParity: true,
      });
      expect(runA.blitzPixels, `${benchCase.id} pixels`).not.toBeNull();
      expect(runA.pixelSanity?.isBlankOrSolid, `${benchCase.id} non-blank`).toBe(false);
      expect(runA.pixelSanity?.uniqueColorSampleCount ?? 0).toBeGreaterThanOrEqual(4);
      expect(runA.blitzParityDiff?.diffPercent, `${benchCase.id} self-parity`).toBe(0);
      expect(runA.blitzParityDiff?.psnrDb).toBe(99.99);
    }

    const c1 = CATALOG_CASES[0];
    if (c1 === undefined) throw new Error('Missing C1 case');
    const dark = await runBlitzCase(c1, {
      wasm,
      font,
      fontFamily: 'DejaVu Sans',
      pixelRatio: 1,
      runStress: false,
      includeGpu: false,
    });
    const light = await runBlitzCase(c1, {
      wasm,
      font,
      fontFamily: 'DejaVu Sans',
      pixelRatio: 1,
      activeToggles: new Set(['c1-light-theme']),
      runStress: false,
      includeGpu: false,
    });
    expect(dark.blitzPixels).not.toBeNull();
    expect(light.blitzPixels).not.toBeNull();
    if (dark.blitzPixels !== null && light.blitzPixels !== null) {
      const delta = compareRgba(dark.blitzPixels, light.blitzPixels, c1.width, c1.height, 4, true);
      expect(delta.diffPercent).toBeGreaterThan(25);
      expect(delta.psnrDb).toBeLessThan(20);
      expect(delta.hotspots.length).toBeGreaterThan(0);
      expect(delta.heatmapRgba?.byteLength).toBe(c1.width * c1.height * 4);
    }
  }, 60_000);
});

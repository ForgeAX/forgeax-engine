import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { UiWasmHost } from '@forgeax/engine-ui-blitz';
import { describe, expect, it } from 'vitest';
import { auditProfileCoverage, CATALOG_CASES } from '../src/catalog/index.ts';
import { createWasmHostFromBytes } from '../src/harness/assets.ts';
import { runBlitzCase } from '../src/harness/runner.ts';
import type { ExtraFontAsset } from '../src/harness/types.ts';
import { analyzeReportsToRadar } from '../src/radar/analyzer.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WASM_PATH = resolve(REPO_ROOT, 'packages/ui-blitz/pkg/ui_blitz_bg.wasm');
const FONT_PATH = resolve(
  REPO_ROOT,
  'third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf',
);

const EXTRA_FONT_PATHS = [
  {
    family: 'DejaVu Sans Mono',
    weight: 400,
    path: resolve(REPO_ROOT, 'forgeax-engine-assets/dejavu-fonts/DejaVuSansMono.ttf'),
  },
  {
    family: 'Antonio',
    weight: 300,
    path: resolve(REPO_ROOT, 'forgeax-engine-assets/learn-opengl/fonts/Antonio-Light.ttf'),
  },
  {
    family: 'Antonio',
    weight: 400,
    path: resolve(REPO_ROOT, 'forgeax-engine-assets/learn-opengl/fonts/Antonio-Regular.ttf'),
  },
  {
    family: 'Antonio',
    weight: 700,
    path: resolve(REPO_ROOT, 'forgeax-engine-assets/learn-opengl/fonts/Antonio-Bold.ttf'),
  },
  {
    family: 'OCR A Extended',
    weight: 400,
    path: resolve(REPO_ROOT, 'forgeax-engine-assets/learn-opengl/fonts/OCRAEXT.TTF'),
  },
] as const;

let cachedNodeAssets: Promise<{
  wasm: UiWasmHost;
  font: Uint8Array;
  extraFonts: readonly ExtraFontAsset[];
}> | null = null;

function loadNodeBlitzAssets(): Promise<{
  wasm: UiWasmHost;
  font: Uint8Array;
  extraFonts: readonly ExtraFontAsset[];
}> {
  if (cachedNodeAssets !== null) return cachedNodeAssets;
  cachedNodeAssets = (async () => {
    const [wasmBytes, fontBytes, ...extraBytes] = await Promise.all([
      readFile(WASM_PATH),
      readFile(FONT_PATH),
      ...EXTRA_FONT_PATHS.map((f) => readFile(f.path)),
    ]);
    const extraFonts: ExtraFontAsset[] = EXTRA_FONT_PATHS.map((entry, idx) => ({
      family: entry.family,
      weight: entry.weight,
      bytes: new Uint8Array(extraBytes[idx] ?? new Uint8Array()),
    }));
    return {
      wasm: createWasmHostFromBytes(new Uint8Array(wasmBytes)),
      font: new Uint8Array(fontBytes),
      extraFonts,
    };
  })();
  return cachedNodeAssets;
}

describe('Blitz Bench Catalog (83 Single-Tag Pages, 14 Input Types, CSS/Drag & Multi-Font WASM)', () => {
  it('covers 100% of UI_AUTHORING_PROFILE elements, input types, and 5 non-portable probes', () => {
    const audit = auditProfileCoverage(CATALOG_CASES);
    expect(audit.missingNative).toEqual([]);
    expect(audit.missingDocument).toEqual([]);
    expect(audit.missingInputTypes).toEqual([]);
    expect(audit.coveredNative.length).toBe(69);
    expect(audit.coveredDocument.length).toBe(9);
    expect(audit.coveredInputTypes.length).toBe(14);
    expect(audit.probeElements.length).toBe(5);
    expect(audit.totalCoveredElements).toBe(83);
    expect(audit.anomalies.map((a) => a.id)).toContain('profile-missing-legend');
    expect(audit.anomalies.map((a) => a.id)).toContain('profile-inert-misplaced');
  });

  it('executes all C1-C8 clusters in real Blitz WASM (CPU + GPU + attribute toggles)', async () => {
    const { wasm, font, extraFonts } = await loadNodeBlitzAssets();
    const audit = auditProfileCoverage(CATALOG_CASES);
    const reports = [];

    for (const benchCase of CATALOG_CASES) {
      const baseReport = await runBlitzCase(benchCase, {
        wasm,
        font,
        fontFamily: 'DejaVu Sans',
        extraFonts,
        pixelRatio: 1,
        runStress: false,
        includeGpu: true,
      });
      expect(baseReport.runtimeErrors, `${benchCase.id} runtime errors`).toEqual([]);
      expect(baseReport.blitzPixels, `${benchCase.id} pixel buffer`).not.toBeNull();
      expect(baseReport.blitzPixels?.byteLength).toBe(benchCase.width * benchCase.height * 4);
      expect(baseReport.gpu.succeeded, `${benchCase.id} paintGpu`).toBe(true);
      reports.push(baseReport);

      if (benchCase.toggles !== undefined && benchCase.toggles.length > 0) {
        const allToggleIds = new Set(benchCase.toggles.map((t) => t.id));
        const toggledReport = await runBlitzCase(benchCase, {
          wasm,
          font,
          fontFamily: 'DejaVu Sans',
          extraFonts,
          pixelRatio: 1,
          activeToggles: allToggleIds,
          runStress: false,
          includeGpu: false,
        });
        expect(toggledReport.runtimeErrors, `${benchCase.id} toggled runtime errors`).toEqual([]);
        expect(toggledReport.blitzPixels).not.toBeNull();
      }
    }

    const defects = analyzeReportsToRadar(reports, audit);
    expect(defects.length).toBeGreaterThan(0);
  }, 60_000);

  it('dedicates 113 zero-merged standalone pages (97 HTML tag/input pages + 16 CSS/Drag suites) and renders every specimen non-blank in WASM', async () => {
    const { ATLAS_PAGES, toSpecimenBenchCase } = await import('../src/catalog/index.ts');
    const htmlPages = ATLAS_PAGES.filter((p) => p.dimension === 'html');
    const cssPages = ATLAS_PAGES.filter((p) => p.dimension === 'css');

    expect(htmlPages.length).toBe(97);
    expect(cssPages.length).toBe(16);
    expect(ATLAS_PAGES.length).toBe(113);

    // Strictly zero merged HTML tag badges (e.g. never "<select> <option>" or "<figure> <figcaption>").
    for (const page of htmlPages) {
      expect(page.badge.includes('> <'), `Merged badge forbidden: ${page.badge}`).toBe(false);
      expect(page.titleZh.length, `${page.id} titleZh`).toBeGreaterThan(2);
      expect(page.specimens.length, `${page.id} specimen depth`).toBeGreaterThanOrEqual(4);
    }

    // Verify dedicated Drag suite exists with live dual-engine drag arena.
    const dragPage = ATLAS_PAGES.find((p) => p.id === 'css-html-drag-drop');
    expect(dragPage).toBeDefined();
    expect(dragPage?.specimens.some((s) => s.id === 'live-dual-engine-pointer-drag-arena')).toBe(
      true,
    );

    const pseudoCases = ATLAS_PAGES.map((p) => {
      const first = p.specimens[0];
      if (!first) throw new Error(`Empty page ${p.id}`);
      const base = toSpecimenBenchCase(p, first);
      return p.inputTypes !== undefined ? { ...base, inputTypes: p.inputTypes } : base;
    });
    const atlasAudit = auditProfileCoverage(pseudoCases);
    expect(atlasAudit.missingNative).toEqual([]);
    expect(atlasAudit.missingDocument).toEqual([]);
    expect(atlasAudit.missingInputTypes).toEqual([]);
    expect(atlasAudit.totalCoveredElements).toBe(83);

    const { wasm, font, extraFonts } = await loadNodeBlitzAssets();
    let specimenCount = 0;
    for (const page of ATLAS_PAGES) {
      for (const sp of page.specimens) {
        specimenCount += 1;
        const report = await runBlitzCase(toSpecimenBenchCase(page, sp), {
          wasm,
          font,
          fontFamily: 'DejaVu Sans',
          extraFonts,
          pixelRatio: 1,
          runStress: false,
          includeGpu: false,
        });
        if (!sp.id.includes('broken-alt')) {
          expect(report.runtimeErrors, `${page.id}/${sp.id} runtimeErrors`).toEqual([]);
        }
        expect(report.pixelSanity?.isBlankOrSolid, `${page.id}/${sp.id} blank check`).toBe(false);
      }
    }
    expect(specimenCount).toBeGreaterThanOrEqual(550);
  }, 180_000);
});

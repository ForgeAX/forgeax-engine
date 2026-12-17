import { describe, expect, it } from 'vitest';
import { auditProfileCoverage, CATALOG_CASES } from '../src/catalog/index.ts';
import { loadBrowserBenchAssets } from '../src/harness/assets.ts';
import { mountBrowserMirror, runBlitzCase } from '../src/harness/runner.ts';
import type { CaseRunReport } from '../src/harness/types.ts';
import { analyzeReportsToRadar } from '../src/radar/analyzer.ts';
import { SCENARIO_CASES } from '../src/scenarios/index.ts';

const DIFFERENTIAL_SCENARIO_IDS = new Set([
  'S01-virtual-leaderboard',
  'S04-transformed-panel-hit',
  'S05-starmap-4500',
  'S10-canvas-z-sandwich',
  'S14-modal-stack-inert',
  'S19-moba-scoreboard',
  'S20-shadow-plugin-overlays',
  'S21-mecha-clip-mask',
]);

describe('Browser DOM vs Blitz WASM Differential Parity', () => {
  it('runs Same-HTML Browser DOM vs Blitz geometry & hit-test differential oracle', async () => {
    const assets = await loadBrowserBenchAssets();
    const audit = auditProfileCoverage(CATALOG_CASES);
    const host = document.createElement('div');
    document.body.appendChild(host);

    const targets = [
      ...CATALOG_CASES,
      ...SCENARIO_CASES.filter((s) => DIFFERENTIAL_SCENARIO_IDS.has(s.id)),
    ];
    const reports: CaseRunReport[] = [];

    try {
      for (const benchCase of targets) {
        const mirror = await mountBrowserMirror(host, benchCase);
        try {
          const report = await runBlitzCase(
            benchCase,
            {
              wasm: assets.wasm,
              font: assets.font,
              fontFamily: assets.fontFamily,
              pixelRatio: 1,
              runStress: false,
              includeGpu: true,
            },
            mirror.document,
          );
          expect(report.runtimeErrors, `${benchCase.id} runtimeErrors`).toEqual([]);
          expect(report.blitzPixels).not.toBeNull();
          expect(report.hitTotalProbes).toBeGreaterThan(0);
          reports.push(report);
        } finally {
          mirror.dispose();
        }
      }
    } finally {
      host.remove();
    }

    const defects = analyzeReportsToRadar(reports, audit);
    console.warn(
      `[BROWSER DIFFERENTIAL ORACLE] cases=${reports.length}, defects=${defects.length}, summary=${JSON.stringify(
        reports.map((r) => ({
          id: r.caseId,
          geomDiffs: r.geometryDiffs.length,
          worstGeom: r.geometryDiffs[0]
            ? `${r.geometryDiffs[0].key} (${r.geometryDiffs[0].maxDelta}px)`
            : 'none',
          hitDiffs: `${r.hitDiffs.length}/${r.hitTotalProbes}`,
          failedAsserts: r.assertions.filter((a) => !a.passed).map((a) => a.id),
        })),
      )}`,
    );
  }, 120_000);
});

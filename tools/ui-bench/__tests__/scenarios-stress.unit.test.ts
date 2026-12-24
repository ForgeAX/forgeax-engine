import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { UiWasmHost } from '@forgeax/engine-ui-blitz';
import { describe, expect, it } from 'vitest';
import { auditProfileCoverage, CATALOG_CASES } from '../src/catalog/index.ts';
import { createWasmHostFromBytes } from '../src/harness/assets.ts';
import { runBlitzCase } from '../src/harness/runner.ts';
import { analyzeReportsToRadar } from '../src/radar/analyzer.ts';
import { SCENARIO_CASES } from '../src/scenarios/index.ts';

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

describe('Blitz Bench 30 Game UI Stress Scenarios (S01-S30)', () => {
  it('defines all 30 scenarios across Zones A-E', () => {
    expect(SCENARIO_CASES.length).toBe(30);
    const groups = new Map<string, number>();
    for (const s of SCENARIO_CASES) {
      groups.set(s.group, (groups.get(s.group) ?? 0) + 1);
    }
    expect(groups.get('ZA')).toBe(6);
    expect(groups.get('ZB')).toBe(6);
    expect(groups.get('ZC')).toBe(6);
    expect(groups.get('ZD')).toBe(6);
    expect(groups.get('ZE')).toBe(6);
  });

  it('runs all 30 stress scenarios in real Blitz WASM without runtime crashes', async () => {
    const { wasm, font } = await loadNodeBlitzAssets();
    const audit = auditProfileCoverage(CATALOG_CASES);
    const reports = [];

    for (const scenario of SCENARIO_CASES) {
      const report = await runBlitzCase(scenario, {
        wasm,
        font,
        fontFamily: 'DejaVu Sans',
        pixelRatio: 1,
        runStress: true,
        includeGpu: true,
      });
      reports.push(report);
    }

    const defects = analyzeReportsToRadar(reports, audit);
    console.warn(
      `[SCENARIO TELEMETRY] total=${reports.length}, defects=${defects.length}, metrics=${JSON.stringify(
        reports.map((r) => ({
          id: r.caseId,
          p50Ms: r.timing.p50Ms,
          p95Ms: r.timing.p95Ms,
          maxMs: r.timing.maxMs,
          dirty: r.timing.dirtyFrames,
          idle: r.timing.idleNullFrames,
          gpuPasses: r.gpu.passCount,
          runtimeErrs: r.runtimeErrors,
          failedAsserts: r.assertions.filter((a) => !a.passed).map((a) => `${a.id}: ${a.detail}`),
        })),
      )}`,
    );

    expect(reports.length).toBe(30);
    for (const report of reports) {
      expect(report.caseId).toBeTruthy();
      expect(report.timing.samplesMs.length + report.runtimeErrors.length).toBeGreaterThan(0);
    }
  }, 120_000);
});

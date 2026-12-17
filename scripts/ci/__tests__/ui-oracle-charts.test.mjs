import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDashboardSvg, generateUiOracleCharts } from '../render-ui-oracle-charts.mjs';

function makeFixture(scaleFactor = 1) {
  return {
    schemaVersion: 'forgeax-ui-oracle-bench/v1',
    generatedAtUnixSec: 1796722594,
    gitSha: '1234567890ab',
    gitBranch: 'feat/ui-arch-w8-golden-oracle',
    platform: 'macos',
    arch: 'aarch64',
    gpuAdapter: 'Apple M4 Pro',
    gpuBackend: 'Metal',
    workloads: [
      {
        id: 'idle_steady_state',
        title: 'Workload 1',
        viewport: [1280, 720],
        scale: 1,
        stagesUs: {
          resolve: { mean: 300 * scaleFactor, p50: 290, p95: 400, p99: 500, max: 600 },
          stylo: { mean: 280 * scaleFactor, p50: 270, p95: 380, p99: 480, max: 580 },
          layout: { mean: 0, p50: 0, p95: 0, p99: 0, max: 0 },
          paintScene: { mean: 0, p50: 0, p95: 0, p99: 0, max: 0 },
          velloReplay: { mean: 0, p50: 0, p95: 0, p99: 0, max: 0 },
          gpuPass: { mean: 1000 * scaleFactor, p50: 950, p95: 1400, p99: 1800, max: 2000 },
          totalFrame: {
            mean: 1800 * scaleFactor,
            p50: 1700 * scaleFactor,
            p95: 2500 * scaleFactor,
            p99: 3000 * scaleFactor,
            max: 3200 * scaleFactor,
          },
        },
        rasterMetrics: {
          framesMeasured: 64,
          dirtyDisplayListFrames: 0,
          fpSkippedFrames: 0,
          velloGpuRasterRuns: 0,
          viewportAreaPx: 921600,
          avgRasterAreaPx: 0,
          rasterAreaRatio: 0,
          avgBlurScissorAreaPx: 444624 * scaleFactor,
          fullHalfBlurAreaPx: 460800,
          blurScissorAreaRatio: 0.9649 * scaleFactor,
        },
        memoryWatermarksBytes: {
          rssStartBytes: 120 * 1024 * 1024,
          rssPeakBytes: 130 * 1024 * 1024,
          rssEndBytes: 125 * 1024 * 1024,
          rssAfterReclaimBytes: 124 * 1024 * 1024,
          gpuUiVramStartBytes: 7 * 1024 * 1024,
          gpuUiVramPeakBytes: 10 * 1024 * 1024,
          gpuUiVramEndBytes: 8 * 1024 * 1024,
          gpuUiVramAfterReclaimBytes: 7 * 1024 * 1024,
        },
        oracleVerification: {
          checkedFrames: 4,
          geometryZeroDeviation: true,
          maxInteriorChannelDiff: 0,
          maxBoundaryChannelDiff: 0,
          outOfBoundsPixels: 0,
          passed: true,
        },
      },
    ],
  };
}

test('generateUiOracleCharts emits dashboard SVG/PNG and A/B baseline delta labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-oracle-chart-test-'));
  try {
    const baseJson = join(dir, 'base.json');
    const candJson = join(dir, 'cand.json');
    writeFileSync(baseJson, JSON.stringify(makeFixture(1.0)));
    writeFileSync(candJson, JSON.stringify(makeFixture(0.5)));

    const svg = buildDashboardSvg(makeFixture(0.5), makeFixture(1.0));
    assert.match(svg, /GOLDEN ORACLE: 4\/4 PASS/);
    assert.match(svg, /-50\.0%/);

    const out = generateUiOracleCharts({
      inputPath: candJson,
      baselinePath: baseJson,
      outDir: dir,
    });
    assert.equal(existsSync(out.dashboardSvgPath), true);
    assert.equal(existsSync(out.stageSvgPath), true);
    assert.equal(existsSync(out.tailSvgPath), true);
    assert.equal(existsSync(out.memSvgPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildNativePerfettoTrace,
  buildNativeSummary,
  compareNativeCaptures,
  diagnoseNativeV8Capture,
  parseNativeV8Log,
} from '../native_v8_trace.mjs';

const execFileAsync = promisify(execFile);
const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sampleBreakdown(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'native-v8-frame-breakdown',
    zeroSleepAblation: false,
    frames: 360,
    totalWallMs: 2800,
    wallInterval: { meanMs: 7.85, p50Ms: 8.15, p95Ms: 9.12 },
    activeTick: { meanMs: 7.82, p50Ms: 8.14, p95Ms: 9.08 },
    sleepWait: { meanMs: 0.03, p50Ms: 0.01, p95Ms: 0.05 },
    layersMsPerFrame: {
      rafTotalMs: 7.8,
      gameJsExclRenderMs: 2.0,
      rendererRenderTotalMs: 5.8,
      threeDirectJsOnlyMs: 0.5,
      cabiInsideRenderMs: 5.3,
      cabiInsideRafMs: 5.9,
      cabiOutsideRafMs: 0,
      uiAndHostOverheadOutsideRafMs: 0.02,
      cabiKernelSubmitMs: 5.4,
      cabiKernelOtherMs: 0.02,
      cabiUiMs: 0.45,
    },
    rustThread: {
      completedFrames: 360,
      presents: 0,
      planMsPerFrame: 0.03,
      encodeSubmitMsPerFrame: 7.77,
      syncGpuMsPerFrame: 0.007,
      encodeOnlyMsPerFrame: 0.09,
      velloUiMsPerFrame: 0.68,
      submitMsPerFrame: 3.4,
      gpuWaitMsPerFrame: 3.58,
      velloUiRasters: 360,
      lastPassCount: 18,
      lastDrawCount: 277,
      dirtyRowsPerFrame: 51,
      inFlightEnd: 2,
    },
    rustStatsEndRaw: {
      adapterName: 'Test Metal GPU',
      backendName: 'Metal',
      surfaceFormat: null,
      surfacePresents: 0,
    },
    topSpikes: [{ f: 12, activeMs: 14.0, rafMs: 13.9, renderMs: 0, cabiMs: 11.8, cabiSubmitMs: 11.5, uiCabiMs: 0.2 }],
    topCabiFns: [
      { fn: 'kernelSubmitPipelinedFrameAsync', msPerFrame: 5.4, callsPerFrame: 1, totalMs: 1944 },
      { fn: 'uiQueryJson', msPerFrame: 0.3, callsPerFrame: 34, totalMs: 108 },
    ],
    timelineFrames: [
      { f: 0, startMs: 0, activeMs: 7.9, sleepMs: 0.01, rafMs: 7.8, renderMs: 5.8, cabiMs: 5.9, cabiSubmitMs: 5.4, uiCabiMs: 0.45 },
      { f: 1, startMs: 7.91, activeMs: 8.1, sleepMs: 0.01, rafMs: 8.0, renderMs: 5.9, cabiMs: 6.0, cabiSubmitMs: 5.5, uiCabiMs: 0.45 },
    ],
    ...overrides,
  };
}

test('native_v8_probe_entry.mjs passes node --check syntax gate', async () => {
  const probePath = join(SCRIPTS_DIR, 'native_v8_probe_entry.mjs');
  await execFileAsync(process.execPath, ['--check', probePath]);
});

test('diagnoseNativeV8Capture flags all 6 native V8 confounders & bottlenecks accurately', () => {
  const occludedCoalesced = {
    caseTag: 'occluded_s1',
    scene: 'lootybay',
    breakdown: sampleBreakdown({
      zeroSleepAblation: false,
      wallInterval: { meanMs: 8.7, p50Ms: 8.1, p95Ms: 14.4 },
      sleepWait: { meanMs: 4.95, p50Ms: 5.02, p95Ms: 5.11 },
      rustThread: {
        completedFrames: 360,
        presents: 0,
        encodeSubmitMsPerFrame: 0.16,
        velloUiMsPerFrame: 0.65,
        submitMsPerFrame: 3.0,
        velloUiRasters: 360,
      },
      rustStatsEndRaw: {
        adapterName: 'Test GPU',
        backendName: 'Metal',
        surfaceFormat: 'bgra8unorm',
        surfacePresents: 0,
      },
      topCabiFns: [
        { fn: 'kernelSubmitPipelinedFrameAsync', msPerFrame: 0.01, callsPerFrame: 1, totalMs: 3.6 },
        { fn: 'kernelCommitSceneDelta', msPerFrame: 4.19, callsPerFrame: 0.5, totalMs: 1508 },
        { fn: 'kernelSubmitFrameSyncJson', msPerFrame: 1.96, callsPerFrame: 0.5, totalMs: 705 },
        { fn: 'kernelFlush', msPerFrame: 1.45, callsPerFrame: 0.05, totalMs: 522 },
      ],
    }),
    footprints: [{ label: 'T=+8s', totalMb: 3931, ioAcceleratorMb: 1251, ioAcceleratorRegions: 12076 }],
  };

  const codes = new Set(diagnoseNativeV8Capture(occludedCoalesced).map((d) => d.code));
  assert.ok(codes.has('OCCLUDED_SWAPCHAIN_ZERO_PRESENTS'));
  assert.ok(codes.has('MACOS_TIMER_COALESCING_SLEEP'));
  assert.ok(codes.has('VELLO_100PCT_PER_FRAME_RASTER'));
  assert.ok(codes.has('SYNC_RT_PIPELINE_DRAIN'));
  assert.ok(codes.has('HIGH_KERNEL_FLUSH'));
  assert.ok(codes.has('HIGH_IOACCELERATOR_FOOTPRINT'));

  // Clean headless=1 ui=0 capture should emit zero warnings.
  const cleanRec = {
    caseTag: 'clean_h1_ui0',
    scene: 'prison',
    breakdown: sampleBreakdown({
      zeroSleepAblation: true,
      rustThread: {
        completedFrames: 360,
        presents: 0,
        encodeSubmitMsPerFrame: 3.5,
        velloUiMsPerFrame: 0,
        submitMsPerFrame: 0.64,
        gpuWaitMsPerFrame: 2.7,
        velloUiRasters: 0,
      },
      rustStatsEndRaw: { surfaceFormat: null, surfacePresents: 0 },
    }),
    footprints: [{ label: 'T=+8s', totalMb: 2597, ioAcceleratorMb: 117, ioAcceleratorRegions: 1102 }],
  };
  assert.deepEqual(diagnoseNativeV8Capture(cleanRec), []);
});

test('parseNativeV8Log parses multi-case logs with PASS and footprint --wide blocks', () => {
  const log = [
    '=== CASE prison_ui1 (scene=prison headless=1 ui=1) ===',
    '[v8-native] PASS scene=prison frames=360 meanMs=7.85 p50Ms=8.15 p95Ms=9.12',
    '--- FP prison_ui1 T=+8s ---',
    'forgeax-v8-host [1234]: 64-bit    Footprint: 3931 MB (16384 bytes per page)',
    '1251 MB        0 B        0 B        61 MB    1214 MB      12076    IOAccelerator (graphics)',
    ' 758 MB        0 B        0 B          0 B        0 B         81    Malloc Large',
    'FRAME_BREAKDOWN_JSON=' + JSON.stringify(sampleBreakdown()),
    '=== CASE prison_ui0 (scene=prison headless=1 ui=0) ===',
    '[v8-native] PASS scene=prison frames=360 meanMs=3.58 p50Ms=3.57 p95Ms=4.05',
    '--- FP prison_ui0 T=+8s ---',
    'forgeax-v8-host [1235]: 64-bit    Footprint: 2597 MB (16384 bytes per page)',
    ' 117 MB        0 B        0 B       160 KB     113 MB       1102    IOAccelerator (graphics)',
    'FRAME_BREAKDOWN_JSON=' +
      JSON.stringify(
        sampleBreakdown({
          wallInterval: { meanMs: 3.58, p50Ms: 3.57, p95Ms: 4.05 },
          rustThread: {
            completedFrames: 360,
            presents: 0,
            planMsPerFrame: 0.03,
            encodeSubmitMsPerFrame: 3.51,
            syncGpuMsPerFrame: 0.007,
            encodeOnlyMsPerFrame: 0.08,
            velloUiMsPerFrame: 0,
            submitMsPerFrame: 0.71,
            gpuWaitMsPerFrame: 2.7,
            velloUiRasters: 0,
          },
        }),
      ),
  ].join('\n');

  const parsed = parseNativeV8Log(log);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].caseTag, 'prison_ui1');
  assert.equal(parsed[0].footprints[0].totalMb, 3931);
  assert.equal(parsed[0].footprints[0].ioAcceleratorMb, 1251);
  assert.equal(parsed[0].footprints[0].ioAcceleratorRegions, 12076);
  assert.equal(parsed[1].caseTag, 'prison_ui0');

  const diff = compareNativeCaptures(parsed[0], parsed[1]);
  const submitRow = diff.rows.find((r) => r.metric === 'rust.submitMs');
  const ioAccRow = diff.rows.find((r) => r.metric === 'footprint.ioAcceleratorMb');
  assert.equal(submitRow.delta, -2.69);
  assert.equal(ioAccRow.delta, -1134);
});

test('CLI report and compare emit valid Perfetto trace, HTML, summary, and work with render_metric_report.mjs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-v8-trace-test-'));
  try {
    const inputLog = join(dir, 'sample.log');
    const outReport = join(dir, 'report');
    const outMetric = join(dir, 'metric');
    await writeFile(
      inputLog,
      '=== CASE lootybay_ui1 (scene=lootybay) ===\nFRAME_BREAKDOWN_JSON=' + JSON.stringify(sampleBreakdown()) + '\n',
    );

    const traceScript = join(SCRIPTS_DIR, 'native_v8_trace.mjs');
    const metricScript = join(SCRIPTS_DIR, 'render_metric_report.mjs');

    await execFileAsync(process.execPath, [traceScript, 'report', inputLog, '--out-dir', outReport, '--case', 'lootybay_ui1']);

    const traceJson = JSON.parse(await readFile(join(outReport, 'timeline.trace.json'), 'utf8'));
    const html = await readFile(join(outReport, 'timeline.html'), 'utf8');
    const summary = JSON.parse(await readFile(join(outReport, 'summary.json'), 'utf8'));

    assert.equal(traceJson.displayTimeUnit, 'ms');
    assert.ok(Array.isArray(traceJson.traceEvents) && traceJson.traceEvents.length > 10);
    assert.ok(traceJson.traceEvents.some((e) => e.name === 'velloUi'));
    assert.ok(traceJson.traceEvents.some((e) => e.name === 'queue.submit'));
    assert.ok(html.includes('Perfetto'));
    assert.equal(summary.kind, 'native-v8-timeline-summary');
    assert.ok(summary.rustStages.length === 6);

    // Verify summary.json feeds directly into render_metric_report.mjs
    await execFileAsync(process.execPath, [
      metricScript,
      join(outReport, 'summary.json'),
      '--rows-pointer',
      '/rustStages',
      '--label-pointer',
      '/stage',
      '--value-pointer',
      '/msPerFrame',
      '--unit',
      'ms',
      '--chart',
      'bar',
      '--out-dir',
      outMetric,
    ]);
    const svg = await readFile(join(outMetric, 'report.svg'), 'utf8');
    assert.ok(svg.includes('<svg'));
    assert.ok(svg.includes('queue.submit'));

    // Also test direct Perfetto trace builder on legacy log without timelineFrames
    const legacy = buildNativePerfettoTrace({
      caseTag: 'legacy',
      breakdown: sampleBreakdown({ timelineFrames: [] }),
    });
    assert.equal(legacy.hasExactTimeline, false);
    assert.ok(legacy.trace.traceEvents.some((e) => e.name.includes('SPIKE')));
    const legacySummary = buildNativeSummary({ caseTag: 'legacy', breakdown: sampleBreakdown({ timelineFrames: [] }) });
    assert.equal(legacySummary.framesCaptured, 360);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

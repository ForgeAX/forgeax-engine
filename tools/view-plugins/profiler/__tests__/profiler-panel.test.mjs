import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUDGET_60FPS_MICROS,
  computeProfileChartStats,
  DEFAULT_PROFILE_FRAME_LIMIT,
  normalizeLiveProfileError,
} from '../live-helpers.ts';

function sampleModel(durationsMicros) {
  const frames = durationsMicros.map((durationMicros, idx) => ({
    frameId: idx + 1,
    durationMicros,
    selfDurationMicros: durationMicros + 500,
    phaseCount: 2,
    skipCount: 0,
    records: [],
  }));
  const sorted = [...durationsMicros].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  return {
    schemaVersion: '1.0',
    captureId: 'test',
    timeUnit: 'microseconds',
    frames,
    invocations: [],
    phases: [],
    summary: {
      frameCount: frames.length,
      recordCount: frames.length * 2,
      p95DurationMicros: p95,
      frameRange: { first: 1, last: frames.length },
      frameDuration: {
        minDurationMicros: sorted[0] ?? 0,
        p50DurationMicros: p50,
        p95DurationMicros: p95,
        maxDurationMicros: max,
        meanDurationMicros: p50,
      },
      completeness: {
        status: 'complete',
        retainedEventCount: frames.length * 2,
        droppedEventCount: 0,
      },
    },
  };
}

test('defaults recording frame limit to 60 and computes the 16.6ms (60fps) reference line', () => {
  assert.equal(DEFAULT_PROFILE_FRAME_LIMIT, 60);
  assert.ok(Math.abs(BUDGET_60FPS_MICROS - 16_667) <= 10);

  const highStats = computeProfileChartStats(sampleModel([20_000, 35_000, 120_000]));
  assert.ok(highStats !== null);
  assert.ok(highStats.budget60FpsY >= 18 && highStats.budget60FpsY < 194);
  assert.ok(highStats.budget60FpsLabel.includes('16.6ms'));

  // Even when frames are faster than 16.6ms (ms-scale), the 60fps reference line remains on-scale.
  const fastStats = computeProfileChartStats(sampleModel([4_000, 6_000, 8_000]));
  assert.ok(fastStats !== null);
  assert.ok(fastStats.ceiling >= BUDGET_60FPS_MICROS);
  assert.ok(fastStats.budget60FpsY >= 18 && fastStats.budget60FpsY < 194);
});

test('strips dev-start command and distinguishes RHI busy conflict from live-not-running', () => {
  const busy = normalizeLiveProfileError({
    code: 'live-eval-running',
    hint: 'Profile capture is already running.',
    detail: {
      activeOperation: 'rhi-capture',
      startCommand: 'forgeax dev start --root "/tmp/game"',
    },
  });
  assert.equal(busy.busy, true);
  assert.equal(busy.startCommand, undefined);
  assert.match(busy.hint, /RHI/i);
  assert.ok(!busy.hint.includes('Profile capture is already running'));

  const stopped = normalizeLiveProfileError({
    code: 'live-not-running',
    hint: 'Start a live dev session first.',
    detail: {
      startCommand: 'forgeax dev start --root "/tmp/game"',
    },
  });
  assert.equal(stopped.busy, false);
  assert.equal(stopped.startCommand, 'pnpm exec forgeax dev start --root "/tmp/game"');
});

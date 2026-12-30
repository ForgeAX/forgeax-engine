import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ensureViewPlayReady, withDiagnosticsCaptureLock } from '../../live-play-helper.ts';
import {
  BUDGET_60FPS_MICROS,
  CHART_WIDTH,
  computeProfileChartStats,
  computeRightGutterLabelY,
  DEFAULT_PROFILE_FRAME_LIMIT,
  hasMultipleProfileSources,
  normalizeLiveProfileError,
  PAD_LEFT,
  PAD_RIGHT,
  PLOT_WIDTH,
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

test('extracts canStartPlay and ensures View Play starts or restarts cleanly', async () => {
  const stopped = normalizeLiveProfileError({
    code: 'live-not-running',
    hint: 'Start dev or View Play.',
    detail: {
      canStartPlay: true,
      startCommand: 'forgeax dev start --root "/tmp/game"',
    },
  });
  assert.equal(stopped.canStartPlay, true);
  assert.equal(stopped.busy, false);

  const calls = [];
  const stages = [];
  const stoppedClient = {
    transport: {
      async request(_service, payload) {
        calls.push(payload);
        if (payload.operation === 'engine.workspace.get') {
          return { ok: true, value: { project: { id: 'proj-1' }, play: null } };
        }
        if (payload.operation === 'engine.play.start') {
          return {
            ok: true,
            value: {
              project: { id: 'proj-1' },
              play: { phase: 'starting', target: { targetId: 'play-1', generation: 1 } },
            },
          };
        }
        return { ok: true, value: {} };
      },
    },
  };
  const startOutcome = await ensureViewPlayReady(stoppedClient, {
    onStage: (stage) => stages.push(stage),
  });
  assert.deepEqual(startOutcome, { ok: true });
  assert.deepEqual(stages, ['starting-play']);
  assert.deepEqual(
    calls.map((c) => c.operation),
    ['engine.workspace.get', 'engine.play.start', 'engine.play.ready'],
  );

  const restartCalls = [];
  const restartStages = [];
  const unarmedClient = {
    transport: {
      async request(_service, payload) {
        restartCalls.push(payload);
        if (payload.operation === 'engine.workspace.get') {
          return {
            ok: true,
            value: {
              project: { id: 'proj-1' },
              play: {
                phase: 'running',
                rhiCapture: false,
                target: { targetId: 'play-1', generation: 1 },
              },
            },
          };
        }
        if (payload.operation === 'engine.play.start') {
          return {
            ok: true,
            value: {
              project: { id: 'proj-1' },
              play: {
                phase: 'starting',
                rhiCapture: true,
                target: { targetId: 'play-2', generation: 1 },
              },
            },
          };
        }
        return { ok: true, value: {} };
      },
    },
  };
  const restartOutcome = await ensureViewPlayReady(unarmedClient, {
    rhiCapture: true,
    onStage: (stage) => restartStages.push(stage),
  });
  assert.deepEqual(restartOutcome, { ok: true });
  assert.deepEqual(restartStages, ['restarting-play']);
  assert.deepEqual(
    restartCalls.map((c) => c.operation),
    ['engine.workspace.get', 'engine.play.stop', 'engine.play.start', 'engine.play.ready'],
  );
  assert.equal(restartCalls[2].args.rhiCapture, true);
});

test('places 16.6ms and P95 labels in non-overlapping right gutter outside bars', () => {
  assert.ok(PAD_RIGHT >= 100);
  assert.equal(PAD_LEFT + PLOT_WIDTH + PAD_RIGHT, CHART_WIDTH);

  const colliding = computeRightGutterLabelY(100, 100);
  assert.ok(colliding.p95LabelY !== null);
  assert.ok(Math.abs(colliding.p95LabelY - colliding.budgetLabelY) >= 14);

  const separated = computeRightGutterLabelY(160, 40);
  assert.ok(separated.p95LabelY !== null);
  assert.ok(Math.abs(separated.p95LabelY - separated.budgetLabelY) >= 14);
});

test('gates cross-thread self note to multi-source frames and keeps EN/ZH locale keys aligned', () => {
  assert.equal(hasMultipleProfileSources([{ source: 'app' }, { source: 'app' }]), false);
  assert.equal(hasMultipleProfileSources([{ source: 'app' }, { source: 'render' }]), true);

  const locales = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../locales.json'), 'utf8'),
  );
  assert.deepEqual(Object.keys(locales.zh).sort(), Object.keys(locales.en).sort());
});

test('holds capture lock across task and releases even on thrown error', async () => {
  const ops = [];
  const client = {
    transport: {
      async request(_service, payload) {
        ops.push(payload.operation);
        if (payload.operation === 'engine.diagnostics.capture.acquire') {
          return { ok: true, value: { token: 'tok-1' } };
        }
        return { ok: true, value: { released: true } };
      },
    },
  };
  await assert.rejects(
    withDiagnosticsCaptureLock(
      client,
      'rhi-capture',
      async (token) => {
        assert.equal(token, 'tok-1');
        throw new Error('boom');
      },
      () => 'busy',
    ),
    /boom/,
  );
  assert.deepEqual(ops, [
    'engine.diagnostics.capture.acquire',
    'engine.diagnostics.capture.release',
  ]);
});

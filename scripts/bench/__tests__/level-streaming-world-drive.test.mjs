import { describe, expect, it } from 'vitest';

import {
  attributeLongFrames,
  driveFailures,
  laterReturns,
  nearestRank,
  summarizeIntervals,
  summarizeRenderFrames,
} from '../level-streaming-world-drive.mjs';

const budgets = {
  presentationIntervalP95Ms: 20,
  presentationIntervalP99Ms: 33.34,
  maximumLifecycleAttributedPauseMs: 50,
  maximumWarmOwnedMemoryGrowthPercent: 5,
  ownedMemoryAllowanceBytes: 1_048_576,
};
const MIB = 1_048_576;
const leg = (number, gated) => ({ leg: number, memory: { gated } });
const steady = { assetBytes: 12 * MIB, deviceKernelBytes: 80 * MIB, agentMemoryBytes: 400 * MIB };
const report = (overrides = {}) => ({
  frames: summarizeIntervals(Array.from({ length: 200 }, () => 16.7)),
  streaming: { pausedReports: 0, released: 14 },
  legs: [leg(1, steady), leg(2, steady), leg(3, steady), leg(4, steady)],
  ...overrides,
});

describe('summarizeIntervals', () => {
  it('reports nearest-rank percentiles and the frames above each pause bound', () => {
    const intervals = [...Array.from({ length: 97 }, () => 16), 34, 51, 120];
    expect(summarizeIntervals(intervals)).toEqual({
      frames: 100,
      p50Ms: 16,
      p95Ms: 16,
      p99Ms: 51,
      maxMs: 120,
      above33Ms: 3,
      above50Ms: 2,
    });
    expect(nearestRank([], 0.5)).toBeUndefined();
    expect(summarizeIntervals([]).frames).toBe(0);
  });
});

describe('driveFailures', () => {
  it('qualifies a drive inside every budget', () => {
    expect(driveFailures(report(), budgets)).toEqual([]);
  });

  it('names each frame bound that was missed', () => {
    const frames = summarizeIntervals([
      ...Array.from({ length: 90 }, () => 16),
      ...Array(10).fill(60),
    ]);
    expect(driveFailures(report({ frames }), budgets)).toEqual([
      'frame interval p95',
      'frame interval p99',
      'longest frame',
    ]);
  });

  it('fails when the vehicle waited for streaming or nothing was retired', () => {
    const streaming = { pausedReports: 3, released: 0 };
    expect(driveFailures(report({ streaming }), budgets)).toEqual([
      'vehicle waited for streaming',
      'no cell was retired',
    ]);
  });

  it('compares each later return to the first return, per population', () => {
    expect(
      laterReturns([leg(1), leg(2), leg(3), leg(4), leg(5), leg(6)]).map((l) => l.leg),
    ).toEqual([4, 6]);
    // 5% of 12 MiB plus the 1 MiB allowance is 1.6 MiB: 1.5 passes, 1.7 fails.
    const within = { ...steady, assetBytes: 13.5 * MIB };
    const beyond = { ...steady, assetBytes: 13.7 * MIB };
    const legs = (fourth) => [leg(1, steady), leg(2, steady), leg(3, beyond), leg(4, fourth)];
    expect(driveFailures(report({ legs: legs(within) }), budgets)).toEqual([]);
    expect(driveFailures(report({ legs: legs(beyond) }), budgets)).toEqual(['leg 4 assetBytes']);
  });

  it('keeps an unread population unverified instead of passing it', () => {
    const unread = { ...steady, agentMemoryBytes: undefined };
    const legs = [leg(1, steady), leg(2, steady), leg(3, steady), leg(4, unread)];
    expect(driveFailures(report({ legs }), budgets)).toEqual(['leg 4 agentMemoryBytes unverified']);
  });

  it('needs a second return to the start', () => {
    expect(driveFailures(report({ legs: [leg(1, steady), leg(2, steady)] }), budgets)).toEqual([
      'no second return to the start',
    ]);
  });
});

describe('attributeLongFrames', () => {
  it('names what overlapped each pause above 50 ms and counts unexplained ones', () => {
    const render = { stallReason: 'publication', publicationBytes: { assets: 20_000 } };
    const { pauses, counts, stallReasons } = attributeLongFrames({
      frames: [
        { endAt: 1_000, ms: 40 },
        { endAt: 2_000, ms: 60, render },
        { endAt: 3_000, ms: 55, render: { stallReason: 'render-cpu' } },
        { endAt: 4_000, ms: 70 },
        { endAt: 5_000, ms: 52 },
      ],
      // Reported after the frame but inside one report period: still that frame's.
      lifecycle: [{ at: 2_200, started: 0, released: 0, exchanged: 1 }],
      tasks: [{ at: 2_950, ms: 80 }],
      workerGaps: [{ at: 4_100, ms: 90 }],
    });
    expect(pauses.map(({ ms }) => ms)).toEqual([60, 55, 70, 52]);
    expect(pauses[0]).toMatchObject({
      lifecycle: [{ started: 0, released: 0, exchanged: 1 }],
      mainThreadTaskMs: 0,
      render,
    });
    expect(pauses[1].mainThreadTaskMs).toBe(80);
    expect(pauses[2].engineWorkerGapMs).toBe(90);
    expect(counts).toEqual({
      lifecycle: 1,
      mainThreadTask: 1,
      engineWorkerGap: 1,
      unattributed: 1,
    });
    expect(stallReasons).toEqual({ publication: 1, 'render-cpu': 1, unreported: 2 });
  });

  it('does not attribute a change reported after the report window', () => {
    const { counts } = attributeLongFrames({
      frames: [{ endAt: 1_000, ms: 60 }],
      lifecycle: [{ at: 1_300, started: 1, released: 0, exchanged: 0 }],
      tasks: [{ at: 1_000, ms: 30 }],
      workerGaps: [{ at: 900, ms: 40 }],
    });
    expect(counts).toEqual({
      lifecycle: 0,
      mainThreadTask: 0,
      engineWorkerGap: 0,
      unattributed: 1,
    });
  });
});

describe('summarizeRenderFrames', () => {
  it('splits Render Worker costs by whether the publication carried asset bytes', () => {
    const summary = summarizeRenderFrames(
      [16, 17, 60, 18],
      [5, 6, 30, Number.NaN],
      [5, 5, 20, 6],
      [0, 0, 20_000, Number.NaN],
    );
    expect(summary.withAssets).toMatchObject({
      frames: 1,
      above50Ms: 1,
      submitToCompleteMs: { maxMs: 30 },
      drawCpuMs: { maxMs: 20 },
    });
    expect(summary.withoutAssets).toMatchObject({
      frames: 2,
      above50Ms: 0,
      submitToCompleteMs: { frames: 2, maxMs: 6 },
    });
  });
});

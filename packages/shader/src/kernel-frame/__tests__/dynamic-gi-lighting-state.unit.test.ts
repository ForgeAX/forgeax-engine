import { expect, it } from 'vitest';
import { DynamicGiGlobalLightingTracker } from '../features/dynamic-gi-lighting-state.js';
import type { KernelStandardLightInput, KernelStandardPipelineFrame } from '../types.js';

function frame(lights: readonly KernelStandardLightInput[]): KernelStandardPipelineFrame {
  const input: Pick<KernelStandardPipelineFrame, 'lights' | 'fallbackAmbient'> = {
    lights,
    fallbackAmbient: [0, 0, 0, 0],
  };
  return input as KernelStandardPipelineFrame;
}

const lamp: KernelStandardLightInput = {
  id: 1,
  kind: 'spot',
  position: [0, 0, 0],
  direction: [0, 0, -1],
  color: [1, 1, 1],
  intensity: 20,
  range: 6,
};

it('ignores moving unlit local lights until they contribute to GI', () => {
  const tracker = new DynamicGiGlobalLightingTracker();
  const off = (x: number) =>
    frame([
      { ...lamp, position: [x, 0, 0], intensity: 0 },
      { ...lamp, id: 2, kind: 'point', position: [x, 0, 0], indirectLightingIntensity: 0 },
    ]);
  tracker.prepareFrame(off(-80), undefined, undefined);
  tracker.commitSubmitted();
  const moved = tracker.prepareFrame(off(-40), undefined, undefined, 1, 2);
  expect(moved.localLightJustChanged).toBe(false);
  expect(moved.localChangeScFrame).toBe(0);
  expect(moved.localChangeRcFrame).toBe(0);
  expect(moved.localRadSweepScFrame).toBe(0);
  expect(moved.localFastUpdateAmount).toBe(0);
  expect(moved.localDirtySphere[3]).toBe(0);
  tracker.commitSubmitted();

  const on = tracker.prepareFrame(frame([lamp]), undefined, undefined, 2, 3);
  expect(on.localChangeScFrame).toBe(3);
  expect(on.localRadSweepScFrame).toBe(3);
  expect(on.localDirtySphere.slice(0, 3)).toEqual(lamp.position);
  expect(on.localDirtySphere[3]).toBeCloseTo(8.7);
});

it('invalidates the last lit position once on shutdown and preserves it across a retry', () => {
  const tracker = new DynamicGiGlobalLightingTracker();
  tracker.prepareFrame(frame([lamp]), undefined, undefined);
  tracker.commitSubmitted();
  const off = frame([{ ...lamp, position: [80, 0, 0], indirectLightingIntensity: 0 }]);
  const pending = tracker.prepareFrame(off, undefined, undefined, 1, 2);
  expect(pending.localDirtySphere.slice(0, 3)).toEqual(lamp.position);
  expect(pending.localDirtySphere[3]).toBeCloseTo(8.7);
  expect(pending.localChangeScFrame).toBe(2);
  expect(pending.localChangeRcFrame).toBe(2);
  expect(pending.localRadSweepScFrame).toBe(2);
  tracker.discardPrepared();
  expect(tracker.prepareFrame(off, undefined, undefined, 1, 2)).toEqual(pending);
  tracker.commitSubmitted();
  const dark = frame([{ ...lamp, position: [100, 0, 0], intensity: 0 }]);
  const next = tracker.prepareFrame(dark, undefined, undefined, 2, 3);
  expect(next.localLightJustChanged).toBe(false);
  expect(next.localDirtySphere).toEqual(pending.localDirtySphere);
  tracker.commitSubmitted();
  const relit = tracker.prepareFrame(frame([lamp]), undefined, undefined, 3, 4);
  expect(relit.localLightJustChanged).toBe(true);
  expect(relit.localChangeScFrame).toBe(4);
  expect(relit.localDirtySphere).toEqual(pending.localDirtySphere);
});

it('keeps a dim Surface Cache light eligible when it crosses zero below the motion tolerance', () => {
  const tracker = new DynamicGiGlobalLightingTracker();
  const dim = frame([{ ...lamp, intensity: 5e-6 }]);
  const dark = frame([{ ...lamp, intensity: 0 }]);
  tracker.prepareFrame(dim, undefined, undefined);
  tracker.commitSubmitted();
  expect(tracker.prepareFrame(dark, undefined, undefined, 1, 2).localChangeScFrame).toBe(2);
  tracker.commitSubmitted();
  expect(tracker.prepareFrame(dim, undefined, undefined, 2, 3).localChangeScFrame).toBe(3);
});

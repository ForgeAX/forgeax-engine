import type { TemporalUpscalerTrajectoryFrameInput } from '@forgeax/engine-rhi-debug';
import { expect, it } from 'vitest';
import {
  evaluateExtendedRecoveryWindow,
  evaluateVisibleRoiSensitivityGate,
} from './temporal-upscaler-quality-stage236.fixture';

function sequence(): TemporalUpscalerTrajectoryFrameInput[] {
  return Array.from({ length: 26 }, (_, i) => ({
    submittedFrame: 10 + i,
    deltaSeconds: 1 / 60,
    phase: 'camera-cut',
    antialiasMode: 'temporal-upscaler',
    renderScale: 1,
    inputWidth: 1,
    inputHeight: 1,
    outputWidth: 1,
    outputHeight: 1,
    jitterPixels: [0, 0],
    seed: 1,
    outputLinear: [0, 0, 0, 1],
    referenceLinear: [0, 0, 0, 1],
    channels: 4,
  }));
}

function recover(frames: TemporalUpscalerTrajectoryFrameInput[]) {
  return evaluateExtendedRecoveryWindow('camera-cut', frames, [10, 35], 6, 0.065);
}

it('requires a contiguous recovery window starting at the actual event', () => {
  const frames = sequence();
  expect(recover(frames).extendedWindowPassed).toBe(true);
  expect(() => recover(frames.slice(1))).toThrow(/frame-count-mismatch/);
  expect(() => recover(frames.slice(0, -1))).toThrow(/frame-count-mismatch/);
  expect(() => recover(frames.filter((s) => s.submittedFrame !== 31))).toThrow(/non-contiguous/);
  expect(() =>
    recover(frames.map((s) => (s.submittedFrame === 34 ? { ...s, submittedFrame: 33 } : s))),
  ).toThrow(/non-contiguous/);
  expect(() => evaluateVisibleRoiSensitivityGate([])).toThrow(/empty-trajectory/);
  expect(() => evaluateVisibleRoiSensitivityGate(frames.slice(0, 11))).toThrow(
    /frame-count-mismatch/,
  );
});

it('cannot report recovery from invalid readbacks, missing references or an AA fallback', () => {
  const frames = sequence();
  const withBadFrame = (patch: Partial<TemporalUpscalerTrajectoryFrameInput>) =>
    frames.map((s) => (s.submittedFrame === 35 ? { ...s, ...patch } : s));
  expect(() => recover(withBadFrame({ outputLinear: [] }))).toThrow(/buffer-length/);
  expect(() => recover(withBadFrame({ referenceLinear: [0] }))).toThrow(/buffer-length/);
  expect(() => recover(withBadFrame({ outputLinear: [0, Number.NaN, 0, 1] }))).toThrow(
    /non-finite/,
  );
  expect(() => recover(withBadFrame({ referenceLinear: [0, 0, Infinity, 1] }))).toThrow(
    /non-finite/,
  );
  expect(() => recover(withBadFrame({ antialiasMode: 'taa' }))).toThrow(/antialias-mode/);
});

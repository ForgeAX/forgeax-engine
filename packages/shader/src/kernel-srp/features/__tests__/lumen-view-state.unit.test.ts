import { describe, expect, it } from 'vitest';
import {
  checkLumenViewTemporalContinuity,
  commitLumenViewStateSubmitted,
  DEFAULT_LUMEN_VIEW_KEY,
  LumenViewStateRegistry,
  lumenViewHistoryKey,
  resolveLumenViewKey,
  shouldSkipLumenForView,
} from '../lumen-view-state.js';

describe('P0-01: Multi-View viewHistoryKey resolution & capture-view filtering', () => {
  it('resolves camera.viewHistoryKey and isolates split-screen FLumenViewState slots', () => {
    expect(resolveLumenViewKey(undefined)).toBe(DEFAULT_LUMEN_VIEW_KEY);
    expect(resolveLumenViewKey({})).toBe(DEFAULT_LUMEN_VIEW_KEY);
    expect(resolveLumenViewKey({ camera: { viewHistoryKey: '   ' } })).toBe(DEFAULT_LUMEN_VIEW_KEY);

    // Matches KernelStandardCameraInput.viewHistoryKey directly.
    expect(resolveLumenViewKey({ camera: { viewHistoryKey: 'split-left' } })).toBe('split-left');
    expect(resolveLumenViewKey({ camera: { viewHistoryKey: 'split-right' } })).toBe('split-right');

    // Precedence: frame.viewKey > camera.viewHistoryKey > camera.viewKey.
    expect(
      resolveLumenViewKey({
        viewKey: 'frame-override',
        camera: { viewHistoryKey: 'cam-history', viewKey: 'cam-legacy' },
      }),
    ).toBe('frame-override');
    expect(
      resolveLumenViewKey({
        camera: { viewHistoryKey: 'cam-history', viewKey: 'cam-legacy' },
      }),
    ).toBe('cam-history');
    expect(resolveLumenViewKey({ camera: { viewKey: 'cam-legacy' } })).toBe('cam-legacy');

    // Split-screen views with distinct camera.viewHistoryKey get isolated FLumenViewState slots.
    const registry = new LumenViewStateRegistry();
    const leftKey = resolveLumenViewKey({ camera: { viewHistoryKey: 'player-1' } });
    const rightKey = resolveLumenViewKey({ camera: { viewHistoryKey: 'player-2' } });
    const left = registry.acquire(leftKey, 1);
    const right = registry.acquire(rightKey, 1);

    expect(left).not.toBe(right);
    expect(registry.size).toBe(2);
    expect(lumenViewHistoryKey('lumen-hwrt', left.viewKey, 'gi-history')).toBe(
      'lumen-hwrt.view.player-1.gi-history',
    );
    expect(lumenViewHistoryKey('lumen-hwrt', right.viewKey, 'gi-history')).toBe(
      'lumen-hwrt.view.player-2.gi-history',
    );

    left.pendingPrevCamPos[0] = -4;
    left.hasPendingFrame = true;
    commitLumenViewStateSubmitted(left);
    expect(left.frameIndex).toBe(1);
    expect(right.frameIndex).toBe(0);
    expect(right.prevCamPos).toEqual([0, 0, 0]);
    registry.disposeAll();
  });

  it('skips reflection, probe, planar-reflection, reflection-capture, and skipTemporal views', () => {
    expect(shouldSkipLumenForView(undefined)).toBe(false);
    expect(shouldSkipLumenForView({ camera: { viewHistoryKey: 'player-1' } })).toBe(false);
    expect(
      shouldSkipLumenForView({
        viewRole: 'main',
        camera: { viewRole: 'split-screen', skipTemporal: false },
      }),
    ).toBe(false);

    // UE 5.9.0 Lumen.cpp:231-250 capture/probe/skipTemporal filtering.
    expect(shouldSkipLumenForView({ camera: { skipTemporal: true } })).toBe(true);
    expect(shouldSkipLumenForView({ viewRole: 'reflection' })).toBe(true);
    expect(shouldSkipLumenForView({ viewRole: 'probe' })).toBe(true);
    expect(shouldSkipLumenForView({ camera: { viewRole: 'reflection' } })).toBe(true);
    expect(shouldSkipLumenForView({ camera: { viewRole: 'probe' } })).toBe(true);
    expect(shouldSkipLumenForView({ viewRole: 'planar-reflection' })).toBe(true);
    expect(shouldSkipLumenForView({ viewRole: 'reflection-capture' })).toBe(true);
    expect(shouldSkipLumenForView({ isPlanarReflection: true })).toBe(true);
    expect(shouldSkipLumenForView({ isReflectionCapture: true })).toBe(true);
    expect(shouldSkipLumenForView({ camera: { planarPrefilter: {} } })).toBe(true);
  });

  it('invalidates per-view temporal history on camera cuts (historyVersion) and LWC anchor shifts (preViewTranslation)', () => {
    const registry = new LumenViewStateRegistry();
    const view = registry.acquire('camera:7', 1);

    // Frame 1: initialize baseline markers without spurious reset.
    expect(
      checkLumenViewTemporalContinuity(view, {
        camera: { historyVersion: 1, preViewTranslation: [100, 0, -50] },
      }),
    ).toBeUndefined();
    view.hasPendingFrame = true;
    commitLumenViewStateSubmitted(view);
    expect(view.hasPrevVp).toBe(true);
    expect(view.frameIndex).toBe(1);

    // Frame 2: identical historyVersion & preViewTranslation -> continuity preserved.
    expect(
      checkLumenViewTemporalContinuity(view, {
        camera: { historyVersion: 1, preViewTranslation: [100, 0, -50] },
      }),
    ).toBeUndefined();
    view.hasPendingFrame = true;
    commitLumenViewStateSubmitted(view);
    expect(view.frameIndex).toBe(2);

    // Frame 3: camera cut bumps historyVersion -> resets temporal state cleanly.
    expect(
      checkLumenViewTemporalContinuity(view, {
        camera: { historyVersion: 2, preViewTranslation: [100, 0, -50] },
      }),
    ).toBe('history-version');
    expect(view.hasPrevVp).toBe(false);
    expect(view.frameIndex).toBe(0);
    view.hasPendingFrame = true;
    commitLumenViewStateSubmitted(view);
    expect(view.frameIndex).toBe(1);

    // Frame 4: LWC preViewTranslation anchor shift -> resets temporal state cleanly.
    expect(
      checkLumenViewTemporalContinuity(view, {
        camera: { historyVersion: 2, preViewTranslation: [1124, 0, -50] },
      }),
    ).toBe('pre-view-translation');
    expect(view.hasPrevVp).toBe(false);
    expect(view.frameIndex).toBe(0);
    registry.disposeAll();
  });
});

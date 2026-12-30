import { describe, expect, it } from 'vitest';
import {
  checkDynamicGiViewTemporalContinuity,
  commitDynamicGiViewStateSubmitted,
  DEFAULT_DYNAMIC_GI_VIEW_KEY,
  DynamicGiViewStateRegistry,
  dynamicGiViewHistoryKey,
  resolveDynamicGiViewKey,
  shouldSkipDynamicGiForView,
} from '../dynamic-gi-view-state.js';

describe('P0-01: Multi-View viewHistoryKey resolution & capture-view filtering', () => {
  it('resolves camera.viewHistoryKey and isolates split-screen DynamicGiViewState slots', () => {
    expect(resolveDynamicGiViewKey(undefined)).toBe(DEFAULT_DYNAMIC_GI_VIEW_KEY);
    expect(resolveDynamicGiViewKey({})).toBe(DEFAULT_DYNAMIC_GI_VIEW_KEY);
    expect(resolveDynamicGiViewKey({ camera: { viewHistoryKey: '   ' } })).toBe(
      DEFAULT_DYNAMIC_GI_VIEW_KEY,
    );

    // Matches KernelStandardCameraInput.viewHistoryKey directly.
    expect(resolveDynamicGiViewKey({ camera: { viewHistoryKey: 'split-left' } })).toBe(
      'split-left',
    );
    expect(resolveDynamicGiViewKey({ camera: { viewHistoryKey: 'split-right' } })).toBe(
      'split-right',
    );

    // Precedence: frame.viewKey > camera.viewHistoryKey > camera.viewKey.
    expect(
      resolveDynamicGiViewKey({
        viewKey: 'frame-override',
        camera: { viewHistoryKey: 'cam-history', viewKey: 'cam-legacy' },
      }),
    ).toBe('frame-override');
    expect(
      resolveDynamicGiViewKey({
        camera: { viewHistoryKey: 'cam-history', viewKey: 'cam-legacy' },
      }),
    ).toBe('cam-history');
    expect(resolveDynamicGiViewKey({ camera: { viewKey: 'cam-legacy' } })).toBe('cam-legacy');

    // Split-screen views with distinct camera.viewHistoryKey get isolated DynamicGiViewState slots.
    const registry = new DynamicGiViewStateRegistry();
    const leftKey = resolveDynamicGiViewKey({ camera: { viewHistoryKey: 'player-1' } });
    const rightKey = resolveDynamicGiViewKey({ camera: { viewHistoryKey: 'player-2' } });
    const left = registry.acquire(leftKey, 1);
    const right = registry.acquire(rightKey, 1);

    expect(left).not.toBe(right);
    expect(registry.size).toBe(2);
    expect(dynamicGiViewHistoryKey('dynamic-gi', left.viewKey, 'gi-history')).toBe(
      'dynamic-gi.view.player-1.gi-history',
    );
    expect(dynamicGiViewHistoryKey('dynamic-gi', right.viewKey, 'gi-history')).toBe(
      'dynamic-gi.view.player-2.gi-history',
    );

    left.pendingPrevCamPos[0] = -4;
    left.hasPendingFrame = true;
    commitDynamicGiViewStateSubmitted(left);
    expect(left.frameIndex).toBe(1);
    expect(right.frameIndex).toBe(0);
    expect(right.prevCamPos).toEqual([0, 0, 0]);
    registry.disposeAll();
  });

  it('skips reflection, probe, planar-reflection, reflection-capture, and skipTemporal views', () => {
    expect(shouldSkipDynamicGiForView(undefined)).toBe(false);
    expect(shouldSkipDynamicGiForView({ camera: { viewHistoryKey: 'player-1' } })).toBe(false);
    expect(
      shouldSkipDynamicGiForView({
        viewRole: 'main',
        camera: { viewRole: 'split-screen', skipTemporal: false },
      }),
    ).toBe(false);

    // capture/probe/skipTemporal filtering.
    expect(shouldSkipDynamicGiForView({ camera: { skipTemporal: true } })).toBe(true);
    expect(shouldSkipDynamicGiForView({ viewRole: 'reflection' })).toBe(true);
    expect(shouldSkipDynamicGiForView({ viewRole: 'probe' })).toBe(true);
    expect(shouldSkipDynamicGiForView({ camera: { viewRole: 'reflection' } })).toBe(true);
    expect(shouldSkipDynamicGiForView({ camera: { viewRole: 'probe' } })).toBe(true);
    expect(shouldSkipDynamicGiForView({ viewRole: 'planar-reflection' })).toBe(true);
    expect(shouldSkipDynamicGiForView({ viewRole: 'reflection-capture' })).toBe(true);
    expect(shouldSkipDynamicGiForView({ isPlanarReflection: true })).toBe(true);
    expect(shouldSkipDynamicGiForView({ isReflectionCapture: true })).toBe(true);
    expect(shouldSkipDynamicGiForView({ camera: { planarPrefilter: {} } })).toBe(true);
  });

  it('invalidates per-view temporal history on camera cuts (historyVersion) and LWC anchor shifts (preViewTranslation)', () => {
    const registry = new DynamicGiViewStateRegistry();
    const view = registry.acquire('camera:7', 1);

    // Frame 1: initialize baseline markers without spurious reset.
    expect(
      checkDynamicGiViewTemporalContinuity(view, {
        camera: { historyVersion: 1, preViewTranslation: [100, 0, -50] },
      }),
    ).toBeUndefined();
    view.hasPendingFrame = true;
    commitDynamicGiViewStateSubmitted(view);
    expect(view.hasPrevVp).toBe(true);
    expect(view.frameIndex).toBe(1);

    // Frame 2: identical historyVersion & preViewTranslation -> continuity preserved.
    expect(
      checkDynamicGiViewTemporalContinuity(view, {
        camera: { historyVersion: 1, preViewTranslation: [100, 0, -50] },
      }),
    ).toBeUndefined();
    view.hasPendingFrame = true;
    commitDynamicGiViewStateSubmitted(view);
    expect(view.frameIndex).toBe(2);

    // Frame 3: camera cut bumps historyVersion -> resets temporal state cleanly.
    expect(
      checkDynamicGiViewTemporalContinuity(view, {
        camera: { historyVersion: 2, preViewTranslation: [100, 0, -50] },
      }),
    ).toBe('history-version');
    expect(view.hasPrevVp).toBe(false);
    expect(view.frameIndex).toBe(0);
    view.hasPendingFrame = true;
    commitDynamicGiViewStateSubmitted(view);
    expect(view.frameIndex).toBe(1);

    // Frame 4: LWC preViewTranslation anchor shift -> resets temporal state cleanly.
    expect(
      checkDynamicGiViewTemporalContinuity(view, {
        camera: { historyVersion: 2, preViewTranslation: [1124, 0, -50] },
      }),
    ).toBe('pre-view-translation');
    expect(view.hasPrevVp).toBe(false);
    expect(view.frameIndex).toBe(0);
    registry.disposeAll();
  });
});

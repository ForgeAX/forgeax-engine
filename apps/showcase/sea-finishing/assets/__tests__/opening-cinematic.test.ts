import { describe, expect, it } from 'vitest';
import { GameConfig, openingShotRows } from '../shared/game-config.ts';
import { canStartOpening, openingDurationSeconds, sampleOpening } from '../shared/opening-cinematic.ts';
import { TutorialStore } from '../shared/tutorial-store.ts';

describe('opening cinematic', () => {
  it('accepts the DevKit input gate after a render canvas is recreated', () => {
    const state = { visible: true, browserCanvas: true, inputState: 'open', completedFrame: undefined, frameFloor: 42 };
    expect(canStartOpening(state)).toBe(true);
    expect(canStartOpening({ ...state, completedFrame: { frameId: 1, presentation: 'ready' } })).toBe(true);
    expect(canStartOpening({ ...state, inputState: 'closed' })).toBe(false);
    expect(canStartOpening({ ...state, visible: false })).toBe(false);
    expect(canStartOpening({ ...state, inputState: undefined })).toBe(false);
    expect(canStartOpening({ ...state, inputState: undefined, completedFrame: { frameId: 43, presentation: 'ready' } })).toBe(true);
  });

  it('moves through the configured shots with a full fade at every cut', () => {
    let elapsed = 0;
    for (const shot of openingShotRows) {
      const first = sampleOpening(elapsed + 1e-8)!;
      expect(first.shotId).toBe(shot.id);
      expect(first.fade).toBeCloseTo(1);
      expect(first.position).toEqual(expect.arrayContaining(shot.start_pos.map(value => expect.closeTo(value, 5))));
      const middle = sampleOpening(elapsed + shot.duration_seconds / 2)!;
      expect(middle.shotId).toBe(shot.id);
      expect(middle.fade).toBe(0);
      const last = sampleOpening(elapsed + shot.duration_seconds - 1e-7)!;
      expect(last.fade).toBeCloseTo(1);
      elapsed += shot.duration_seconds;
    }
    expect(sampleOpening(openingDurationSeconds + 1e-6)).toBeNull();
    const last = openingShotRows[openingShotRows.length - 1]!;
    const camera = GameConfig.harborLayout.camera;
    expect(last.end_pos[2]).toBe(camera.stand_z);
    expect(last.end_pos[0]).toBe(GameConfig.harborLayout.island.center[0]! + camera.stand_x_offset_m);
  });

  it('plays once per onboarding run and never advances the NPC lesson on completion', () => {
    const tutorial = new TutorialStore({ stepIndex: 0 }, false);
    expect(tutorial.needsOpening).toBe(true);
    tutorial.completeOpening();
    expect(tutorial.needsOpening).toBe(false);
    expect(tutorial.currentStep?.id).toBe('T01_story_arrive');
    tutorial.restart();
    expect(tutorial.needsOpening).toBe(true);
    tutorial.skip();
    expect(tutorial.needsOpening).toBe(false);
    expect(new TutorialStore({ stepIndex: 3 }, false).needsOpening).toBe(false);
  });
});

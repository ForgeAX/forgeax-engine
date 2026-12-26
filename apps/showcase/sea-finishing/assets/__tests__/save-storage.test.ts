import { describe, expect, it, vi } from 'vitest';
import { PlayerProfileStore } from '../shared/player-profile.ts';
import { TutorialStore } from '../shared/tutorial-store.ts';
import { gameSaveKey } from '../shared/save-storage.ts';

describe('save data for a game in a deployed directory', () => {
  it('keeps the same save for the directory and its index document', () => {
    expect(gameSaveKey('profile', '/')).toBe('profile');
    expect(gameSaveKey('profile', '/index.html')).toBe('profile');
    expect(gameSaveKey('profile', '/sea-finishing/')).toBe('profile:/sea-finishing');
    expect(gameSaveKey('profile', '/sea-finishing/index.html')).toBe('profile:/sea-finishing');
    expect(gameSaveKey('profile', '/dreamminia/')).not.toBe(gameSaveKey('profile', '/sea-finishing/'));
  });

  it('starts the deployed game at the pier with the prologue, then resumes its own progress after reload', () => {
    const legacyProfile = JSON.stringify({ coins: 500, boatTier: 2, currentSpotId: 'spot_l1_slope' });
    const legacyTutorial = JSON.stringify({ stepIndex: 12, finished: true, skipped: false, openingSeen: true });
    const entries = new Map([
      ['sea_finishing_profile_v1', legacyProfile],
      ['sea_finishing_tutorial_v1', legacyTutorial],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
    });
    vi.stubGlobal('location', { pathname: '/sea-finishing/' });
    try {
      const profile = new PlayerProfileStore();
      const tutorial = new TutorialStore();
      expect(profile.snapshot.coins).toBe(90);
      expect(profile.currentSpot.id).toBe('spot_pier');
      expect(tutorial.needsOpening).toBe(true);
      expect(tutorial.currentStep?.id).toBe('T01_story_arrive');

      profile.grantCoins(30);
      expect(profile.selectSpot('spot_l0_reef')).toBe(true);
      tutorial.completeOpening();
      tutorial.advance(false);

      vi.stubGlobal('location', { pathname: '/sea-finishing/index.html' });
      const resumed = new PlayerProfileStore();
      const resumedTutorial = new TutorialStore();
      expect(resumed.snapshot.coins).toBe(120);
      expect(resumed.currentSpot.id).toBe('spot_l0_reef');
      expect(resumedTutorial.needsOpening).toBe(false);
      expect(resumedTutorial.currentStep?.id).toBe('T02_story_han');
      expect(entries.get('sea_finishing_profile_v1')).toBe(legacyProfile);
      expect(entries.get('sea_finishing_tutorial_v1')).toBe(legacyTutorial);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

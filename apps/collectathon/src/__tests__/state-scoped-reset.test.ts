import { World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';

import { createGameProgress, GAME_PROGRESS_KEY, INITIAL_HEALTH, resetProgress } from '../resources';

describe('resetProgress (Title entry scoreboard reset, AC-11)', () => {
  it('re-inserts a fresh GameProgress (score=0, health=INITIAL_HEALTH, elapsed=0)', () => {
    const world = new World();
    // Simulate an ended run: a mutated GameProgress sits in the world.
    const stale = createGameProgress(12);
    stale.score = 12;
    stale.health = 0;
    stale.elapsed = 88.5;
    world.insertResource(GAME_PROGRESS_KEY, stale);

    resetProgress(world, 12);

    const fresh = world.getResource(GAME_PROGRESS_KEY);
    expect(fresh.score).toBe(0);
    expect(fresh.health).toBe(INITIAL_HEALTH);
    expect(fresh.elapsed).toBe(0);
    expect(fresh.total).toBe(12);
  });

  it('replaces the object (not mutates the old one) so no stale reference survives', () => {
    const world = new World();
    const stale = createGameProgress(5);
    stale.health = 0;
    world.insertResource(GAME_PROGRESS_KEY, stale);

    resetProgress(world, 5);

    const fresh = world.getResource(GAME_PROGRESS_KEY);
    expect(fresh).not.toBe(stale);
    expect(fresh.health).toBe(INITIAL_HEALTH);
  });

  it('works when no prior GameProgress exists (first Title entry)', () => {
    const world = new World();
    resetProgress(world, 3);
    const fresh = world.getResource(GAME_PROGRESS_KEY);
    expect(fresh.score).toBe(0);
    expect(fresh.total).toBe(3);
  });
});

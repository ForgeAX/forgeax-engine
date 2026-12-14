import { Entity, type EntityHandle, World } from '@forgeax/engine-ecs';
import { expect, it } from 'vitest';
import { GameState, installGamePhases } from '../game-phase';

it('starts in Title, owns Play entities for one run, and restarts on a later update', () => {
  const world = new World();
  const runs: EntityHandle[] = [];
  let titles = 0;
  installGamePhases(
    world,
    () => {
      titles++;
    },
    () => {
      const entity = world.spawn().unwrap();
      runs.push(entity);
      return () => {
        world.despawn(entity);
      };
    },
  );
  world.update(1 / 60).unwrap();
  expect(world.getResource(GameState).current).toBe('Title');
  expect(runs).toHaveLength(0);
  world.update(1 / 60).unwrap();
  const first = runs[0];
  if (first === undefined) throw new Error('Play did not spawn an entity');
  expect(world.get(first, Entity).ok).toBe(true);
  world.getResource(GameState).pending = 'Win';
  world.update(1 / 60).unwrap();
  expect(world.get(first, Entity).ok).toBe(false);
  world.update(1 / 60).unwrap();
  world.update(1 / 60).unwrap();
  expect(titles).toBe(2);
  expect(runs).toHaveLength(2);
  const second = runs[1];
  if (second === undefined) throw new Error('Replay did not spawn an entity');
  expect(world.get(second, Entity).ok).toBe(true);
});

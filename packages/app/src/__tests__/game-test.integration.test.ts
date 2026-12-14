import { defineSystem, type EntityHandle, FixedTime, FixedUpdate } from '@forgeax/engine-ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine-input';
import {
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import type { Plugin } from '@forgeax/engine-plugin';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { createGameTest } from '../game-test';

/** A small game written the way a Pack game is: one plugin that injects World and physics. */
function coinGame(state: { player?: EntityHandle; coin?: EntityHandle; score: number }): Plugin {
  return {
    name: 'coin-game',
    inject: ['world', 'physics'],
    apply(ctx) {
      const world = ctx.world;
      const sphere = (x: number, isSensor: boolean) =>
        world
          .spawn(
            { component: Transform, data: { pos: [x, 0, 0] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.sphere, radius: 0.5, isSensor },
            },
          )
          .unwrap();
      const player = sphere(0, false);
      const coin = sphere(3, true);
      state.player = player;
      state.coin = coin;
      let cursor = 0;
      const play = defineSystem({
        name: 'coin-game/play',
        queries: [],
        fn: () => {
          const keyboard = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY).keyboard;
          const direction = (keyboard.down('d') ? 1 : 0) - (keyboard.down('a') ? 1 : 0);
          if (direction !== 0) {
            const [x] = world.get(player, Transform).unwrap().pos;
            const step = direction * 4 * world.getResource(FixedTime).delta;
            world.set(player, Transform, { pos: [(x ?? 0) + step, 0, 0] }).unwrap();
          }
          for (const event of world.getResource(PhysicsWorldResource).collisionEvents?.(cursor) ??
            []) {
            cursor = event.sequence;
            const pair = [event.entityA, event.entityB];
            if (event.type === 'started' && pair.includes(player) && pair.includes(coin)) {
              state.score += 1;
              world.despawn(coin).unwrap();
            }
          }
        },
      });
      ctx.effect(() => {
        world.addSystem(FixedUpdate, play).unwrap();
        return () => world.removeSystem(FixedUpdate, play);
      }, 'coin-game/play');
    },
  };
}

async function playthrough() {
  const state: { player?: EntityHandle; coin?: EntityHandle; score: number } = { score: 0 };
  const game = await createGameTest({ plugins: [physics3d, coinGame(state)] });
  const player = state.player as EntityHandle;
  const x = () => game.world.get(player, Transform).unwrap().pos[0] ?? Number.NaN;
  const trace: number[] = [];
  game.step(30);
  trace.push(x());
  game.input.press('d');
  for (let frame = 0; frame < 60 && state.score === 0; frame++) {
    game.step();
    trace.push(x());
  }
  const framesToCoin = trace.length - 1;
  game.input.release('d');
  game.step(30);
  trace.push(x());
  return { game, state, trace, framesToCoin };
}

it('runs a plugin game from scripted input to a physics trigger without a renderer', async () => {
  const { game, state, trace, framesToCoin } = await playthrough();
  try {
    // Nothing moves until a key is held, and nothing moves after it is released.
    expect(trace[0]).toBe(0);
    expect(trace.at(-1)).toBe(trace.at(-2));
    // The spheres first overlap after the player has travelled two units at four per second.
    expect(framesToCoin).toBeGreaterThanOrEqual(30);
    expect(framesToCoin).toBeLessThanOrEqual(34);
    expect(state.score).toBe(1);
    expect(game.world.hasComponent(state.coin as EntityHandle, Transform)).toBe(false);
    expect(game.world.getResource(FixedTime).tick).toBe(60 + framesToCoin);
  } finally {
    await game.dispose();
  }
});

it('repeats a run exactly', async () => {
  const first = await playthrough();
  const second = await playthrough();
  try {
    expect(second.trace).toEqual(first.trace);
    expect(second.framesToCoin).toBe(first.framesToCoin);
  } finally {
    await first.game.dispose();
    await second.game.dispose();
  }
});

it('removes what its plugins added on dispose and reports a failing update', async () => {
  const state = { score: 0 };
  const game = await createGameTest({ plugins: [physics3d, coinGame(state)] });
  expect(game.world.hasResource(PhysicsWorldResource)).toBe(true);
  const failing = defineSystem({
    name: 'failing',
    queries: [],
    fn: () => {
      throw new Error('rule broke');
    },
  });
  game.world.addSystem(FixedUpdate, failing).unwrap();
  expect(() => game.step()).toThrow();
  game.world.removeSystem(FixedUpdate, failing);
  await game.dispose();
  expect(game.world.hasResource(PhysicsWorldResource)).toBe(false);
  expect(game.world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)).toBe(false);
});

// Game rules: movement, coins, the goal and the phases. This file needs only the
// World, 2D physics and input, so `assets/__tests__/rules.test.ts` runs it in Node.
import {
  createWorldScope,
  defineComponent,
  defineResource,
  defineSystem,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  Update,
  type World,
  type WorldScope,
} from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { vec2 } from '@forgeax/engine/math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  mergeGridRectangles,
  PhysicsWorld2DResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import type { Plugin } from '@forgeax/engine/plugin';
import { Transform } from '@forgeax/engine/scene';
import { LEVEL, type Level, parseLevel } from './level.ts';

/** The game owns its phases and the transitions between them. */
export type Phase = 'playing' | 'won';

export const ActorKind = Object.freeze({ player: 1, coin: 2, goal: 3 } as const);

/** What an entity is in the game. The view draws by this; the rules never read pixels. */
export const Actor = defineComponent('Game2dActor', { kind: { type: 'u8', default: 0 } });

export interface GameState {
  phase: Phase;
  coins: number;
  readonly totalCoins: number;
  /** Completed runs; a restart increments it. */
  run: number;
  player: EntityHandle;
  /** Horizontal speed in metres per second, for the view's animation. */
  speedX: number;
  grounded: boolean;
  readonly level: Level;
}

export const GameStateResource = defineResource<GameState>('Game2dState');

export const TUNING = Object.freeze({
  runSpeed: 6,
  jumpSpeed: 12.5,
  gravity: -32,
  /** Below this height the player fell out of the level and returns to the start. */
  killHeight: -4,
});

const held = (world: World, ...keys: string[]): boolean => {
  const keyboard = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY).keyboard;
  return keys.some((key) => keyboard.down(key));
};

/** Everything one run adds to the World. Closing the scope removes all of it. */
function startRun(world: World, state: GameState): WorldScope {
  const run = createWorldScope(world);
  const physics = world.getResource(PhysicsWorld2DResource);
  const level = state.level;
  const box = (x: number, y: number, halfX: number, halfY: number) =>
    run
      .spawn(
        { component: Transform, data: { pos: [x, y, 0] } },
        { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: [halfX, halfY, 0.5] } },
      )
      .unwrap();
  // Runs of solid tiles become a few static boxes, not one collider per tile.
  for (const r of mergeGridRectangles(level.columns, level.rows, level.solid))
    box(r.column + r.columns / 2, level.rows - r.row - r.rows / 2, r.columns / 2, r.rows / 2);

  const trigger = (x: number, y: number, kind: number, radius: number) =>
    run
      .spawn(
        { component: Transform, data: { pos: [x, y, 0] } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius, isSensor: true } },
        { component: Actor, data: { kind } },
      )
      .unwrap();
  const coins = new Set(level.coins.map((coin) => trigger(coin.x, coin.y, ActorKind.coin, 0.3)));
  const goal = trigger(level.goal.x, level.goal.y, ActorKind.goal, 0.45);
  const player = run
    .spawn(
      { component: Transform, data: { pos: [level.start.x, level.start.y, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.32, 0.45, 0.5] } },
      { component: CharacterController, data: { snapToGroundDist: 0.1 } },
      { component: Actor, data: { kind: ActorKind.player } },
    )
    .unwrap();
  state.player = player;
  state.phase = 'playing';
  state.coins = 0;
  state.speedX = 0;
  state.grounded = false;

  let velocityY = 0;
  const step = vec2.create(0, 0);
  const startAt = vec2.create(level.start.x, level.start.y);
  // Contact records are read with a cursor, so each one is handled once.
  let seen = physics.collisionEvents().at(-1)?.sequence ?? 0;

  /** The player started touching `other`: collect a coin, or win at the goal with every coin. */
  const touch = (other: EntityHandle) => {
    if (coins.delete(other)) {
      state.coins += 1;
      world.despawn(other).unwrap();
    } else if (other === goal && coins.size === 0) {
      state.phase = 'won';
    }
  };

  const play = defineSystem({
    name: 'game-2d/play',
    queries: [],
    fn: () => {
      if (state.phase !== 'playing' || !physics.hasBody(player)) return;
      const dt = world.getResource(FixedTime).delta;
      const direction =
        (held(world, 'd', 'D', 'ArrowRight') ? 1 : 0) - (held(world, 'a', 'A', 'ArrowLeft') ? 1 : 0);
      // Holding jump hops again on every landing; there is no jump in the air.
      if (state.grounded && held(world, ' ', 'w', 'W', 'ArrowUp')) velocityY = TUNING.jumpSpeed;
      velocityY += TUNING.gravity * dt;
      const wantedY = velocityY * dt;
      step[0] = direction * TUNING.runSpeed * dt;
      step[1] = wantedY;
      const movedY = physics.moveAndSlide(player, step)[1] ?? 0;
      state.grounded = world.get(player, CharacterController).unwrap().grounded;
      // Landing or hitting a ceiling ends the vertical motion.
      if (state.grounded || (wantedY > 0 && movedY < wantedY * 0.5)) velocityY = 0;
      state.speedX = direction * TUNING.runSpeed;
      if ((world.get(player, Transform).unwrap().pos[1] ?? 0) < TUNING.killHeight) {
        physics.teleport(player, startAt, 0);
        velocityY = 0;
      }

      for (const event of physics.collisionEvents(seen)) {
        seen = event.sequence;
        if (event.type !== 'started') continue;
        if (event.entityA === player) touch(event.entityB as EntityHandle);
        else if (event.entityB === player) touch(event.entityA as EntityHandle);
      }
    },
  });
  run.addSystem(FixedUpdate, play).unwrap();
  return run;
}

/** The whole game: one state resource, one run at a time, restart after a win. */
export const rulesPlugin: Plugin = {
  name: 'game-2d/rules',
  inject: ['world', 'physics'],
  apply(ctx) {
    const world = ctx.world;
    ctx.effect(function* () {
      const lease = world.components.register(Actor).unwrap();
      yield () => lease.dispose();
      const level = parseLevel(LEVEL);
      const state: GameState = {
        phase: 'playing',
        coins: 0,
        totalCoins: level.coins.length,
        run: 0,
        player: 0 as EntityHandle,
        speedX: 0,
        grounded: false,
        level,
      };
      world.insertResource(GameStateResource, state);
      yield () => world.removeResource(GameStateResource);
      let run = startRun(world, state);
      yield () => run.close().unwrap();
      // The only transition out of `won`: Enter starts a fresh run. A one-shot action reads
      // the press edge once per rendered frame, so a short tap is never missed or repeated.
      const restart = defineSystem({
        name: 'game-2d/restart',
        queries: [],
        fn: () => {
          if (state.phase !== 'won') return;
          if (!world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY).keyboard.justPressed('Enter')) return;
          run.close().unwrap();
          state.run += 1;
          run = startRun(world, state);
        },
      });
      world.addSystem(Update, restart).unwrap();
      yield () => world.removeSystem(Update, restart);
    }, 'game-2d/rules');
  },
};

// Gameplay rules run here in Node, with real 2D physics and scripted keys and no
// browser. This checks rules only: `scripts/playthrough.mjs` is the test that the
// game loads, draws and takes real input.
import { createGameTest, type GameTest } from '@forgeax/engine/app';
import { vec2 } from '@forgeax/engine/math';
import { PhysicsWorld2DResource } from '@forgeax/engine/physics';
import physics2d from '@forgeax/engine/physics-rapier2d';
import { Transform } from '@forgeax/engine/scene';
import { afterEach, describe, expect, it } from 'vitest';
import { type GameState, GameStateResource, rulesPlugin, TUNING } from '../game/rules.ts';

let game: GameTest;
afterEach(() => game.dispose());

async function start(): Promise<GameState> {
  game = await createGameTest({ plugins: [physics2d, rulesPlugin] });
  const state = game.world.getResource(GameStateResource);
  game.step(30); // the player settles on the ground
  return state;
}
const position = (state: GameState) => game.world.get(state.player, Transform).unwrap().pos;
const entities = () => game.world.inspect().entityCount;

describe('game-2d rules', () => {
  it('stands the player on the ground at the start tile', async () => {
    const state = await start();
    expect(state.grounded).toBe(true);
    expect(position(state)[0]).toBeCloseTo(state.level.start.x, 2);
    expect(position(state)[1]).toBeCloseTo(2.45, 1);
  });

  it('runs at the tuned speed and stops at a wall', async () => {
    const state = await start();
    const from = position(state)[0] ?? 0;
    game.input.press('d');
    game.step(30);
    // A key pressed now is in the input snapshot from the next frame on.
    expect((position(state)[0] ?? 0) - from).toBeCloseTo(TUNING.runSpeed * (29 / 60), 2);
    game.step(300);
    // The first step of the staircase starts at x = 12; the player is 0.32 wide each side.
    expect(position(state)[0]).toBeCloseTo(12 - 0.32, 1);
    expect(state.coins).toBe(1);
  });

  it('jumps from the ground only, about 2.4 metres high', async () => {
    const state = await start();
    const ground = position(state)[1] ?? 0;
    game.input.press(' ');
    let peak = ground;
    for (let frame = 0; frame < 90; frame++) {
      game.step();
      // Pressing again in the air does nothing; the key is up before landing.
      if (frame === 20) game.input.release(' ');
      if (frame === 25) game.input.press(' ');
      if (frame === 30) game.input.release(' ');
      peak = Math.max(peak, position(state)[1] ?? 0);
    }
    expect(peak - ground).toBeGreaterThan(2.2);
    expect(peak - ground).toBeLessThan(2.6);
    expect(state.grounded).toBe(true);
    expect(position(state)[1]).toBeCloseTo(ground, 1);
  });

  it('is won by holding right and jump', async () => {
    const state = await start();
    const before = entities();
    game.input.press('d');
    game.input.press(' ');
    for (let frame = 0; frame < 900 && state.phase === 'playing'; frame++) game.step();
    expect(state.coins).toBe(state.totalCoins);
    expect(state.phase).toBe('won');
    expect(entities()).toBe(before - state.totalCoins);

    // Won is a rest state: input no longer moves the player.
    const rest = position(state)[0];
    game.step(30);
    expect(position(state)[0]).toBe(rest);

    // Enter starts a fresh run with every coin back and nothing left over.
    game.input.release('d');
    game.input.release(' ');
    game.input.press('Enter');
    game.step(2);
    game.input.release('Enter');
    game.step(30);
    expect(state.phase).toBe('playing');
    expect(state.run).toBe(1);
    expect(state.coins).toBe(0);
    expect(entities()).toBe(before);
    expect(position(state)[0]).toBeCloseTo(state.level.start.x, 2);
  });

  it('does not count the goal before every coin is collected', async () => {
    const state = await start();
    const physics = game.world.getResource(PhysicsWorld2DResource);
    physics.teleport(state.player, vec2.create(state.level.goal.x, state.level.goal.y), 0);
    game.step(10);
    expect(state.phase).toBe('playing');
    expect(state.coins).toBe(0);
  });

  it('returns a player who falls out of the level to the start', async () => {
    const state = await start();
    const physics = game.world.getResource(PhysicsWorld2DResource);
    physics.teleport(state.player, vec2.create(-3, 1), 0);
    game.step(120);
    expect(position(state)[0]).toBeCloseTo(state.level.start.x, 1);
    expect(state.grounded).toBe(true);
  });
});

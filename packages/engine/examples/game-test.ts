import { createGameTest } from '@forgeax/engine/app';
import type { EntityHandle } from '@forgeax/engine/ecs';
import physics3d from '@forgeax/engine/physics-rapier3d';
import type { Plugin } from '@forgeax/engine/plugin';
import { Transform } from '@forgeax/engine/scene';

// The game plugin spawns a player at the origin and moves it while D is held.
export async function checkPlayerMovement(gamePlugin: Plugin, getPlayer: () => EntityHandle) {
  const game = await createGameTest({ plugins: [physics3d, gamePlugin] });
  try {
    game.input.press('d');
    game.step(60);
    const [x] = game.world.get(getPlayer(), Transform).unwrap().pos;
    if (x === undefined || x <= 3) {
      throw new Error(`Expected the player to move past x = 3, got ${x}`);
    }
  } finally {
    await game.dispose();
  }
}

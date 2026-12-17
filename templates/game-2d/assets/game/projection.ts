import type { GameProjectionValue } from '@forgeax/engine/app';
import type { Plugin } from '@forgeax/engine/plugin';
import { Transform } from '@forgeax/engine/scene';
import { GameStateResource } from './rules.ts';

/** What `project play` and inspection tools can read: the game state, as plain data. */
export const projection: Plugin = {
  name: 'game-2d/projection',
  inject: ['world', 'gameHost'],
  apply(ctx) {
    const world = ctx.world;
    const registrar = ctx.gameHost?.gameProjection;
    if (registrar === undefined) return;
    ctx.effect(() =>
      registrar.registerRead({
        id: 'game-2d.state',
        title: 'Game state',
        read: (): GameProjectionValue => {
          const state = world.getResource(GameStateResource);
          const [x = 0, y = 0] = world.get(state.player, Transform).unwrap().pos;
          return {
            phase: state.phase,
            coins: state.coins,
            totalCoins: state.totalCoins,
            run: state.run,
            grounded: state.grounded,
            x,
            y,
          };
        },
      }),
    );
  },
};

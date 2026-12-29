// Opt-in pure-ESM plugin entry providing project-scoped GameSaves without tool-runtime imports.
import type { Plugin } from '@forgeax/engine-plugin/core';
import { definePlugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';
import type { GameSaves } from './game-saves';

export const GAME_SAVES_PLUGIN_ID = 'forgeax.app.saves';

const GAME_SAVES_DESCRIPTOR: PluginDescriptor = {
  id: GAME_SAVES_PLUGIN_ID,
  displayName: 'Game Saves',
  realm: 'host',
  tier: 'domain',
  origin: 'engine',
  summary: 'Provides project-scoped schema-validated GameSaves slots to the active Host context.',
};

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    gameSaves?: GameSaves;
  }
}

function makeGameSavesPlugin(saves: GameSaves): Plugin {
  return definePlugin(GAME_SAVES_DESCRIPTOR, {
    name: GAME_SAVES_PLUGIN_ID,
    provide: 'gameSaves',
    apply(ctx) {
      ctx.provide('gameSaves', saves);
    },
  });
}

/** Provides a caller-owned `GameSaves` service on the Host Cordis Context. */
export const gameSavesPlugin: (saves: GameSaves) => Plugin = /*#__PURE__*/ definePlugin(
  GAME_SAVES_DESCRIPTOR,
  makeGameSavesPlugin,
);

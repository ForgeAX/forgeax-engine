import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { Terrain } from './component.js';

/** Register the Terrain ECS component without pulling asset cooking or render sync code. */
export function terrainCorePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:terrain-core',
      displayName: 'Terrain Core',
      realm: 'world',
      origin: 'engine',
      summary: 'Registers the Terrain ECS component schema.',
    },
    {
      name: 'terrain-core',
      inject: ['world'],
      apply(ctx) {
        ctx.effect(() => {
          const lease = ctx.world.components.register(Terrain).unwrap();
          return () => lease.dispose();
        }, 'terrain/component');
      },
    },
  );
}

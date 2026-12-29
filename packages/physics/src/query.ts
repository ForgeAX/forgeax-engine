import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { collisionLayers } from './scene-query.js';

/** Service exposed by {@link physicsQueryPlugin} for layer-filtered scene queries. */
export interface PhysicsQueryService {
  readonly createLayers: typeof collisionLayers;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    physicsQuery?: PhysicsQueryService;
  }
}

/** Fine-grained plugin providing raycast, shape-cast, overlap, and layer helpers. */
export const physicsQueryPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.physics.query',
    displayName: 'Physics Scene Queries',
    realm: 'world',
    dependsOn: ['forgeax.physics.rigid-body'],
    origin: 'engine',
    summary: 'Raycast, shape-cast, overlap, and closest-point query contract.',
  },
  {
    name: 'forgeax.physics.query',
    inject: ['world'],
    provide: 'physicsQuery',
    apply(ctx) {
      ctx.provide('physicsQuery', { createLayers: collisionLayers });
    },
  },
);

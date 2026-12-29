import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { PhysicsDebugLines } from './simulation-control.js';

/** Options controlling physics debug line visualization. */
export interface PhysicsDebugPluginOptions {
  readonly enabled?: boolean;
}

/** Fine-grained plugin enabling collider, joint, and deformable debug visualization. */
export const physicsDebugPlugin: DescribedPlugin<
  Plugin.Object<PhysicsDebugPluginOptions | undefined>
> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.physics.debug',
    displayName: 'Physics Debug Draw',
    realm: 'world',
    origin: 'engine',
    summary: 'Collider, joint, and deformable debug line visualization toggle.',
  },
  {
    name: 'forgeax.physics.debug',
    inject: ['world'],
    apply(ctx, options) {
      ctx.effect(() => {
        const world = ctx.world;
        const hadPrevious = world.hasResource(PhysicsDebugLines);
        const previous = hadPrevious ? world.getResource(PhysicsDebugLines) : undefined;
        world.insertResource(PhysicsDebugLines, { enabled: options?.enabled ?? true });
        return () => {
          if (hadPrevious && previous !== undefined) {
            world.insertResource(PhysicsDebugLines, previous);
          } else {
            world.removeResource(PhysicsDebugLines);
          }
        };
      }, 'physics/debug');
    },
  },
);

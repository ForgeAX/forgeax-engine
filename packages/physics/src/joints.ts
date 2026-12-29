import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { Joint } from './joint.js';

/** Fine-grained plugin registering the physics joint constraint component schema. */
export const physicsJointsPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.physics.joints',
    displayName: 'Physics Joints',
    realm: 'world',
    dependsOn: ['forgeax.physics.rigid-body'],
    origin: 'engine',
    summary: 'Physics joint constraint component schema.',
  },
  {
    name: 'forgeax.physics.joints',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => {
        const lease = ctx.world.components.register(Joint).unwrap();
        return () => lease.dispose();
      }, 'physics/joints');
    },
  },
);

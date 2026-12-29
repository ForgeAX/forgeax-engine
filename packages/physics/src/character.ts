import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { CharacterController } from './components.js';

/** Fine-grained plugin registering the kinematic character controller component schema. */
export const physicsCharacterPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.physics.character',
    displayName: 'Physics Character Controller',
    realm: 'world',
    dependsOn: ['forgeax.physics.rigid-body'],
    origin: 'engine',
    summary: 'Kinematic character controller component schema.',
  },
  {
    name: 'forgeax.physics.character',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => {
        const lease = ctx.world.components.register(CharacterController).unwrap();
        return () => lease.dispose();
      }, 'physics/character');
    },
  },
);

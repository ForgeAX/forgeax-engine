import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { TransformInterpolation } from '@forgeax/engine-scene';
import { Collider, CollidingEntities, Deformable, RigidBody } from './components.js';

const RIGID_BODY_COMPONENTS = [
  TransformInterpolation,
  RigidBody,
  Collider,
  CollidingEntities,
  Deformable,
] as const;

/** Fine-grained plugin registering core rigid-body, collider, and collision-pair schemas. */
export const physicsRigidBodyPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.physics.rigid-body',
    displayName: 'Physics Rigid Body',
    realm: 'world',
    origin: 'engine',
    summary: 'Core rigid body, collider, and collision-pair component schemas.',
  },
  {
    name: 'forgeax.physics.rigid-body',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => {
        const leases = RIGID_BODY_COMPONENTS.map((component) =>
          ctx.world.components.register(component).unwrap(),
        );
        return () => {
          for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
        };
      }, 'physics/rigid-body');
    },
  },
);

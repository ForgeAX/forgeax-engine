import {
  definePhysicsPlugin,
  type PhysicsOptions,
  PhysicsWorldResource,
} from '@forgeax/engine-physics';
import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { registerPhysicsSystems } from './physics-sync.js';
import { createRapier3DPhysicsWorld } from './rapier-physics-world-3d.js';
import { loadRapier3D } from './wasm-loader.js';

const baseRapier3dPlugin = /*#__PURE__*/ definePhysicsPlugin({
  resource: PhysicsWorldResource,
  name: 'rapier-3d',
  load: loadRapier3D,
  create: createRapier3DPhysicsWorld,
  registerSystems: registerPhysicsSystems,
});

/** Fine-grained Rapier 3D backend plugin; WASM initialization remains lazy until activation. */
export const rapier3dBackendPlugin: DescribedPlugin<Plugin.Object<PhysicsOptions | undefined>> =
  /*#__PURE__*/ definePlugin(
    {
      id: 'forgeax.physics.rapier3d',
      displayName: 'Rapier 3D Physics Backend',
      realm: 'world',
      fallbackGroup: 'physics-backend',
      priority: 100,
      origin: 'engine',
      summary: 'Rapier 3D WASM physics simulation backend.',
    },
    {
      ...baseRapier3dPlugin,
      apply(ctx, options) {
        return baseRapier3dPlugin.apply(ctx, options);
      },
    },
  );

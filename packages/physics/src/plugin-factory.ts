import { defineResource, type World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { scenePlugin } from '@forgeax/engine-scene';
import { PhysicsError } from '@forgeax/engine-types';
import { registerPhysicsComponents } from './components.js';
import { registerMobilityPhysicsConflict } from './mobility-conflict.js';
import type { PhysicsWorld } from './physics-world.js';
import { assertNoLegacy2DPhysicsConfig, type PhysicsOptions } from './solver-options.js';

export const PHYSICS_STARTUP_OPTIONS =
  defineResource<Readonly<PhysicsOptions>>('PhysicsStartupOptions');

/**
 * Install the built-in physics component vocabulary without starting a
 * simulation backend. Resource previews use this narrow plugin so a valid
 * SceneAsset can be instantiated in a fresh World even when Rapier is not
 * part of that preview's execution assembly.
 */
export function physicsComponentsPlugin(): Plugin {
  return {
    name: 'physics-components',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerPhysicsComponents(ctx.world), 'physics/components');
    },
  };
}

/** Backend-owned operations; this contract imports no backend implementation. */
export interface PhysicsPluginBackend<T extends PhysicsWorld> {
  readonly resource: import('@forgeax/engine-ecs').Resource<T>;
  readonly name: string;
  load(): Promise<unknown>;
  create(native: unknown, options: PhysicsOptions): T;
  registerSystems(world: World): () => void;
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    physics?: PhysicsWorld;
  }
}

/** Share native lifetime and failure handling after the caller statically selects a backend. */
export function definePhysicsPlugin<T extends PhysicsWorld>(
  backend: PhysicsPluginBackend<T>,
): Plugin.Object<PhysicsOptions | undefined> {
  return {
    name: 'physics',
    inject: ['world'],
    provide: 'physics',
    async apply(ctx, options) {
      await ctx.plugin(scenePlugin());
      const world = ctx.world;
      ctx.effect(() => registerPhysicsComponents(world), 'physics/components');
      const startup = world.hasResource(PHYSICS_STARTUP_OPTIONS)
        ? world.getResource(PHYSICS_STARTUP_OPTIONS)
        : undefined;
      assertNoLegacy2DPhysicsConfig(startup);
      assertNoLegacy2DPhysicsConfig(options);
      if (
        startup &&
        options &&
        Object.entries(startup).some(
          ([key, value]) => key in options && options[key as keyof PhysicsOptions] !== value,
        )
      )
        throw PhysicsError.fromDetail(
          'one physics constructor configuration',
          { code: 'invalid-body-config', field: 'startup', value: options },
          'remove conflicting plugin arguments or project physics settings',
        );
      let native: unknown;
      try {
        native = await backend.load();
        if (ctx.fiber.uid === null) return;
        if (native instanceof PhysicsError) throw native;
      } catch (cause) {
        if (ctx.fiber.uid === null) return;
        if (cause instanceof PhysicsError && cause.code === 'wasm-load-failed') throw cause;
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new PhysicsError({
          code: 'wasm-load-failed',
          expected: `successful WASM initialization for ${backend.name}`,
          hint: `Physics backend activation failed: ${reason}`,
          detail: { code: 'wasm-load-failed', reason },
        });
      }
      const physics = backend.create(native, { ...options, ...startup });
      ctx.effect(() => {
        world.insertResource(backend.resource, physics);
        return () => {
          world.removeResource(backend.resource);
          physics.dispose();
        };
      }, 'physics/resource');
      ctx.effect(() => backend.registerSystems(world), 'physics/systems');
      ctx.effect(() => registerMobilityPhysicsConflict(world), 'physics/mobility-conflict');
      ctx.provide('physics', physics);
    },
  };
}

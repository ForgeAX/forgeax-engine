import {
  defineComponent,
  defineResource,
  defineSystem,
  defineSystemSet,
  type System,
  Update,
} from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { GlobalTransform } from '@forgeax/engine-scene';
import {
  createWorldStreaming,
  type WorldStreaming,
  type WorldStreamingOptions,
} from './world-streaming';

/**
 * Marks an entity whose world position drives streaming, such as the camera or a character.
 * Remove the component or the entity to stop it from holding cells.
 */
export const StreamingAnchor = defineComponent('StreamingAnchor', {});

interface StreamingDriver {
  readonly streaming: WorldStreaming;
  positions: Float32Array;
}

/** Schedule-local set that owns the streaming update; order gameplay sets against it. */
export const WorldStreamingSet = defineSystemSet({ name: 'world-streaming' });

const WORLD_STREAMING_KEY = defineResource<StreamingDriver>('WorldStreaming');

/** Collects anchor positions from `GlobalTransform` and advances streaming once per update. */
export const WorldStreamingUpdate: System<readonly []> = defineSystem({
  name: 'world-streaming-update',
  queries: [],
  fn: (world) => {
    if (!world.hasResource(WORLD_STREAMING_KEY)) return;
    const driver = world.getResource(WORLD_STREAMING_KEY);
    const anchors = world.query({ read: [GlobalTransform], with: [StreamingAnchor] });
    let count = 0;
    if (anchors.ok) {
      for (const span of anchors.value.spans().unwrap()) {
        const matrices = span.get(GlobalTransform).world;
        if (driver.positions.length < (count + span.length) * 3) {
          const grown = new Float32Array(Math.max(driver.positions.length * 2, span.length * 3));
          grown.set(driver.positions.subarray(0, count * 3));
          driver.positions = grown;
        }
        for (let row = 0; row < span.length; row++) {
          driver.positions[count * 3] = matrices[row * 16 + 12] as number;
          driver.positions[count * 3 + 1] = matrices[row * 16 + 13] as number;
          driver.positions[count * 3 + 2] = matrices[row * 16 + 14] as number;
          count++;
        }
      }
    }
    driver.streaming.update(driver.positions.subarray(0, count * 3));
  },
});

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    worldStreaming: WorldStreaming;
  }
}

/**
 * Streams one partition around every `StreamingAnchor` in the World realm. Provides
 * `worldStreaming` for inspection. Deactivating the plugin unloads its cells.
 */
export function worldStreamingPlugin(options: Omit<WorldStreamingOptions, 'levels'>): Plugin {
  return {
    name: 'world-streaming',
    inject: ['world', 'levels'],
    provide: 'worldStreaming',
    apply(ctx) {
      const world = ctx.world;
      const created = createWorldStreaming({ ...options, levels: ctx.levels });
      if (!created.ok) throw created.error;
      const streaming = created.value;
      ctx.provide('worldStreaming', streaming);
      ctx.effect(() => {
        world.insertResource(WORLD_STREAMING_KEY, { streaming, positions: new Float32Array(12) });
        world.addSystems(Update, WorldStreamingSet, [WorldStreamingUpdate]).unwrap();
        return () => {
          world.removeSystem(Update, WorldStreamingUpdate);
          world.removeResource(WORLD_STREAMING_KEY);
          void streaming.close();
        };
      }, 'world-streaming/update');
    },
  };
}

import { defineSystem, Update } from '@forgeax/engine-ecs';
import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { PropagateTransforms } from '@forgeax/engine-scene';
import { AUDIO_ENGINE_RESOURCE_KEY, AudioSource } from './audio-backend.js';
import { AudioTickOrder, audioTickSystem } from './plugin-factory.js';

/** Fine-grained plugin registering audio bus/source core state and playback tick without spatial listener sync. */
export const audioCorePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.audio.core',
    displayName: 'Audio Core',
    realm: 'world',
    origin: 'engine',
    summary: 'Audio bus graph, AudioSource component, and playback tick core.',
  },
  {
    name: 'forgeax.audio.core',
    inject: ['world', 'audio'],
    apply(ctx) {
      const world = ctx.world;
      const backend = ctx.audio;
      if (backend === undefined) throw new Error('Cordis activated audio.core without a provider');
      ctx.effect(() => {
        const lease = world.components.register(AudioSource).unwrap();
        return () => lease.dispose();
      }, 'audio/core/components');
      ctx.effect(() => {
        world.insertResource(AUDIO_ENGINE_RESOURCE_KEY, backend);
        return () => {
          world.removeResource(AUDIO_ENGINE_RESOURCE_KEY);
        };
      }, 'audio/core/resource');
      ctx.effect(() => {
        const tick = defineSystem({
          sets: [AudioTickOrder],
          name: 'audio-tick',
          after: [PropagateTransforms],
          queries: [],
          fn: () => {
            audioTickSystem(world, backend);
          },
        });
        world.addSystem(Update, tick).unwrap();
        return () => {
          world.removeSystem(Update, tick);
        };
      }, 'audio/core/tick');
    },
  },
);

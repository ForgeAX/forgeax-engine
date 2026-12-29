import { defineSystem, Update } from '@forgeax/engine-ecs';
import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { GlobalTransform, PropagateTransforms } from '@forgeax/engine-scene';
import { AudioListener } from './audio-backend.js';
import { listenerPoseFromWorldMatrix } from './plugin-factory.js';

/** Fine-grained plugin registering 3D listener spatialization sync (equalpower / HRTF). */
export const spatialAudioPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.audio.spatial',
    displayName: 'Spatial Audio',
    realm: 'world',
    dependsOn: ['forgeax.audio.core'],
    origin: 'engine',
    summary: '3D listener and source pose spatialization sync (equalpower / HRTF).',
  },
  {
    name: 'forgeax.audio.spatial',
    inject: ['world', 'audio'],
    apply(ctx) {
      const world = ctx.world;
      const backend = ctx.audio;
      if (backend === undefined) {
        throw new Error('Cordis activated audio.spatial without a provider');
      }
      ctx.effect(() => {
        const lease = world.components.register(AudioListener).unwrap();
        return () => lease.dispose();
      }, 'audio/spatial/components');
      ctx.effect(() => {
        const listenerSync = defineSystem({
          name: 'audio-listener-sync',
          after: [PropagateTransforms],
          queries: [],
          fn: () => {
            const listeners = world.query({ read: [GlobalTransform], with: [AudioListener] });
            if (!listeners.ok) return;
            for (const span of listeners.value.spans().unwrap()) {
              if (span.length === 0) continue;
              const matrix = span.get(GlobalTransform).world.subarray(0, 16);
              backend.setListenerPose(listenerPoseFromWorldMatrix(matrix));
              return;
            }
          },
        });
        world.addSystem(Update, listenerSync).unwrap();
        return () => {
          world.removeSystem(Update, listenerSync);
        };
      }, 'audio/spatial/listener-sync');
    },
  },
);

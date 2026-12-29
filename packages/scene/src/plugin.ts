import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { registerCoreSceneComponents, registerMobilityStaticMoved } from './hierarchy-plugin';
import { registerPropagateTransforms } from './systems/propagate-transforms';

export function scenePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.scene',
      displayName: 'Scene Graph',
      realm: 'world',
      tier: 'kernel',
      dependsOn: ['forgeax.ecs.world'],
      origin: 'engine',
      summary: 'Registers core scene components, transform propagation, and mobility checks.',
    },
    {
      name: 'scene',
      inject: ['world'],
      apply(ctx) {
        ctx.effect(() => registerCoreSceneComponents(ctx.world), 'scene/components');
        ctx.effect(() => registerPropagateTransforms(ctx.world), 'scene/propagate-transforms');
        ctx.effect(() => registerMobilityStaticMoved(ctx.world), 'scene/mobility-static-moved');
      },
    },
  );
}

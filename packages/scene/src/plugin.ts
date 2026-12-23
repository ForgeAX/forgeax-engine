import type { Plugin } from '@forgeax/engine-plugin/core';
import { registerCoreSceneComponents, registerMobilityStaticMoved } from './hierarchy-plugin';
import { registerPropagateTransforms } from './systems/propagate-transforms';

export function scenePlugin(): Plugin {
  return {
    name: 'scene',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerCoreSceneComponents(ctx.world), 'scene/components');
      ctx.effect(() => registerPropagateTransforms(ctx.world), 'scene/propagate-transforms');
      ctx.effect(() => registerMobilityStaticMoved(ctx.world), 'scene/mobility-static-moved');
    },
  };
}

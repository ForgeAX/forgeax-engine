import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { MorphWeights } from '@forgeax/engine-scene';

/** Fine-grained plugin registering the MorphWeights component schema for morph-target animation. */
export const morphAnimationPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.animation.morph',
    displayName: 'Morph Target Animation',
    realm: 'world',
    origin: 'engine',
    summary: 'Morph target weight component schema registration.',
  },
  {
    name: 'forgeax.animation.morph',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => {
        const lease = ctx.world.components.register(MorphWeights).unwrap();
        return () => lease.dispose();
      }, 'animation/morph');
    },
  },
);

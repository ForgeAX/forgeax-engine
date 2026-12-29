import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { skeletalMotionPlugin } from './skeletal-motion.js';

/** Options controlling skeletal animation physics coupling. */
export interface SkeletalAnimationPluginOptions {
  readonly physics?: boolean;
}

/** Fine-grained plugin registering skeletal hierarchy pose blending, springs, and physical bones. */
export const skeletalAnimationPlugin: DescribedPlugin<
  Plugin.Object<SkeletalAnimationPluginOptions | undefined>
> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.animation.skeletal',
    displayName: 'Skeletal Animation',
    realm: 'world',
    origin: 'engine',
    summary: 'Skeletal hierarchy pose blending, spring chains, and physical bone motion.',
  },
  {
    name: 'forgeax.animation.skeletal',
    inject: ['world'],
    async apply(ctx, options) {
      await ctx.plugin(skeletalMotionPlugin(options));
    },
  },
);

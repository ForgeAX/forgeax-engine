import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { type AnimationPlaybackOptions, animationPlugin } from './plugin.js';

/** Fine-grained plugin registering keyframe clip playback components and advance system. */
export const animationClipPlugin: DescribedPlugin<
  Plugin.Object<AnimationPlaybackOptions | undefined>
> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.animation.clip',
    displayName: 'Animation Clip Playback',
    realm: 'world',
    origin: 'engine',
    summary: 'Keyframe animation clip player components and playback scheduling.',
  },
  {
    name: 'forgeax.animation.clip',
    inject: ['world'],
    async apply(ctx, options) {
      await ctx.plugin(animationPlugin(options));
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import type {} from '../graph/render-plugin-host.js';

import { createSmaaKernelFeature } from '../pipeline/features/smaa-feature.js';

export const smaaPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.smaa',
    displayName: 'Subpixel Morphological Anti-Aliasing (SMAA)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.smaa',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('smaa', createSmaaKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.smaa');
    },
  },
);

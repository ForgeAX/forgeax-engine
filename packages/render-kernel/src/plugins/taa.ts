import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createTaaKernelFeature } from '@forgeax/engine-shader/feature-taa';
import type {} from '../graph/render-plugin-host.js';

export const taaPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.taa',
    displayName: 'Temporal Anti-Aliasing (TAA)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.taa',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('taa', createTaaKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.taa');
    },
  },
);

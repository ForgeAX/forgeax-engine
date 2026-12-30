import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createProjectedDecalKernelFeature } from '@forgeax/engine-shader/feature-decals';
import type {} from '../graph/render-plugin-host.js';

export const decalsPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.decals',
    displayName: 'Projected Decals',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.decals',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('decals', createProjectedDecalKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.decals');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createBakedFieldKernelFeature } from '@forgeax/engine-shader/feature-baked-field';
import type {} from '../graph/render-plugin-host.js';

export const bakedFieldPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.baked-field',
    displayName: 'Baked Lighting Field',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.baked-field',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('baked-field', createBakedFieldKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.baked-field');
    },
  },
);

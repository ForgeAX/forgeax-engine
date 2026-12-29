import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import type {} from '../graph/render-plugin-host.js';

export const cloudsPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.clouds',
    displayName: 'Volumetric Clouds',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.clouds',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('clouds', { enabled: true });
      ctx.renderSlots.markPluginInstalled('forgeax.render.clouds');
    },
  },
);

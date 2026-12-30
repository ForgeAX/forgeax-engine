import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createSsgiKernelFeature } from '@forgeax/engine-shader/feature-ssgi';
import type {} from '../graph/render-plugin-host.js';

export const ssgiPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.ssgi',
    displayName: 'Screen-Space Global Illumination (SSGI)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
    fallbackGroup: 'gi',
    priority: 50,
  },
  {
    name: 'forgeax.render.ssgi',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('ssgi', createSsgiKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.ssgi');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createDebugDrawKernelFeature } from '@forgeax/engine-shader/feature-debug-draw';
import type {} from '../graph/render-plugin-host.js';

export const debugDrawPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.debug-draw',
    displayName: 'Immediate Debug Draw Overlay',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.debug-draw',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('debug-draw', createDebugDrawKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.debug-draw');
    },
  },
);

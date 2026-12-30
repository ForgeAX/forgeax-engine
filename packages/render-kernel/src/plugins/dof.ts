import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createDepthOfFieldKernelFeature } from '@forgeax/engine-shader/feature-dof';
import type {} from '../graph/render-plugin-host.js';

export const dofPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.dof',
    displayName: 'Depth of Field',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.dof',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('dof', createDepthOfFieldKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.dof');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createTsrKernelFeature } from '@forgeax/engine-shader/srp-tsr';
import type {} from '../graph/render-plugin-host.js';

export const tsrPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.tsr',
    displayName: 'Temporal Super Resolution (TSR)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
  },
  {
    name: 'forgeax.render.tsr',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('tsr', createTsrKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.tsr');
    },
  },
);

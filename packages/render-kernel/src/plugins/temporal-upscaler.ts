import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createTemporalUpscalerKernelFeature } from '@forgeax/engine-shader/feature-temporal-upscaler';
import type {} from '../graph/render-plugin-host.js';

export const temporalUpscalerPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.temporal-upscaler',
    displayName: 'Temporal Upscaler',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
  },
  {
    name: 'forgeax.render.temporal-upscaler',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('temporal-upscaler', createTemporalUpscalerKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.temporal-upscaler');
    },
  },
);

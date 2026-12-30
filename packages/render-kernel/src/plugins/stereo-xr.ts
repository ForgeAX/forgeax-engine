import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createStereoCompositeKernelFeature } from '@forgeax/engine-shader/feature-stereo-xr';
import type {} from '../graph/render-plugin-host.js';

export const stereoXrPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.stereo-xr',
    displayName: 'Stereo XR Composite',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'xr'],
  },
  {
    name: 'forgeax.render.stereo-xr',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('stereo-xr', createStereoCompositeKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.stereo-xr');
    },
  },
);

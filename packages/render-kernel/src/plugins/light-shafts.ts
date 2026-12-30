import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  createLightShaftBloomKernelFeature,
  createLightShaftOcclusionKernelFeature,
} from '@forgeax/engine-shader/feature-light-shafts';
import type {} from '../graph/render-plugin-host.js';

export const lightShaftsPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.light-shafts',
    displayName: 'Light Shafts',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.light-shafts',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('light-shafts', {
        createOcclusionFeature: createLightShaftOcclusionKernelFeature,
        createBloomFeature: createLightShaftBloomKernelFeature,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.light-shafts');
    },
  },
);

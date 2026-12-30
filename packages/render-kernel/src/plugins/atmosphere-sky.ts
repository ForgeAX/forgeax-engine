import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  createAtmosphereSkyKernelFeature,
  createOpaqueFogShaderCache,
} from '@forgeax/engine-shader/feature-atmosphere-sky';
import type {} from '../graph/render-plugin-host.js';

export const atmosphereSkyPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.atmosphere-sky',
    displayName: 'Physical Atmosphere & Sky',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.atmosphere-sky',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('atmosphere-sky', {
        createFeature: createAtmosphereSkyKernelFeature,
        createOpaqueFogShaderCache,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.atmosphere-sky');
    },
  },
);

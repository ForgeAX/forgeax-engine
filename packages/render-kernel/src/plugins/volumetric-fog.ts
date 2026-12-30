import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createFroxelVolumetricFogFeature } from '@forgeax/engine-shader/feature-volumetric-fog';
import type {} from '../graph/render-plugin-host.js';

export const volumetricFogPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.volumetric-fog',
    displayName: 'Froxel Volumetric Fog',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
  },
  {
    name: 'forgeax.render.volumetric-fog',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('volumetric-fog', createFroxelVolumetricFogFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.volumetric-fog');
    },
  },
);

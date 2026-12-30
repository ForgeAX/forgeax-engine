import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createPointsLinesKernelFeature } from '@forgeax/engine-shader/feature-points-lines';
import type {} from '../graph/render-plugin-host.js';

export const pointsLinesPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.points-lines',
    displayName: 'Points & Lines Primitives',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.points-lines',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('points-lines', createPointsLinesKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.points-lines');
    },
  },
);

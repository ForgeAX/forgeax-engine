import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createMorphGeometryKernelFeature } from '@forgeax/engine-shader/feature-morph-geometry';
import type {} from '../graph/render-plugin-host.js';

export const morphGeometryPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.morph-geometry',
    displayName: 'Morph Target Geometry',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.morph-geometry',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('morph-geometry', createMorphGeometryKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.morph-geometry');
    },
  },
);

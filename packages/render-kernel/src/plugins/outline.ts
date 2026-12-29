import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import type {} from '../graph/render-plugin-host.js';

import { createOutlineKernelFeature } from '../pipeline/features/outline-feature.js';

export const outlinePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.outline',
    displayName: 'Object Outline',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.outline',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('outline', createOutlineKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.outline');
    },
  },
);

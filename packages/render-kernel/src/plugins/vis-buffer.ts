import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addVisibilityBufferGBufferPasses,
  VisibilityBufferController,
} from '@forgeax/engine-shader/feature-vis-buffer';
import type {} from '../graph/render-plugin-host.js';

export const visBufferPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.vis-buffer',
    displayName: 'Visibility Buffer',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
  },
  {
    name: 'forgeax.render.vis-buffer',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('vis-buffer', {
        enabled: true,
        addGBufferPasses: addVisibilityBufferGBufferPasses,
        createController: (kernel, assets) => new VisibilityBufferController(kernel, assets),
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.vis-buffer');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addVirtualShadowMapDebugViewportPass,
  addVirtualShadowMapPasses,
  RendererVirtualShadowMapState,
  resolveVirtualShadowMapTopologyOverlay,
} from '@forgeax/engine-shader/feature-vsm';
import type {} from '../graph/render-plugin-host.js';

export const vsmPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.vsm',
    displayName: 'Virtual Shadow Maps (VSM)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
    fallbackGroup: 'shadows',
    priority: 100,
  },
  {
    name: 'forgeax.render.vsm',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('vsm', {
        enabled: true,
        createRendererState: (kernel, assets) => new RendererVirtualShadowMapState(kernel, assets),
        addPasses: addVirtualShadowMapPasses,
        addDebugViewportPass: addVirtualShadowMapDebugViewportPass,
        resolveTopologyOverlay: resolveVirtualShadowMapTopologyOverlay,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.vsm');
    },
  },
);

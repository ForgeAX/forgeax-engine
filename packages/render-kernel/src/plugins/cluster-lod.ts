import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import type {} from '../graph/render-plugin-host.js';

export const clusterLodPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.cluster-lod',
    displayName: 'Cluster LOD Streaming & Selection',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
  },
  {
    name: 'forgeax.render.cluster-lod',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('cluster-lod', { enabled: true });
      ctx.renderSlots.markPluginInstalled('forgeax.render.cluster-lod');
    },
  },
);

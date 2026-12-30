import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addClusterLodDebugRasterPass,
  addClusterLodSelectPass,
  addGeometryRoutingDebugPass,
  buildClusterVisibilityViewportWgsl,
  RendererClusterLodState,
  resolveClusterLodTopologyOverlay,
} from '@forgeax/engine-shader/feature-cluster-lod';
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
      ctx.renderSlots.register('cluster-lod', {
        enabled: true,
        createRendererState: (kernel, assets, supportsGpu) =>
          new RendererClusterLodState(kernel, assets, supportsGpu),
        addSelectPass: addClusterLodSelectPass,
        addDebugRasterPass: addClusterLodDebugRasterPass,
        addGeometryRoutingDebugPass: addGeometryRoutingDebugPass,
        resolveTopologyOverlay: resolveClusterLodTopologyOverlay,
        buildClusterVisibilityViewportWgsl,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.cluster-lod');
    },
  },
);

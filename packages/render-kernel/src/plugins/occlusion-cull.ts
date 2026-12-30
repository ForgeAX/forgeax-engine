import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createOcclusionCullKernelFeature } from '@forgeax/engine-shader/feature-occlusion-cull';
import type {} from '../graph/render-plugin-host.js';

export const occlusionCullPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.occlusion-cull',
    displayName: 'GPU Occlusion Culling',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'compute'],
    dependsOn: ['forgeax.render.hzb'],
  },
  {
    name: 'forgeax.render.occlusion-cull',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('occlusion-cull', createOcclusionCullKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.occlusion-cull');
    },
  },
);

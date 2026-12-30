import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  createGtaoKernelFeature,
  createKernelScreenAoShaders,
  WGSL_KERNEL_SSAO_FULL_DEPTH,
} from '@forgeax/engine-shader/feature-gtao';
import type {} from '../graph/render-plugin-host.js';

export const ssaoPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.ssao',
    displayName: 'Screen-Space Ambient Occlusion (SSAO / GTAO)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
    dependsOn: ['forgeax.render.hzb'],
  },
  {
    name: 'forgeax.render.ssao',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('ssao', {
        createFeature: createGtaoKernelFeature,
        createScreenAoShaders: createKernelScreenAoShaders,
        ssaoFullDepthWgsl: WGSL_KERNEL_SSAO_FULL_DEPTH,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.ssao');
    },
  },
);

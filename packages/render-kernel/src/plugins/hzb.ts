import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addKernelDepthPyramidPasses,
  createDepthPyramidKernelFeature,
  createKernelDepthPyramidShaders,
  destroyKernelDepthPyramidShaders,
  extractProjectionNearFar,
  WGSL_KERNEL_HZB_REDUCE,
  WGSL_KERNEL_HZB_SEED,
  WGSL_KERNEL_HZB_SEED_MSAA,
} from '@forgeax/engine-shader/feature-hzb';
import type {} from '../graph/render-plugin-host.js';

export const hzbPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.hzb',
    displayName: 'Hierarchical Z-Buffer (HZB)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.hzb',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('hzb', {
        createFeature: createDepthPyramidKernelFeature,
        createShaders: createKernelDepthPyramidShaders,
        destroyShaders: destroyKernelDepthPyramidShaders,
        addDepthPyramidPasses: addKernelDepthPyramidPasses,
        extractProjectionNearFar,
        hzbCoreWgsl: {
          seed: WGSL_KERNEL_HZB_SEED,
          seedMsaa: WGSL_KERNEL_HZB_SEED_MSAA,
          reduce: WGSL_KERNEL_HZB_REDUCE,
        },
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.hzb');
    },
  },
);

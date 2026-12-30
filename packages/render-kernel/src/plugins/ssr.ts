import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addKernelDeferredSsrPasses,
  addKernelSsrSceneColorHistoryCapturePass,
  createKernelDeferredSsrShaders,
  createSsrKernelFeature,
  importKernelForwardInlineSsrHistory,
  packSsrViewUbo,
  WGSL_KERNEL_SSR_HISTORY_COPY,
} from '@forgeax/engine-shader/feature-ssr';
import type {} from '../graph/render-plugin-host.js';

export const ssrPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.ssr',
    displayName: 'Screen-Space Reflections (SSR)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
    dependsOn: ['forgeax.render.hzb'],
  },
  {
    name: 'forgeax.render.ssr',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('ssr', {
        createFeature: createSsrKernelFeature,
        createDeferredSsrShaders: createKernelDeferredSsrShaders,
        addDeferredSsrPasses: addKernelDeferredSsrPasses,
        addSceneColorHistoryCapturePass: addKernelSsrSceneColorHistoryCapturePass,
        importForwardInlineSsrHistory: importKernelForwardInlineSsrHistory,
        packSsrViewUbo,
        ssrHistoryCopyWgsl: WGSL_KERNEL_SSR_HISTORY_COPY,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.ssr');
    },
  },
);

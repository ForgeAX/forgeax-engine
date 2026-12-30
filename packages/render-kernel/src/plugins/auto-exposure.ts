import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addLocalExposurePasses,
  createAutoExposureKernelFeature,
  LocalExposureResources,
} from '@forgeax/engine-shader/feature-auto-exposure';
import type {} from '../graph/render-plugin-host.js';

export const autoExposurePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.auto-exposure',
    displayName: 'Auto Exposure / Histogram Adaptation',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.auto-exposure',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('auto-exposure', {
        createFeature: createAutoExposureKernelFeature,
        addLocalExposurePasses,
        createLocalExposureResources: (assets) => new LocalExposureResources(assets),
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.auto-exposure');
    },
  },
);

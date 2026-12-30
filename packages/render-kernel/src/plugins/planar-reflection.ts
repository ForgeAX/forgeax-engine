import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  createPlanarMipDownsampleShader,
  createPlanarReflectionKernelFeature,
  PLANAR_DEPTH_PREFILTER_WGSL,
  recordPlanarPrefilterMipPasses,
} from '@forgeax/engine-shader/feature-planar-reflection';
import type {} from '../graph/render-plugin-host.js';

export const planarReflectionPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.planar-reflection',
    displayName: 'Planar Reflection',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.planar-reflection',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('planar-reflection', {
        createFeature: createPlanarReflectionKernelFeature,
        createMipDownsampleShader: createPlanarMipDownsampleShader,
        recordPrefilterMipPasses: recordPlanarPrefilterMipPasses,
        depthPrefilterWgsl: PLANAR_DEPTH_PREFILTER_WGSL,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.planar-reflection');
    },
  },
);

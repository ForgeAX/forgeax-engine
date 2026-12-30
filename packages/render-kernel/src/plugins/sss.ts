import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createSubsurfaceScatterKernelFeature } from '@forgeax/engine-shader/feature-sss';
import type {} from '../graph/render-plugin-host.js';

export const sssPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.sss',
    displayName: 'Subsurface Scattering',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.sss',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('sss', createSubsurfaceScatterKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.sss');
    },
  },
);

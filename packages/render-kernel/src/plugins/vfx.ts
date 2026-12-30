import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createVfxKernelFeature } from '@forgeax/engine-shader/feature-vfx';
import type {} from '../graph/render-plugin-host.js';

export const vfxRenderPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.vfx',
    displayName: 'GPU VFX Renderer',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.vfx',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('vfx', createVfxKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.vfx');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createCapsuleShadowKernelFeature } from '@forgeax/engine-shader/feature-capsule-shadow';
import type {} from '../graph/render-plugin-host.js';

export const capsuleShadowPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.capsule-shadow',
    displayName: 'Capsule Shadows',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.capsule-shadow',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('capsule-shadow', createCapsuleShadowKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.capsule-shadow');
    },
  },
);

import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addStandardTypedShadowPasses,
  createForwardDirectionalShadowRouteAShaders,
  createForwardScreenDataShaders,
  evaluateTypedShadowFrameCache,
  importTypedShadowArrayTargets,
  KernelTypedShadowArrayPool,
  WGSL_FORWARD_SHADOW_PROJECTION,
} from '@forgeax/engine-shader/feature-csm-shadow';
import type {} from '../graph/render-plugin-host.js';

/** Pure-ESM Cordis plugin supplying Reverse-Z CSM/Spot/Point typed-array shadow passes and cache. */
export const csmShadowPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.csm-shadow',
    displayName: 'Cascaded & Typed-Array Shadows (CSM / Spot / Point)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.csm-shadow',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('csm-shadow', {
        addTypedShadowPasses: addStandardTypedShadowPasses,
        importTypedShadowTargets: importTypedShadowArrayTargets,
        evaluateTypedShadowFrameCache,
        createTypedShadowArrayPool: () => new KernelTypedShadowArrayPool(),
        forwardShadowProjectionWgsl: WGSL_FORWARD_SHADOW_PROJECTION,
        createForwardRouteAShaders: createForwardDirectionalShadowRouteAShaders,
        createForwardRouteBShaders: createForwardScreenDataShaders,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.csm-shadow');
    },
  },
);

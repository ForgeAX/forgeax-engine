import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addDeferredForwardOnlyGbufferPass,
  addDeferredForwardOpaquePass,
  addDeferredGBufferPass,
  addDeferredLightingPass,
  addDeferredSceneDataPass,
  buildKernelDeferredLightingWgsl,
} from '@forgeax/engine-shader/srp-deferred';
import type {} from '../graph/render-plugin-host.js';

/** Pure-ESM Cordis plugin supplying Deferred G-Buffer, Deferred Lighting, and SceneData passes. */
export const deferredPipelinePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.deferred',
    displayName: 'Deferred G-Buffer & Lighting Pipeline',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.deferred',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('deferred', {
        addGBufferPass: addDeferredGBufferPass,
        addLightingPass: addDeferredLightingPass,
        addForwardOpaquePass: addDeferredForwardOpaquePass,
        addForwardOnlyGbufferPass: addDeferredForwardOnlyGbufferPass,
        addSceneDataPass: addDeferredSceneDataPass,
        buildDeferredLightingWgsl: buildKernelDeferredLightingWgsl,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.deferred');
    },
  },
);

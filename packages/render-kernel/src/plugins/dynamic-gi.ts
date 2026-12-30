import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  buildCustomRtHitEvalWgsl,
  buildCustomRtWpoDeformWgsl,
  createDynamicGiKernelFeature,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS,
  SC_CARDS_3D_VIS_WGSL,
  WGSL_HWRT_DIR_SHADOW_FILTER,
  WGSL_HWRT_DIR_SHADOW_TRACE,
} from '@forgeax/engine-shader/feature-dynamic-gi';
import type {} from '../graph/render-plugin-host.js';

export const dynamicGiPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.dynamic-gi',
    displayName: 'Hybrid Hardware Ray-Traced GI',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'ray-query'],
    fallbackGroup: 'gi',
    priority: 100,
  },
  {
    name: 'forgeax.render.dynamic-gi',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('dynamic-gi', {
        createFeature: createDynamicGiKernelFeature,
        surfaceCacheDebugWgsl: {
          common: DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/common'],
          directCommon:
            DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-common'],
          cards3dVis: SC_CARDS_3D_VIS_WGSL,
        },
        hwrtDirShadowWgsl: {
          trace: WGSL_HWRT_DIR_SHADOW_TRACE,
          filter: WGSL_HWRT_DIR_SHADOW_FILTER,
        },
        customRtBuilders: {
          buildHitEval: buildCustomRtHitEvalWgsl,
          buildWpoDeform: buildCustomRtWpoDeformWgsl,
        },
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.dynamic-gi');
    },
  },
);

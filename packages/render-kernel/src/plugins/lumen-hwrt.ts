import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  buildCustomRtHitEvalWgsl,
  buildCustomRtWpoDeformWgsl,
  createLumenHwrtKernelFeature,
  LUMEN_SURFACE_CACHE_WGSL_ASSETS,
  SC_CARDS_3D_VIS_WGSL,
  WGSL_HWRT_DIR_SHADOW_FILTER,
  WGSL_HWRT_DIR_SHADOW_TRACE,
} from '@forgeax/engine-shader/srp-lumen-hwrt';
import type {} from '../graph/render-plugin-host.js';

export const lumenHwrtPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.lumen-hwrt',
    displayName: 'Lumen Hardware Ray-Traced GI',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu', 'ray-query'],
    fallbackGroup: 'gi',
    priority: 100,
  },
  {
    name: 'forgeax.render.lumen-hwrt',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('lumen-hwrt', {
        createFeature: createLumenHwrtKernelFeature,
        surfaceCacheDebugWgsl: {
          common: LUMEN_SURFACE_CACHE_WGSL_ASSETS['lumen/surface-cache/common'],
          directCommon: LUMEN_SURFACE_CACHE_WGSL_ASSETS['lumen/surface-cache/direct-common'],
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
      ctx.renderSlots.markPluginInstalled('forgeax.render.lumen-hwrt');
    },
  },
);

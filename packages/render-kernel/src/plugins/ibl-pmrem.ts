import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  computeEnvPmremMipCount,
  IBL_PREFILTER_PMREM_WGSL,
  pmremCubeUvExtent,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
} from '@forgeax/engine-shader/feature-ibl-pmrem';
import type {} from '../graph/render-plugin-host.js';

/** Pure-ESM Cordis plugin supplying GGX PMREM prefiltering WGSL and CPU equirect fallback. */
export const iblPmremPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.ibl-pmrem',
    displayName: 'IBL & PMREM Environment Prefiltering',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.ibl-pmrem',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('ibl-pmrem', {
        prefilterEnvironmentCubemapRgb32f,
        prefilterEnvironmentCubemapRgba16f,
        computeEnvPmremMipCount,
        pmremCubeUvExtent,
        iblPrefilterPmremWgsl: IBL_PREFILTER_PMREM_WGSL,
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.ibl-pmrem');
    },
  },
);

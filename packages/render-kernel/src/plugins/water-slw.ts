import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { SSR_HIT_COLOR_DOWNSAMPLE_WGSL } from '@forgeax/engine-shader/feature-ssr';
import {
  WATER_REFLECTION_COMPOSITE_WGSL,
  WATER_SSR_TRACE_COMPACT_TILED_WGSL,
  WATER_SSR_TRACE_FULL_TILED_WGSL,
  WATER_TILE_CLASSIFY_WGSL,
} from '@forgeax/engine-shader/feature-water';
import type {} from '../graph/render-plugin-host.js';
import { createKernelWaterSlwShaders } from '../render-paths/stages/targets.js';

export const waterSlwPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.water-slw',
    displayName: 'Single-Layer Water Deferred Reflection',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.water-slw',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('water-slw', {
        createShaders: (assets, hdrFormat) =>
          createKernelWaterSlwShaders(assets, hdrFormat, {
            tileClassify: WATER_TILE_CLASSIFY_WGSL,
            ssrTraceFull: WATER_SSR_TRACE_FULL_TILED_WGSL,
            ssrTraceCompact: WATER_SSR_TRACE_COMPACT_TILED_WGSL,
            reflectionComposite: WATER_REFLECTION_COMPOSITE_WGSL,
            hitColorDownsample: SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
          }),
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.water-slw');
    },
  },
);

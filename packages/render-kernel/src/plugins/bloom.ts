import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  BLOOM_DOWNSAMPLE_4_WGSL,
  buildBloomDownsampleComputeShader,
  WGSL_KERNEL_BLOOM_BLUR_H,
  WGSL_KERNEL_BLOOM_BLUR_V,
  WGSL_KERNEL_BLOOM_EXTRACT_H,
  WGSL_KERNEL_BLOOM_PREFILTER,
} from '@forgeax/engine-shader/feature-bloom';
import {
  addLensFlarePasses,
  LensPostResources,
} from '@forgeax/engine-shader/feature-camera-post-effects';
import type {} from '../graph/render-plugin-host.js';

export const bloomPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.bloom',
    displayName: 'HDR Bloom',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.bloom',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('bloom', {
        enabled: true,
        addLensFlarePasses,
        createLensPostResources: (assets, hdrFormat) => new LensPostResources(assets, hdrFormat),
        bloomWgsl: {
          prefilter: WGSL_KERNEL_BLOOM_PREFILTER,
          extractH: WGSL_KERNEL_BLOOM_EXTRACT_H,
          blurH: WGSL_KERNEL_BLOOM_BLUR_H,
          blurV: WGSL_KERNEL_BLOOM_BLUR_V,
          downsample4: BLOOM_DOWNSAMPLE_4_WGSL,
          buildDownsampleCompute: buildBloomDownsampleComputeShader,
        },
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.bloom');
    },
  },
);

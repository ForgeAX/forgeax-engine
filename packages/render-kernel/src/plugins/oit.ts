import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addStandardOitPasses,
  buildKernel4BglPbrOitWgsl,
  buildKernelUniformPbrOitWgsl,
  createOitAccumulateColorTargets,
  createOitAccumulateDepthStencil,
  createOitCompositeKernelFeature,
  OIT_FRAGMENT_ENTRY,
  OIT_PREMULTIPLIED_FRAGMENT_ENTRY,
  partitionFallbackTransparentOitDraws,
  registerOitCompositeShader,
  WGSL_KERNEL_UNIFORM_UNLIT_OIT,
} from '@forgeax/engine-shader/feature-oit';
import type {} from '../graph/render-plugin-host.js';

export const oitPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.oit',
    displayName: 'Order-Independent Transparency (OIT)',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.oit',
    inject: ['renderSlots'],
    apply(ctx) {
      ctx.renderSlots.register('oit', {
        createFeature: createOitCompositeKernelFeature,
        addStandardOitPasses,
        partitionFallbackTransparentOitDraws,
        oitProviders: {
          build4BglOit: buildKernel4BglPbrOitWgsl,
          buildUniformOit: buildKernelUniformPbrOitWgsl,
          unlitOitWgsl: WGSL_KERNEL_UNIFORM_UNLIT_OIT,
          fragmentEntry: OIT_FRAGMENT_ENTRY,
          premulFragmentEntry: OIT_PREMULTIPLIED_FRAGMENT_ENTRY,
          createAccumulateColorTargets: createOitAccumulateColorTargets,
          createAccumulateDepthStencil: createOitAccumulateDepthStencil,
          registerComposite: registerOitCompositeShader,
        },
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.oit');
    },
  },
);

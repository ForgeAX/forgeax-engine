import {
  SRP_ORDER,
  type SrpFrameContext,
  type SrpGraphSink,
  SrpPipelineComposer,
  type SrpRenderFeature,
} from './index.js';

export interface DeferredPipelineOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly hasTransparent?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Deferred G-Buffer SRP Pipeline composer.
 * G-Buffer -> Opt-in Screen-Space / GI Features -> Deferred Lighting -> Forward Transparent -> Post -> Output.
 */
export function createDeferredPipeline<TGraph extends SrpGraphSink = SrpGraphSink>(
  options: DeferredPipelineOptions<TGraph> = {},
): SrpPipelineComposer<TGraph> {
  const composer = new SrpPipelineComposer<TGraph>('deferred');

  composer.register({
    id: 'deferred-shadow-csm',
    order: SRP_ORDER.SHADOW,
    isEnabled: options.hasDynamicShadows,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-shadow-csm',
        featureId: 'deferred-shadow-csm',
        reads: [],
        writes: ['shadowAtlas'],
      });
    },
  });

  composer.register({
    id: 'deferred-gbuffer',
    order: SRP_ORDER.OPAQUE,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-gbuffer',
        featureId: 'deferred-gbuffer',
        reads: [],
        writes: ['gbufferAlbedo', 'gbufferNormal', 'gbufferMaterial', 'sceneDepth'],
      });
    },
  });

  composer.register({
    id: 'deferred-lighting',
    order: SRP_ORDER.LIGHTING,
    setup(ctx) {
      const reads = ['gbufferAlbedo', 'gbufferNormal', 'gbufferMaterial', 'sceneDepth'];
      if (ctx.resources.shadowAtlas !== undefined) reads.push('shadowAtlas');
      ctx.graph.addPass({
        id: 'standard-deferred-lighting',
        featureId: 'deferred-lighting',
        reads,
        writes: ['sceneColor'],
      });
    },
  });

  composer.register({
    id: 'deferred-forward-transparent',
    order: SRP_ORDER.TRANSPARENT,
    isEnabled: options.hasTransparent,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-forward-transparent',
        featureId: 'deferred-forward-transparent',
        reads: ['sceneDepth'],
        writes: ['sceneColor'],
      });
    },
  });

  composer.register({
    id: 'deferred-tonemap-output',
    order: SRP_ORDER.TONEMAP,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-tonemap-output',
        featureId: 'deferred-tonemap-output',
        reads: ['sceneColor'],
        writes: ['uiTarget'],
      });
    },
  });

  if (options.features) {
    for (const f of options.features) {
      composer.register(f);
    }
  }
  return composer;
}

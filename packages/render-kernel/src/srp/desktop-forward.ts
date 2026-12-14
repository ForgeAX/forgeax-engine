import {
  SRP_ORDER,
  type SrpFrameContext,
  type SrpGraphSink,
  SrpPipelineComposer,
  type SrpRenderFeature,
} from './index.js';

export interface DesktopForwardOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly enablePrepass?: boolean;
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly hasTransparent?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Desktop Forward HDR SRP Pipeline composer.
 * Clean O(Pass) schedule without a coupled monolithic renderer state machine.
 */
export function createDesktopForwardPipeline<TGraph extends SrpGraphSink = SrpGraphSink>(
  options: DesktopForwardOptions<TGraph> = {},
): SrpPipelineComposer<TGraph> {
  const composer = new SrpPipelineComposer<TGraph>('desktop-forward');

  composer.register({
    id: 'forward-shadow-csm',
    order: SRP_ORDER.SHADOW,
    isEnabled: options.hasDynamicShadows,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-shadow-csm',
        featureId: 'forward-shadow-csm',
        reads: [],
        writes: ['shadowAtlas'],
      });
    },
  });

  if (options.enablePrepass) {
    composer.register({
      id: 'forward-depth-prepass',
      order: SRP_ORDER.PREPASS,
      setup(ctx) {
        ctx.graph.addPass({
          id: 'standard-depth-prepass',
          featureId: 'forward-depth-prepass',
          reads: [],
          writes: ['sceneDepth'],
        });
      },
    });
  }

  composer.register({
    id: 'forward-opaque',
    order: SRP_ORDER.OPAQUE,
    setup(ctx) {
      const reads: string[] = [];
      if (ctx.resources.shadowAtlas !== undefined) reads.push('shadowAtlas');
      if (options.enablePrepass) reads.push('sceneDepth');
      ctx.graph.addPass({
        id: 'standard-forward-opaque',
        featureId: 'forward-opaque',
        reads,
        writes: ['sceneColor', 'sceneDepth'],
      });
    },
  });

  composer.register({
    id: 'forward-transparent',
    order: SRP_ORDER.TRANSPARENT,
    isEnabled: options.hasTransparent,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-forward-transparent',
        featureId: 'forward-transparent',
        reads: ['sceneDepth'],
        writes: ['sceneColor'],
      });
    },
  });

  composer.register({
    id: 'forward-tonemap-output',
    order: SRP_ORDER.TONEMAP,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-tonemap-output',
        featureId: 'forward-tonemap-output',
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

import {
  SRP_ORDER,
  type SrpFrameContext,
  type SrpGraphSink,
  SrpPipelineComposer,
  type SrpRenderFeature,
} from './index.js';

export interface Mobile1PassForwardOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  /** Skip shadow rasterization when cached static shadow atlas is valid. */
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  /** True when native kernel supports TBDR on-chip fused background + Vello UI (`supportsFusedNativeUiBg`). */
  readonly fusedNativeUiBg?: boolean;
  /** Optional opt-in features (e.g. custom overlays or water). */
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Mobile 1-Pass Forward LDR SRP Pipeline composer.
 *
 * Designed for TBDR mobile GPUs (Apple A-series, Mali, Adreno):
 * - Single `standard-forward-direct` pass with inline ACES/sRGB + per-material `toneMapped`.
 * - Fused TBDR on-chip `vello-native-ui-fused` pass eliminates `standard-present-copy`
 *   and saves ~24–28 MB/frame of full-resolution swapchain DRAM round-trips.
 */
export function createMobile1PassForwardPipeline<TGraph extends SrpGraphSink = SrpGraphSink>(
  options: Mobile1PassForwardOptions<TGraph> = {},
): SrpPipelineComposer<TGraph> {
  const fusedUi = options.fusedNativeUiBg ?? true;
  const composer = new SrpPipelineComposer<TGraph>('mobile-1pass-forward');

  if (options.hasDynamicShadows) {
    const checkShadows = options.hasDynamicShadows;
    composer.register({
      id: 'mobile-shadow-csm',
      order: SRP_ORDER.SHADOW,
      isEnabled: checkShadows,
      setup(ctx) {
        ctx.graph.addPass({
          id: 'standard-shadow-csm-0',
          featureId: 'mobile-shadow-csm',
          reads: [],
          writes: ['shadowAtlas'],
        });
      },
    });
  }

  composer.register({
    id: 'mobile-forward-direct',
    order: SRP_ORDER.OPAQUE,
    setup(ctx) {
      ctx.graph.addPass({
        id: 'standard-forward-direct',
        featureId: 'mobile-forward-direct',
        reads: ctx.resources.shadowAtlas !== undefined ? ['shadowAtlas'] : [],
        writes: ['sceneColor', 'sceneDepth'],
      });
    },
  });

  if (fusedUi) {
    composer.register({
      id: 'mobile-native-ui-fused',
      order: SRP_ORDER.UI_COMPOSITE,
      setup(ctx) {
        ctx.graph.addPass({
          id: 'vello-native-ui-fused',
          featureId: 'mobile-native-ui-fused',
          reads: ['sceneColor'],
          writes: ['uiTarget'],
        });
      },
    });
  } else {
    composer.register({
      id: 'mobile-present-copy',
      order: SRP_ORDER.TONEMAP,
      setup(ctx) {
        ctx.graph.addPass({
          id: 'standard-present-copy',
          featureId: 'mobile-present-copy',
          reads: ['sceneColor'],
          writes: ['uiTarget'],
        });
      },
    });
  }

  if (options.features) {
    for (const f of options.features) {
      composer.register(f);
    }
  }
  return composer;
}

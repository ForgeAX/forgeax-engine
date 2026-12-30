import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import {
  addDirectMergedScenePass,
  addOpaqueScenePass,
  type KernelStandardGraphTopology,
  shouldPreservePreOpaqueAtmosphereSky,
} from '@forgeax/engine-shader/kernel-frame';
import type {
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderPipeline,
} from '../graph/types.js';
import {
  createRenderPathGraphContext,
  RENDER_PATH_ORDER,
  RenderPathComposer,
  type RenderPathFeature,
  type RenderPathFrameContext,
  type RenderPathGraphSink,
  type RenderPathKernelGraphSink,
} from './index.js';
import {
  addForwardBackgroundPass,
  addRenderPathGeometryFinalizePasses,
  addRenderPathMidAndTransparentPhase,
  buildDirectPostAndPresentPhase,
  buildStandardShadowAndSkyPhase,
  hasActiveSsgi,
} from './stages/common-passes.js';
import {
  allocateMobile1PassForwardTargets,
  type KernelStandardPipelineRuntimeDeps,
} from './stages/targets.js';

export interface Mobile1PassForwardOptions<
  TGraph extends RenderPathGraphSink = RenderPathGraphSink,
> {
  /** Skip shadow rasterization when cached static shadow atlas is valid. */
  readonly hasDynamicShadows?: (ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean;
  /** True when native kernel supports TBDR on-chip fused background + Vello UI (`supportsFusedNativeUiBg`). */
  readonly fusedNativeUiBg?: boolean;
  /** Optional opt-in features (e.g. custom overlays or water). */
  readonly features?: readonly RenderPathFeature<TGraph>[];
}

/**
 * Mobile 1-Pass Forward LDR RenderPath Pipeline composer (declarative O(Pass) schedule).
 */
export function createMobile1PassForwardPipeline<
  TGraph extends RenderPathGraphSink = RenderPathGraphSink,
>(options: Mobile1PassForwardOptions<TGraph> = {}): RenderPathComposer<TGraph> {
  const fusedUi = options.fusedNativeUiBg ?? true;
  const composer = new RenderPathComposer<TGraph>('mobile-1pass-forward');

  if (options.hasDynamicShadows) {
    const checkShadows = options.hasDynamicShadows;
    composer.register({
      id: 'mobile-shadow-csm',
      order: RENDER_PATH_ORDER.SHADOW,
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
    order: RENDER_PATH_ORDER.OPAQUE,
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
      order: RENDER_PATH_ORDER.UI_COMPOSITE,
      consumesUnblittedSceneColor: true,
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
      order: RENDER_PATH_ORDER.TONEMAP,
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

/**
 * Real GPU `KernelRenderPipeline` orchestrator for Mobile TBDR 1-Pass Forward LDR (`#6008`).
 *
 * Strictly preserves:
 * - Zero implicit HDR (`rgba16float`) intermediate render target, zero G-Buffer, zero depth prepass.
 * - Direct swapchain Late Acquire (`SURFACE_SWAPCHAIN_TARGET`) or external RT without `standard-present-copy`
 *   when rendering direct or when fused Vello TBDR UI (`consumesUnblittedSceneColor: true`) is active.
 * - Inline ACES/AgX/Neutral + sRGB output encoding with `preserveOpaqueAlpha` (`minA = 255`) and
 *   per-material `toneMapped === false` bypass (`DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED`).
 * - Persistent static shadow atlas (`0` steady-state shadow pass when `skipShadowRender === true`).
 */
export function createMobile1PassForwardKernelPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraRenderPathFeatures?: readonly RenderPathFeature<RenderPathKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const mobileTopo: KernelStandardGraphTopology = {
    ...topology,
    directTargetOutput: true,
    deferredPath: false,
  };
  return {
    name: 'forgeax::render-path-mobile-1pass-forward',
    build(builder, requestedFeatures) {
      const features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[] = hasActiveSsgi(
        requestedFeatures,
      )
        ? requestedFeatures.filter((feature) => feature.name !== 'kernel.gtao')
        : requestedFeatures;
      const allocRes = allocateMobile1PassForwardTargets(builder, mobileTopo, features, deps);
      if (!allocRes.ok) return allocRes;
      const allocated = allocRes.value;
      const isMsaa = allocated.msaaColor !== undefined;
      const compositeOnly = mobileTopo.compositeOnly === true;
      const outputStages: readonly KernelRenderFeatureStage[] = mobileTopo.hasExternalOutputTarget
        ? ['after-post']
        : ['after-post', 'before-present'];

      const composer = new RenderPathComposer<RenderPathKernelGraphSink>('mobile-1pass-forward');

      composer.register({
        id: 'mobile-shadow-and-pre-opaque',
        order: RENDER_PATH_ORDER.SHADOW,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardShadowAndSkyPhase(
            builder,
            mobileTopo,
            features,
            allocated,
            deps,
          );
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      composer.register({
        id: 'mobile-forward-direct-geometry',
        order: RENDER_PATH_ORDER.OPAQUE,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          if (mobileTopo.directOutputMergedPass === true) {
            const merged = addDirectMergedScenePass(builder, mobileTopo, allocated, isMsaa);
            if (!merged.ok) {
              ctx.graph.fail(merged.error);
              return;
            }
            if (isMsaa) {
              allocated.targets.setCurrentColor(allocated.hdrColor);
            }
            return;
          }
          const preservePreOpaqueSky = shouldPreservePreOpaqueAtmosphereSky(
            features,
            allocated.targets,
          );
          const opaqueResolve = isMsaa ? allocated.resolveColorTargets : undefined;
          const hasBackgroundPass =
            mobileTopo.hasBackgroundTexture === true ||
            mobileTopo.hasSkybox ||
            preservePreOpaqueSky;
          const bgRes = addForwardBackgroundPass(
            builder,
            mobileTopo,
            allocated,
            opaqueResolve,
            isMsaa,
            false,
            compositeOnly,
          );
          if (!bgRes.ok) {
            ctx.graph.fail(bgRes.error);
            return;
          }
          const opaqueRes = addOpaqueScenePass(
            builder,
            allocated.sceneColorTargets,
            opaqueResolve,
            false,
            allocated.mainDepth,
            allocated.shadowDepth,
            hasBackgroundPass,
            !allocated.directUsesTransientSceneColor,
            mobileTopo.hasExternalDepthTarget === true,
            isMsaa,
            mobileTopo.hasStencil === true,
            undefined,
            allocated.targets.extras['light-function-atlas'],
            bgRes.value,
            undefined,
            undefined,
            undefined,
            false,
            false,
            compositeOnly,
            {
              spotShadowDepth: allocated.spotShadowDepth,
              pointShadowDepth: allocated.pointShadowDepth,
            },
          );
          if (!opaqueRes.ok) {
            ctx.graph.fail(opaqueRes.error);
            return;
          }
          const midRes = addRenderPathMidAndTransparentPhase({
            builder,
            topology: mobileTopo,
            features,
            excludedFeatures: [],
            allocated,
            isMsaa,
            compositeOnly,
            opaqueResolve,
            deps,
          });
          if (!midRes.ok) {
            ctx.graph.fail(midRes.error);
            return;
          }
          const finRes = addRenderPathGeometryFinalizePasses(
            builder,
            mobileTopo,
            features,
            allocated,
            isMsaa,
            deps,
          );
          if (!finRes.ok) ctx.graph.fail(finRes.error);
        },
      });

      composer.register({
        id: 'mobile-present-and-fused-ui',
        order: RENDER_PATH_ORDER.UI_COMPOSITE,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildDirectPostAndPresentPhase(
            builder,
            mobileTopo,
            features,
            allocated,
            outputStages,
          );
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      if (extraRenderPathFeatures) {
        for (const f of extraRenderPathFeatures) {
          composer.register(f);
        }
      }

      const { ctx, toResult } = createRenderPathGraphContext(
        'mobile-1pass-forward',
        builder,
        mobileTopo,
        allocated,
        features,
      );
      composer.recordFrame(ctx);
      return toResult();
    },
  };
}

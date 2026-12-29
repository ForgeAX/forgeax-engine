import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  addDirectMergedScenePass,
  addOpaqueScenePass,
  type KernelStandardGraphTopology,
  shouldPreservePreOpaqueAtmosphereSky,
} from '@forgeax/engine-shader/kernel-srp';
import type {
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderPipeline,
} from '../graph/types.js';
import {
  createSrpKernelGraphContext,
  SRP_ORDER,
  type SrpFrameContext,
  type SrpGraphSink,
  type SrpKernelGraphSink,
  SrpPipelineComposer,
  type SrpRenderFeature,
} from './index.js';
import {
  addForwardBackgroundPass,
  addSrpGeometryFinalizePasses,
  addSrpMidAndTransparentPhase,
  buildDirectPostAndPresentPhase,
  buildStandardShadowAndSkyPhase,
  hasActiveSsgi,
} from './stages/common-passes.js';
import {
  allocateMobile1PassForwardTargets,
  type KernelStandardPipelineRuntimeDeps,
} from './stages/targets.js';

export interface Mobile1PassForwardOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  /** Skip shadow rasterization when cached static shadow atlas is valid. */
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  /** True when native kernel supports TBDR on-chip fused background + Vello UI (`supportsFusedNativeUiBg`). */
  readonly fusedNativeUiBg?: boolean;
  /** Optional opt-in features (e.g. custom overlays or water). */
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Mobile 1-Pass Forward LDR SRP Pipeline composer (declarative O(Pass) schedule).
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
  extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const mobileTopo: KernelStandardGraphTopology = {
    ...topology,
    directTargetOutput: true,
    deferredPath: false,
  };
  return {
    name: 'forgeax::srp-mobile-1pass-forward',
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

      const composer = new SrpPipelineComposer<SrpKernelGraphSink>('mobile-1pass-forward');

      composer.register({
        id: 'mobile-shadow-and-pre-opaque',
        order: SRP_ORDER.SHADOW,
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
        order: SRP_ORDER.OPAQUE,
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
          const midRes = addSrpMidAndTransparentPhase({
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
          const finRes = addSrpGeometryFinalizePasses(
            builder,
            mobileTopo,
            features,
            allocated,
            isMsaa,
          );
          if (!finRes.ok) ctx.graph.fail(finRes.error);
        },
      });

      composer.register({
        id: 'mobile-present-and-fused-ui',
        order: SRP_ORDER.UI_COMPOSITE,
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

      if (extraSrpFeatures) {
        for (const f of extraSrpFeatures) {
          composer.register(f);
        }
      }

      const { ctx, toResult } = createSrpKernelGraphContext(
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

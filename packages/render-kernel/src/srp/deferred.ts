import type {
  DeferredGBufferTargets,
  KernelDepthPyramidGraphOutput,
  KernelGraphTextureHandle,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import {
  addContactShadowMaskPass,
  addDeferredForwardOnlyGbufferPass,
  addDeferredForwardOpaquePass,
  addDeferredGBufferPass,
  addDeferredLightingPass,
  addDeferredSceneDataPass,
  addHwrtDirectionalShadowPasses,
  addKernelDeferredSsrPasses,
  addOpaqueScenePass,
  addVirtualShadowMapDebugViewportPass,
  addVirtualShadowMapPasses,
  addVisibilityBufferGBufferPasses,
  ensureSharedViewHzb,
  type KernelStandardGraphTopology,
  type StandardGraphTargets,
  shouldPreservePreOpaqueAtmosphereSky,
} from '@forgeax/engine-shader/kernel-srp';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
} from '../graph/types.js';
import {
  addKernelDeferredGtaoPasses,
  addKernelDeferredSsaoPasses,
} from '../pipeline/features/gtao-feature.js';

export const LIGHT_FUNCTION_SCREEN_FEATURE = 'kernel.light-function-screen';
export const LIGHT_FUNCTION_SCREEN_CONTEXT_META_KEY = 'deferredLightFunctionContext';

/** Graph context published by `deferred.ts` right after `standard-deferred-lighting`. */
export interface DeferredLightFunctionContext {
  readonly hdrColor: KernelGraphTextureHandle;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly shadowDepth: KernelGraphTextureHandle | undefined;
  readonly dgbuf: DeferredGBufferTargets;
  readonly contactMask: KernelGraphTextureHandle | undefined;
  readonly spotShadowDepth: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth: KernelGraphTextureHandle | undefined;
  readonly scaledW: number;
  readonly scaledH: number;
}

import { PREPASS_DEPTH_PRIMED_EXTRA_KEY } from '../pipeline/features/scene-velocity-feature.js';
import {
  findSubsurfaceScatterFeature,
  installDeferredSubsurfaceScatterFeature,
  SUBSURFACE_SCATTER_FEATURE_NAME,
} from '../pipeline/features/subsurface-scatter-feature.js';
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
  buildStandardPostAndPresentPhase,
  buildStandardShadowAndSkyPhase,
  hasActiveSsgi,
} from './stages/common-passes.js';
import {
  allocateDeferredPipelineTargets,
  findActiveTsrOpaqueMeasureFeature,
  hasActiveStageFeature,
  type KernelStandardPipelineRuntimeDeps,
  resolveInternalSceneSizeDesc,
  runFeatureStages,
} from './stages/targets.js';

export interface DeferredPipelineOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly hasTransparent?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Deferred G-Buffer SRP Pipeline composer (declarative O(Pass) schedule).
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

function addDeferredScreenAoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  effectiveDgbuf: DeferredGBufferTargets,
  sharedHzb: KernelDepthPyramidGraphOutput,
  scaledW: number,
  scaledH: number,
  deps: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  if (effectiveDgbuf.screenAo === undefined || deps.hdrpAoShaders === undefined) {
    return ok(undefined);
  }
  const aoRes =
    topology.deferredGtao === true && deps.historyPool !== undefined
      ? addKernelDeferredGtaoPasses(builder, {
          mainDepth: allocated.mainDepth,
          normalPacked: effectiveDgbuf.normalPacked,
          sceneTemporal: effectiveDgbuf.temporal,
          destination: effectiveDgbuf.screenAo,
          hzb: sharedHzb,
          width: scaledW,
          height: scaledH,
          compactGbuffer: topology.compactGbuffer === true,
          spatialFilter: topology.deferredGtaoSpatialFilter,
          temporalFilter: topology.deferredGtaoTemporalFilter,
          downsample: topology.deferredGtaoDownsample,
          useNormals: topology.deferredGtaoUseNormals,
          useCompute:
            topology.deferredGtaoCompute ?? topology.supportsCompute ?? topology.supportsScene4Bgl,
          historyPool: deps.historyPool,
          shaders: deps.hdrpAoShaders,
          onHistoryAdvance: deps.onGtaoHistoryAdvance,
        })
      : addKernelDeferredSsaoPasses(builder, {
          mainDepth: allocated.mainDepth,
          normalPacked: effectiveDgbuf.normalPacked,
          destination: effectiveDgbuf.screenAo,
          hzb: sharedHzb,
          width: scaledW,
          height: scaledH,
          levels: topology.deferredAoLevels,
          compactGbuffer: topology.compactGbuffer === true,
          shaders: deps.hdrpAoShaders,
        });
  if (!aoRes.ok) return aoRes;
  allocated.targets.setExtra?.('deferredAoWritten', effectiveDgbuf.screenAo);
  return ok(undefined);
}

function addDeferredHzbAndAoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  effectiveDgbuf: DeferredGBufferTargets,
  scaledW: number,
  scaledH: number,
  ssgiActive: boolean,
  lumenGiActive: boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<KernelDepthPyramidGraphOutput | undefined, KernelError> {
  // Deferred AO, SSGI and SSR share the existing per-view depth pyramid.
  let sharedHzb: KernelDepthPyramidGraphOutput | undefined;
  const aoAllowed = !ssgiActive && !lumenGiActive;
  const needWaterDeferredHzb =
    topology.hasWaterSlw === true &&
    deps?.waterSlwShaders !== undefined &&
    (deps.slwDeferredQueues?.length ?? 0) > 0;
  if (
    (topology.deferredAo === true && aoAllowed) ||
    topology.deferredSsr === true ||
    ssgiActive ||
    needWaterDeferredHzb
  ) {
    const hzbRes = ensureSharedViewHzb(
      builder,
      topology,
      allocated.targets,
      allocated.mainDepth,
      deps,
      false,
    );
    if (!hzbRes.ok) return hzbRes;
    sharedHzb = hzbRes.value;
    allocated.targets.setExtraMeta?.('waterSlwOpaqueHzb', sharedHzb);
  }

  if (aoAllowed && sharedHzb !== undefined && deps !== undefined) {
    const aoRes = addDeferredScreenAoPass(
      builder,
      topology,
      allocated,
      effectiveDgbuf,
      sharedHzb,
      scaledW,
      scaledH,
      deps,
    );
    if (!aoRes.ok) return aoRes;
  }

  return ok(sharedHzb);
}

function addDeferredForwardOnlySubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  effectiveDgbuf: DeferredGBufferTargets,
  forwardOnlyOcclusionRetest: boolean,
): Result<void, KernelError> {
  const deferredSsao = allocated.targets.extras.deferredAoWritten;
  const fwdRes = addDeferredForwardOpaquePass(
    builder,
    allocated.hdrColor,
    allocated.mainDepth,
    allocated.shadowDepth,
    topology.hasStencil === true,
    allocated.targets.extras['light-function-atlas'],
    forwardOnlyOcclusionRetest,
    false,
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
    deferredSsao,
  );
  if (!fwdRes.ok) return fwdRes;
  if (forwardOnlyOcclusionRetest) {
    const visible = runFeatureStages(builder, features, allocated.targets, [
      'after-opaque-visible',
    ]);
    if (!visible.ok) return visible;
    const retestRes = addDeferredForwardOpaquePass(
      builder,
      allocated.hdrColor,
      allocated.mainDepth,
      allocated.shadowDepth,
      topology.hasStencil === true,
      allocated.targets.extras['light-function-atlas'],
      false,
      true,
      allocated.spotShadowDepth,
      allocated.pointShadowDepth,
      deferredSsao,
    );
    if (!retestRes.ok) return retestRes;
  }
  if (topology.hasDeferredSceneData === true) {
    const sdRes = addDeferredSceneDataPass(
      builder,
      allocated.mainDepth,
      topology.hdrFormat,
      topology.hasStencil === true,
      effectiveDgbuf.temporal,
    );
    if (!sdRes.ok) return sdRes;
  }
  const hasLumenFeature = features.some((f) => f.enabled !== false && f.name.includes('lumen'));
  if (hasLumenFeature) {
    const fwdGbufRes = addDeferredForwardOnlyGbufferPass(
      builder,
      allocated.mainDepth,
      effectiveDgbuf,
      topology.compactGbuffer === true,
      topology.hasStencil === true,
    );
    if (!fwdGbufRes.ok) return fwdGbufRes;
  }
  return ok(undefined);
}

function emitPrimaryDeferredGBufferProducer(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  deferredGbuffer: DeferredGBufferTargets,
  preservePreOpaqueSky: boolean,
  deferredTwoPhase: boolean,
  gbufferOcclusionRetest: boolean,
  forwardOnlyOcclusionRetest: boolean,
  velocityPrimedMainDepth: boolean,
): Result<void, KernelError> {
  const canUseVisibility =
    topology.visibilityBuffer === true &&
    topology.compactGbuffer === true &&
    !gbufferOcclusionRetest &&
    !deferredTwoPhase &&
    !velocityPrimedMainDepth;
  if (canUseVisibility) {
    return addVisibilityBufferGBufferPasses(
      builder,
      topology,
      allocated.hdrColor,
      allocated.mainDepth,
      deferredGbuffer,
      preservePreOpaqueSky,
      allocated.targets,
    );
  }
  return addDeferredGBufferPass(
    builder,
    allocated.hdrColor,
    allocated.mainDepth,
    deferredGbuffer,
    topology.hasSkybox || topology.hasBackgroundTexture === true || preservePreOpaqueSky,
    topology.hasStencil === true,
    topology.hasForwardOnlyDeferred === true,
    topology.compactGbuffer === true,
    deferredTwoPhase,
    false,
    !gbufferOcclusionRetest,
    !forwardOnlyOcclusionRetest,
    velocityPrimedMainDepth,
  );
}

function addDeferredGBufferSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deferredGbuffer: DeferredGBufferTargets,
  isMsaa: boolean,
  compositeOnly: boolean,
  velocityPrimedMainDepth: boolean,
  preservePreOpaqueSky: boolean,
): Result<
  {
    readonly forwardOnlyOcclusionRetest: boolean;
    readonly deferredDecalFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
    readonly effectiveDgbuf: DeferredGBufferTargets;
  },
  KernelError
> {
  const hasOcclusionRetest = !isMsaa && hasActiveStageFeature(features, ['after-opaque-visible']);
  const forwardOnlyOcclusionRetest =
    hasOcclusionRetest &&
    topology.hasForwardOnlyDeferred === true &&
    topology.deferredForwardOnlyOcclusion === true;
  const gbufferOcclusionRetest = hasOcclusionRetest && !forwardOnlyOcclusionRetest;
  const deferredTwoPhase =
    !hasOcclusionRetest &&
    (topology.deferredVisibleSurfaceTwoPhase === true || topology.opaqueHzbTwoPhase === true);
  const dgRes = emitPrimaryDeferredGBufferProducer(
    builder,
    topology,
    allocated,
    deferredGbuffer,
    preservePreOpaqueSky,
    deferredTwoPhase,
    gbufferOcclusionRetest,
    forwardOnlyOcclusionRetest,
    velocityPrimedMainDepth,
  );
  if (!dgRes.ok) return dgRes;
  if (gbufferOcclusionRetest) {
    const visible = runFeatureStages(builder, features, allocated.targets, [
      'after-opaque-visible',
    ]);
    if (!visible.ok) return visible;
    const retestRes = addDeferredGBufferPass(
      builder,
      allocated.hdrColor,
      allocated.mainDepth,
      deferredGbuffer,
      false,
      topology.hasStencil === true,
      topology.hasForwardOnlyDeferred === true,
      topology.compactGbuffer === true,
      false,
      true,
      true,
      false,
      true,
    );
    if (!retestRes.ok) return retestRes;
  }
  if (allocated.contactMask !== undefined) {
    const cmRes =
      topology.hwrtDirectionalShadow === true
        ? addHwrtDirectionalShadowPasses(
            builder,
            allocated.mainDepth,
            allocated.contactMask,
            resolveInternalSceneSizeDesc(topology),
            compositeOnly,
          )
        : addContactShadowMaskPass(
            builder,
            allocated.mainDepth,
            allocated.contactMask,
            compositeOnly,
          );
    if (!cmRes.ok) return cmRes;
  }
  const deferredDecalFeature = features.find(
    (f) => f.enabled !== false && f.name === 'kernel.projected-decals',
  );
  if (deferredDecalFeature !== undefined) {
    const decRes = builder.installFeatures(
      deferredDecalFeature.stage,
      [deferredDecalFeature],
      allocated.targets,
    );
    if (!decRes.ok) return decRes;
  }
  const effectiveDgbuf: DeferredGBufferTargets = {
    ...deferredGbuffer,
    normalPacked: allocated.targets.extras.deferredGbufNormalPacked ?? deferredGbuffer.normalPacked,
    albedo: allocated.targets.extras.deferredGbufAlbedo ?? deferredGbuffer.albedo,
    specular: allocated.targets.extras.deferredGbufSpecular ?? deferredGbuffer.specular,
  };
  return ok({ forwardOnlyOcclusionRetest, deferredDecalFeature, effectiveDgbuf });
}

function addDeferredSsrSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  effectiveDgbuf: DeferredGBufferTargets,
  sharedHzb: KernelDepthPyramidGraphOutput | undefined,
  scaledW: number,
  scaledH: number,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  if (
    topology.deferredSsr !== true ||
    sharedHzb === undefined ||
    deps?.deferredSsrShaders === undefined ||
    deps.historyPool === undefined ||
    effectiveDgbuf.reflectionFallback === undefined ||
    effectiveDgbuf.specularResponse === undefined ||
    effectiveDgbuf.temporal === undefined
  ) {
    return ok(undefined);
  }
  return addKernelDeferredSsrPasses(builder, {
    hdrColor: allocated.hdrColor,
    mainDepth: allocated.mainDepth,
    normalPacked: effectiveDgbuf.normalPacked,
    ...(topology.compactGbuffer === true ? { compactMaterial: effectiveDgbuf.specular } : {}),
    reflectionFallback: effectiveDgbuf.reflectionFallback,
    specularResponse: effectiveDgbuf.specularResponse,
    sceneTemporal: effectiveDgbuf.temporal,
    hzb: sharedHzb,
    hdrFormat: topology.hdrFormat,
    width: scaledW,
    height: scaledH,
    execution: (topology.supportsCompute ?? topology.supportsScene4Bgl) ? 'compute' : 'fragment',
    targets: allocated.targets,
    historyPool: deps.historyPool,
    shaders: deps.deferredSsrShaders,
  });
}

function shouldDeferSubsurfaceAfterOpaque(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return features.some(
    (f) =>
      f.enabled !== false &&
      f.stage === 'after-opaque' &&
      f.before?.includes(SUBSURFACE_SCATTER_FEATURE_NAME) === true,
  );
}

function installDeferredSssAndTsr(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<
  {
    readonly sssFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
    readonly tsrOpaqueFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  },
  KernelError
> {
  const deferSssAfterOpaque = shouldDeferSubsurfaceAfterOpaque(features);
  const sssInstalledRes = deferSssAfterOpaque
    ? ok(false)
    : installDeferredSubsurfaceScatterFeature(builder, features, allocated.targets);
  if (!sssInstalledRes.ok) return sssInstalledRes;
  const sssFeature = sssInstalledRes.value ? findSubsurfaceScatterFeature(features) : undefined;
  const tsrOpaqueFeature = findActiveTsrOpaqueMeasureFeature(features);
  if (tsrOpaqueFeature !== undefined) {
    const tsrRes = builder.installFeatures(
      tsrOpaqueFeature.stage,
      [tsrOpaqueFeature],
      allocated.targets,
    );
    if (!tsrRes.ok) return tsrRes;
  }
  return ok({ sssFeature, tsrOpaqueFeature });
}

function installDeferredLightFunctionScreen(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  litDgbuf: DeferredGBufferTargets,
  contactMask: StandardGraphTargets['contactMask'],
  scaledW: number,
  scaledH: number,
): Result<KernelRenderFeature<KernelStandardPipelineFrame> | undefined, KernelError> {
  allocated.targets.setExtraMeta?.(LIGHT_FUNCTION_SCREEN_CONTEXT_META_KEY, {
    hdrColor: allocated.hdrColor,
    mainDepth: allocated.mainDepth,
    shadowDepth: allocated.shadowDepth,
    dgbuf: litDgbuf,
    contactMask,
    spotShadowDepth: allocated.spotShadowDepth,
    pointShadowDepth: allocated.pointShadowDepth,
    scaledW,
    scaledH,
  });
  const screenLfFeature = features.find(
    (f) => f.enabled !== false && f.name === LIGHT_FUNCTION_SCREEN_FEATURE,
  );
  if (screenLfFeature !== undefined) {
    const screenLfRes = builder.installFeatures(
      screenLfFeature.stage,
      [screenLfFeature],
      allocated.targets,
    );
    if (!screenLfRes.ok) return screenLfRes;
  }
  return ok(screenLfFeature);
}

function addDeferredGeometryLane(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
  compositeOnly: boolean,
  velocityPrimedMainDepth: boolean,
  preservePreOpaqueSky: boolean,
  scaledW: number,
  scaledH: number,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<
  {
    readonly excludedFeatures: readonly (
      | KernelRenderFeature<KernelStandardPipelineFrame>
      | undefined
    )[];
  },
  KernelError
> {
  const deferredGbuffer = allocated.deferredGbuffer as DeferredGBufferTargets;
  const gbufRes = addDeferredGBufferSubphase(
    builder,
    topology,
    features,
    allocated,
    deferredGbuffer,
    isMsaa,
    compositeOnly,
    velocityPrimedMainDepth,
    preservePreOpaqueSky,
  );
  if (!gbufRes.ok) return gbufRes;
  const { forwardOnlyOcclusionRetest, deferredDecalFeature, effectiveDgbuf } = gbufRes.value;

  const hasLumenGi = features.some((f) => f.enabled !== false && f.name.includes('lumen'));
  const hzbAoRes = addDeferredHzbAndAoPasses(
    builder,
    topology,
    allocated,
    effectiveDgbuf,
    scaledW,
    scaledH,
    hasActiveSsgi(features),
    hasLumenGi,
    deps,
  );
  if (!hzbAoRes.ok) return hzbAoRes;

  const litDgbuf: DeferredGBufferTargets =
    allocated.targets.extras.deferredAoWritten !== undefined
      ? effectiveDgbuf
      : { ...effectiveDgbuf, screenAo: undefined };
  const vsmRes = addVirtualShadowMapPasses(
    builder,
    topology.virtualShadowMap === true,
    allocated.mainDepth,
    litDgbuf,
    allocated.contactMask,
    resolveInternalSceneSizeDesc(topology),
    allocated.targets,
  );
  if (!vsmRes.ok) return vsmRes;
  if (vsmRes.value !== undefined) {
    allocated.targets.setExtra('vsmProjectedShadow', vsmRes.value);
  }
  const litRes = addDeferredLightingPass(
    builder,
    allocated.hdrColor,
    allocated.mainDepth,
    allocated.shadowDepth,
    litDgbuf,
    vsmRes.value ?? allocated.contactMask,
    allocated.targets.extras['light-function-atlas'],
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
  );
  if (!litRes.ok) return litRes;
  const screenLfRes = installDeferredLightFunctionScreen(
    builder,
    features,
    allocated,
    litDgbuf,
    vsmRes.value ?? allocated.contactMask,
    scaledW,
    scaledH,
  );
  if (!screenLfRes.ok) return screenLfRes;
  const screenLfFeature = screenLfRes.value;
  if (topology.virtualShadowMapDebug === true && vsmRes.value !== undefined) {
    const vsmDbgRes = addVirtualShadowMapDebugViewportPass(
      builder,
      allocated.hdrColor,
      allocated.mainDepth,
      litDgbuf,
      vsmRes.value,
    );
    if (!vsmDbgRes.ok) return vsmDbgRes;
  }

  const sssTsrRes = installDeferredSssAndTsr(builder, features, allocated);
  if (!sssTsrRes.ok) return sssTsrRes;
  const { sssFeature, tsrOpaqueFeature } = sssTsrRes.value;

  const ssrRes = addDeferredSsrSubphase(
    builder,
    topology,
    allocated,
    effectiveDgbuf,
    hzbAoRes.value,
    scaledW,
    scaledH,
    deps,
  );
  if (!ssrRes.ok) return ssrRes;

  if (topology.hasForwardOnlyDeferred === true) {
    const fwdOnlyRes = addDeferredForwardOnlySubphase(
      builder,
      topology,
      features,
      allocated,
      effectiveDgbuf,
      forwardOnlyOcclusionRetest,
    );
    if (!fwdOnlyRes.ok) return fwdOnlyRes;
  }

  allocated.targets.resolvedDepth ??= allocated.mainDepth;
  if (
    effectiveDgbuf.temporal !== undefined &&
    allocated.targets.extras.sceneVelocity === undefined
  ) {
    allocated.targets.setExtra('sceneVelocity', effectiveDgbuf.temporal);
  }
  return ok({
    excludedFeatures: [deferredDecalFeature, screenLfFeature, sssFeature, tsrOpaqueFeature],
  });
}

/**
 * Real GPU `KernelRenderPipeline` orchestrator for Desktop Deferred G-Buffer + Lighting.
 * Note: when `supportsScene4Bgl === false` (e.g. WebGL2 fallback), gracefully falls back to single-pass
 * forward opaque inside the SRP composer so callers requesting `deferredPath: true` on non-4BGL backends keep working.
 */
export function createDeferredKernelPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const defTopo: KernelStandardGraphTopology = {
    ...topology,
    directTargetOutput: false,
    deferredPath: true,
  };
  return {
    name: 'forgeax::srp-deferred',
    build(builder, requestedFeatures) {
      const features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[] = hasActiveSsgi(
        requestedFeatures,
      )
        ? requestedFeatures.filter((feature) => feature.name !== 'kernel.gtao')
        : requestedFeatures;
      const allocRes = allocateDeferredPipelineTargets(builder, defTopo, features, deps);
      if (!allocRes.ok) return allocRes;
      const allocated = allocRes.value;
      // Let the existing depth prepass restore the indirect pair before GBuffer consumes it.
      if (
        defTopo.clusterLodTwoPass &&
        allocated.deferredGbuffer !== undefined &&
        !defTopo.hasExternalDepthTarget &&
        !defTopo.visibilityBuffer
      ) {
        allocated.targets.setExtra?.('cluster-lod-occlusion-depth', allocated.mainDepth);
      }
      const compositeOnly = defTopo.compositeOnly === true;
      const sceneScale =
        defTopo.renderScale !== undefined && defTopo.renderScale < 0.999
          ? Math.max(0.5, Math.min(1, defTopo.renderScale))
          : 1;
      const scaledW = Math.max(1, Math.round((defTopo.surfaceWidth ?? 1) * sceneScale));
      const scaledH = Math.max(1, Math.round((defTopo.surfaceHeight ?? 1) * sceneScale));

      let excludedFeatures: readonly (
        | KernelRenderFeature<KernelStandardPipelineFrame>
        | undefined
      )[] = [];

      const composer = new SrpPipelineComposer<SrpKernelGraphSink>('deferred');

      composer.register({
        id: 'deferred-shadow-and-sky',
        order: SRP_ORDER.SHADOW,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardShadowAndSkyPhase(builder, defTopo, features, allocated);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      composer.register({
        id: 'deferred-gbuffer-and-lighting',
        order: SRP_ORDER.OPAQUE,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const velocityPrimedMainDepth =
            allocated.targets.extras[PREPASS_DEPTH_PRIMED_EXTRA_KEY] === allocated.mainDepth;
          const preservePreOpaqueSky = shouldPreservePreOpaqueAtmosphereSky(
            features,
            allocated.targets,
          );
          if (allocated.deferredGbuffer === undefined) {
            // Non-4BGL fallback when deferredPath is requested on WebGL2 uniform lane
            const hasBg =
              defTopo.hasBackgroundTexture === true || defTopo.hasSkybox || preservePreOpaqueSky;
            const bgRes = addForwardBackgroundPass(
              builder,
              defTopo,
              allocated,
              undefined,
              false,
              velocityPrimedMainDepth,
              compositeOnly,
            );
            if (!bgRes.ok) {
              ctx.graph.fail(bgRes.error);
              return;
            }
            const opRes = addOpaqueScenePass(
              builder,
              allocated.sceneColorTargets,
              undefined,
              false,
              allocated.mainDepth,
              allocated.shadowDepth,
              hasBg,
              false,
              defTopo.hasExternalDepthTarget === true,
              false,
              defTopo.hasStencil === true,
              allocated.contactMask,
              allocated.targets.extras['light-function-atlas'],
              velocityPrimedMainDepth || bgRes.value,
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
            if (!opRes.ok) ctx.graph.fail(opRes.error);
            return;
          }
          const defRes = addDeferredGeometryLane(
            builder,
            defTopo,
            features,
            allocated,
            false,
            compositeOnly,
            velocityPrimedMainDepth,
            preservePreOpaqueSky,
            scaledW,
            scaledH,
            deps,
          );
          if (!defRes.ok) {
            ctx.graph.fail(defRes.error);
            return;
          }
          excludedFeatures = defRes.value.excludedFeatures;
        },
      });

      composer.register({
        id: 'deferred-volumetric-and-transparent',
        order: SRP_ORDER.TRANSPARENT,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const midRes = addSrpMidAndTransparentPhase({
            builder,
            topology: defTopo,
            features,
            excludedFeatures,
            allocated,
            isMsaa: false,
            compositeOnly,
            deps,
          });
          if (!midRes.ok) {
            ctx.graph.fail(midRes.error);
            return;
          }
          const finRes = addSrpGeometryFinalizePasses(builder, defTopo, features, allocated, false);
          if (!finRes.ok) ctx.graph.fail(finRes.error);
        },
      });

      composer.register({
        id: 'deferred-post-tonemap-present',
        order: SRP_ORDER.POST,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardPostAndPresentPhase(builder, defTopo, features, allocated);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      if (extraSrpFeatures) {
        for (const f of extraSrpFeatures) {
          composer.register(f);
        }
      }

      const { ctx, toResult } = createSrpKernelGraphContext(
        'deferred',
        builder,
        defTopo,
        allocated,
        features,
      );
      composer.recordFrame(ctx);
      return toResult();
    },
  };
}

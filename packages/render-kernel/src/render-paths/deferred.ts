import type {
  DeferredGBufferTargets,
  KernelDepthPyramidGraphOutput,
  KernelGraphTextureHandle,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addContactShadowMaskPass,
  addHwrtDirectionalShadowPasses,
  addOpaqueScenePass,
  ensureSharedViewHzb,
  type KernelStandardGraphTopology,
  type StandardGraphTargets,
  shouldPreservePreOpaqueAtmosphereSky,
} from '@forgeax/engine-shader/kernel-frame';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import type { DeferredPipelineSlotFactory } from '../graph/render-plugin-host.js';
import type {
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
} from '../graph/types.js';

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

import {
  findSubsurfaceScatterFeature,
  INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY,
  installDeferredSubsurfaceScatterFeature,
  PREPASS_DEPTH_PRIMED_EXTRA_KEY,
  PREPASS_DEPTH_SEEDED_PROBE_META_KEY,
  SUBSURFACE_SCATTER_FEATURE_NAME,
  VELOCITY_PREPASS_POLICY_META_KEY,
  type VelocityPassPolicyInput,
} from '@forgeax/engine-shader/kernel-frame';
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
  buildStandardPostAndPresentPhase,
  buildStandardShadowAndSkyPhase,
  hasActiveSsgi,
} from './stages/common-passes.js';
import {
  allocateDeferredPipelineTargets,
  findActiveTemporalUpscalerOpaqueMeasureFeature,
  hasActiveStageFeature,
  type KernelStandardPipelineRuntimeDeps,
  resolveInternalSceneSizeDesc,
  runFeatureStages,
} from './stages/targets.js';

export interface DeferredPipelineOptions<TGraph extends RenderPathGraphSink = RenderPathGraphSink> {
  readonly hasDynamicShadows?: (ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean;
  readonly hasTransparent?: (ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean;
  readonly features?: readonly RenderPathFeature<TGraph>[];
}

/**
 * Deferred G-Buffer RenderPath Pipeline composer (declarative O(Pass) schedule).
 */
export function createDeferredPipeline<TGraph extends RenderPathGraphSink = RenderPathGraphSink>(
  options: DeferredPipelineOptions<TGraph> = {},
): RenderPathComposer<TGraph> {
  const composer = new RenderPathComposer<TGraph>('deferred');

  composer.register({
    id: 'deferred-shadow-csm',
    order: RENDER_PATH_ORDER.SHADOW,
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
    order: RENDER_PATH_ORDER.OPAQUE,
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
    order: RENDER_PATH_ORDER.LIGHTING,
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
    order: RENDER_PATH_ORDER.TRANSPARENT,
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
    order: RENDER_PATH_ORDER.TONEMAP,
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
  if (effectiveDgbuf.screenAo === undefined || deps.screenAoShaders === undefined) {
    return ok(undefined);
  }
  const aoRes =
    topology.deferredGtao === true && deps.historyPool !== undefined
      ? (deps.screenAoShaders.addScreenGtaoPasses?.(builder, {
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
          shaders: deps.screenAoShaders,
          onHistoryAdvance: deps.onGtaoHistoryAdvance,
        }) ?? ok(undefined))
      : (deps.screenAoShaders.addDeferredSsaoPasses?.(builder, {
          mainDepth: allocated.mainDepth,
          normalPacked: effectiveDgbuf.normalPacked,
          destination: effectiveDgbuf.screenAo,
          hzb: sharedHzb,
          width: scaledW,
          height: scaledH,
          levels: topology.deferredAoLevels,
          compactGbuffer: topology.compactGbuffer === true,
          shaders: deps.screenAoShaders,
        }) ?? ok(undefined));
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
  dynamicGiGiActive: boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<KernelDepthPyramidGraphOutput | undefined, KernelError> {
  // Deferred AO, SSGI and SSR share the existing per-view depth pyramid.
  let sharedHzb: KernelDepthPyramidGraphOutput | undefined;
  const aoAllowed = !ssgiActive && !dynamicGiGiActive;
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
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const deferredSlot = deps?.slots?.get('deferred');
  if (deferredSlot === undefined) {
    return kernelErr(
      'kernel-capability-unsupported',
      'render-path-deferred',
      'deferredPipelinePlugin installed on RenderPluginSlotRegistry',
      'install deferredPipelinePlugin from @forgeax/engine/render-kernel/plugins/deferred-pipeline',
    );
  }
  const deferredSsao = allocated.targets.extras.deferredAoWritten;
  const fwdRes = deferredSlot.addForwardOpaquePass(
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
    const retestRes = deferredSlot.addForwardOpaquePass(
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
    const sdRes = deferredSlot.addSceneDataPass(
      builder,
      allocated.mainDepth,
      topology.hdrFormat,
      topology.hasStencil === true,
      effectiveDgbuf.temporal,
    );
    if (!sdRes.ok) return sdRes;
  }
  const hasDynamicGiFeature = features.some(
    (f) => f.enabled !== false && f.name.includes('dynamic-gi'),
  );
  if (hasDynamicGiFeature) {
    const fwdGbufRes = deferredSlot.addForwardOnlyGbufferPass(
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
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const canUseVisibility =
    topology.visibilityBuffer === true &&
    topology.compactGbuffer === true &&
    !gbufferOcclusionRetest &&
    !deferredTwoPhase &&
    !velocityPrimedMainDepth;
  if (canUseVisibility) {
    const visSlot = deps?.slots?.get('vis-buffer');
    if (visSlot?.addGBufferPasses === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'render-path-deferred',
        'visBufferPlugin installed on RenderPluginSlotRegistry',
        'install visBufferPlugin from @forgeax/engine-render-kernel/plugins/vis-buffer',
      );
    }
    return visSlot.addGBufferPasses(
      builder,
      topology,
      allocated.hdrColor,
      allocated.mainDepth,
      deferredGbuffer,
      preservePreOpaqueSky,
      allocated.targets,
    );
  }
  const deferredSlot = deps?.slots?.get('deferred');
  if (deferredSlot === undefined) {
    return kernelErr(
      'kernel-capability-unsupported',
      'render-path-deferred',
      'deferredPipelinePlugin installed on RenderPluginSlotRegistry',
      'install deferredPipelinePlugin from @forgeax/engine/render-kernel/plugins/deferred-pipeline',
    );
  }
  const depthPrepassSeededProbe = velocityPrimedMainDepth
    ? (allocated.targets.extraMeta?.[PREPASS_DEPTH_SEEDED_PROBE_META_KEY] as
        | (() => boolean)
        | undefined)
    : undefined;
  return deferredSlot.addGBufferPass(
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
    depthPrepassSeededProbe,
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
  deps?: KernelStandardPipelineRuntimeDeps,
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
    deps,
  );
  if (!dgRes.ok) return dgRes;
  if (gbufferOcclusionRetest) {
    const deferredSlot = deps?.slots?.get('deferred');
    if (deferredSlot === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'render-path-deferred',
        'deferredPipelinePlugin installed on RenderPluginSlotRegistry',
        'install deferredPipelinePlugin from @forgeax/engine/render-kernel/plugins/deferred-pipeline',
      );
    }
    const visible = runFeatureStages(builder, features, allocated.targets, [
      'after-opaque-visible',
    ]);
    if (!visible.ok) return visible;
    const retestRes = deferredSlot.addGBufferPass(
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
  const addSsrPasses = deps?.slots?.get('ssr')?.addDeferredSsrPasses;
  if (addSsrPasses === undefined) return ok(undefined);
  return addSsrPasses(builder, {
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

function installDeferredSssAndTemporalUpscaler(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<
  {
    readonly sssFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
    readonly temporalUpscalerOpaqueFeature:
      | KernelRenderFeature<KernelStandardPipelineFrame>
      | undefined;
  },
  KernelError
> {
  const deferSssAfterOpaque = shouldDeferSubsurfaceAfterOpaque(features);
  const sssInstalledRes = deferSssAfterOpaque
    ? ok(false)
    : installDeferredSubsurfaceScatterFeature(builder, features, allocated.targets);
  if (!sssInstalledRes.ok) return sssInstalledRes;
  const sssFeature = sssInstalledRes.value ? findSubsurfaceScatterFeature(features) : undefined;
  const temporalUpscalerOpaqueFeature = findActiveTemporalUpscalerOpaqueMeasureFeature(features);
  if (temporalUpscalerOpaqueFeature !== undefined) {
    const temporalUpscalerRes = builder.installFeatures(
      temporalUpscalerOpaqueFeature.stage,
      [temporalUpscalerOpaqueFeature],
      allocated.targets,
    );
    if (!temporalUpscalerRes.ok) return temporalUpscalerRes;
  }
  return ok({ sssFeature, temporalUpscalerOpaqueFeature });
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

function requireDeferredSlot(
  deps: KernelStandardPipelineRuntimeDeps | undefined,
): Result<DeferredPipelineSlotFactory, KernelError> {
  const deferredSlot = deps?.slots?.get('deferred');
  if (deferredSlot === undefined) {
    return kernelErr(
      'kernel-capability-unsupported',
      'render-path-deferred',
      'deferredPipelinePlugin installed on RenderPluginSlotRegistry',
      'install deferredPipelinePlugin from @forgeax/engine/render-kernel/plugins/deferred-pipeline',
    );
  }
  return ok(deferredSlot);
}

function addDeferredLightingAndLfSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  litDgbuf: DeferredGBufferTargets,
  vsmShadow: KernelGraphTextureHandle | undefined,
  scaledW: number,
  scaledH: number,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<KernelRenderFeature<KernelStandardPipelineFrame> | undefined, KernelError> {
  const deferredSlotRes = requireDeferredSlot(deps);
  if (!deferredSlotRes.ok) return deferredSlotRes;
  const litRes = deferredSlotRes.value.addLightingPass(
    builder,
    allocated.hdrColor,
    allocated.mainDepth,
    allocated.shadowDepth,
    litDgbuf,
    vsmShadow ?? allocated.contactMask,
    allocated.targets.extras['light-function-atlas'],
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
  );
  if (!litRes.ok) return litRes;
  return installDeferredLightFunctionScreen(
    builder,
    features,
    allocated,
    litDgbuf,
    vsmShadow ?? allocated.contactMask,
    scaledW,
    scaledH,
  );
}

function installDeferredAfterBasePassVelocity(
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const install = allocated.targets.extraMeta?.[INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY] as
    | (() => Result<void, KernelError>)
    | undefined;
  return install === undefined ? ok(undefined) : install();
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
    deps,
  );
  if (!gbufRes.ok) return gbufRes;
  const { forwardOnlyOcclusionRetest, deferredDecalFeature, effectiveDgbuf } = gbufRes.value;

  const hasDynamicGiGi = features.some((f) => f.enabled !== false && f.name.includes('dynamic-gi'));
  const hzbAoRes = addDeferredHzbAndAoPasses(
    builder,
    topology,
    allocated,
    effectiveDgbuf,
    scaledW,
    scaledH,
    hasActiveSsgi(features),
    hasDynamicGiGi,
    deps,
  );
  if (!hzbAoRes.ok) return hzbAoRes;

  const litDgbuf: DeferredGBufferTargets =
    allocated.targets.extras.deferredAoWritten !== undefined
      ? effectiveDgbuf
      : { ...effectiveDgbuf, screenAo: undefined };
  const addVsmPasses = deps?.slots?.get('vsm')?.addPasses;
  const vsmRes =
    addVsmPasses !== undefined
      ? addVsmPasses(
          builder,
          topology.virtualShadowMap === true,
          allocated.mainDepth,
          litDgbuf,
          allocated.contactMask,
          resolveInternalSceneSizeDesc(topology),
          allocated.targets,
        )
      : ok(undefined);
  if (!vsmRes.ok) return vsmRes;
  if (vsmRes.value !== undefined) {
    allocated.targets.setExtra('vsmProjectedShadow', vsmRes.value);
  }
  const screenLfRes = addDeferredLightingAndLfSubphase(
    builder,
    features,
    allocated,
    litDgbuf,
    vsmRes.value,
    scaledW,
    scaledH,
    deps,
  );
  if (!screenLfRes.ok) return screenLfRes;
  const screenLfFeature = screenLfRes.value;
  if (topology.virtualShadowMapDebug === true && vsmRes.value !== undefined) {
    const addVsmDbg = deps?.slots?.get('vsm')?.addDebugViewportPass;
    const vsmDbgRes =
      addVsmDbg !== undefined
        ? addVsmDbg(builder, allocated.hdrColor, allocated.mainDepth, litDgbuf, vsmRes.value)
        : ok(undefined);
    if (!vsmDbgRes.ok) return vsmDbgRes;
  }

  const sssTemporalUpscalerRes = installDeferredSssAndTemporalUpscaler(
    builder,
    features,
    allocated,
  );
  if (!sssTemporalUpscalerRes.ok) return sssTemporalUpscalerRes;
  const { sssFeature, temporalUpscalerOpaqueFeature } = sssTemporalUpscalerRes.value;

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
      deps,
    );
    if (!fwdOnlyRes.ok) return fwdOnlyRes;
  }

  const velRes = installDeferredAfterBasePassVelocity(allocated);
  if (!velRes.ok) return velRes;

  allocated.targets.resolvedDepth ??= allocated.mainDepth;
  if (
    effectiveDgbuf.temporal !== undefined &&
    allocated.targets.extras.sceneVelocity === undefined
  ) {
    allocated.targets.setExtra('sceneVelocity', effectiveDgbuf.temporal);
  }
  return ok({
    excludedFeatures: [
      deferredDecalFeature,
      screenLfFeature,
      sssFeature,
      temporalUpscalerOpaqueFeature,
    ],
  });
}

/**
 * Real GPU `KernelRenderPipeline` orchestrator for Desktop Deferred G-Buffer + Lighting.
 * Note: when `supportsScene4Bgl === false` (e.g. WebGL2 fallback), gracefully falls back to single-pass
 * forward opaque inside the RenderPath composer so callers requesting `deferredPath: true` on non-4BGL backends keep working.
 */
export function createDeferredKernelPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraRenderPathFeatures?: readonly RenderPathFeature<RenderPathKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const defTopo: KernelStandardGraphTopology = {
    ...topology,
    directTargetOutput: false,
    deferredPath: true,
  };
  return {
    name: 'forgeax::render-path-deferred',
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
      const scene = allocated.targets.sceneExtent ?? allocated.targets.surfaceExtent;
      const scaledW = scene?.width ?? 1;
      const scaledH = scene?.height ?? 1;
      const velocityPolicyInput: VelocityPassPolicyInput = {
        deferredGbufferEnabled: allocated.deferredGbuffer !== undefined,
        forwardPath: false,
        basePassOutputsVelocity: allocated.targets.extras.deferredGbufVelocity !== undefined,
        clusterLodTwoPass: defTopo.clusterLodTwoPass === true,
        hasExternalDepthTarget: defTopo.hasExternalDepthTarget === true,
        visibilityBuffer: defTopo.visibilityBuffer === true,
        sampleCount: defTopo.sampleCount,
        computeAoBeforeBasePass: defTopo.computeAoBeforeBasePass === true,
        selectiveBasePassOutputs: defTopo.selectiveBasePassOutputs === true,
        dbufferDecals: defTopo.dbufferDecals === true,
        virtualTexturing: defTopo.virtualTexturing === true,
        stencilLodDither: defTopo.stencilLodDither === true,
        hasPreBasePassDepthConsumer: hasActiveStageFeature(features, ['after-depth']),
        requestedVelocityOutputPass: defTopo.velocityOutputPass,
      };
      allocated.targets.setExtraMeta?.(VELOCITY_PREPASS_POLICY_META_KEY, velocityPolicyInput);

      let excludedFeatures: readonly (
        | KernelRenderFeature<KernelStandardPipelineFrame>
        | undefined
      )[] = [];

      const composer = new RenderPathComposer<RenderPathKernelGraphSink>('deferred');

      composer.register({
        id: 'deferred-shadow-and-sky',
        order: RENDER_PATH_ORDER.SHADOW,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardShadowAndSkyPhase(builder, defTopo, features, allocated, deps);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      composer.register({
        id: 'deferred-gbuffer-and-lighting',
        order: RENDER_PATH_ORDER.OPAQUE,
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
        order: RENDER_PATH_ORDER.TRANSPARENT,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const midRes = addRenderPathMidAndTransparentPhase({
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
          const finRes = addRenderPathGeometryFinalizePasses(
            builder,
            defTopo,
            features,
            allocated,
            false,
            deps,
          );
          if (!finRes.ok) ctx.graph.fail(finRes.error);
        },
      });

      composer.register({
        id: 'deferred-post-tonemap-present',
        order: RENDER_PATH_ORDER.POST,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardPostAndPresentPhase(builder, defTopo, features, allocated, deps);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      if (extraRenderPathFeatures) {
        for (const f of extraRenderPathFeatures) {
          composer.register(f);
        }
      }

      const { ctx, toResult } = createRenderPathGraphContext(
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

import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  addContactShadowMaskPass,
  addDeferredSceneDataPass,
  addDepthResolvePass,
  addForwardScreenShadowOpaquePass,
  addForwardScreenShadowProjectionPass,
  addForwardScreenSurfacePhase,
  addGBufferPass,
  addHwrtDirectionalShadowPasses,
  addOpaqueScenePass,
  addUnifiedDepthPrepass,
  addUnifiedDepthPrepassRetest,
  addVirtualShadowMapPasses,
  ensureSharedViewHzb,
  forwardOpaqueFogSplit,
  type KernelStandardGraphTopology,
  type KernelStandardPrepassMode,
  resolveForwardVisibility,
  type StandardGraphTargets,
  shouldPreservePreOpaqueAtmosphereSky,
  tryAddForwardHdrpScreenSsaoPass,
} from '@forgeax/engine-shader/kernel-srp';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
} from '../graph/types.js';
import type { BindingSetId } from '../handles.js';
import { readGraphAtmosphereBundle } from '../pipeline/features/atmosphere-sky-feature.js';
import { addKernelForwardSsaoPasses } from '../pipeline/features/gtao-feature.js';
import {
  PREPASS_DEPTH_PRIMED_EXTRA_KEY,
  SCENE_VELOCITY_DEPTH_EXTRA_KEY,
} from '../pipeline/features/scene-velocity-feature.js';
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
  addOptionalOcclusionRetest,
  addSrpGeometryFinalizePasses,
  addSrpMidAndTransparentPhase,
  buildStandardPostAndPresentPhase,
  buildStandardShadowAndSkyPhase,
  hasActiveSsgi,
} from './stages/common-passes.js';
import {
  allocateDesktopForwardTargets,
  type KernelStandardPipelineRuntimeDeps,
  resolveGraphPrepassPlan,
  resolveInternalSceneSizeDesc,
  runFeatureStages,
} from './stages/targets.js';

export interface DesktopForwardOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly enablePrepass?: boolean;
  readonly hasDynamicShadows?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly hasTransparent?: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean;
  readonly features?: readonly SrpRenderFeature<TGraph>[];
}

/**
 * Desktop Forward HDR SRP Pipeline composer (declarative O(Pass) schedule).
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

function resolveForwardGeometryPrepassFlags(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): {
  readonly prepassMode: KernelStandardPrepassMode;
  readonly forwardScreenShadow:
    | { readonly mask: KernelGraphTextureHandle; readonly neutral: boolean }
    | undefined;
  readonly hasOcclusionRetest: boolean;
  readonly prepassOcclusionRetest: boolean;
  readonly forwardTwoPhaseHzb: boolean;
} {
  const { prepassMode } = resolveGraphPrepassPlan(topology, features);
  const forwardScreenShadow =
    allocated.forwardShadowMask !== undefined && topology.forwardScreenShadow !== undefined
      ? { mask: allocated.forwardShadowMask, neutral: topology.forwardScreenShadow.neutral }
      : undefined;
  return {
    prepassMode,
    forwardScreenShadow,
    ...resolveForwardVisibility(topology, features, prepassMode),
  };
}

function addSingleSampleDepthPrepassWithRetest(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  compositeOnly: boolean,
  prepassOcclusionRetest: boolean,
): Result<void, KernelError> {
  const preRes = addUnifiedDepthPrepass(
    builder,
    'standard-scene-surface-data',
    allocated.mainDepth,
    topology.forwardPositionOnlyDepth !== false,
    compositeOnly,
    prepassOcclusionRetest,
  );
  if (!preRes.ok) return preRes;
  if (!prepassOcclusionRetest) return ok(undefined);
  const visible = runFeatureStages(builder, features, allocated.targets, ['after-opaque-visible']);
  if (!visible.ok) return visible;
  return addUnifiedDepthPrepassRetest(
    builder,
    'standard-scene-surface-data-retest',
    allocated.mainDepth,
    compositeOnly,
  );
}

function addForwardDepthPrepassSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  prepassMode: KernelStandardPrepassMode,
  velocityPrimedMainDepth: boolean,
  hasOcclusionRetest: boolean,
  prepassOcclusionRetest: boolean,
  forwardTwoPhaseHzb: boolean,
  isMsaa: boolean,
  compositeOnly: boolean,
): Result<
  {
    readonly mainDepthSeeded: boolean;
    readonly screenDepth: KernelGraphTextureHandle;
    readonly hzbDepthSource: KernelGraphTextureHandle;
    readonly hzbSourceIsMsaa: boolean;
  },
  KernelError
> {
  let mainDepthSeeded = velocityPrimedMainDepth;
  let screenDepth: KernelGraphTextureHandle = allocated.mainDepth;
  let hzbDepthSource: KernelGraphTextureHandle = allocated.mainDepth;
  let hzbSourceIsMsaa = isMsaa;

  if (prepassMode === 'single-sample') {
    if (!velocityPrimedMainDepth && !hasOcclusionRetest && !forwardTwoPhaseHzb) {
      const preRes = addSingleSampleDepthPrepassWithRetest(
        builder,
        topology,
        features,
        allocated,
        compositeOnly,
        prepassOcclusionRetest,
      );
      if (!preRes.ok) return preRes;
      mainDepthSeeded = true;
    }
    screenDepth = allocated.mainDepth;
    hzbDepthSource = allocated.mainDepth;
    hzbSourceIsMsaa = false;
    allocated.targets.setExtra?.('prepass-depth', allocated.mainDepth);
  } else if (prepassMode === 'msaa-native') {
    if (!velocityPrimedMainDepth) {
      const preRes = addUnifiedDepthPrepass(
        builder,
        'standard-scene-surface-data',
        allocated.mainDepth,
        topology.forwardPositionOnlyDepth !== false,
        compositeOnly,
      );
      if (!preRes.ok) return preRes;
      mainDepthSeeded = true;
      if (allocated.msaaTemporal !== undefined) {
        const msaaSdRes = addDeferredSceneDataPass(
          builder,
          allocated.mainDepth,
          'rgba16float',
          topology.hasStencil === true,
          allocated.msaaTemporal,
          true,
          true,
        );
        if (!msaaSdRes.ok) return msaaSdRes;
      }
    }
    if (allocated.resolvedScreenDepth !== undefined) {
      const resolveRes = addDepthResolvePass(
        builder,
        allocated.mainDepth,
        allocated.resolvedScreenDepth,
        'forward-screen-depth-resolve',
        true,
        {
          sourceTemporal: allocated.msaaTemporal,
          dstTemporal: allocated.resolvedScreenTemporal,
          compositeOnly,
        },
      );
      if (!resolveRes.ok) return resolveRes;
      screenDepth = allocated.resolvedScreenDepth;
      hzbDepthSource = allocated.resolvedScreenDepth;
      hzbSourceIsMsaa = false;
      allocated.targets.resolvedDepth = allocated.resolvedScreenDepth;
      allocated.targets.setExtra('resolvedDepth', allocated.resolvedScreenDepth);
      allocated.targets.setExtra('opaque-depth', allocated.resolvedScreenDepth);
      allocated.targets.setExtra('prepass-depth', allocated.resolvedScreenDepth);
      if (allocated.resolvedScreenTemporal !== undefined) {
        allocated.targets.setExtra('sceneTemporal', allocated.resolvedScreenTemporal);
      }
    } else {
      // Direct 4x MSAA HZB seeding (e.g. inline SSR + native HZB without 1x depth consumers).
      screenDepth = allocated.mainDepth;
      hzbDepthSource = allocated.mainDepth;
      hzbSourceIsMsaa = true;
    }
  } else if (prepassMode === 'msaa-center-only') {
    mainDepthSeeded = false;
    if (allocated.prepassCenterDepth !== undefined) {
      const velocityWroteCenter =
        allocated.targets.extras[SCENE_VELOCITY_DEPTH_EXTRA_KEY] === allocated.prepassCenterDepth;
      if (!velocityWroteCenter) {
        const centerRes = addUnifiedDepthPrepass(
          builder,
          'standard-scene-surface-center',
          allocated.prepassCenterDepth,
          false,
          compositeOnly,
        );
        if (!centerRes.ok) return centerRes;
      }
      screenDepth = allocated.prepassCenterDepth;
      hzbDepthSource = allocated.prepassCenterDepth;
      hzbSourceIsMsaa = false;
      allocated.targets.resolvedDepth = allocated.prepassCenterDepth;
      allocated.targets.setExtra('resolvedDepth', allocated.prepassCenterDepth);
      allocated.targets.setExtra('opaque-depth', allocated.prepassCenterDepth);
      allocated.targets.setExtra('prepass-depth', allocated.prepassCenterDepth);
    }
  } else {
    // Case 1 (`none`): `main` owns and clears `mainDepth`.
    mainDepthSeeded = false;
  }

  return ok({ mainDepthSeeded, screenDepth, hzbDepthSource, hzbSourceIsMsaa });
}

function addForwardLegacySsaoCalcPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  aoMask: KernelGraphTextureHandle,
  screenDepth: KernelGraphTextureHandle,
  compositeOnly: boolean,
): Result<void, KernelError> {
  const depthView = builder.view(screenDepth, { aspect: 'depth-only' });
  let bg = 0;
  return builder.addRasterPass('ssao-calc', {
    ...(compositeOnly ? { when: () => false } : {}),
    reads: [depthView],
    colorAttachments: [
      { target: aoMask, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.aoUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      b.bindUniformSlice(1, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      if (bg === 0) return;
      pass.drawFullscreen(frame.shaders.ssaoFullDepth, bg as BindingSetId);
    },
  });
}

function addForwardPreOpaqueScreenSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  screenDepth: KernelGraphTextureHandle,
  hzbDepthSource: KernelGraphTextureHandle,
  hzbSourceIsMsaa: boolean,
  forwardScreenShadow:
    | { readonly mask: KernelGraphTextureHandle; readonly neutral: boolean }
    | undefined,
  compositeOnly: boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<
  {
    readonly forwardHzb: KernelGraphTextureHandle | undefined;
    readonly forwardScreenSurface: KernelGraphTextureHandle | undefined;
    readonly projectedSun?: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  let forwardHzb: KernelGraphTextureHandle | undefined;
  // Projection and contact shadows sample scene depth directly. Only screen
  // AO and inline reflections need this phase to build the shared pyramid.
  const screenAo =
    (topology.forwardScreenRoute === 'route-a' || topology.forwardScreenRoute === 'route-b') &&
    (topology.aoEnabled === true || topology.forwardFullDepthSsao === true);
  if (topology.forwardInlineSsr === true || screenAo) {
    const hzbRes = ensureSharedViewHzb(
      builder,
      topology,
      allocated.targets,
      hzbDepthSource,
      deps,
      hzbSourceIsMsaa,
    );
    if (!hzbRes.ok) return hzbRes;
    forwardHzb = hzbRes.value.texture;
  }

  let projectedSun: KernelGraphTextureHandle | undefined;
  if (topology.virtualShadowMap) {
    const projection = addVirtualShadowMapPasses(
      builder,
      true,
      screenDepth,
      undefined,
      undefined,
      resolveInternalSceneSizeDesc(topology),
      allocated.targets,
    );
    if (!projection.ok) return projection;
    projectedSun = projection.value;
  }
  const screenSurfaceRes = addForwardScreenSurfacePhase(builder, {
    directionalVisibility: projectedSun,
    topology,
    targets: allocated.targets,
    depthSource: screenDepth,
    depthIsMsaa: hzbSourceIsMsaa,
    csmShadowDepth: allocated.csmShadowDepth,
    spotShadowDepth: allocated.spotShadowDepth,
    pointShadowDepth: allocated.pointShadowDepth,
    deps,
  });
  if (!screenSurfaceRes.ok) return screenSurfaceRes;
  const forwardScreenSurface = screenSurfaceRes.value;
  if (forwardScreenSurface !== undefined) {
    return ok({ forwardHzb, forwardScreenSurface });
  }
  if (allocated.contactMask !== undefined) {
    const cmRes =
      topology.hwrtDirectionalShadow === true
        ? addHwrtDirectionalShadowPasses(
            builder,
            screenDepth,
            allocated.contactMask,
            resolveInternalSceneSizeDesc(topology),
            compositeOnly,
          )
        : addContactShadowMaskPass(builder, screenDepth, allocated.contactMask, compositeOnly);
    if (!cmRes.ok) return cmRes;
  }
  if (allocated.forwardSsaoMask !== undefined) {
    const hdrpSsao = tryAddForwardHdrpScreenSsaoPass(
      builder,
      topology,
      allocated.targets,
      screenDepth,
      hzbDepthSource,
      hzbSourceIsMsaa,
      allocated.forwardSsaoMask,
      compositeOnly,
      deps,
    );
    if (!hdrpSsao.ok) return hdrpSsao;
    if (!hdrpSsao.value) {
      const ssaoRes = addForwardLegacySsaoCalcPass(
        builder,
        allocated.forwardSsaoMask,
        screenDepth,
        compositeOnly,
      );
      if (!ssaoRes.ok) return ssaoRes;
    }
  }
  if (forwardScreenShadow !== undefined) {
    const projRes = addForwardScreenShadowProjectionPass(
      builder,
      screenDepth,
      allocated.shadowDepth,
      forwardScreenShadow.mask,
      forwardScreenShadow.neutral,
      topology.hasStencil === true,
    );
    if (!projRes.ok) return projRes;
  }
  return ok({ forwardHzb, forwardScreenSurface, projectedSun });
}

function resolveForwardScreenShadowMask(
  topology: KernelStandardGraphTopology,
  forwardScreenSurface: KernelGraphTextureHandle | undefined,
  forwardScreenShadow:
    | { readonly mask: KernelGraphTextureHandle; readonly neutral: boolean }
    | undefined,
  splitUnfoggedOpaque: boolean,
): KernelGraphTextureHandle | undefined {
  if (
    topology.forwardScreenShadow === undefined ||
    topology.forwardScreenShadow.sceneReceiver === true ||
    !topology.supportsScene4Bgl ||
    topology.deferredPath === true ||
    topology.forwardScreenRoute === 'route-b' ||
    splitUnfoggedOpaque
  ) {
    return undefined;
  }
  if (forwardScreenSurface !== undefined && topology.forwardScreenRoute === 'route-a') {
    return forwardScreenSurface;
  }
  return forwardScreenSurface === undefined ? forwardScreenShadow?.mask : undefined;
}

function addForwardOpaqueAndLegacyAoSubphase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  opaqueResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  compositeOnly: boolean,
  hasBackgroundPass: boolean,
  depthSeeded: boolean,
  hasOcclusionRetest: boolean,
  forwardTwoPhaseHzb: boolean,
  screenDepth: KernelGraphTextureHandle,
  forwardHzb: KernelGraphTextureHandle | undefined,
  projectedSun: KernelGraphTextureHandle | undefined,
  forwardScreenSurface: KernelGraphTextureHandle | undefined,
  forwardScreenShadow:
    | { readonly mask: KernelGraphTextureHandle; readonly neutral: boolean }
    | undefined,
  deps?: KernelStandardPipelineRuntimeDeps,
  splitUnfoggedOpaque = false,
): Result<void, KernelError> {
  const screenShadowMask = resolveForwardScreenShadowMask(
    topology,
    forwardScreenSurface,
    forwardScreenShadow,
    splitUnfoggedOpaque,
  );
  if (screenShadowMask !== undefined) {
    const opaqueRes = addForwardScreenShadowOpaquePass(
      builder,
      allocated.sceneColorTargets,
      opaqueResolve,
      allocated.mainDepth,
      allocated.shadowDepth,
      screenShadowMask,
      hasBackgroundPass,
      topology.hasStencil === true,
      allocated.targets.extras['light-function-atlas'],
      compositeOnly,
    );
    if (!opaqueRes.ok) return opaqueRes;
  } else {
    const opaque = addOpaqueScenePass(
      builder,
      allocated.sceneColorTargets,
      opaqueResolve,
      false,
      allocated.mainDepth,
      allocated.shadowDepth,
      hasBackgroundPass,
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
      topology.hasExternalDepthTarget === true,
      isMsaa,
      topology.hasStencil === true,
      forwardScreenSurface ?? projectedSun ?? allocated.contactMask,
      allocated.targets.extras['light-function-atlas'],
      depthSeeded,
      forwardHzb,
      allocated.ssrHistoryRead,
      allocated.forwardSsaoMask,
      forwardTwoPhaseHzb,
      false,
      compositeOnly,
      {
        spotShadowDepth: allocated.spotShadowDepth,
        pointShadowDepth: allocated.pointShadowDepth,
        seededRetest: hasOcclusionRetest,
        ...(splitUnfoggedOpaque ? { fogSplitFilter: 'fogged-only' as const } : {}),
      },
    );
    if (!opaque.ok) return opaque;
    if (hasOcclusionRetest) {
      const retest = addOptionalOcclusionRetest(builder, topology, features, allocated, isMsaa);
      if (!retest.ok) return retest;
    }
    if (allocated.gbuffer !== undefined && topology.forwardInlineSsr !== true) {
      const gbufRes = addGBufferPass(
        builder,
        allocated.gbuffer,
        topology.compactGbuffer === true,
        !splitUnfoggedOpaque,
        topology.forwardScreenRoute === 'route-b' && deps?.projectedDecalHandle?.supported
          ? forwardScreenSurface
          : undefined,
      );
      if (!gbufRes.ok) return gbufRes;
    }
  }
  if (
    forwardScreenSurface === undefined &&
    !isMsaa &&
    topology.aoEnabled === true &&
    topology.directTargetOutput !== true &&
    deps?.hdrpAoShaders !== undefined
  ) {
    return addKernelForwardSsaoPasses(builder, {
      targets: allocated.targets,
      mainDepth: screenDepth,
      hdrFormat: topology.hdrFormat,
      isMsaaDepth: false,
      shaders: deps.hdrpAoShaders,
    });
  }
  return ok(undefined);
}

function addForwardGeometryLane(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  opaqueResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  compositeOnly: boolean,
  velocityPrimedMainDepth: boolean,
  preservePreOpaqueSky: boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
  splitUnfoggedOpaque = false,
): Result<
  {
    readonly screenDepth: KernelGraphTextureHandle;
    readonly forwardHzb: KernelGraphTextureHandle | undefined;
    readonly forwardScreenSurface: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  const {
    prepassMode,
    forwardScreenShadow,
    hasOcclusionRetest,
    prepassOcclusionRetest,
    forwardTwoPhaseHzb,
  } = resolveForwardGeometryPrepassFlags(topology, features, allocated);

  const prepassRes = addForwardDepthPrepassSubphase(
    builder,
    topology,
    features,
    allocated,
    prepassMode,
    velocityPrimedMainDepth,
    hasOcclusionRetest,
    prepassOcclusionRetest,
    forwardTwoPhaseHzb,
    isMsaa,
    compositeOnly,
  );
  if (!prepassRes.ok) return prepassRes;
  const { mainDepthSeeded, screenDepth, hzbDepthSource, hzbSourceIsMsaa } = prepassRes.value;

  const preScreenRes = addForwardPreOpaqueScreenSubphase(
    builder,
    topology,
    allocated,
    screenDepth,
    hzbDepthSource,
    hzbSourceIsMsaa,
    forwardScreenShadow,
    compositeOnly,
    deps,
  );
  if (!preScreenRes.ok) return preScreenRes;
  const { forwardHzb, forwardScreenSurface } = preScreenRes.value;

  const hasBackgroundPass =
    topology.hasBackgroundTexture === true || topology.hasSkybox || preservePreOpaqueSky;
  const bgRes = addForwardBackgroundPass(
    builder,
    topology,
    allocated,
    opaqueResolve,
    isMsaa,
    mainDepthSeeded,
    compositeOnly,
  );
  if (!bgRes.ok) return bgRes;

  const opRes = addForwardOpaqueAndLegacyAoSubphase(
    builder,
    topology,
    features,
    allocated,
    opaqueResolve,
    isMsaa,
    compositeOnly,
    hasBackgroundPass,
    mainDepthSeeded || bgRes.value,
    // Velocity already wrote the prepass. Move its skipped retest to the opaque instance list.
    hasOcclusionRetest ||
      (velocityPrimedMainDepth && prepassOcclusionRetest && !splitUnfoggedOpaque),
    forwardTwoPhaseHzb,
    screenDepth,
    forwardHzb,
    preScreenRes.value.projectedSun,
    forwardScreenSurface,
    forwardScreenShadow,
    deps,
    splitUnfoggedOpaque,
  );
  if (!opRes.ok) return opRes;
  return ok({ screenDepth, forwardHzb, forwardScreenSurface });
}

/**
 * Real GPU `KernelRenderPipeline` orchestrator for Desktop Forward HDR.
 * Composes Shadow/Pre-Sky -> Depth Prepass & Screen -> Forward Opaque -> Volumetrics/Water/Transparent -> Post/Tonemap/Present
 * through `SrpPipelineComposer("desktop-forward")` without Deferred or Direct-Output branching.
 */
export function createDesktopForwardKernelPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const fwdTopo: KernelStandardGraphTopology = {
    ...topology,
    directTargetOutput: false,
    deferredPath: false,
  };
  return {
    name: 'forgeax::srp-desktop-forward',
    build(builder, requestedFeatures) {
      const features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[] = hasActiveSsgi(
        requestedFeatures,
      )
        ? requestedFeatures.filter((feature) => feature.name !== 'kernel.gtao')
        : requestedFeatures;
      const allocRes = allocateDesktopForwardTargets(builder, fwdTopo, features, deps);
      if (!allocRes.ok) return allocRes;
      const allocated = allocRes.value;
      if (
        fwdTopo.clusterLodTwoPass &&
        !fwdTopo.hasExternalDepthTarget &&
        !fwdTopo.visibilityBuffer
      ) {
        allocated.targets.setExtra?.('cluster-lod-occlusion-depth', allocated.mainDepth);
      }
      const isMsaa = allocated.msaaColor !== undefined;
      const compositeOnly = fwdTopo.compositeOnly === true;
      const opaqueResolve = isMsaa ? allocated.resolveColorTargets : undefined;

      let screenDepth: KernelGraphTextureHandle = allocated.mainDepth;
      let forwardHzb: KernelGraphTextureHandle | undefined = allocated.forwardHzb;
      let forwardScreenSurface: KernelGraphTextureHandle | undefined;

      const composer = new SrpPipelineComposer<SrpKernelGraphSink>('desktop-forward');

      composer.register({
        id: 'forward-shadow-and-sky',
        order: SRP_ORDER.SHADOW,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardShadowAndSkyPhase(builder, fwdTopo, features, allocated);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      composer.register({
        id: 'forward-opaque-lane',
        order: SRP_ORDER.OPAQUE,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const velocityPrimedMainDepth =
            allocated.targets.extras[PREPASS_DEPTH_PRIMED_EXTRA_KEY] === allocated.mainDepth;
          const preservePreOpaqueSky = shouldPreservePreOpaqueAtmosphereSky(
            features,
            allocated.targets,
          );
          const willSplitUnfoggedOpaque =
            fwdTopo.hasOpaqueFog === true &&
            !compositeOnly &&
            deps?.opaqueFogShaders !== undefined &&
            forwardOpaqueFogSplit({
              lane: 'forward',
              analyticFog: true,
              clouds: features.some((f) => f.enabled !== false && f.name.includes('cloud')),
              hasUnfoggedOpaque: fwdTopo.unfoggedOpaque === true,
              atmosphere: readGraphAtmosphereBundle(allocated.targets) !== undefined,
              atmosphereBackgroundOnly: readGraphAtmosphereBundle(
                allocated.targets,
              )?.isBackgroundOnly(),
            });
          const fwdRes = addForwardGeometryLane(
            builder,
            fwdTopo,
            features,
            allocated,
            opaqueResolve,
            isMsaa,
            compositeOnly,
            velocityPrimedMainDepth,
            preservePreOpaqueSky,
            deps,
            willSplitUnfoggedOpaque,
          );
          if (!fwdRes.ok) {
            ctx.graph.fail(fwdRes.error);
            return;
          }
          screenDepth = fwdRes.value.screenDepth;
          forwardHzb = fwdRes.value.forwardHzb;
          forwardScreenSurface = fwdRes.value.forwardScreenSurface;
        },
      });

      composer.register({
        id: 'forward-volumetric-and-transparent',
        order: SRP_ORDER.TRANSPARENT,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const midRes = addSrpMidAndTransparentPhase({
            builder,
            topology: fwdTopo,
            features,
            excludedFeatures: [],
            allocated,
            isMsaa,
            compositeOnly,
            forwardHzb,
            forwardScreenSurface,
            opaqueResolve,
            deps,
          });
          if (!midRes.ok) {
            ctx.graph.fail(midRes.error);
            return;
          }
          if (
            forwardScreenSurface === undefined &&
            isMsaa &&
            fwdTopo.aoEnabled === true &&
            deps?.hdrpAoShaders !== undefined
          ) {
            const aoDepth = allocated.targets.resolvedDepth ?? screenDepth;
            const fwdAoRes = addKernelForwardSsaoPasses(builder, {
              targets: allocated.targets,
              mainDepth: aoDepth,
              hdrFormat: fwdTopo.hdrFormat,
              isMsaaDepth: aoDepth === allocated.mainDepth,
              shaders: deps.hdrpAoShaders,
            });
            if (!fwdAoRes.ok) {
              ctx.graph.fail(fwdAoRes.error);
              return;
            }
          }
          const finRes = addSrpGeometryFinalizePasses(
            builder,
            fwdTopo,
            features,
            allocated,
            isMsaa,
          );
          if (!finRes.ok) ctx.graph.fail(finRes.error);
        },
      });

      composer.register({
        id: 'forward-post-tonemap-present',
        order: SRP_ORDER.POST,
        setup(ctx) {
          if (ctx.graph.firstError !== undefined) return;
          const res = buildStandardPostAndPresentPhase(builder, fwdTopo, features, allocated);
          if (!res.ok) ctx.graph.fail(res.error);
        },
      });

      if (extraSrpFeatures) {
        for (const f of extraSrpFeatures) {
          composer.register(f);
        }
      }

      const { ctx, toResult } = createSrpKernelGraphContext(
        'desktop-forward',
        builder,
        fwdTopo,
        allocated,
        features,
      );
      composer.recordFrame(ctx);
      return toResult();
    },
  };
}

// Shared SRP stage pass emitters reused across Mobile1PassForward, DesktopForward, and Deferred.

import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  addBackgroundTexturePass,
  addClusterLodDebugRasterPass,
  addClusterLodSelectPass,
  addDebugAndUiOverlayPasses,
  addDepthResolvePass,
  addGeometryRoutingDebugPass,
  addLensFlarePasses,
  addLocalExposurePasses,
  addMotionBlurPass,
  addOpaqueScenePass,
  addPlanarDepthPrefilterPass,
  addPresentBlitPass,
  addSkyboxPass,
  addSsrSceneColorHistoryPass,
  addStandardBloomV2Passes,
  addStandardOitPasses,
  addStandardOpaqueFogAndUnfoggedPhase,
  addStandardOutputV2Phase,
  addStandardTypedShadowPasses,
  addTransmissionScenePasses,
  addTransparentScenePass,
  depthFormatHasStencil,
  ensurePostProcessCoveragePass,
  ensureSharedPostSceneColorHalf,
  finishRemainingPostAndBlit,
  hasFusedBeforePresentFeature,
  type KernelStandardGraphTopology,
  OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE,
  prepareFallbackOitDrawList,
  type StandardGraphTargets,
} from '@forgeax/engine-shader/kernel-srp';
import { COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type { BindingSetId, TextureOrTempId } from '../../handles.js';
import {
  filterExcludedFeatures,
  hasActiveStageFeature,
  hasTonemapReplacingPostFeature,
  type KernelStandardPipelineRuntimeDeps,
  runFeatureStages,
} from './targets.js';

export const STANDARD_FORWARD_OPAQUE_UNFOGGED_LABEL = 'standard-forward-opaque-unfogged';

export function buildStandardShadowAndSkyPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  if (topology.clusterLod === true) {
    const clSel = addClusterLodSelectPass(builder);
    if (!clSel.ok) return clSel;
  }
  const preShadow = runFeatureStages(builder, features, allocated.targets, ['before-shadow']);
  if (!preShadow.ok) return preShadow;
  const sh = addStandardTypedShadowPasses(builder, topology, {
    csmShadowDepth: allocated.csmShadowDepth,
    staticCsmShadowDepth: allocated.staticShadowDepth,
    spotShadowDepth: allocated.spotShadowDepth,
    pointShadowDepth: allocated.pointShadowDepth,
  });
  if (!sh.ok) return sh;
  const mid = runFeatureStages(builder, features, allocated.targets, [
    'after-shadow',
    'environment',
  ]);
  if (!mid.ok) return mid;
  // In Deferred, emit Sky/Background before `standard-gbuffer` (hdrColor starts with sky).
  // In Forward, Sky/Background is emitted immediately before `standard-forward-opaque` inside
  // `buildStandardGeometryPhase` sharing `mainDepth` + `storeOp: 'auto'` so sky + opaque +
  // transparent merge into ONE GPU render pass.
  if (allocated.deferredGbuffer !== undefined && topology.directOutputMergedPass !== true) {
    const skyTarget = allocated.hdrColor;
    const directOutput =
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
    if (topology.hasBackgroundTexture) {
      const bg = addBackgroundTexturePass(builder, skyTarget, directOutput, {
        compositeOnly: topology.compositeOnly === true,
      });
      if (!bg.ok) return bg;
    } else if (topology.hasSkybox) {
      const sky = addSkyboxPass(builder, skyTarget, directOutput, {
        compositeOnly: topology.compositeOnly === true,
      });
      if (!sky.ok) return sky;
    }
  }
  return runFeatureStages(builder, features, allocated.targets, ['before-scene', 'before-opaque']);
}

export function addGeometryPostSubpasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa && allocated.externalDepth !== undefined) {
    const resolveDepth = addDepthResolvePass(
      builder,
      allocated.mainDepth,
      allocated.externalDepth,
      'standard-external-depth-resolve',
      true,
      { compositeOnly: topology.compositeOnly === true },
    );
    if (!resolveDepth.ok) return resolveDepth;
  }
  return ok(undefined);
}

function addMediumMsaaPairedResolves(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const msaaColor = allocated.msaaColor;
  if (msaaColor === undefined) {
    return kernelErr(
      'kernel-pass-resource-conflict',
      'standard-graph.addMediumMsaaPairedResolves',
      'allocated msaaColor target',
      'addMediumMsaaPairedResolves requires msaaColor target',
    );
  }
  const depthView = builder.view(allocated.mainDepth, { aspect: 'depth-only' });
  const opaqueColorRes = builder.createTexture('single-layer-medium-opaque-color', {
    format: allocated.hdrColor.format,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    fullMipChain: true,
  });
  if (!opaqueColorRes.ok) return opaqueColorRes;
  const opaqueDepthR32Res = builder.createTexture('single-layer-medium-opaque-depth', {
    format: 'r32float',
  });
  if (!opaqueDepthR32Res.ok) return opaqueDepthR32Res;

  let opaqueBg = 0;
  const depthSnap = allocated.opaqueDepthSnapshot;
  const hasDepthSnap = depthSnap !== undefined;
  const opaqueResolveRes = builder.addRasterPass('single-layer-medium-opaque-resolve', {
    when: (frame) => !frame.compositeOnly,
    reads: [msaaColor, depthView],
    colorAttachments: [
      {
        target: opaqueColorRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
      {
        target: opaqueDepthR32Res.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    ...(depthSnap !== undefined
      ? {
          depthAttachment: {
            target: depthSnap,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
            clearDepth: 0.0,
          },
        }
      : {}),
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, msaaColor);
      res.bindTexture(b, 1, depthView);
      opaqueBg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(
        hasDepthSnap
          ? frame.shaders.mediumMsaaPairedResolveWithDepth
          : frame.shaders.mediumMsaaPairedResolve,
        opaqueBg as BindingSetId,
      );
    },
  });
  if (!opaqueResolveRes.ok) return opaqueResolveRes;

  return ok(opaqueColorRes.value);
}

export function addOptionalOpaqueSnapshots(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  let pairedMediumBackdrop: KernelGraphTextureHandle | undefined;
  if (topology.hasSingleLayerMedium === true && isMsaa && allocated.msaaColor !== undefined) {
    const pairedRes = addMediumMsaaPairedResolves(builder, allocated);
    if (!pairedRes.ok) return pairedRes;
    pairedMediumBackdrop = pairedRes.value;
  } else if (allocated.opaqueDepthSnapshot !== undefined) {
    const snapSource = allocated.targets.resolvedDepth ?? allocated.mainDepth;
    const snapIsMsaa = snapSource === allocated.mainDepth && isMsaa;
    const snapRes = addDepthResolvePass(
      builder,
      snapSource,
      allocated.opaqueDepthSnapshot,
      'standard-opaque-depth-snapshot',
      snapIsMsaa,
      { compositeOnly: topology.compositeOnly === true },
    );
    if (!snapRes.ok) return snapRes;
  }
  if (allocated.opaqueColorSnapshot !== undefined) {
    const copyCol = builder.addCopyTexturePass('standard-opaque-color-snapshot', {
      source:
        pairedMediumBackdrop ?? (isMsaa ? allocated.hdrColor : allocated.targets.currentColor),
      destination: allocated.opaqueColorSnapshot,
    });
    if (!copyCol.ok) return copyCol;
  }
  return ok(pairedMediumBackdrop);
}

export function addOptionalOcclusionRetest(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa || !hasActiveStageFeature(features, ['after-opaque-visible'])) return ok(undefined);
  const visible = runFeatureStages(builder, features, allocated.targets, ['after-opaque-visible']);
  if (!visible.ok) return visible;
  return addOpaqueScenePass(
    builder,
    allocated.sceneColorTargets,
    undefined,
    true,
    allocated.mainDepth,
    allocated.shadowDepth,
    false,
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
    topology.hasExternalDepthTarget === true,
    false,
    topology.hasStencil === true,
    allocated.contactMask,
    allocated.targets.extras['light-function-atlas'],
    false,
    allocated.forwardHzb,
    allocated.ssrHistoryRead,
    allocated.forwardSsaoMask,
    false,
    true,
  );
}

export function addForwardBackgroundPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  opaqueResolve: readonly KernelGraphTextureHandle[] | undefined,
  isMsaa: boolean,
  mainDepthSeeded: boolean,
  compositeOnly: boolean,
): Result<boolean, KernelError> {
  if (topology.hasBackgroundTexture !== true && !topology.hasSkybox) return ok(false);
  const skyTarget = allocated.msaaColor ?? allocated.hdrColor;
  const directOutput =
    topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
  const canShareDepthWithSky = !(topology.hasExternalDepthTarget === true && !isMsaa);
  const skyOptions = {
    resolveTarget: opaqueResolve?.[0],
    ...(canShareDepthWithSky
      ? {
          mainDepth: allocated.mainDepth,
          depthLoadOp: (mainDepthSeeded ? 'load' : 'clear') as GPULoadOp,
        }
      : {}),
    compositeOnly,
  };
  if (topology.hasBackgroundTexture === true) {
    const bg = addBackgroundTexturePass(builder, skyTarget, directOutput, skyOptions);
    if (!bg.ok) return bg;
  } else if (topology.hasSkybox) {
    const sky = addSkyboxPass(builder, skyTarget, directOutput, skyOptions);
    if (!sky.ok) return sky;
  }
  return ok(canShareDepthWithSky);
}

function resolveDebugOverlayDepth(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const isMsaa = allocated.msaaColor !== undefined;
  const scaled =
    (!topology.directTargetOutput || allocated.directUsesTransientSceneColor) &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999;
  if (!scaled && (!isMsaa || allocated.targets.resolvedDepth !== undefined)) {
    return ok(allocated.targets.resolvedDepth ?? allocated.mainDepth);
  }
  const fullDepthRes = builder.createTexture('standard-debug-lines-depth', {
    format: 'depth32float',
  });
  if (!fullDepthRes.ok) return fullDepthRes;
  const srcDepth = allocated.targets.resolvedDepth ?? allocated.mainDepth;
  const srcIsMsaa = srcDepth === allocated.mainDepth && isMsaa;
  const res = addDepthResolvePass(
    builder,
    srcDepth,
    fullDepthRes.value,
    'standard-debug-lines-depth-resolve',
    srcIsMsaa,
    { compositeOnly: topology.compositeOnly === true },
  );
  if (!res.ok) return res;
  return ok(fullDepthRes.value);
}

function addStandardPresentFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  debugLinesHandled = false,
): Result<void, KernelError> {
  if (topology.hasDebugLines && !debugLinesHandled) {
    const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
    if (!debugDepthRes.ok) return debugDepthRes;
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      allocated.outputTarget,
      debugDepthRes.value,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
  }
  if (!topology.hasExternalOutputTarget) {
    if (topology.hasUiOverlay) {
      const ui = addDebugAndUiOverlayPasses(
        builder,
        { ...topology, hasDebugLines: false },
        allocated.hdrColor,
        allocated.mainDepth,
        allocated.outputTarget,
      );
      if (!ui.ok) return ui;
    }

    const prePresent = runFeatureStages(builder, features, allocated.targets, ['before-present']);
    if (!prePresent.ok) return prePresent;
  }

  if (topology.hasReadback) {
    return builder.addReadbackPass('standard-readback', {
      source: allocated.outputTarget,
      ticketId: (frame) => frame.readbackTicketId ?? 0,
      mipLevel: (frame) => frame.outputColorMipLevel,
      arrayLayer: (frame) => frame.outputColorLayer,
    });
  }
  return ok(undefined);
}

function addDirectReadbackPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  outputTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: outputTarget,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;
  if (topology.hasLdrReadback === true) {
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: outputTarget,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  if (topology.hasReadback) {
    return builder.addReadbackPass('standard-readback', {
      source: outputTarget,
      ticketId: (frame) => frame.readbackTicketId ?? 0,
      mipLevel: (frame) => frame.outputColorMipLevel,
      arrayLayer: (frame) => frame.outputColorLayer,
    });
  }
  return ok(undefined);
}

function addSnapshotCopyPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  preTonemapHdr: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const count = topology.snapshotCopyCount ?? 0;
  for (let i = 0; i < count; i++) {
    const idx = i;
    const dst = builder.importTexture(
      `standard-snapshot-dst-${idx}`,
      { format: topology.hdrFormat },
      (frame) => (frame.snapshotCopies?.[idx]?.dstTextureId ?? 0) as TextureOrTempId,
    );
    if (!dst.ok) return dst;
    const cp = builder.addCopyTexturePass(`standard-snapshot-copy-${idx}`, {
      source: preTonemapHdr,
      destination: dst.value,
      width: (frame) => frame.snapshotCopies?.[idx]?.width ?? 1,
      height: (frame) => frame.snapshotCopies?.[idx]?.height ?? 1,
      origin: (frame) => frame.snapshotCopies?.[idx],
    });
    if (!cp.ok) return cp;
  }
  return ok(undefined);
}

function addExtraReadbackPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<void, KernelError> {
  const formats = topology.extraReadbackFormats;
  if (formats === undefined || formats.length === 0) return ok(undefined);
  for (let i = 0; i < formats.length; i++) {
    const idx = i;
    const src = builder.importTexture(
      `standard-extra-readback-src-${idx}`,
      { format: formats[idx] ?? 'rgba8unorm' },
      (frame) => (frame.extraReadbacks?.[idx]?.textureId ?? 0) as TextureOrTempId,
    );
    if (!src.ok) return src;
    const rb = builder.addReadbackPass(`standard-extra-readback-${idx}`, {
      source: src.value,
      ticketId: (frame) => frame.extraReadbacks?.[idx]?.ticketId ?? 0,
      mipLevel: (frame) => frame.extraReadbacks?.[idx]?.mipLevel ?? 0,
      arrayLayer: (frame) => frame.extraReadbacks?.[idx]?.arrayLayer ?? 0,
    });
    if (!rb.ok) return rb;
  }
  return ok(undefined);
}

function runBeforePostAndMotionBlur(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const deferredGtaoFeature =
    topology.deferredGtao === true && allocated.deferredGbuffer?.screenAo !== undefined
      ? features.find((f) => f.enabled !== false && f.name === 'kernel.gtao')
      : undefined;
  const beforePostPool = filterExcludedFeatures(features, [deferredGtaoFeature]);
  if (topology.hasMotionBlur !== true) {
    return runFeatureStages(builder, beforePostPool, allocated.targets, ['before-post']);
  }
  const isPreMotionBlur = (f: KernelRenderFeature<KernelStandardPipelineFrame>) =>
    f.stage === 'before-post' &&
    (f.name === 'kernel.gtao' ||
      f.name === 'kernel.ssgi' ||
      f.name === 'kernel.taa' ||
      f.name === 'kernel.tsr');
  const preMbFeatures = beforePostPool.filter(isPreMotionBlur);
  const postMbFeatures = beforePostPool.filter(
    (f) => f.stage === 'before-post' && !isPreMotionBlur(f),
  );
  const preMbRes = runFeatureStages(builder, preMbFeatures, allocated.targets, ['before-post']);
  if (!preMbRes.ok) return preMbRes;
  const mbDepth = allocated.targets.resolvedDepth ?? allocated.mainDepth;
  const mbUseMsaaDepth = mbDepth === allocated.mainDepth && topology.sampleCount === 4;
  const mbRes = addMotionBlurPass(
    builder,
    allocated.targets,
    mbDepth,
    topology.hdrFormat,
    mbUseMsaaDepth,
    topology.supportsCompute ?? topology.supportsScene4Bgl,
    {
      supportsStorageTexture: topology.supportsStorageTexture,
      rg16floatRenderable: topology.rg16floatRenderable,
    },
  );
  if (!mbRes.ok) return mbRes;
  return runFeatureStages(builder, postMbFeatures, allocated.targets, ['before-post']);
}

function buildPostGlareOrBloomInputs(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  postHalf: KernelGraphTextureHandle | undefined,
  bloomHalf = postHalf,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  let bloomTopMip: KernelGraphTextureHandle | undefined;
  if (topology.bloomEnabled) {
    const bloomRes = addStandardBloomV2Passes(builder, topology, allocated.targets, bloomHalf);
    if (!bloomRes.ok) return bloomRes;
    bloomTopMip = bloomRes.value;
  }
  if (topology.hasLensFlare === true && postHalf !== undefined) {
    const surfW = Math.max(1, topology.surfaceWidth ?? 1);
    const surfH = Math.max(1, topology.surfaceHeight ?? 1);
    return addLensFlarePasses(builder, postHalf, topology.hdrFormat, bloomTopMip, surfW, surfH);
  }
  return ok(bloomTopMip);
}

export function buildDirectPostAndPresentPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  outputStages: readonly KernelRenderFeatureStage[],
): Result<void, KernelError> {
  if (
    allocated.targets.currentColor.id !== allocated.outputTarget.id &&
    !hasFusedBeforePresentFeature(features, topology)
  ) {
    if (topology.planarDepthPrefilter === true) {
      const prefilterDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
      if (!prefilterDepthRes.ok) return prefilterDepthRes;
      const prefilter = addPlanarDepthPrefilterPass(
        builder,
        allocated.targets.currentColor,
        prefilterDepthRes.value,
        allocated.outputTarget,
      );
      if (!prefilter.ok) return prefilter;
    } else {
      const blit = addPresentBlitPass(
        builder,
        allocated.targets.currentColor,
        allocated.outputTarget,
      );
      if (!blit.ok) return blit;
    }
    allocated.targets.setCurrentColor(allocated.outputTarget);
  }
  if (topology.hasDebugLines) {
    const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
    if (!debugDepthRes.ok) return debugDepthRes;
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      allocated.outputTarget,
      debugDepthRes.value,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
  }
  const afterPost = runFeatureStages(builder, features, allocated.targets, outputStages);
  if (!afterPost.ok) return afterPost;
  return addDirectReadbackPasses(builder, topology, allocated.outputTarget);
}

function runTonemapAndPostStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareOrBloomTex: KernelGraphTextureHandle | undefined,
): Result<boolean, KernelError> {
  if (hasTonemapReplacingPostFeature(features, topology) && glareOrBloomTex === undefined) {
    const covRes = ensurePostProcessCoveragePass(builder, features, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, features, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
    const blitRes = finishRemainingPostAndBlit(builder, topology, allocated, features);
    return blitRes.ok ? ok(false) : blitRes;
  }
  const v2Res = addStandardOutputV2Phase(
    builder,
    topology,
    features,
    allocated,
    preTonemapHdr,
    glareOrBloomTex,
    (target) => {
      const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
      if (!debugDepthRes.ok) return debugDepthRes;
      return addDebugAndUiOverlayPasses(
        builder,
        { ...topology, hasUiOverlay: false },
        target,
        debugDepthRes.value,
        target,
      );
    },
  );
  if (!v2Res.ok) return v2Res;
  const remaining = v2Res.value.remainingPostFeatures;
  if (remaining.length > 0) {
    const covRes = ensurePostProcessCoveragePass(builder, remaining, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, remaining, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
  }
  const blitRes = finishRemainingPostAndBlit(builder, topology, allocated, features);
  return blitRes.ok ? ok(v2Res.value.debugLinesHandled) : blitRes;
}

export function buildStandardPostAndPresentPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const outputStages: readonly KernelRenderFeatureStage[] = topology.hasExternalOutputTarget
    ? ['after-post']
    : ['after-post', 'before-present'];
  if (topology.directTargetOutput === true) {
    return buildDirectPostAndPresentPhase(builder, topology, features, allocated, outputStages);
  }

  const prePostRes = runBeforePostAndMotionBlur(builder, topology, features, allocated);
  if (!prePostRes.ok) return prePostRes;

  // Wave C: single shared `post-scene-color-half` before Auto-Exposure, Bloom, and LensFlare.
  const halfRes = ensureSharedPostSceneColorHalf(builder, topology, features, allocated.targets);
  if (!halfRes.ok) return halfRes;
  const postHalf = halfRes.value;

  const afterMbRes = runFeatureStages(builder, features, allocated.targets, ['after-motion-blur']);
  if (!afterMbRes.ok) return afterMbRes;

  let gradeSource = allocated.targets.currentColor;
  let bloomHalf = postHalf;
  if (topology.localExposure && postHalf !== undefined) {
    const local = addLocalExposurePasses(builder, topology, allocated.targets, postHalf);
    if (!local.ok) return local;
    gradeSource = local.value.scene;
    bloomHalf = local.value.bloom;
  }
  const glareRes = buildPostGlareOrBloomInputs(builder, topology, allocated, postHalf, bloomHalf);
  if (!glareRes.ok) return glareRes;
  const glareOrBloomTex = glareRes.value;

  const preTonemapHdr = allocated.targets.currentColor;
  const snaps = addSnapshotCopyPasses(builder, topology, preTonemapHdr);
  if (!snaps.ok) return snaps;
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: preTonemapHdr,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;

  const tmRes = runTonemapAndPostStages(
    builder,
    topology,
    features,
    allocated,
    gradeSource,
    glareOrBloomTex,
  );
  if (!tmRes.ok) return tmRes;
  const debugLinesHandled = tmRes.value;

  const afterPost = runFeatureStages(builder, features, allocated.targets, ['after-post']);
  if (!afterPost.ok) return afterPost;
  const extraRb = addExtraReadbackPasses(builder, topology);
  if (!extraRb.ok) return extraRb;
  return addStandardPresentFinalizePasses(
    builder,
    topology,
    features,
    allocated,
    debugLinesHandled,
  );
}

export function hasActiveSsgi(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return features.some((feature) => feature.enabled !== false && feature.name === 'kernel.ssgi');
}

export interface SrpMidAndTransparentInput {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly excludedFeatures: readonly (
    | KernelRenderFeature<KernelStandardPipelineFrame>
    | undefined
  )[];
  readonly allocated: StandardGraphTargets;
  readonly isMsaa: boolean;
  readonly compositeOnly: boolean;
  readonly forwardHzb?: KernelGraphTextureHandle | undefined;
  readonly forwardScreenSurface?: KernelGraphTextureHandle | undefined;
  readonly opaqueResolve?: readonly KernelGraphTextureHandle[] | undefined;
  readonly deps?: KernelStandardPipelineRuntimeDeps | undefined;
}

function splitAfterOpaqueFeatures(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  excludedFeatures: readonly (KernelRenderFeature<KernelStandardPipelineFrame> | undefined)[],
): {
  readonly midFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly cloudAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly preFogAfterOpaque: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
} {
  const midFeatures = filterExcludedFeatures(features, excludedFeatures);
  return {
    midFeatures,
    cloudAfterOpaque: midFeatures.filter(
      (f) => f.enabled !== false && f.stage === 'after-opaque' && f.name.includes('cloud'),
    ),
    preFogAfterOpaque: midFeatures.filter(
      (f) => f.enabled !== false && f.stage === 'after-opaque' && !f.name.includes('cloud'),
    ),
  };
}

function addClusterLodDebugRasterIfNeeded(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa || topology.clusterLodDebug !== true) return ok(undefined);
  const clDbg = addClusterLodDebugRasterPass(builder, allocated.mainDepth, topology.renderScale);
  if (!clDbg.ok) return clDbg;
  allocated.targets.setExtra('cluster-lod-vis-id', clDbg.value);
  return ok(undefined);
}

export function addSrpMidAndTransparentPhase(
  input: SrpMidAndTransparentInput,
): Result<void, KernelError> {
  const {
    builder,
    topology,
    features,
    excludedFeatures,
    allocated,
    isMsaa,
    compositeOnly,
    forwardHzb,
    forwardScreenSurface,
    opaqueResolve,
    deps,
  } = input;
  const clDbgRes = addClusterLodDebugRasterIfNeeded(builder, topology, allocated, isMsaa);
  if (!clDbgRes.ok) return clDbgRes;
  const { midFeatures, cloudAfterOpaque, preFogAfterOpaque } = splitAfterOpaqueFeatures(
    features,
    excludedFeatures,
  );

  const emitOpaqueFogAndUnfogged = (): Result<void, KernelError> =>
    addStandardOpaqueFogAndUnfoggedPhase(
      builder,
      topology,
      features,
      allocated.targets,
      isMsaa ? (allocated.msaaColor ?? allocated.hdrColor) : allocated.targets.currentColor,
      allocated.mainDepth,
      isMsaa ? 4 : 1,
      deps,
      allocated.deferredGbuffer === undefined
        ? () =>
            addOpaqueScenePass(
              builder,
              allocated.sceneColorTargets,
              opaqueResolve,
              false,
              allocated.mainDepth,
              allocated.shadowDepth,
              true,
              topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
              topology.hasExternalDepthTarget === true,
              isMsaa,
              topology.hasStencil === true,
              forwardScreenSurface ?? allocated.contactMask,
              allocated.targets.extras['light-function-atlas'],
              true,
              forwardHzb,
              allocated.ssrHistoryRead,
              allocated.forwardSsaoMask,
              false,
              false,
              compositeOnly,
              {
                passName: STANDARD_FORWARD_OPAQUE_UNFOGGED_LABEL,
                spotShadowDepth: allocated.spotShadowDepth,
                pointShadowDepth: allocated.pointShadowDepth,
                forceLoadColor: true,
                forceLoadDepth: true,
                fogSplitFilter: 'unfogged-only',
              },
            )
        : undefined,
      isMsaa ? allocated.hdrColor : undefined,
    );

  const emitWaterSlwPhase = (
    pairedMediumBackdrop?: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    if (topology.hasWaterSlw !== true || !topology.supportsScene4Bgl) return ok(undefined);
    let waterBackdrop = pairedMediumBackdrop ?? allocated.opaqueColorSnapshot;
    if (waterBackdrop === undefined) {
      const backdropRes = builder.createTexture('water-slw-backdrop', {
        format: allocated.hdrColor.format,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!backdropRes.ok) return backdropRes;
      waterBackdrop = backdropRes.value;
      const copyRes = builder.addCopyTexturePass('water-slw-backdrop-copy', {
        source: isMsaa ? allocated.hdrColor : allocated.targets.currentColor,
        destination: waterBackdrop,
      });
      if (!copyRes.ok) return copyRes;
    }
    const waterTargets =
      allocated.sceneColorTargets.length > 1 || isMsaa
        ? allocated.sceneColorTargets
        : [allocated.targets.currentColor];
    const waterResolve = isMsaa ? allocated.resolveColorTargets : undefined;
    const waterLumenHzb = allocated.targets.extras.lumenHzbRaw;
    const waterLumenGi = allocated.targets.extras.lumenTranslucencyGi;
    const waterLumenExtras =
      waterLumenHzb !== undefined || waterLumenGi !== undefined
        ? { hzb: waterLumenHzb, ssrBackdrop: waterBackdrop, translucencyGi: waterLumenGi }
        : undefined;
    const waterRes = addTransparentScenePass(
      builder,
      waterTargets,
      waterResolve,
      false,
      allocated.mainDepth,
      allocated.shadowDepth,
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
      isMsaa,
      topology.hasStencil === true,
      'water-slw-inner-color',
      waterBackdrop,
      undefined,
      undefined,
      allocated.contactMask,
      allocated.opaqueDepthSnapshot,
      allocated.opaqueColorSnapshot,
      [2550, 2550],
      compositeOnly,
      allocated.spotShadowDepth,
      allocated.pointShadowDepth,
      undefined,
      waterLumenExtras,
    );
    if (!waterRes.ok) return waterRes;
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
  };

  const resolveLumenTransparentExtras = (
    existingBackdrop: KernelGraphTextureHandle | undefined,
  ): Result<
    | {
        readonly hzb?: KernelGraphTextureHandle | undefined;
        readonly ssrBackdrop?: KernelGraphTextureHandle | undefined;
        readonly translucencyGi?: KernelGraphTextureHandle | undefined;
      }
    | undefined,
    KernelError
  > => {
    const lumenHzb = allocated.targets.extras.lumenHzbRaw;
    const lumenGi = allocated.targets.extras.lumenTranslucencyGi;
    if (lumenHzb === undefined && lumenGi === undefined) return ok(undefined);
    let ssrBackdrop = existingBackdrop ?? allocated.opaqueColorSnapshot;
    if (
      ssrBackdrop === undefined &&
      lumenHzb !== undefined &&
      topology.directTargetOutput !== true
    ) {
      const texRes = builder.createTexture('lumen-transparent-ssr-backdrop', {
        format: allocated.hdrColor.format,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!texRes.ok) return texRes;
      const copyRes = builder.addCopyTexturePass('lumen-transparent-ssr-backdrop-copy', {
        source: isMsaa ? allocated.hdrColor : allocated.targets.currentColor,
        destination: texRes.value,
      });
      if (!copyRes.ok) return copyRes;
      ssrBackdrop = texRes.value;
    }
    return ok({ hzb: lumenHzb, ssrBackdrop, translucencyGi: lumenGi });
  };

  const resolveOitLumenExtras = () => {
    const oitLumenHzb = allocated.targets.extras.lumenHzbRaw;
    return {
      lumenHzb: oitLumenHzb,
      lumenTranslucencyGi: allocated.targets.extras.lumenTranslucencyGi,
      lumenSsrBackdrop:
        oitLumenHzb !== undefined
          ? isMsaa
            ? allocated.hdrColor
            : allocated.targets.currentColor
          : undefined,
    };
  };

  const resolveTransparentQueueRange = (useOit: boolean): readonly [number, number] | undefined => {
    if (useOit) return [4000, 5000];
    if (topology.hasWaterSlw === true) return [2551, 5000];
    return undefined;
  };

  const emitTransparentPhase = (
    pairedMediumBackdrop: KernelGraphTextureHandle | undefined,
  ): Result<void, KernelError> => {
    if (!topology.hasTransparent) return ok(undefined);
    const transpTargets =
      allocated.sceneColorTargets.length > 1 || isMsaa
        ? allocated.sceneColorTargets
        : [allocated.targets.currentColor];
    const transpResolve = isMsaa ? allocated.resolveColorTargets : undefined;
    const useOit = topology.oitEnabled === true && topology.directTargetOutput !== true;
    const transpLumenRes =
      topology.hasTransmission !== true && topology.supportsScene4Bgl
        ? resolveLumenTransparentExtras(pairedMediumBackdrop)
        : ok(undefined);
    if (!transpLumenRes.ok) return transpLumenRes;
    const transparentQueueRange = resolveTransparentQueueRange(useOit);
    const transp =
      topology.hasTransmission === true && topology.supportsScene4Bgl
        ? addTransmissionScenePasses(
            builder,
            topology,
            allocated,
            transpTargets,
            transpResolve,
            isMsaa,
            pairedMediumBackdrop,
            useOit ? [OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE, 5000] : undefined,
          )
        : addTransparentScenePass(
            builder,
            transpTargets,
            transpResolve,
            false,
            allocated.mainDepth,
            allocated.shadowDepth,
            topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
            isMsaa,
            topology.hasStencil === true,
            undefined,
            undefined,
            undefined,
            undefined,
            allocated.contactMask,
            allocated.opaqueDepthSnapshot,
            allocated.opaqueColorSnapshot,
            transparentQueueRange,
            compositeOnly,
            allocated.spotShadowDepth,
            allocated.pointShadowDepth,
            undefined,
            transpLumenRes.value,
          );
    if (!transp.ok) return transp;
    if (useOit) {
      const oitRes = addStandardOitPasses(builder, {
        topology,
        targets: allocated.targets,
        targetColor: transpTargets[0] as KernelGraphTextureHandle,
        resolveColor: transpResolve?.[0],
        depthHandle: allocated.mainDepth,
        depthHasStencil:
          topology.hasStencil === true || depthFormatHasStencil(allocated.mainDepth.format),
        shadowDepth: allocated.shadowDepth,
        spotShadowDepth: allocated.spotShadowDepth,
        pointShadowDepth: allocated.pointShadowDepth,
        contactMask: forwardScreenSurface ?? allocated.contactMask,
        forwardHzb,
        forwardSsaoMask: allocated.forwardSsaoMask,
        ssrHistoryRead: allocated.ssrHistoryRead,
        ...resolveOitLumenExtras(),
        prepareFallbackOit: (frame, res, draws) =>
          prepareFallbackOitDrawList(
            frame,
            res,
            draws,
            allocated.shadowDepth,
            allocated.spotShadowDepth,
            forwardScreenSurface ?? allocated.contactMask,
            forwardHzb,
            allocated.forwardSsaoMask,
            allocated.ssrHistoryRead,
          ),
      });
      if (!oitRes.ok) return oitRes;
    }
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
  };

  if (topology.waterUnderwater === true) {
    const preDepth = runFeatureStages(builder, midFeatures, allocated.targets, ['after-depth']);
    if (!preDepth.ok) return preDepth;
    const preOpaque = runFeatureStages(builder, preFogAfterOpaque, allocated.targets, [
      'after-opaque',
    ]);
    if (!preOpaque.ok) return preOpaque;
    const fogRes = emitOpaqueFogAndUnfogged();
    if (!fogRes.ok) return fogRes;
    const cloudRes = runFeatureStages(builder, cloudAfterOpaque, allocated.targets, [
      'after-opaque',
    ]);
    if (!cloudRes.ok) return cloudRes;
    const preTransp = runFeatureStages(builder, midFeatures, allocated.targets, [
      'before-transparent',
    ]);
    if (!preTransp.ok) return preTransp;
    const transpRes = emitTransparentPhase(undefined);
    if (!transpRes.ok) return transpRes;
    const snapRes = addOptionalOpaqueSnapshots(builder, topology, allocated, isMsaa);
    if (!snapRes.ok) return snapRes;
    if (allocated.opaqueDepthSnapshot !== undefined) {
      allocated.targets.setExtra?.('opaque-depth', allocated.opaqueDepthSnapshot);
    }
    const waterStage = runFeatureStages(builder, midFeatures, allocated.targets, ['before-medium']);
    if (!waterStage.ok) return waterStage;
    return emitWaterSlwPhase(snapRes.value);
  }

  const preDepth = runFeatureStages(builder, midFeatures, allocated.targets, ['after-depth']);
  if (!preDepth.ok) return preDepth;
  const preOpaque = runFeatureStages(builder, preFogAfterOpaque, allocated.targets, [
    'after-opaque',
  ]);
  if (!preOpaque.ok) return preOpaque;
  const fogRes = emitOpaqueFogAndUnfogged();
  if (!fogRes.ok) return fogRes;
  const cloudRes = runFeatureStages(builder, cloudAfterOpaque, allocated.targets, ['after-opaque']);
  if (!cloudRes.ok) return cloudRes;
  const mid = runFeatureStages(builder, midFeatures, allocated.targets, [
    'before-medium',
    'before-transparent',
  ]);
  if (!mid.ok) return mid;
  const snapRes = addOptionalOpaqueSnapshots(builder, topology, allocated, isMsaa);
  if (!snapRes.ok) return snapRes;
  if (allocated.opaqueDepthSnapshot !== undefined) {
    allocated.targets.setExtra?.('opaque-depth', allocated.opaqueDepthSnapshot);
  }
  const waterSlwRes = emitWaterSlwPhase(snapRes.value);
  if (!waterSlwRes.ok) return waterSlwRes;
  return emitTransparentPhase(snapRes.value);
}

export function addSrpGeometryFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (!isMsaa && topology.geometryRoutingDebug === true) {
    const grDbg = addGeometryRoutingDebugPass(builder, allocated.mainDepth, topology.renderScale);
    if (!grDbg.ok) return grDbg;
    allocated.targets.setExtra('geometry-routing-id', grDbg.value);
  }
  const postSub = addGeometryPostSubpasses(builder, topology, allocated, isMsaa);
  if (!postSub.ok) return postSub;
  if (allocated.ssrHistoryWrite !== undefined) {
    const histColorSrc =
      isMsaa && !topology.hasTransparent ? allocated.hdrColor : allocated.targets.currentColor;
    const histRes = addSsrSceneColorHistoryPass(builder, histColorSrc, allocated.ssrHistoryWrite);
    if (!histRes.ok) return histRes;
  }
  return runFeatureStages(builder, features, allocated.targets, ['after-transparent', 'scene']);
}

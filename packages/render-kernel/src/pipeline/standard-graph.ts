// Declarative Standard 3D PBR RenderPipeline built directly over KernelRenderGraph.
// Composes Shadow/CSM -> Skybox -> Opaque (4-BGL or WebGL2 uniform) -> Transparent ->
// HDR Bloom -> Multi-Curve Output Transform (ACES/AgX/Reinhard/Neutral/None + Vignette) ->
// FXAA -> DebugDraw + UI Overlay -> optional Readback, with all 16 user KernelRenderFeature
// injection stages and ping-pong `targets.currentColor` handoff.

import { COLOR_DOMAIN_DISPLAY_ENCODED, COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import { createPipelineTargets } from '../graph/builder.js';
import type { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
} from '../graph/types.js';
import type { BindingSetId, TextureOrTempId } from '../handles.js';
import { forwardOpaqueFogSplit } from './analytic-fog-pass.js';
import type { KernelDepthPyramidGraphOutput, KernelDepthPyramidShaders } from './depth-pyramid.js';
import { readGraphAtmosphereBundle } from './features/atmosphere-sky-feature.js';
import {
  PREPASS_CENTER_DEPTH_EXTRA_KEY,
  PREPASS_DEPTH_PRIMED_EXTRA_KEY,
  PREPASS_DISABLED_EXTRA_KEY,
  SCENE_TEMPORAL_MSAA_EXTRA_KEY,
  SCENE_VELOCITY_DEPTH_EXTRA_KEY,
} from './features/scene-velocity-feature.js';
import {
  findSubsurfaceScatterFeature,
  installDeferredSubsurfaceScatterFeature,
} from './features/subsurface-scatter-feature.js';
import { FORWARD_DIRECTIONAL_SHADOW_PASS } from './forward-screen-shadow.js';

const STANDARD_FORWARD_OPAQUE_UNFOGGED_LABEL = 'standard-forward-opaque-unfogged';

import {
  addKernelDeferredGtaoPasses,
  addKernelDeferredSsaoPasses,
  addKernelForwardSsaoPasses,
  type KernelHdrpAoShaders,
} from './hdrp-ao.js';
import { addKernelDeferredSsrPasses, type KernelDeferredSsrShaders } from './hzb-ssr.js';
import { addChromaticAberrationPass, addLensFlarePasses } from './lens-post.js';
import { resolveRenderScaledExtent } from './math.js';
import { addMotionBlurPass } from './motion-blur.js';
import {
  addDeferredForwardOpaquePass,
  addDeferredGBufferPass,
  addDeferredLightingPass,
  addDeferredSceneDataPass,
} from './standard-deferred-graph-passes.js';
import {
  addForwardScreenSurfacePhase,
  addStandardOpaqueFogAndUnfoggedPhase,
  ensureSharedViewHzb,
  type StandardForwardScreenRuntimeDeps,
  shouldPreservePreOpaqueAtmosphereSky,
  tryAddForwardHdrpScreenSsaoPass,
} from './standard-forward-screen-passes.js';
import {
  addBackgroundTexturePass,
  addContactShadowMaskPass,
  addDebugAndUiOverlayPasses,
  addDepthResolvePass,
  addDirectMergedScenePass,
  addForwardScreenShadowOpaquePass,
  addForwardScreenShadowProjectionPass,
  addGBufferPass,
  addOpaqueScenePass,
  addPresentBlitPass,
  addSkyboxPass,
  addSsrSceneColorHistoryPass,
  addTransmissionScenePasses,
  addTransparentScenePass,
  addUnifiedDepthPrepass,
  addUnifiedDepthPrepassRetest,
  type DeferredGBufferTargets,
  depthFormatHasStencil,
  ensurePostProcessCoveragePass,
  type KernelStandardGraphTopology,
  type KernelStandardPrepassMode,
  OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE,
  prepareFallbackOitDrawList,
  type StandardGBufferTargets,
  type StandardGraphTargets,
} from './standard-graph-passes.js';
import { addStandardOitPasses } from './standard-oit-passes.js';
import {
  addStandardBloomV2Passes,
  addStandardOutputV2Phase,
  ensureSharedPostSceneColorHalf,
  finishRemainingPostAndBlit,
  hasFusedBeforePresentFeature,
} from './standard-output-v2-passes.js';
import {
  addStandardTypedShadowPasses,
  importTypedShadowArrayTargets,
} from './standard-shadow-array-passes.js';
import type { KernelStandardPipelineFrame } from './types.js';

export type {
  KernelStandardGraphTopology,
  KernelStandardPrepassMode,
} from './standard-graph-passes.js';

function findActiveSmaaFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): KernelRenderFeature<KernelStandardPipelineFrame> | undefined {
  for (const f of features) {
    if (f.enabled !== false && f.name === 'kernel.smaa' && f.stage === 'after-tonemap') return f;
  }
  return undefined;
}

function findActiveLinearLdrOutlineFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): KernelRenderFeature<KernelStandardPipelineFrame> | undefined {
  for (const f of features) {
    if (f.enabled !== false && f.name === 'kernel.outline' && f.stage === 'post') return f;
  }
  return undefined;
}

function findActiveTsrOpaqueMeasureFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): KernelRenderFeature<KernelStandardPipelineFrame> | undefined {
  for (const f of features) {
    if (
      f.enabled !== false &&
      f.stage === 'after-opaque' &&
      (f.name === 'kernel.tsr.opaque' || f.name.endsWith('.opaque'))
    ) {
      return f;
    }
  }
  return undefined;
}

function filterExcludedFeatures(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  excluded: readonly (KernelRenderFeature<KernelStandardPipelineFrame> | undefined)[],
): readonly KernelRenderFeature<KernelStandardPipelineFrame>[] {
  const skip = new Set<KernelRenderFeature<KernelStandardPipelineFrame>>();
  for (const item of excluded) {
    if (item !== undefined) skip.add(item);
  }
  if (skip.size === 0) return features;
  return features.filter((f) => !skip.has(f));
}

function hasActiveStageFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  stages: readonly string[],
): boolean {
  for (const f of features) {
    if (f.enabled !== false && stages.includes(f.stage)) return true;
  }
  return false;
}

function hasTonemapReplacingPostFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  topology: KernelStandardGraphTopology,
): boolean {
  if (
    topology.fxaaEnabled ||
    topology.hasUnderwaterPostProcess === true ||
    topology.hasLensEffectsOutput === true ||
    topology.hasBarrelDistortion === true ||
    topology.hasLdrReadback === true
  ) {
    return false;
  }
  if (
    findActiveSmaaFeature(features) !== undefined ||
    findActiveLinearLdrOutlineFeature(features) !== undefined
  ) {
    return false;
  }
  for (const f of features) {
    if (f.enabled !== false && f.stage === 'post' && f.replacesTonemap === true) return true;
  }
  return false;
}

function runFeatureStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: ReturnType<typeof createPipelineTargets>,
  stages: readonly KernelRenderFeature<KernelStandardPipelineFrame>['stage'][],
): Result<void, KernelError> {
  for (const stage of stages) {
    const res = builder.installFeatures(stage, features, targets);
    if (!res.ok) return res;
  }
  return ok(undefined);
}

function importDirectSceneTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<readonly KernelGraphTextureHandle[], KernelError> {
  if (!topology.hasExternalOutputTarget) {
    if (topology.hasReadback || topology.headless) {
      const out = builder.createTexture('standard-output', {
        format: topology.outputFormat,
        colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
      });
      if (!out.ok) return out;
      return ok([out.value]);
    }
    const surf = builder.importSurface('standard-swapchain', { format: topology.outputFormat });
    if (!surf.ok) return surf;
    return ok([surf.value]);
  }
  const formats =
    topology.outputColorFormats !== undefined && topology.outputColorFormats.length > 0
      ? topology.outputColorFormats
      : [topology.outputFormat];
  const handles: KernelGraphTextureHandle[] = [];
  for (let i = 0; i < formats.length; i++) {
    const idx = i;
    const fmt = formats[idx] as GPUTextureFormat;
    const imp = builder.importTexture(
      `standard-direct-color-${idx}`,
      { format: fmt },
      (frame) =>
        frame.outputTextureIds[idx] ??
        (idx === 0 ? (frame.outputTextureId ?? (0 as TextureOrTempId)) : (0 as TextureOrTempId)),
    );
    if (!imp.ok) return imp;
    handles.push(imp.value);
  }
  return ok(handles);
}

function resolveInternalSceneExtent(
  topology: KernelStandardGraphTopology,
): { readonly width: number; readonly height: number } | undefined {
  if (
    topology.directTargetOutput === true ||
    topology.renderScale === undefined ||
    topology.renderScale >= 0.999 ||
    topology.surfaceWidth === undefined ||
    topology.surfaceHeight === undefined
  ) {
    return undefined;
  }
  return resolveRenderScaledExtent(
    topology.surfaceWidth,
    topology.surfaceHeight,
    topology.renderScale,
  );
}

function resolveInternalSceneSizeDesc(topology: KernelStandardGraphTopology): {
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
} {
  const extent = resolveInternalSceneExtent(topology);
  if (extent !== undefined) return { width: extent.width, height: extent.height };
  if (
    topology.directTargetOutput !== true &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999
  ) {
    return { scale: Math.max(0.5, Math.min(1, topology.renderScale)) };
  }
  return {};
}

function allocateHdrAndOutputTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  sampleCount: 1 | 4,
): Result<
  {
    readonly hdrColor: KernelGraphTextureHandle;
    readonly msaaColor: KernelGraphTextureHandle | undefined;
    readonly sceneColorTargets: readonly KernelGraphTextureHandle[];
    readonly outputTarget: KernelGraphTextureHandle;
  },
  KernelError
> {
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const hdrRes = builder.createTexture('standard-hdr-color', {
    format: topology.hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    ...scaleDesc,
  });
  if (!hdrRes.ok) return hdrRes;
  const hdrColor = hdrRes.value;
  let msaaColor: KernelGraphTextureHandle | undefined;
  let sceneColorTargets: readonly KernelGraphTextureHandle[] = [hdrColor];
  if (sampleCount === 4) {
    const msaaRes = builder.createTexture('standard-hdr-msaa', {
      format: topology.hdrFormat,
      sampleCount: 4,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      ...scaleDesc,
    });
    if (!msaaRes.ok) return msaaRes;
    msaaColor = msaaRes.value;
    sceneColorTargets = [msaaColor];
  }
  const outRes = topology.hasExternalOutputTarget
    ? builder.importTexture(
        'standard-external-output',
        { format: topology.outputColorFormats?.[0] ?? topology.outputFormat },
        (frame) => frame.outputTextureId ?? (0 as TextureOrTempId),
      )
    : topology.headless || topology.hasReadback
      ? builder.createTexture('standard-output', {
          format: topology.outputFormat,
          colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
        })
      : builder.importSurface('standard-swapchain', { format: topology.outputFormat });
  if (!outRes.ok) return outRes;
  return ok({ hdrColor, msaaColor, sceneColorTargets, outputTarget: outRes.value });
}

function allocateDirectMsaaTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targetCount: number,
): Result<readonly KernelGraphTextureHandle[], KernelError> {
  const formats =
    topology.outputColorFormats !== undefined && topology.outputColorFormats.length > 0
      ? topology.outputColorFormats
      : [topology.outputFormat];
  const handles: KernelGraphTextureHandle[] = [];
  for (let i = 0; i < targetCount; i++) {
    const fmt = (formats[i] ?? topology.outputFormat) as GPUTextureFormat;
    const msaaRes = builder.createTexture(`standard-direct-msaa-${i}`, {
      format: fmt,
      sampleCount: 4,
    });
    if (!msaaRes.ok) return msaaRes;
    handles.push(msaaRes.value);
  }
  return ok(handles);
}

function resolveStandardDepthFormat(topology: KernelStandardGraphTopology): GPUTextureFormat {
  if (topology.supportsScene4Bgl && topology.supportsDepth32FloatStencil8 === true) {
    return 'depth32float-stencil8';
  }
  return topology.hasStencil === true ? 'depth24plus-stencil8' : 'depth32float';
}

function allocateStandardDepthTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  sampleCount: 1 | 4,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<
  {
    readonly mainDepth: KernelGraphTextureHandle;
    readonly externalDepth: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  const depthFmt = resolveStandardDepthFormat(topology);
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  if (sampleCount === 4) {
    const msaaDepth = builder.createTexture('standard-scene-depth', {
      format: depthFmt,
      sampleCount: 4,
      ...scaleDesc,
    });
    if (!msaaDepth.ok) return msaaDepth;
    if (!topology.hasExternalDepthTarget) {
      return ok({ mainDepth: msaaDepth.value, externalDepth: undefined });
    }
    const extDepth = builder.importTexture(
      'standard-external-depth',
      { format: 'depth32float' },
      (frame) => frame.outputDepthTextureId ?? (0 as TextureOrTempId),
    );
    if (!extDepth.ok) return extDepth;
    return ok({ mainDepth: msaaDepth.value, externalDepth: extDepth.value });
  }
  const deferredHistoryPool =
    topology.deferredPath === true && !topology.hasExternalDepthTarget
      ? deps?.historyPool
      : undefined;
  const deferredDepthExtent = resolveInternalSceneExtent(topology);
  const deferredDepthW = deferredDepthExtent?.width ?? topology.surfaceWidth;
  const deferredDepthH = deferredDepthExtent?.height ?? topology.surfaceHeight;
  const mainDepth = topology.hasExternalDepthTarget
    ? builder.importTexture(
        'standard-external-depth',
        { format: 'depth32float' },
        (frame) => frame.outputDepthTextureId ?? (0 as TextureOrTempId),
      )
    : topology.hasLabeledSceneDepth === true && topology.deferredPath !== true
      ? builder.importTexture(
          'standard-scene-depth',
          { format: depthFmt, ...scaleDesc },
          (frame) => frame.cachedSceneDepthTextureId ?? (0 as TextureOrTempId),
        )
      : deferredHistoryPool !== undefined &&
          deferredDepthW !== undefined &&
          deferredDepthH !== undefined
        ? builder.importTexture('hdrp-depth', { format: depthFmt, ...scaleDesc }, () => {
            const slot = deferredHistoryPool.acquire('deferred.hdrp-depth', {
              width: deferredDepthW,
              height: deferredDepthH,
              format: depthFmt,
              usage: 0x01 | 0x04 | 0x10,
              exactLabel: 'hdrp-depth',
            });
            return slot.ok ? slot.value.write : (0 as TextureOrTempId);
          })
        : builder.createTexture(
            topology.deferredPath === true ? 'hdrp-depth' : 'standard-scene-depth',
            {
              format: depthFmt,
              sampleCount: 1,
              ...scaleDesc,
            },
          );
  if (!mainDepth.ok) return mainDepth;
  return ok({ mainDepth: mainDepth.value, externalDepth: undefined });
}

function allocateGBufferTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  mainDepth: KernelGraphTextureHandle,
  compact = false,
): Result<StandardGBufferTargets, KernelError> {
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const normal = builder.createTexture('standard-gbuf-normal', {
    format: compact ? 'rgb10a2unorm' : 'rgba16float',
    ...scaleDesc,
  });
  if (!normal.ok) return normal;
  const diffuse = builder.createTexture('standard-gbuf-diffuse', {
    format: 'rgba8unorm',
    ...scaleDesc,
  });
  if (!diffuse.ok) return diffuse;
  const metalRough = builder.createTexture('standard-gbuf-metalrough', {
    format: 'rgba8unorm',
    ...scaleDesc,
  });
  if (!metalRough.ok) return metalRough;
  const roughness = builder.createTexture('standard-gbuf-roughness', {
    format: 'rgba8unorm',
    ...scaleDesc,
  });
  if (!roughness.ok) return roughness;
  return ok({
    normal: normal.value,
    diffuse: diffuse.value,
    metalRough: metalRough.value,
    roughness: roughness.value,
    depth: mainDepth,
  });
}

function allocateDeferredGBufferContextTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  scaleDesc: { readonly width?: number; readonly height?: number; readonly scale?: number },
  isCompact: boolean,
): Result<
  {
    readonly context: KernelGraphTextureHandle | undefined;
    readonly receiver: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  if (isCompact) {
    const gbufDRes = builder.createTexture('gbuffer-d', {
      format: 'r32uint',
      ...scaleDesc,
    });
    if (!gbufDRes.ok) return gbufDRes;
    let receiver: KernelGraphTextureHandle | undefined;
    if (topology.compactGbufferChannels === true) {
      const channelsRes = builder.createTexture('deferred-lighting-channels', {
        format: 'r32uint',
        ...scaleDesc,
      });
      if (!channelsRes.ok) return channelsRes;
      receiver = channelsRes.value;
    }
    return ok({ context: gbufDRes.value, receiver });
  }
  const contextRes = builder.createTexture('standard-gbuffer-context', {
    format: topology.deferredSubsurface === true ? 'rg32uint' : 'r32uint',
    ...scaleDesc,
  });
  if (!contextRes.ok) return contextRes;
  const receiverRes = builder.createTexture('standard-gbuffer-receiver', {
    format: 'rg32uint',
    ...scaleDesc,
  });
  if (!receiverRes.ok) return receiverRes;
  return ok({ context: contextRes.value, receiver: receiverRes.value });
}

function allocateDeferredTemporalAndSsrTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  scaleDesc: { readonly width?: number; readonly height?: number; readonly scale?: number },
): Result<
  {
    readonly visibleSurface: KernelGraphTextureHandle | undefined;
    readonly temporal: KernelGraphTextureHandle | undefined;
    readonly reflectionFallback: KernelGraphTextureHandle | undefined;
    readonly specularResponse: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  let visibleSurface: KernelGraphTextureHandle | undefined;
  let temporal: KernelGraphTextureHandle | undefined;
  let reflectionFallback: KernelGraphTextureHandle | undefined;
  let specularResponse: KernelGraphTextureHandle | undefined;
  if (topology.deferredVisibleSurface === true) {
    const vsRes = builder.importTexture(
      'visible-surface',
      { format: 'rgba32uint', ...scaleDesc },
      (frame) => frame.deferredVisibleSurfaceTextureId ?? (0 as TextureOrTempId),
    );
    if (!vsRes.ok) return vsRes;
    visibleSurface = vsRes.value;
    const tmpRes = builder.importTexture(
      'standard-scene-temporal',
      {
        format: topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
        ...scaleDesc,
      },
      (frame) => frame.deferredSceneDataTextureId ?? (0 as TextureOrTempId),
    );
    if (!tmpRes.ok) return tmpRes;
    temporal = tmpRes.value;
  }
  if (topology.deferredSsr === true) {
    if (temporal === undefined) {
      const tmpRes = builder.importTexture(
        'standard-scene-temporal',
        {
          format: topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
          ...scaleDesc,
        },
        (frame) => frame.deferredSceneDataTextureId ?? (0 as TextureOrTempId),
      );
      if (!tmpRes.ok) return tmpRes;
      temporal = tmpRes.value;
    }
    const fbRes = builder.createTexture('standard-deferred-refl-fallback', {
      format: topology.hdrFormat,
      ...scaleDesc,
    });
    if (!fbRes.ok) return fbRes;
    reflectionFallback = fbRes.value;
    const srRes = builder.createTexture('standard-deferred-spec-response', {
      format: topology.hdrFormat,
      ...scaleDesc,
    });
    if (!srRes.ok) return srRes;
    specularResponse = srRes.value;
  }
  return ok({ visibleSurface, temporal, reflectionFallback, specularResponse });
}

function allocateDeferredGBufferTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<DeferredGBufferTargets, KernelError> {
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const isCompact = topology.compactGbuffer === true;
  // 24 B/px Compact Deferred (`standard-gbuffer/4`): 8 B/px `hdrColor` + 4x `r32uint` (`gbuffer-a..d`).
  // Optional 4 B/px `deferred-lighting-channels` (`r32uint`) is allocated only when `compactGbufferChannels === true`.
  const normalPacked = builder.createTexture(
    isCompact ? 'gbuffer-a' : 'standard-gbuffer-normal-packed',
    {
      format: isCompact ? 'r32uint' : 'rg32uint',
      ...scaleDesc,
    },
  );
  if (!normalPacked.ok) return normalPacked;
  const specular = builder.createTexture(isCompact ? 'gbuffer-b' : 'standard-gbuffer-specular', {
    format: 'r32uint',
    ...scaleDesc,
  });
  if (!specular.ok) return specular;
  const albedo = builder.createTexture(isCompact ? 'gbuffer-c' : 'standard-gbuffer-albedo', {
    format: 'r32uint',
    ...scaleDesc,
  });
  if (!albedo.ok) return albedo;
  const ctxRes = allocateDeferredGBufferContextTargets(builder, topology, scaleDesc, isCompact);
  if (!ctxRes.ok) return ctxRes;
  let subsurfaceDiffuse: KernelGraphTextureHandle | undefined;
  if (topology.deferredSubsurface === true) {
    const sssDiffRes = builder.createTexture('standard-subsurface-diffuse', {
      format: topology.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      ...scaleDesc,
    });
    if (!sssDiffRes.ok) return sssDiffRes;
    subsurfaceDiffuse = sssDiffRes.value;
  }

  const auxRes = allocateDeferredTemporalAndSsrTargets(builder, topology, scaleDesc);
  if (!auxRes.ok) return auxRes;

  let screenAo: KernelGraphTextureHandle | undefined;
  if (topology.deferredAo === true) {
    const aoRes = builder.createTexture('standard-deferred-ssao', {
      format: 'r8unorm',
      ...scaleDesc,
    });
    if (!aoRes.ok) return aoRes;
    screenAo = aoRes.value;
  }

  return ok({
    normalPacked: normalPacked.value,
    specular: specular.value,
    albedo: albedo.value,
    context: ctxRes.value.context,
    receiver: ctxRes.value.receiver,
    visibleSurface: auxRes.value.visibleSurface,
    temporal: auxRes.value.temporal,
    screenAo,
    reflectionFallback: auxRes.value.reflectionFallback,
    specularResponse: auxRes.value.specularResponse,
    subsurfaceDiffuse,
  });
}

function importShadowAndDepthTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<
  {
    readonly shadowDepth: KernelGraphTextureHandle | undefined;
    readonly staticShadowDepth: KernelGraphTextureHandle | undefined;
    readonly csmShadowDepth: KernelGraphTextureHandle | undefined;
    readonly spotShadowDepth: KernelGraphTextureHandle | undefined;
    readonly pointShadowDepth: KernelGraphTextureHandle | undefined;
    readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
    readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  const typedShadows = importTypedShadowArrayTargets(builder, topology);
  if (!typedShadows.ok) return typedShadows;
  const { csmShadowDepth, staticCsmShadowDepth, spotShadowDepth, pointShadowDepth } =
    typedShadows.value;
  let opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
  if (topology.hasOpaqueDepthSnapshot === true) {
    const snap = builder.importTexture(
      'standard-opaque-depth-snapshot',
      { format: 'depth32float' },
      (frame) => frame.cachedOpaqueDepthTextureId ?? (0 as TextureOrTempId),
    );
    if (!snap.ok) return snap;
    opaqueDepthSnapshot = snap.value;
  }
  let opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
  if (topology.hasOpaqueColorSnapshot === true) {
    const snapC = builder.importTexture(
      'standard-opaque-color-snapshot',
      { format: topology.hdrFormat },
      (frame) => frame.cachedOpaqueColorTextureId ?? (0 as TextureOrTempId),
    );
    if (!snapC.ok) return snapC;
    opaqueColorSnapshot = snapC.value;
  }
  return ok({
    shadowDepth: csmShadowDepth,
    staticShadowDepth: staticCsmShadowDepth,
    csmShadowDepth,
    spotShadowDepth,
    pointShadowDepth,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
  });
}

function allocateForwardShadowOrContactTarget(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  directOutput: boolean,
  scaleDesc: ReturnType<typeof resolveInternalSceneSizeDesc>,
): Result<
  {
    readonly forwardShadowMask: KernelGraphTextureHandle | undefined;
    readonly contactMask: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  if (
    topology.compositeOnly === true ||
    topology.hasExternalDepthTarget === true ||
    directOutput ||
    topology.forwardScreenRoute === 'route-b'
  ) {
    return ok({ forwardShadowMask: undefined, contactMask: undefined });
  }
  if (
    topology.forwardScreenShadow !== undefined &&
    topology.forwardScreenRoute !== 'route-a' &&
    topology.supportsScene4Bgl &&
    topology.deferredPath !== true
  ) {
    const fm = builder.createTexture(FORWARD_DIRECTIONAL_SHADOW_PASS, {
      format: topology.forwardScreenShadow.format,
      ...(topology.forwardScreenShadow.neutral ? { width: 1, height: 1 } : scaleDesc),
    });
    if (!fm.ok) return fm;
    return ok({ forwardShadowMask: fm.value, contactMask: undefined });
  }
  if (topology.hasContactShadow === true && topology.forwardScreenRoute !== 'route-a') {
    const cm = builder.createTexture('standard-contact-mask', {
      format: 'rgba8unorm',
      ...scaleDesc,
    });
    if (!cm.ok) return cm;
    return ok({ forwardShadowMask: undefined, contactMask: cm.value });
  }
  return ok({ forwardShadowMask: undefined, contactMask: undefined });
}

function allocateOptionalStandardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  directOutput: boolean,
  mainDepth: KernelGraphTextureHandle,
): Result<
  {
    readonly shadowDepth: KernelGraphTextureHandle | undefined;
    readonly staticShadowDepth: KernelGraphTextureHandle | undefined;
    readonly csmShadowDepth: KernelGraphTextureHandle | undefined;
    readonly spotShadowDepth: KernelGraphTextureHandle | undefined;
    readonly pointShadowDepth: KernelGraphTextureHandle | undefined;
    readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
    readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
    readonly contactMask: KernelGraphTextureHandle | undefined;
    readonly prepassCenterDepth: KernelGraphTextureHandle | undefined;
    readonly msaaTemporal: KernelGraphTextureHandle | undefined;
    readonly resolvedScreenDepth: KernelGraphTextureHandle | undefined;
    readonly resolvedScreenTemporal: KernelGraphTextureHandle | undefined;
    readonly forwardHzb: KernelGraphTextureHandle | undefined;
    readonly forwardSsaoMask: KernelGraphTextureHandle | undefined;
    readonly ssrHistoryRead: KernelGraphTextureHandle | undefined;
    readonly ssrHistoryWrite: KernelGraphTextureHandle | undefined;
    readonly forwardShadowMask: KernelGraphTextureHandle | undefined;
    readonly ldrColor: KernelGraphTextureHandle | undefined;
    readonly gbuffer: StandardGBufferTargets | undefined;
    readonly deferredGbuffer: DeferredGBufferTargets | undefined;
  },
  KernelError
> {
  const depthRes = importShadowAndDepthTargets(builder, topology);
  if (!depthRes.ok) return depthRes;
  const {
    shadowDepth,
    staticShadowDepth,
    csmShadowDepth,
    spotShadowDepth,
    pointShadowDepth,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
  } = depthRes.value;

  let prepassCenterDepth: KernelGraphTextureHandle | undefined;
  let msaaTemporal: KernelGraphTextureHandle | undefined;
  let resolvedScreenDepth: KernelGraphTextureHandle | undefined;
  let resolvedScreenTemporal: KernelGraphTextureHandle | undefined;
  let forwardSsaoMask: KernelGraphTextureHandle | undefined;
  let ssrHistoryRead: KernelGraphTextureHandle | undefined;
  let ssrHistoryWrite: KernelGraphTextureHandle | undefined;
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const { prepassMode, needsMsaaDepthResolve } = resolveGraphPrepassPlan(topology, features);

  // Single-authority 4-state Forward prepass targets (ZERO normal/roughness overhead).
  if (!directOutput && topology.deferredPath !== true) {
    if (prepassMode === 'msaa-center-only') {
      const centerRes = builder.createTexture('standard-scene-surface-depth', {
        format: 'depth32float',
        ...scaleDesc,
      });
      if (!centerRes.ok) return centerRes;
      prepassCenterDepth = centerRes.value;
    } else if (prepassMode === 'msaa-native') {
      if (topology.msaaTemporal === true) {
        const tmpMsaa = builder.createTexture('scene-temporal-msaa', {
          format: 'rgba16float',
          sampleCount: 4,
          ...scaleDesc,
        });
        if (!tmpMsaa.ok) return tmpMsaa;
        msaaTemporal = tmpMsaa.value;
      }
      if (needsMsaaDepthResolve) {
        const resDepth = builder.createTexture('forward-screen-depth-resolve-depth', {
          format: 'depth32float',
          ...scaleDesc,
        });
        if (!resDepth.ok) return resDepth;
        resolvedScreenDepth = resDepth.value;
        if (topology.msaaTemporal === true) {
          const resTmp = builder.createTexture('standard-scene-temporal', {
            format: 'rgba16float',
            ...scaleDesc,
          });
          if (!resTmp.ok) return resTmp;
          resolvedScreenTemporal = resTmp.value;
        }
      }
    }
    if (topology.forwardInlineSsr === true) {
      const histRead = builder.importTexture(
        'ssr-scene-color-history-read',
        { format: topology.hdrFormat, ...scaleDesc },
        (frame) => frame.ssrHistoryReadId as TextureOrTempId,
      );
      if (!histRead.ok) return histRead;
      ssrHistoryRead = histRead.value;
      const histWrite = builder.importTexture(
        'ssr-scene-color-history-write',
        { format: topology.hdrFormat, ...scaleDesc },
        (frame) => frame.ssrHistoryWriteId as TextureOrTempId,
      );
      if (!histWrite.ok) return histWrite;
      ssrHistoryWrite = histWrite.value;
    }
    if (
      topology.forwardFullDepthSsao === true &&
      topology.forwardScreenRoute !== 'route-a' &&
      topology.forwardScreenRoute !== 'route-b'
    ) {
      const aoRes = builder.createTexture('standard-forward-ssao', {
        format: 'r8unorm',
        ...scaleDesc,
      });
      if (!aoRes.ok) return aoRes;
      forwardSsaoMask = aoRes.value;
    }
  }
  const shadowMaskRes = allocateForwardShadowOrContactTarget(
    builder,
    topology,
    directOutput,
    scaleDesc,
  );
  if (!shadowMaskRes.ok) return shadowMaskRes;
  const { contactMask, forwardShadowMask } = shadowMaskRes.value;

  let gbuffer: StandardGBufferTargets | undefined;
  let deferredGbuffer: DeferredGBufferTargets | undefined;
  if (topology.deferredPath === true && topology.supportsScene4Bgl && !directOutput) {
    const dgRes = allocateDeferredGBufferTargets(builder, topology);
    if (!dgRes.ok) return dgRes;
    deferredGbuffer = dgRes.value;
  } else if (
    topology.mrtGBuffer === true &&
    topology.forwardInlineSsr !== true &&
    topology.supportsScene4Bgl &&
    !directOutput
  ) {
    const gbRes = allocateGBufferTargets(
      builder,
      topology,
      mainDepth,
      topology.compactGbuffer === true,
    );
    if (!gbRes.ok) return gbRes;
    gbuffer = gbRes.value;
  }
  return ok({
    shadowDepth,
    staticShadowDepth,
    csmShadowDepth,
    spotShadowDepth,
    pointShadowDepth,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactMask,
    prepassCenterDepth,
    msaaTemporal,
    resolvedScreenDepth,
    resolvedScreenTemporal,
    forwardHzb: undefined,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
    forwardShadowMask,
    ldrColor: undefined,
    gbuffer,
    deferredGbuffer,
  });
}

function requiresScreenDepthPrepass(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  sampleCount: 1 | 4,
  hasVelocityFeature: boolean,
): boolean {
  const hasScreenDepthFeature = features.some(
    (f) =>
      f.enabled !== false &&
      (f.name.includes('decal') ||
        f.name.includes('gtao') ||
        f.name.includes('dof') ||
        f.name.includes('ssr') ||
        f.name.includes('volumetric') ||
        f.name.includes('fog') ||
        f.name.includes('atmosphere') ||
        f.name.includes('cloud') ||
        f.name.includes('water') ||
        f.name.includes('planar')),
  );
  return (
    topology.aoEnabled === true ||
    topology.forwardFullDepthSsao === true ||
    topology.hasContactShadow === true ||
    topology.forwardScreenShadow !== undefined ||
    topology.hasOpaqueDepthSnapshot === true ||
    topology.hasMotionBlur === true ||
    hasScreenDepthFeature ||
    (sampleCount === 4 && topology.hasDebugLines === true) ||
    (hasVelocityFeature && topology.msaaTemporal !== true)
  );
}

function canUseForwardPrepass(topology: KernelStandardGraphTopology): boolean {
  return (
    topology.compositeOnly !== true &&
    topology.directTargetOutput !== true &&
    topology.deferredPath !== true &&
    topology.forwardPrepass !== false &&
    topology.hasExternalDepthTarget !== true
  );
}

function resolveSingleSamplePrepassMode(
  topology: KernelStandardGraphTopology,
  hasVelocityFeature: boolean,
): KernelStandardPrepassMode {
  if (
    topology.forwardScreenShadow !== undefined ||
    topology.hasContactShadow === true ||
    topology.forwardFullDepthSsao === true ||
    topology.forwardInlineSsr === true ||
    hasVelocityFeature ||
    topology.opaqueHzbTwoPhase === true ||
    (topology.supportsScene4Bgl && topology.forwardPositionOnlyDepth !== false)
  ) {
    return 'single-sample';
  }
  return 'none';
}

function resolveMsaaPrepassMode(
  topology: KernelStandardGraphTopology,
  screenDepthRequired: boolean,
  hasVelocityFeature: boolean,
): KernelStandardPrepassMode {
  if (
    !topology.supportsScene4Bgl &&
    topology.msaaTemporal !== true &&
    (screenDepthRequired || topology.forwardInlineSsr === true || hasVelocityFeature)
  ) {
    return 'msaa-center-only';
  }
  if (
    topology.supportsScene4Bgl &&
    (topology.msaaTemporal === true ||
      screenDepthRequired ||
      topology.forwardInlineSsr === true ||
      topology.forwardPositionOnlyDepth !== false)
  ) {
    return 'msaa-native';
  }
  return 'none';
}

function resolveGraphPrepassPlan(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): { readonly prepassMode: KernelStandardPrepassMode; readonly needsMsaaDepthResolve: boolean } {
  if (topology.prepassMode !== undefined) {
    return {
      prepassMode: topology.prepassMode,
      needsMsaaDepthResolve: topology.needsMsaaDepthResolve === true,
    };
  }
  const sampleCount = topology.sampleCount ?? 1;
  const supportsCompute = topology.supportsCompute ?? topology.supportsScene4Bgl;
  const hasVelocityFeature =
    topology.hasVelocityFeature === true ||
    features.some((f) => f.enabled !== false && f.name === 'kernel.scene-velocity');
  const screenDepthRequired = requiresScreenDepthPrepass(
    topology,
    features,
    sampleCount,
    hasVelocityFeature,
  );
  const prepassMode: KernelStandardPrepassMode = !canUseForwardPrepass(topology)
    ? 'none'
    : sampleCount === 1
      ? resolveSingleSamplePrepassMode(topology, hasVelocityFeature)
      : resolveMsaaPrepassMode(topology, screenDepthRequired, hasVelocityFeature);
  const needsMsaaDepthResolve =
    topology.needsMsaaDepthResolve !== undefined
      ? topology.needsMsaaDepthResolve
      : prepassMode === 'msaa-native' &&
        (screenDepthRequired ||
          topology.msaaTemporal === true ||
          (!supportsCompute && topology.forwardInlineSsr === true));
  return { prepassMode, needsMsaaDepthResolve };
}

function allocateDirectSceneColorTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  sampleCount: 1 | 4,
): Result<
  {
    readonly hdrColor: KernelGraphTextureHandle;
    readonly msaaColor: KernelGraphTextureHandle | undefined;
    readonly sceneColorTargets: readonly KernelGraphTextureHandle[];
    readonly resolveColorTargets: readonly KernelGraphTextureHandle[] | undefined;
    readonly outputTarget: KernelGraphTextureHandle;
    readonly directUsesTransientSceneColor: boolean;
  },
  KernelError
> {
  const directRes = importDirectSceneTargets(builder, topology);
  if (!directRes.ok) return directRes;
  const outputTarget = directRes.value[0] as KernelGraphTextureHandle;
  const hasSceneStageFeatures = hasActiveStageFeature(features, [
    'after-depth',
    'after-opaque',
    'before-medium',
    'before-transparent',
    'after-transparent',
    'scene',
  ]);
  if (
    directRes.value.length === 1 &&
    (hasSceneStageFeatures || topology.directNeedsPresentBlit === true)
  ) {
    const transientFmt = topology.outputColorFormats?.[0] ?? topology.hdrFormat;
    const transientRes = builder.createTexture('standard-direct-scene-color', {
      format: transientFmt,
    });
    if (!transientRes.ok) return transientRes;
    const hdrColor = transientRes.value;
    if (sampleCount === 4) {
      const msaaRes = allocateDirectMsaaTargets(builder, topology, 1);
      if (!msaaRes.ok) return msaaRes;
      return ok({
        hdrColor,
        msaaColor: msaaRes.value[0],
        sceneColorTargets: msaaRes.value,
        resolveColorTargets: [hdrColor],
        outputTarget,
        directUsesTransientSceneColor: true,
      });
    }
    return ok({
      hdrColor,
      msaaColor: undefined,
      sceneColorTargets: [hdrColor],
      resolveColorTargets: undefined,
      outputTarget,
      directUsesTransientSceneColor: true,
    });
  }
  if (sampleCount === 4) {
    const msaaRes = allocateDirectMsaaTargets(builder, topology, directRes.value.length);
    if (!msaaRes.ok) return msaaRes;
    return ok({
      hdrColor: outputTarget,
      msaaColor: msaaRes.value[0],
      sceneColorTargets: msaaRes.value,
      resolveColorTargets: directRes.value,
      outputTarget,
      directUsesTransientSceneColor: false,
    });
  }
  return ok({
    hdrColor: outputTarget,
    msaaColor: undefined,
    sceneColorTargets: directRes.value,
    resolveColorTargets: undefined,
    outputTarget,
    directUsesTransientSceneColor: false,
  });
}

function buildIndexedLayerExtras(
  prefix: string,
  target: KernelGraphTextureHandle | undefined,
  layerCount: number | undefined,
): Record<string, KernelGraphTextureHandle> {
  const out: Record<string, KernelGraphTextureHandle> = {};
  if (target === undefined) return out;
  const n = Math.max(0, layerCount ?? 0);
  for (let i = 0; i < n; i++) out[`${prefix}-${i}`] = target;
  return out;
}

function buildTypedShadowTargetExtras(
  topology: KernelStandardGraphTopology,
  csmShadowDepth: KernelGraphTextureHandle | undefined,
  spotShadowDepth: KernelGraphTextureHandle | undefined,
  pointShadowDepth: KernelGraphTextureHandle | undefined,
): Record<string, KernelGraphTextureHandle> {
  return {
    ...(csmShadowDepth === undefined ? {} : { 'csm-shadow-map': csmShadowDepth }),
    ...(spotShadowDepth === undefined
      ? {}
      : {
          'spot-shadow-map': spotShadowDepth,
          ...buildIndexedLayerExtras(
            'spot-shadow-layer',
            spotShadowDepth,
            topology.spotArrayLayers,
          ),
        }),
    ...(pointShadowDepth === undefined
      ? {}
      : {
          'point-shadow-map': pointShadowDepth,
          ...buildIndexedLayerExtras(
            'point-shadow-layer',
            pointShadowDepth,
            topology.pointCubeArrayLayers,
          ),
        }),
  };
}

function buildDeferredGbufferTargetExtras(
  topology: KernelStandardGraphTopology,
  deferredGbuffer: DeferredGBufferTargets | undefined,
): Record<string, KernelGraphTextureHandle> {
  if (deferredGbuffer === undefined) return {};
  return {
    deferredGbufNormalPacked: deferredGbuffer.normalPacked,
    deferredGbufSpecular: deferredGbuffer.specular,
    deferredGbufAlbedo: deferredGbuffer.albedo,
    ...(deferredGbuffer.temporal === undefined
      ? {}
      : { deferredGbufTemporal: deferredGbuffer.temporal }),
    ...(topology.deferredVisibleSurface === true && deferredGbuffer.temporal !== undefined
      ? { deferredGbufVelocity: deferredGbuffer.temporal }
      : {}),
    ...(deferredGbuffer.context === undefined
      ? {}
      : { deferredGbufContext: deferredGbuffer.context }),
    ...(deferredGbuffer.subsurfaceDiffuse === undefined
      ? {}
      : { deferredSubsurfaceDiffuse: deferredGbuffer.subsurfaceDiffuse }),
    ...(deferredGbuffer.screenAo === undefined ? {} : { deferredAo: deferredGbuffer.screenAo }),
  };
}

function buildStandardPipelineTargetExtras(
  topology: KernelStandardGraphTopology,
  prepassMode: KernelStandardPrepassMode,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  msaaColor: KernelGraphTextureHandle | undefined,
  msaaTemporal: KernelGraphTextureHandle | undefined,
  prepassCenterDepth: KernelGraphTextureHandle | undefined,
  gbuffer: StandardGBufferTargets | undefined,
  deferredGbuffer: DeferredGBufferTargets | undefined,
  csmShadowDepth: KernelGraphTextureHandle | undefined,
  spotShadowDepth: KernelGraphTextureHandle | undefined,
  pointShadowDepth: KernelGraphTextureHandle | undefined,
): Record<string, KernelGraphTextureHandle> {
  return {
    'pre-dof-color': hdrColor,
    ...(msaaTemporal === undefined ? {} : { [SCENE_TEMPORAL_MSAA_EXTRA_KEY]: msaaTemporal }),
    ...(prepassCenterDepth === undefined
      ? {}
      : { [PREPASS_CENTER_DEPTH_EXTRA_KEY]: prepassCenterDepth }),
    ...(prepassMode === 'none' && topology.deferredPath !== true
      ? { [PREPASS_DISABLED_EXTRA_KEY]: mainDepth }
      : {}),
    ...(gbuffer === undefined
      ? {}
      : {
          gbufNormal: gbuffer.normal,
          gbufDiffuse: gbuffer.diffuse,
          gbufMetalRough: gbuffer.metalRough,
          gbufRoughness: gbuffer.roughness,
          gbufDepth: gbuffer.depth,
        }),
    ...buildDeferredGbufferTargetExtras(topology, deferredGbuffer),
    ...(msaaColor === undefined ? {} : { msaaColor }),
    ...(topology.waterUnderwater === true ? { 'water-underwater': mainDepth } : {}),
    ...(topology.hasPlanarReflectionInline === true
      ? { 'planar-reflection-inline': hdrColor }
      : {}),
    ...buildTypedShadowTargetExtras(topology, csmShadowDepth, spotShadowDepth, pointShadowDepth),
  };
}
function allocateStandardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<StandardGraphTargets, KernelError> {
  const directOutput = topology.directTargetOutput === true;
  if (topology.deferredPath === true && topology.sampleCount === 4) {
    return kernelErr(
      'kernel-capability-unsupported',
      'createKernelStandardPipeline',
      'single-sample geometry for Standard Deferred',
      'select Forward for MSAA or single-sample antialiasing (FXAA, SMAA, TAA, TSR) for Deferred',
    );
  }
  const sampleCount: 1 | 4 = topology.sampleCount === 4 ? 4 : 1;
  let hdrColor: KernelGraphTextureHandle;
  let msaaColor: KernelGraphTextureHandle | undefined;
  let sceneColorTargets: readonly KernelGraphTextureHandle[];
  let resolveColorTargets: readonly KernelGraphTextureHandle[] | undefined;
  let outputTarget: KernelGraphTextureHandle;
  let directUsesTransientSceneColor = false;

  if (directOutput) {
    const directRes = allocateDirectSceneColorTargets(builder, topology, features, sampleCount);
    if (!directRes.ok) return directRes;
    hdrColor = directRes.value.hdrColor;
    msaaColor = directRes.value.msaaColor;
    sceneColorTargets = directRes.value.sceneColorTargets;
    resolveColorTargets = directRes.value.resolveColorTargets;
    outputTarget = directRes.value.outputTarget;
    directUsesTransientSceneColor = directRes.value.directUsesTransientSceneColor;
  } else {
    const allocRes = allocateHdrAndOutputTargets(builder, topology, sampleCount);
    if (!allocRes.ok) return allocRes;
    hdrColor = allocRes.value.hdrColor;
    msaaColor = allocRes.value.msaaColor;
    sceneColorTargets = allocRes.value.sceneColorTargets;
    resolveColorTargets = sampleCount === 4 ? [hdrColor] : undefined;
    outputTarget = allocRes.value.outputTarget;
  }

  const depthRes = allocateStandardDepthTargets(builder, topology, sampleCount, deps);
  if (!depthRes.ok) return depthRes;
  const { mainDepth, externalDepth } = depthRes.value;

  const optRes = allocateOptionalStandardTargets(
    builder,
    topology,
    features,
    directOutput,
    mainDepth,
  );
  if (!optRes.ok) return optRes;
  const {
    shadowDepth,
    staticShadowDepth,
    csmShadowDepth,
    spotShadowDepth,
    pointShadowDepth,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactMask,
    prepassCenterDepth,
    msaaTemporal,
    resolvedScreenDepth,
    resolvedScreenTemporal,
    forwardHzb,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
    forwardShadowMask,
    ldrColor,
    gbuffer,
    deferredGbuffer,
  } = optRes.value;

  const sceneExtent = resolveInternalSceneExtent(topology);
  const { prepassMode } = resolveGraphPrepassPlan(topology, features);
  const targets = createPipelineTargets({
    sceneColor: hdrColor,
    sceneDepth: mainDepth,
    hdrFormat: topology.hdrFormat,
    ...(shadowDepth === undefined
      ? {}
      : {
          shadowMap: shadowDepth,
          shadowMapArrayLayers: Math.max(1, topology.csmArrayLayers ?? 1),
        }),
    ...(ldrColor === undefined ? {} : { ldrColor }),
    ...(directOutput || topology.renderScale === undefined || topology.renderScale >= 0.999
      ? {}
      : { sceneScale: Math.max(0.5, Math.min(1, topology.renderScale)) }),
    ...(sceneExtent === undefined ? {} : { sceneExtent }),
    ...(topology.hasTransparent ? { hasTransparent: true } : {}),
    extras: buildStandardPipelineTargetExtras(
      topology,
      prepassMode,
      hdrColor,
      mainDepth,
      msaaColor,
      msaaTemporal,
      prepassCenterDepth,
      gbuffer,
      deferredGbuffer,
      csmShadowDepth,
      spotShadowDepth,
      pointShadowDepth,
    ),
    outputTarget,
  });
  return ok({
    hdrColor,
    msaaColor,
    sceneColorTargets,
    resolveColorTargets,
    mainDepth,
    externalDepth,
    shadowDepth,
    csmShadowDepth,
    spotShadowDepth,
    pointShadowDepth,
    staticShadowDepth,
    primaryShadowDepth: undefined,
    primaryShadowDummy: undefined,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactMask,
    prepassCenterDepth,
    msaaTemporal,
    resolvedScreenDepth,
    resolvedScreenTemporal,
    forwardHzb,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
    forwardShadowMask,
    ldrColor,
    gbuffer,
    deferredGbuffer,
    outputTarget,
    directUsesTransientSceneColor,
    targets,
  });
}

function buildStandardShadowAndSkyPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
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

function addGeometryPostSubpasses(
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

function addOptionalOpaqueSnapshots(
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

export interface KernelStandardPipelineRuntimeDeps extends StandardForwardScreenRuntimeDeps {
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly depthPyramidShaders?: KernelDepthPyramidShaders | undefined;
  readonly deferredSsrShaders?: KernelDeferredSsrShaders | undefined;
  readonly hdrpAoShaders?: KernelHdrpAoShaders | undefined;
  readonly onGtaoHistoryAdvance?: ((frames: number) => void) | undefined;
}

/**
 * Occlusion retest, single-sampled targets only: features test what the first opaque pass left
 * undrawn against its depth, then the same attachments take what that uncovered.
 */
function addOptionalOcclusionRetest(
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

function addDeferredHzbAndAoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  effectiveDgbuf: DeferredGBufferTargets,
  scaledW: number,
  scaledH: number,
  ssgiActive: boolean,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<KernelDepthPyramidGraphOutput | undefined, KernelError> {
  // Deferred AO, SSGI and SSR share the existing per-view depth pyramid.
  let sharedHzb: KernelDepthPyramidGraphOutput | undefined;
  if (topology.deferredAo === true || topology.deferredSsr === true || ssgiActive) {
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
  }

  // Deferred AO: consumes GBuffer `normalPacked` + `temporal` + `mainDepth` + shared `hzb`.
  // Supports both compute (WebGPU/Native) and non-compute raster (WebGL2) paths.
  if (
    !ssgiActive &&
    effectiveDgbuf.screenAo !== undefined &&
    sharedHzb !== undefined &&
    deps?.hdrpAoShaders !== undefined
  ) {
    if (topology.deferredGtao === true && deps.historyPool !== undefined) {
      const gtaoRes = addKernelDeferredGtaoPasses(builder, {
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
      });
      if (!gtaoRes.ok) return gtaoRes;
      allocated.targets.setExtra?.('deferredAoWritten', effectiveDgbuf.screenAo);
    } else {
      const aoRes = addKernelDeferredSsaoPasses(builder, {
        mainDepth: allocated.mainDepth,
        normalPacked: effectiveDgbuf.normalPacked,
        destination: effectiveDgbuf.screenAo,
        hzb: sharedHzb,
        width: scaledW,
        height: scaledH,
        shaders: deps.hdrpAoShaders,
      });
      if (!aoRes.ok) return aoRes;
      allocated.targets.setExtra?.('deferredAoWritten', effectiveDgbuf.screenAo);
    }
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
  return ok(undefined);
}

function resolveForwardGeometryPrepassFlags(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  isMsaa: boolean,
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
  const hasPreOpaqueDepthConsumer =
    forwardScreenShadow !== undefined ||
    topology.forwardScreenShadow !== undefined ||
    allocated.contactMask !== undefined ||
    allocated.forwardHzb !== undefined ||
    allocated.forwardSsaoMask !== undefined;
  const hasAfterOpaqueVisible =
    !isMsaa && hasActiveStageFeature(features, ['after-opaque-visible']);
  const hasOcclusionRetest = hasAfterOpaqueVisible && !hasPreOpaqueDepthConsumer;
  const prepassOcclusionRetest =
    hasAfterOpaqueVisible && hasPreOpaqueDepthConsumer && prepassMode === 'single-sample';
  const forwardTwoPhaseHzb =
    !hasOcclusionRetest &&
    !hasPreOpaqueDepthConsumer &&
    topology.opaqueHzbTwoPhase === true &&
    !isMsaa &&
    topology.supportsScene4Bgl &&
    topology.directTargetOutput !== true &&
    topology.hasExternalDepthTarget !== true;
  return {
    prepassMode,
    forwardScreenShadow,
    hasOcclusionRetest,
    prepassOcclusionRetest,
    forwardTwoPhaseHzb,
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

function addForwardBackgroundPass(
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
  const dgRes = addDeferredGBufferPass(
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
    const cmRes = addContactShadowMaskPass(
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

  const hzbAoRes = addDeferredHzbAndAoPasses(
    builder,
    topology,
    allocated,
    effectiveDgbuf,
    scaledW,
    scaledH,
    hasActiveSsgi(features),
    deps,
  );
  if (!hzbAoRes.ok) return hzbAoRes;

  const litDgbuf: DeferredGBufferTargets =
    allocated.targets.extras.deferredAoWritten !== undefined
      ? effectiveDgbuf
      : { ...effectiveDgbuf, screenAo: undefined };
  const litRes = addDeferredLightingPass(
    builder,
    allocated.hdrColor,
    allocated.mainDepth,
    allocated.shadowDepth,
    litDgbuf,
    allocated.contactMask,
    allocated.targets.extras['light-function-atlas'],
    allocated.spotShadowDepth,
    allocated.pointShadowDepth,
  );
  if (!litRes.ok) return litRes;

  const sssInstalledRes = installDeferredSubsurfaceScatterFeature(
    builder,
    features,
    allocated.targets,
  );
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
  return ok({ excludedFeatures: [deferredDecalFeature, sssFeature, tsrOpaqueFeature] });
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
  },
  KernelError
> {
  let forwardHzb: KernelGraphTextureHandle | undefined;
  const routeAAo =
    topology.forwardScreenRoute === 'route-a' &&
    (topology.aoEnabled === true || topology.forwardFullDepthSsao === true);
  if (topology.forwardInlineSsr === true || topology.forwardScreenRoute === 'route-b' || routeAAo) {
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

  const screenSurfaceRes = addForwardScreenSurfacePhase(builder, {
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
    const cmRes = addContactShadowMaskPass(
      builder,
      screenDepth,
      allocated.contactMask,
      compositeOnly,
    );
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
  return ok({ forwardHzb, forwardScreenSurface });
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
      forwardScreenSurface ?? allocated.contactMask,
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
  } = resolveForwardGeometryPrepassFlags(topology, features, allocated, isMsaa);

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
    hasOcclusionRetest,
    forwardTwoPhaseHzb,
    screenDepth,
    forwardHzb,
    forwardScreenSurface,
    forwardScreenShadow,
    deps,
    splitUnfoggedOpaque,
  );
  if (!opRes.ok) return opRes;
  return ok({ screenDepth, forwardHzb, forwardScreenSurface });
}

function buildStandardGeometryPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const isMsaa = allocated.msaaColor !== undefined;
  const compositeOnly = topology.compositeOnly === true;
  if (topology.directOutputMergedPass === true) {
    const merged = addDirectMergedScenePass(builder, topology, allocated, isMsaa);
    if (!merged.ok) return merged;
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
  }
  const velocityPrimedMainDepth =
    allocated.targets.extras[PREPASS_DEPTH_PRIMED_EXTRA_KEY] === allocated.mainDepth;
  const preservePreOpaqueSky = shouldPreservePreOpaqueAtmosphereSky(features, allocated.targets);
  const opaqueResolve = isMsaa ? allocated.resolveColorTargets : undefined;
  let excludedFeatures: readonly (KernelRenderFeature<KernelStandardPipelineFrame> | undefined)[] =
    [];
  let screenDepth: KernelGraphTextureHandle = allocated.mainDepth;
  let forwardHzb: KernelGraphTextureHandle | undefined = allocated.forwardHzb;
  let forwardScreenSurface: KernelGraphTextureHandle | undefined;
  const sceneScale =
    topology.renderScale !== undefined && topology.renderScale < 0.999
      ? Math.max(0.5, Math.min(1, topology.renderScale))
      : 1;
  const scaledW = Math.max(1, Math.round((topology.surfaceWidth ?? 1) * sceneScale));
  const scaledH = Math.max(1, Math.round((topology.surfaceHeight ?? 1) * sceneScale));

  const willSplitUnfoggedOpaque =
    allocated.deferredGbuffer === undefined &&
    topology.hasOpaqueFog === true &&
    topology.directTargetOutput !== true &&
    !compositeOnly &&
    deps?.opaqueFogShaders !== undefined &&
    forwardOpaqueFogSplit({
      lane: 'forward',
      analyticFog: true,
      clouds: features.some((f) => f.enabled !== false && f.name.includes('cloud')),
      hasUnfoggedOpaque: topology.unfoggedOpaque === true,
      atmosphere: readGraphAtmosphereBundle(allocated.targets) !== undefined,
      atmosphereBackgroundOnly: readGraphAtmosphereBundle(allocated.targets)?.isBackgroundOnly(),
    });
  if (allocated.deferredGbuffer !== undefined) {
    const defRes = addDeferredGeometryLane(
      builder,
      topology,
      features,
      allocated,
      isMsaa,
      compositeOnly,
      velocityPrimedMainDepth,
      preservePreOpaqueSky,
      scaledW,
      scaledH,
      deps,
    );
    if (!defRes.ok) return defRes;
    excludedFeatures = defRes.value.excludedFeatures;
  } else {
    const fwdRes = addForwardGeometryLane(
      builder,
      topology,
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
    if (!fwdRes.ok) return fwdRes;
    screenDepth = fwdRes.value.screenDepth;
    forwardHzb = fwdRes.value.forwardHzb;
    forwardScreenSurface = fwdRes.value.forwardScreenSurface;
  }

  const midFeatures = filterExcludedFeatures(features, excludedFeatures);
  const cloudAfterOpaque = midFeatures.filter(
    (f) => f.enabled !== false && f.stage === 'after-opaque' && f.name.includes('cloud'),
  );
  const preFogAfterOpaque = midFeatures.filter(
    (f) => f.enabled !== false && f.stage === 'after-opaque' && !f.name.includes('cloud'),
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
    );
    if (!waterRes.ok) return waterRes;
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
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
    // Authoritative 9f09ae2490~1 (standard-transparency.ts:337-347): sorted non-OIT
    // transparents (additive/multiply/transmission/custom) render BEFORE WBOIT accumulation
    // and 1x composite so residual additive energy sits under the OIT transmittance product
    // and 4x MSAA resolves before 1x `standard-oit-composite` blends onto `hdrColor`.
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
            useOit ? [4000, 5000] : topology.hasWaterSlw === true ? [2551, 5000] : undefined,
            compositeOnly,
            allocated.spotShadowDepth,
            allocated.pointShadowDepth,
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

    const waterSlwRes = emitWaterSlwPhase(snapRes.value);
    if (!waterSlwRes.ok) return waterSlwRes;
  } else {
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
    const mid = runFeatureStages(builder, midFeatures, allocated.targets, [
      'before-medium',
      'before-transparent',
    ]);
    if (!mid.ok) return mid;

    const snapRes = addOptionalOpaqueSnapshots(builder, topology, allocated, isMsaa);
    if (!snapRes.ok) return snapRes;
    const pairedMediumBackdrop = snapRes.value;
    if (allocated.opaqueDepthSnapshot !== undefined) {
      allocated.targets.setExtra?.('opaque-depth', allocated.opaqueDepthSnapshot);
    }

    const waterSlwRes = emitWaterSlwPhase(pairedMediumBackdrop);
    if (!waterSlwRes.ok) return waterSlwRes;

    const transpRes = emitTransparentPhase(pairedMediumBackdrop);
    if (!transpRes.ok) return transpRes;
  }

  // On 4x MSAA Forward, run legacy Forward HDRP SSAO only when fused screen pass is inactive.
  if (
    forwardScreenSurface === undefined &&
    isMsaa &&
    allocated.deferredGbuffer === undefined &&
    topology.aoEnabled === true &&
    topology.directTargetOutput !== true &&
    deps?.hdrpAoShaders !== undefined
  ) {
    const aoDepth = allocated.targets.resolvedDepth ?? screenDepth;
    const fwdAoRes = addKernelForwardSsaoPasses(builder, {
      targets: allocated.targets,
      mainDepth: aoDepth,
      hdrFormat: topology.hdrFormat,
      isMsaaDepth: aoDepth === allocated.mainDepth,
      shaders: deps.hdrpAoShaders,
    });
    if (!fwdAoRes.ok) return fwdAoRes;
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

function resolveDebugOverlayDepth(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const isMsaa = allocated.msaaColor !== undefined;
  const scaled =
    topology.directTargetOutput !== true &&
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
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (topology.hasChromaticAberration === true) {
    const chrom = addChromaticAberrationPass(builder, allocated.targets, topology.hdrFormat);
    if (!chrom.ok) return chrom;
  }
  let bloomTopMip: KernelGraphTextureHandle | undefined;
  if (topology.bloomEnabled) {
    const bloomRes = addStandardBloomV2Passes(builder, topology, allocated.targets, postHalf);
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

function buildDirectPostAndPresentPhase(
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
    const blit = addPresentBlitPass(
      builder,
      allocated.targets.currentColor,
      allocated.outputTarget,
    );
    if (!blit.ok) return blit;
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

function buildStandardPostAndPresentPhase(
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

  const glareRes = buildPostGlareOrBloomInputs(builder, topology, allocated, postHalf);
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

  let debugLinesHandled = false;
  if (hasTonemapReplacingPostFeature(features, topology) && glareOrBloomTex === undefined) {
    const covRes = ensurePostProcessCoveragePass(builder, features, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, features, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
    const blitRes = finishRemainingPostAndBlit(builder, topology, allocated, features);
    if (!blitRes.ok) return blitRes;
  } else {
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
    debugLinesHandled = v2Res.value.debugLinesHandled;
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
    if (!blitRes.ok) return blitRes;
  }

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

function hasActiveSsgi(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  return features.some((feature) => feature.enabled !== false && feature.name === 'kernel.ssgi');
}

/**
 * Constructs a declarative Standard 3D PBR `KernelRenderPipeline` for the given immutable topology.
 * Compiles once per `(width, height, topology)` via `KernelGraphCache` and executes identically on
 * Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and Browser WebGL2 WASM closure.
 */
export function createKernelStandardPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  return {
    name: 'forgeax::kernel-standard',
    build(builder, requestedFeatures) {
      const features = hasActiveSsgi(requestedFeatures)
        ? requestedFeatures.filter((feature) => feature.name !== 'kernel.gtao')
        : requestedFeatures;
      const allocRes = allocateStandardTargets(builder, topology, features, deps);
      if (!allocRes.ok) return allocRes;
      const p1 = buildStandardShadowAndSkyPhase(builder, topology, features, allocRes.value);
      if (!p1.ok) return p1;
      const p2 = buildStandardGeometryPhase(builder, topology, features, allocRes.value, deps);
      if (!p2.ok) return p2;
      return buildStandardPostAndPresentPhase(builder, topology, features, allocRes.value);
    },
  };
}

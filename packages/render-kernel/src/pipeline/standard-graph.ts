// Declarative Standard 3D PBR RenderPipeline built directly over KernelRenderGraph.
// Composes Shadow/CSM -> Skybox -> Opaque (4-BGL or WebGL2 uniform) -> Transparent ->
// HDR Bloom -> Multi-Curve Output Transform (ACES/AgX/Reinhard/Neutral/None + Vignette) ->
// FXAA -> DebugDraw + UI Overlay -> optional Readback, with all 16 user KernelRenderFeature
// injection stages and ping-pong `targets.currentColor` handoff.

import {
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  COLOR_DOMAIN_LINEAR_LDR,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_OCCLUSION_CANDIDATES,
  DRAW_FLAG_OCCLUSION_INDIRECT,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
} from '../command-stream.js';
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
import type { BindingSetId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import { PASS_TAG_FORWARD_OPAQUE, PASS_TAG_GBUFFER } from '../pso-key.js';
import {
  addKernelDepthPyramidPasses,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidShaders,
} from './depth-pyramid.js';
import { FORWARD_DIRECTIONAL_SHADOW_PASS } from './forward-screen-shadow.js';
import {
  addKernelDeferredGtaoPasses,
  addKernelDeferredSsaoPasses,
  addKernelForwardSsaoPasses,
  type KernelHdrpAoShaders,
} from './hdrp-ao.js';
import { addKernelDeferredSsrPasses, type KernelDeferredSsrShaders } from './hzb-ssr.js';
import {
  addBarrelDistortionPass,
  addChromaticAberrationPass,
  addHalfSceneDownsamplePass,
  addLensEffectsPass,
  addLensFlarePasses,
  addLinearFxaaPass,
  addOutputEncodingPass,
  addTonemapGlarePass,
  resolveLensFlareConsumer,
} from './lens-post.js';
import { resolveRenderScaledExtent } from './math.js';
import { addMotionBlurPass } from './motion-blur.js';
import {
  addBackgroundTexturePass,
  addBloomPasses,
  addContactShadowPrepasses,
  addDebugAndUiOverlayPasses,
  addDepthResolvePass,
  addDirectMergedScenePass,
  addForwardDepthPrepass,
  addForwardHzbAndSsaoPrepasses,
  addForwardScreenShadowOpaquePass,
  addForwardScreenShadowProjectionPass,
  addFxaaPass,
  addMsaaColorSyncPass,
  addOpaqueScenePass,
  addPresentBlitPass,
  addPrimaryShadowTileExtractPass,
  addShadowPass,
  addSkyboxPass,
  addSsrSceneColorHistoryPass,
  addTonemapLinearLdrPass,
  addTonemapPass,
  addTransmissionScenePasses,
  addTransparentScenePass,
  applyPassViewportScissor,
  type DeferredGBufferTargets,
  ensurePostProcessCoveragePass,
  type KernelStandardGraphTopology,
  prepareScene4BglBindings,
  resolveTonemapAeBinding,
  type StandardGBufferTargets,
  type StandardGraphTargets,
} from './standard-graph-passes.js';
import type { KernelStandardPipelineFrame } from './types.js';

export type { KernelStandardGraphTopology } from './standard-graph-passes.js';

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

function needsStandardLdrBuffer(
  directOutput: boolean,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean {
  if (directOutput || hasTonemapReplacingPostFeature(features, topology)) return false;
  if (topology.fxaaEnabled || topology.hasUnderwaterPostProcess === true) return true;
  return (
    hasActiveStageFeature(features, ['after-tonemap', 'post']) &&
    findActiveSmaaFeature(features) === undefined &&
    findActiveLinearLdrOutlineFeature(features) === undefined
  );
}

function applyStandardTonemapOrSkip(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareTex: KernelGraphTextureHandle | undefined,
): Result<void, KernelError> {
  if (hasTonemapReplacingPostFeature(features, topology) && glareTex === undefined) {
    return addLinearDomainReadbackPasses(builder, topology, allocated, preTonemapHdr);
  }
  const tonemapRes = addStandardTonemapStage(builder, topology, allocated, preTonemapHdr, glareTex);
  if (!tonemapRes.ok) return tonemapRes;
  allocated.targets.setCurrentColor(tonemapRes.value);
  return ok(undefined);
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
  const depthFmt: GPUTextureFormat =
    topology.supportsDepth32FloatStencil8 === true
      ? 'depth32float-stencil8'
      : topology.hasStencil === true || topology.directOutputMergedPass === true
        ? 'depth24plus-stencil8'
        : 'depth32float';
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
  depthFormat: GPUTextureFormat = 'depth32float',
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
  const depth = builder.createTexture('standard-gbuf-depth', {
    format: depthFormat,
    ...scaleDesc,
  });
  if (!depth.ok) return depth;
  return ok({
    normal: normal.value,
    diffuse: diffuse.value,
    metalRough: metalRough.value,
    roughness: roughness.value,
    depth: depth.value,
  });
}

function allocateDeferredGBufferTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<DeferredGBufferTargets, KernelError> {
  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const normalPacked = builder.createTexture('standard-gbuffer-normal-packed', {
    format: 'rg32uint',
    ...scaleDesc,
  });
  if (!normalPacked.ok) return normalPacked;
  const specular = builder.createTexture('standard-gbuffer-specular', {
    format: 'r32uint',
    ...scaleDesc,
  });
  if (!specular.ok) return specular;
  const albedo = builder.createTexture('standard-gbuffer-albedo', {
    format: 'r32uint',
    ...scaleDesc,
  });
  if (!albedo.ok) return albedo;
  const omitAux =
    topology.compactGbuffer === true &&
    topology.compactGbufferChannels !== true &&
    topology.deferredSsr !== true;
  let context: KernelGraphTextureHandle | undefined;
  let receiver: KernelGraphTextureHandle | undefined;
  if (!omitAux || topology.deferredSubsurface === true) {
    const contextRes = builder.createTexture('standard-gbuffer-context', {
      format: topology.deferredSubsurface === true ? 'rg32uint' : 'r32uint',
      ...scaleDesc,
    });
    if (!contextRes.ok) return contextRes;
    context = contextRes.value;
  }
  if (!omitAux) {
    const receiverRes = builder.createTexture('standard-gbuffer-receiver', {
      format: 'rg32uint',
      ...scaleDesc,
    });
    if (!receiverRes.ok) return receiverRes;
    receiver = receiverRes.value;
  }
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
      { format: topology.hdrFormat, ...scaleDesc },
      (frame) => frame.deferredSceneDataTextureId ?? (0 as TextureOrTempId),
    );
    if (!tmpRes.ok) return tmpRes;
    temporal = tmpRes.value;
  }
  if (topology.deferredSsr === true) {
    if (temporal === undefined) {
      const tmpRes = builder.importTexture(
        'standard-scene-temporal',
        { format: topology.hdrFormat, ...scaleDesc },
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
    context,
    receiver,
    visibleSurface,
    temporal,
    screenAo,
    reflectionFallback,
    specularResponse,
    subsurfaceDiffuse,
  });
}

function addDeferredGBufferPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  dgbuf: DeferredGBufferTargets,
  hasSkybox: boolean,
  hasStencil: boolean,
  skipForwardOnlyQueue = false,
  compact = false,
  twoPhase = false,
  // The occlusion retest: the same attachments loaded, drawing what a second test uncovered.
  retest = false,
  emitVisibleSurfaceReadback = true,
  occlusionEnabled = true,
): Result<void, KernelError> {
  const hasAux = dgbuf.context !== undefined && dgbuf.receiver !== undefined;
  const withVisibleSurface =
    hasAux && dgbuf.visibleSurface !== undefined && dgbuf.temporal !== undefined;
  const withTemporal = dgbuf.temporal !== undefined;
  const useCompactSssTargets = compact && !hasAux && !withTemporal && dgbuf.context !== undefined;
  const useCompactTargets = compact && !hasAux && !withTemporal && dgbuf.context === undefined;
  const hasSubsurfaceContext = dgbuf.subsurfaceDiffuse !== undefined;
  const attachId = withVisibleSurface
    ? hasSubsurfaceContext
      ? 12
      : 10
    : withTemporal
      ? hasSubsurfaceContext
        ? 13
        : 6
      : hasAux
        ? hasSubsurfaceContext
          ? 14
          : 5
        : useCompactSssTargets
          ? 11
          : 9;
  const encodeDraws = (
    pass: Parameters<Parameters<typeof builder.addRasterPass>[1]['encode']>[0],
    frame: KernelStandardPipelineFrame,
  ): void => {
    if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
    applyPassViewportScissor(pass, frame);
    const mask = frame.camera.cullMask ?? 0xffff_ffff;
    const textured = frame.hasTexturedMaterial === true;
    const rigidShader = withVisibleSurface
      ? textured
        ? (frame.shaders.deferredGbufferVisibleSurface ?? frame.shaders.deferredGbufferTemporal)
        : (frame.shaders.deferredGbufferVisibleSurfaceUntextured ??
          frame.shaders.deferredGbufferTemporalUntextured)
      : withTemporal
        ? hasSubsurfaceContext
          ? textured
            ? (frame.shaders.deferredGbufferTemporalSss ?? frame.shaders.deferredGbufferTemporal)
            : (frame.shaders.deferredGbufferTemporalSssUntextured ??
              frame.shaders.deferredGbufferTemporalUntextured)
          : textured
            ? frame.shaders.deferredGbufferTemporal
            : frame.shaders.deferredGbufferTemporalUntextured
        : useCompactSssTargets
          ? textured
            ? (frame.shaders.deferredGbufferCompactSss ?? frame.shaders.deferredGbuffer)
            : (frame.shaders.deferredGbufferCompactSssUntextured ??
              frame.shaders.deferredGbufferUntextured)
          : useCompactTargets
            ? textured
              ? frame.shaders.deferredGbufferCompact
              : frame.shaders.deferredGbufferCompactUntextured
            : hasSubsurfaceContext
              ? textured
                ? (frame.shaders.deferredGbufferSss ?? frame.shaders.deferredGbuffer)
                : (frame.shaders.deferredGbufferSssUntextured ??
                  frame.shaders.deferredGbufferUntextured)
              : textured
                ? frame.shaders.deferredGbuffer
                : frame.shaders.deferredGbufferUntextured;
    const skinnedShader = withVisibleSurface
      ? textured
        ? (frame.shaders.deferredGbufferVisibleSurfaceSkinned ??
          frame.shaders.deferredGbufferTemporalSkinned)
        : (frame.shaders.deferredGbufferVisibleSurfaceUntexturedSkinned ??
          frame.shaders.deferredGbufferTemporalUntexturedSkinned)
      : withTemporal
        ? hasSubsurfaceContext
          ? textured
            ? (frame.shaders.deferredGbufferTemporalSssSkinned ??
              frame.shaders.deferredGbufferTemporalSkinned)
            : (frame.shaders.deferredGbufferTemporalSssUntexturedSkinned ??
              frame.shaders.deferredGbufferTemporalUntexturedSkinned)
          : textured
            ? frame.shaders.deferredGbufferTemporalSkinned
            : frame.shaders.deferredGbufferTemporalUntexturedSkinned
        : useCompactSssTargets
          ? textured
            ? (frame.shaders.deferredGbufferCompactSssSkinned ??
              frame.shaders.deferredGbufferSkinned)
            : (frame.shaders.deferredGbufferCompactSssUntexturedSkinned ??
              frame.shaders.deferredGbufferUntexturedSkinned)
          : useCompactTargets
            ? textured
              ? frame.shaders.deferredGbufferCompactSkinned
              : frame.shaders.deferredGbufferCompactUntexturedSkinned
            : hasSubsurfaceContext
              ? textured
                ? (frame.shaders.deferredGbufferSssSkinned ?? frame.shaders.deferredGbufferSkinned)
                : (frame.shaders.deferredGbufferSssUntexturedSkinned ??
                  frame.shaders.deferredGbufferUntexturedSkinned)
              : textured
                ? frame.shaders.deferredGbufferSkinned
                : frame.shaders.deferredGbufferUntexturedSkinned;
    const occlusionFlags =
      !twoPhase && occlusionEnabled && frame.occlusionCandidates
        ? DRAW_FLAG_INSTANCING |
          DRAW_FLAG_OCCLUSION_CANDIDATES |
          (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
        : DRAW_FLAG_INSTANCING;
    const useDirectRowIndirect =
      !twoPhase &&
      !(occlusionEnabled && frame.occlusionCandidates) &&
      frame.geometryLane !== 'direct' &&
      frame.encodeDirectRowIndirectDraws !== undefined;
    const tryIndirectGbuf = (
      queueMin: number,
      queueMax: number,
      overrideShader: ShaderProgramId,
    ): boolean =>
      useDirectRowIndirect &&
      frame.encodeDirectRowIndirectDraws?.(pass, {
        queueMin,
        queueMax,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        extraBindings: 0,
        overrideShader,
        passAttachmentId: attachId,
        viewProj: frame.camera.viewProj,
      }) === true;
    if (skipForwardOnlyQueue) {
      if (!tryIndirectGbuf(0, 2346, rigidShader)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: occlusionFlags,
          queueMin: 0,
          queueMax: 2346,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: rigidShader,
          passAttachmentId: attachId,
        });
      }
      if (!tryIndirectGbuf(2349, 2450, rigidShader)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: occlusionFlags,
          queueMin: 2349,
          queueMax: 2450,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: rigidShader,
          passAttachmentId: attachId,
        });
      }
    } else if (!tryIndirectGbuf(0, 2450, rigidShader)) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_GBUFFER,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: occlusionFlags,
        queueMin: 0,
        queueMax: 2450,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: rigidShader,
        passAttachmentId: attachId,
      });
    }
    if (
      frame.customDeferredGbufferQueues.length === 0 &&
      !tryIndirectGbuf(2491, 2500, rigidShader)
    ) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_GBUFFER,
        sortMode: SORT_MATERIAL_PSO,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: 2491,
        queueMax: 2500,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader: rigidShader,
        passAttachmentId: attachId,
      });
    }
    for (let q = 0; q < frame.customDeferredGbufferQueues.length; q++) {
      const entry = frame.customDeferredGbufferQueues[q];
      if (entry === undefined) continue;
      if (!tryIndirectGbuf(entry.queue, entry.queue, entry.shaderId)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: entry.queue,
          queueMax: entry.queue,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: entry.shaderId,
          passAttachmentId: attachId,
        });
      }
    }
    if (frame.skinnedObjectCount > 0) {
      const skinnedMax = skipForwardOnlyQueue ? 2487 : 2490;
      if (!tryIndirectGbuf(2451, skinnedMax, skinnedShader)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2451,
          queueMax: skinnedMax,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: skinnedShader,
          passAttachmentId: attachId,
        });
      }
      if (skipForwardOnlyQueue && !tryIndirectGbuf(2490, 2490, skinnedShader)) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_GBUFFER,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2490,
          queueMax: 2490,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: skinnedShader,
          passAttachmentId: attachId,
        });
      }
    }
  };
  const gbufLoadOp: GPULoadOp = retest ? 'load' : 'clear';
  const earlyRes = builder.addRasterPass(retest ? 'standard-gbuffer-retest' : 'standard-gbuffer', {
    when: retest
      ? (frame) => !frame.compositeOnly && frame.occlusionIndirect?.() === true
      : (frame) => !frame.compositeOnly,
    colorAttachments: [
      {
        target: hdrColor,
        loadOp: retest || hasSkybox ? 'load' : 'clear',
        storeOp: 'store',
        clearColor: (frame) => frame.clearColor,
      },
      {
        target: dgbuf.normalPacked,
        loadOp: gbufLoadOp,
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
      { target: dgbuf.specular, loadOp: gbufLoadOp, storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: dgbuf.albedo, loadOp: gbufLoadOp, storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ...(dgbuf.context !== undefined
        ? [
            {
              target: dgbuf.context,
              loadOp: gbufLoadOp,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
      ...(dgbuf.receiver !== undefined
        ? [
            {
              target: dgbuf.receiver,
              loadOp: gbufLoadOp,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
      ...(dgbuf.visibleSurface !== undefined
        ? [
            {
              target: dgbuf.visibleSurface,
              loadOp: gbufLoadOp,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
      ...(dgbuf.temporal !== undefined
        ? [
            {
              target: dgbuf.temporal,
              loadOp: gbufLoadOp,
              storeOp: 'store' as const,
              clearColor: [0, 0, -1, 1] as const,
            },
          ]
        : []),
    ],
    depthAttachment: {
      target: mainDepth,
      loadOp: gbufLoadOp,
      storeOp: 'store',
      clearDepth: 0.0,
      ...(hasStencil
        ? { stencilLoadOp: gbufLoadOp, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : {}),
    },
    encode: retest
      ? (pass, frame) => {
          applyPassViewportScissor(pass, frame);
          if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
          pass.drawOcclusionRetest();
        }
      : encodeDraws,
  });
  if (!earlyRes.ok) return earlyRes;
  if (twoPhase && !retest) {
    const hzbRes = builder.addComputePass('standard-gbuffer-hzb-cull', {
      when: (frame) => !frame.compositeOnly,
      textureReads: [builder.view(mainDepth, { aspect: 'depth-only' })],
      encode() {
        // Real GPU early-depth HZB pyramid + late occlusion cull is encoded in WgpuKernelExecutor
        // at this compute pass boundary between standard-gbuffer (early) and standard-gbuffer-late.
      },
    });
    if (!hzbRes.ok) return hzbRes;
    const lateRes = builder.addRasterPass('standard-gbuffer-late', {
      when: (frame) => !frame.compositeOnly,
      colorAttachments: [
        { target: hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        { target: dgbuf.normalPacked, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        { target: dgbuf.specular, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        { target: dgbuf.albedo, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ...(dgbuf.context !== undefined
          ? [
              {
                target: dgbuf.context,
                loadOp: 'load' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as const,
              },
            ]
          : []),
        ...(dgbuf.receiver !== undefined
          ? [
              {
                target: dgbuf.receiver,
                loadOp: 'load' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as const,
              },
            ]
          : []),
        ...(dgbuf.visibleSurface !== undefined
          ? [
              {
                target: dgbuf.visibleSurface,
                loadOp: 'load' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as const,
              },
            ]
          : []),
        ...(dgbuf.temporal !== undefined
          ? [
              {
                target: dgbuf.temporal,
                loadOp: 'load' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, -1, 1] as const,
              },
            ]
          : []),
      ],
      depthAttachment: {
        target: mainDepth,
        loadOp: 'load',
        storeOp: 'store',
        clearDepth: 0.0,
        ...(hasStencil
          ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
          : {}),
      },
      encode: encodeDraws,
    });
    if (!lateRes.ok) return lateRes;
  }
  if (emitVisibleSurfaceReadback && dgbuf.visibleSurface !== undefined) {
    const obsRes = builder.addReadbackPass('visible-surface-observation', {
      when: (frame) => !frame.compositeOnly && frame.visibleSurfaceReadbackTicketId !== undefined,
      source: dgbuf.visibleSurface,
      ticketId: (frame) => frame.visibleSurfaceReadbackTicketId ?? 0,
    });
    if (!obsRes.ok) return obsRes;
  }
  return ok(undefined);
}

function addDeferredLightingPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  dgbuf: DeferredGBufferTargets,
  contactMask?: KernelGraphTextureHandle,
  lightFunctionAtlas?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const withRefl = dgbuf.reflectionFallback !== undefined && dgbuf.specularResponse !== undefined;
  const withSss = dgbuf.subsurfaceDiffuse !== undefined;
  let gbufBg: BindingSetId = 0 as BindingSetId;
  const viewOffsetU32 = new Uint32Array(1);
  return builder.addRasterPass('standard-deferred-lighting', {
    when: (frame) => !frame.compositeOnly && frame.shaders.deferredLighting !== 0,
    reads: [
      dgbuf.normalPacked,
      dgbuf.specular,
      dgbuf.albedo,
      ...(dgbuf.context !== undefined ? [dgbuf.context] : []),
      ...(dgbuf.receiver !== undefined ? [dgbuf.receiver] : []),
      depthView,
      ...(dgbuf.screenAo !== undefined ? [dgbuf.screenAo] : []),
      ...(dgbuf.temporal !== undefined ? [dgbuf.temporal] : []),
      ...(shadowDepth !== undefined ? [shadowDepth] : []),
      ...(contactMask !== undefined ? [contactMask] : []),
      ...(lightFunctionAtlas !== undefined ? [lightFunctionAtlas] : []),
    ],
    colorAttachments: [
      { target: hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ...(withRefl
        ? [
            {
              target: dgbuf.reflectionFallback,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
            {
              target: dgbuf.specularResponse,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
      ...(withSss
        ? [
            {
              target: dgbuf.subsurfaceDiffuse,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            },
          ]
        : []),
    ],
    prepare(frame, res) {
      prepareScene4BglBindings(frame, res, false, shadowDepth, undefined, contactMask);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, dgbuf.normalPacked);
      res.bindTexture(b, 1, dgbuf.specular);
      res.bindTexture(b, 2, dgbuf.albedo);
      res.bindTexture(b, 3, dgbuf.context ?? dgbuf.albedo);
      res.bindTexture(b, 4, dgbuf.receiver ?? dgbuf.normalPacked);
      if (dgbuf.screenAo !== undefined) {
        res.bindTexture(b, 6, dgbuf.screenAo);
      } else {
        b.bindTexture(6, frame.defaultWhiteTexture);
      }
      b.bindSampler(7, frame.postSampler);
      res.bindTexture(b, 8, depthView);
      gbufBg = b.finish();
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      const shader = withSss
        ? withRefl
          ? (frame.shaders.deferredLightingReflectionsSubsurface ??
            frame.shaders.deferredLightingReflections)
          : (frame.shaders.deferredLightingSubsurface ?? frame.shaders.deferredLighting)
        : withRefl
          ? frame.shaders.deferredLightingReflections
          : frame.shaders.deferredLighting;
      const litAttachId = withSss ? (withRefl ? 13 : 12) : withRefl ? 8 : 7;
      pass.setShaderPipeline(shader, 0, litAttachId, 0);
      viewOffsetU32[0] = frame.viewUniformOffset;
      pass.setBindGroup(0, frame.shadowBindSet as BindingSetId, viewOffsetU32);
      pass.setBindGroup(1, gbufBg);
      pass.draw(3, 1, 0, 0);
    },
  });
}

function addDeferredForwardOpaquePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasStencil: boolean,
  lightFunctionAtlas?: KernelGraphTextureHandle,
  occlusionEnabled = false,
  retest = false,
): Result<void, KernelError> {
  const reads: KernelGraphTextureHandle[] = [];
  if (shadowDepth !== undefined) reads.push(shadowDepth);
  if (lightFunctionAtlas !== undefined) reads.push(lightFunctionAtlas);
  return builder.addRasterPass(
    retest ? 'standard-deferred-forward-opaque-retest' : 'standard-deferred-forward-opaque',
    {
      when: retest
        ? (frame) =>
            !frame.compositeOnly &&
            frame.shaders.pbrForwardOpaque !== 0 &&
            frame.occlusionIndirect?.() === true
        : (frame) => !frame.compositeOnly && frame.shaders.pbrForwardOpaque !== 0,
      ...(reads.length > 0 ? { reads } : {}),
      colorAttachments: [
        { target: hdrColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      depthAttachment: {
        target: mainDepth,
        loadOp: 'load',
        storeOp: 'store',
        ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
      },
      ...(retest
        ? {
            encode(pass, frame) {
              applyPassViewportScissor(pass, frame);
              if (frame.stencilRef !== undefined) pass.setStencilReference(frame.stencilRef);
              pass.drawOcclusionRetest();
            },
          }
        : {
            prepare(frame, res) {
              prepareScene4BglBindings(frame, res, false, shadowDepth, undefined, undefined);
            },
            encode(pass, frame) {
              if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
              applyPassViewportScissor(pass, frame);
              const mask = frame.camera.cullMask ?? 0xffff_ffff;
              const occlusionFlags =
                occlusionEnabled && frame.occlusionCandidates
                  ? DRAW_FLAG_INSTANCING |
                    DRAW_FLAG_OCCLUSION_CANDIDATES |
                    (frame.occlusionIndirect?.() === true ? DRAW_FLAG_OCCLUSION_INDIRECT : 0)
                  : DRAW_FLAG_INSTANCING;
              pass.drawRenderers({
                cullId: frame.mainCullId,
                passTag: PASS_TAG_FORWARD_OPAQUE,
                sortMode: SORT_MATERIAL_PSO,
                drawFlags: occlusionFlags,
                queueMin: 2347,
                queueMax: 2347,
                layerMask: mask,
                viewUniformOffset: frame.viewUniformOffset,
                viewUniformLength: frame.viewUniformLength,
                extraBindings: frame.shadowBindSet,
                passAttachmentId: 2,
              });
              const usedIndirectForwardOnly =
                !(occlusionEnabled && frame.occlusionCandidates) &&
                frame.geometryLane !== 'direct' &&
                frame.encodeDirectRowIndirectDraws?.(pass, {
                  queueMin: 2348,
                  queueMax: 2348,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  overrideShader: frame.shaders.pbrForwardOpaque,
                  passAttachmentId: 2,
                  viewProj: frame.camera.viewProj,
                }) === true;
              if (!usedIndirectForwardOnly) {
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: occlusionFlags,
                  queueMin: 2348,
                  queueMax: 2348,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  overrideShader: frame.shaders.pbrForwardOpaque,
                  passAttachmentId: 2,
                });
              }
              if (frame.customDeferredGbufferQueues.length === 0) {
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: DRAW_FLAG_INSTANCING,
                  queueMin: 2491,
                  queueMax: 2500,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  passAttachmentId: 2,
                });
              }
              if (frame.skinnedObjectCount > 0) {
                pass.drawRenderers({
                  cullId: frame.mainCullId,
                  passTag: PASS_TAG_FORWARD_OPAQUE,
                  sortMode: SORT_MATERIAL_PSO,
                  drawFlags: DRAW_FLAG_INSTANCING,
                  queueMin: 2488,
                  queueMax: 2489,
                  layerMask: mask,
                  viewUniformOffset: frame.viewUniformOffset,
                  viewUniformLength: frame.viewUniformLength,
                  extraBindings: frame.shadowBindSet,
                  passAttachmentId: 2,
                });
              }
            },
          }),
    },
  );
}

function addDeferredSceneDataPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  hasStencil: boolean,
  existingTemporal?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let sdTarget: KernelGraphTextureHandle;
  if (existingTemporal !== undefined) {
    sdTarget = existingTemporal;
  } else {
    const sdTargetRes = builder.importTexture(
      'standard-scene-temporal',
      { format: hdrFormat },
      (frame) => frame.deferredSceneDataTextureId ?? (0 as TextureOrTempId),
    );
    if (!sdTargetRes.ok) return sdTargetRes;
    sdTarget = sdTargetRes.value;
  }
  return builder.addRasterPass('standard-scene-data', {
    when: (frame) =>
      !frame.compositeOnly &&
      frame.shaders.sceneDataTemporal !== 0 &&
      (existingTemporal !== undefined || frame.deferredSceneDataTextureId !== undefined),
    colorAttachments: [
      existingTemporal !== undefined
        ? { target: sdTarget, loadOp: 'load', storeOp: 'store' }
        : { target: sdTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, -1, 1] },
    ],
    depthAttachment: {
      target: mainDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      if (frame.geometryLane !== 'direct' && frame.encodeDirectRowIndirectDraws !== undefined) {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 0,
          queueMax: 2347,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: frame.shaders.sceneDataTemporal,
          passAttachmentId: 2,
        });
        if (
          !frame.encodeDirectRowIndirectDraws(pass, {
            queueMin: 2348,
            queueMax: 2348,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            extraBindings: 0,
            overrideShader: frame.shaders.sceneDataTemporal,
            passAttachmentId: 2,
            viewProj: frame.camera.viewProj,
          })
        ) {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_FORWARD_OPAQUE,
            sortMode: SORT_FRONT_TO_BACK,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: 2348,
            queueMax: 2348,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            overrideShader: frame.shaders.sceneDataTemporal,
            passAttachmentId: 2,
          });
        }
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 2349,
          queueMax: 2500,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: frame.shaders.sceneDataTemporal,
          passAttachmentId: 2,
        });
      } else {
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_FRONT_TO_BACK,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: 0,
          queueMax: 2500,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: frame.shaders.sceneDataTemporal,
          passAttachmentId: 2,
        });
      }
    },
  });
}

function drawGBufferExcludingQueues(
  pass: Parameters<
    NonNullable<
      Parameters<
        KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
      >[1]['encode']
    >
  >[0],
  frame: KernelStandardPipelineFrame,
  mask: number,
  rangeMin: number,
  rangeMax: number,
  excludedSorted: readonly number[],
  overrideShader: ShaderProgramId,
  sortMode: 0 | 1 | 2 | 3,
  attachId: number,
): void {
  let cur = rangeMin;
  for (let i = 0; i < excludedSorted.length; i++) {
    const q = excludedSorted[i] as number;
    if (q < cur) continue;
    if (q > rangeMax) break;
    if (cur <= q - 1) {
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_FORWARD_OPAQUE,
        sortMode,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: cur,
        queueMax: q - 1,
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader,
        passAttachmentId: attachId,
      });
    }
    cur = q + 1;
  }
  if (cur <= rangeMax) {
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_OPAQUE,
      sortMode,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin: cur,
      queueMax: rangeMax,
      layerMask: mask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      overrideShader,
      passAttachmentId: attachId,
    });
  }
}

function addGBufferPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  gbuf: StandardGBufferTargets,
  compact = false,
): Result<void, KernelError> {
  const attachId = compact ? 4 : 3;
  return builder.addRasterPass('standard-gbuffer', {
    when: (frame) => !frame.compositeOnly,
    colorAttachments: [
      { target: gbuf.normal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.diffuse, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.metalRough, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: gbuf.roughness, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: gbuf.depth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    encode(pass, frame) {
      if (!frame.supportsScene4Bgl || frame.skipScene4BglDraw) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      const gbufShader = compact ? frame.shaders.gbufferCompact : frame.shaders.gbuffer;
      const gbufSkinnedShader = compact
        ? frame.shaders.gbufferCompactSkinned
        : frame.shaders.gbufferSkinned;
      const customQueues = frame.customGBufferQueues ?? [];
      const excludedSorted =
        customQueues.length > 0 ? customQueues.map((e) => e.queue).sort((a, b) => a - b) : [];
      drawGBufferExcludingQueues(
        pass,
        frame,
        mask,
        0,
        2450,
        excludedSorted,
        gbufShader,
        SORT_FRONT_TO_BACK,
        attachId,
      );
      drawGBufferExcludingQueues(
        pass,
        frame,
        mask,
        2491,
        2500,
        excludedSorted,
        gbufShader,
        SORT_MATERIAL_PSO,
        attachId,
      );
      if (frame.skinnedObjectCount > 0) {
        drawGBufferExcludingQueues(
          pass,
          frame,
          mask,
          2451,
          2490,
          excludedSorted,
          gbufSkinnedShader,
          SORT_MATERIAL_PSO,
          attachId,
        );
      }
      for (let i = 0; i < customQueues.length; i++) {
        const entry = customQueues[i];
        if (entry === undefined) continue;
        if (entry.skinned === true && frame.skinnedObjectCount <= 0) continue;
        pass.drawRenderers({
          cullId: frame.mainCullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
          queueMin: entry.queue,
          queueMax: entry.queue,
          layerMask: mask,
          viewUniformOffset: frame.viewUniformOffset,
          viewUniformLength: frame.viewUniformLength,
          overrideShader: entry.shaderId,
          passAttachmentId: attachId,
        });
      }
    },
  });
}

function importShadowAndDepthTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<
  {
    readonly shadowDepth: KernelGraphTextureHandle | undefined;
    readonly staticShadowDepth: KernelGraphTextureHandle | undefined;
    readonly primaryShadowDepth: KernelGraphTextureHandle | undefined;
    readonly primaryShadowDummy: KernelGraphTextureHandle | undefined;
    readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
    readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  let shadowDepth: KernelGraphTextureHandle | undefined;
  let staticShadowDepth: KernelGraphTextureHandle | undefined;
  let primaryShadowDepth: KernelGraphTextureHandle | undefined;
  let primaryShadowDummy: KernelGraphTextureHandle | undefined;
  if (topology.hasShadowLight) {
    const sh = builder.importTexture(
      'standard-shadow-depth',
      { format: 'depth32float' },
      (frame) => frame.cachedShadowTextureId ?? (0 as TextureOrTempId),
    );
    if (!sh.ok) return sh;
    shadowDepth = sh.value;
    if (topology.hasStaticShadowLayer === true) {
      const ssh = builder.importTexture(
        'standard-static-shadow-depth',
        { format: 'depth32float' },
        (frame) => frame.cachedStaticShadowTextureId ?? (0 as TextureOrTempId),
      );
      if (!ssh.ok) return ssh;
      staticShadowDepth = ssh.value;
    }
    const psh = builder.importTexture(
      'standard-primary-shadow-depth',
      { format: 'depth32float' },
      (frame) => frame.cachedPrimaryShadowTextureId ?? (0 as TextureOrTempId),
    );
    if (!psh.ok) return psh;
    primaryShadowDepth = psh.value;
    const pdummy = builder.importTexture(
      'standard-primary-shadow-extract-dummy',
      { format: 'r8unorm' },
      (frame) => frame.cachedPrimaryShadowDummyTextureId ?? (0 as TextureOrTempId),
    );
    if (!pdummy.ok) return pdummy;
    primaryShadowDummy = pdummy.value;
  }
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
    shadowDepth,
    staticShadowDepth,
    primaryShadowDepth,
    primaryShadowDummy,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
  });
}

function allocateOptionalStandardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  directOutput: boolean,
): Result<
  {
    readonly shadowDepth: KernelGraphTextureHandle | undefined;
    readonly staticShadowDepth: KernelGraphTextureHandle | undefined;
    readonly primaryShadowDepth: KernelGraphTextureHandle | undefined;
    readonly primaryShadowDummy: KernelGraphTextureHandle | undefined;
    readonly opaqueDepthSnapshot: KernelGraphTextureHandle | undefined;
    readonly opaqueColorSnapshot: KernelGraphTextureHandle | undefined;
    readonly contactDepth: KernelGraphTextureHandle | undefined;
    readonly contactMask: KernelGraphTextureHandle | undefined;
    readonly forwardPrepassDepth: KernelGraphTextureHandle | undefined;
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
    primaryShadowDepth,
    primaryShadowDummy,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
  } = depthRes.value;

  let contactDepth: KernelGraphTextureHandle | undefined;
  let contactMask: KernelGraphTextureHandle | undefined;
  let forwardPrepassDepth: KernelGraphTextureHandle | undefined;
  let forwardHzb: KernelGraphTextureHandle | undefined;
  let forwardSsaoMask: KernelGraphTextureHandle | undefined;
  let ssrHistoryRead: KernelGraphTextureHandle | undefined;
  let ssrHistoryWrite: KernelGraphTextureHandle | undefined;
  let forwardShadowMask: KernelGraphTextureHandle | undefined;
  const needsFallbackMsaaPrepassDepth =
    !directOutput &&
    !topology.supportsScene4Bgl &&
    topology.sampleCount === 4 &&
    features.some((f) => f.enabled !== false && f.name === 'kernel.capsule-shadow');
  if (topology.forwardPrepassDepth === true && !directOutput && topology.deferredPath !== true) {
    const preScale =
      topology.renderScale !== undefined && topology.renderScale < 0.999
        ? { scale: topology.renderScale }
        : {};
    const fpd = builder.createTexture('standard-scene-surface-center', {
      format: 'depth32float',
      ...preScale,
    });
    if (!fpd.ok) return fpd;
    forwardPrepassDepth = fpd.value;
    if (topology.forwardInlineSsr === true) {
      const hzb = builder.createTexture('hzb', {
        format: 'r32float',
        mipLevelCount: Math.max(1, topology.hzbMipCount ?? 1),
        ...preScale,
      });
      if (!hzb.ok) return hzb;
      forwardHzb = hzb.value;
      const histRead = builder.importTexture(
        'ssr-scene-color-history-read',
        { format: topology.hdrFormat, ...preScale },
        (frame) => frame.ssrHistoryReadId as TextureOrTempId,
      );
      if (!histRead.ok) return histRead;
      ssrHistoryRead = histRead.value;
      const histWrite = builder.importTexture(
        'ssr-scene-color-history-write',
        { format: topology.hdrFormat, ...preScale },
        (frame) => frame.ssrHistoryWriteId as TextureOrTempId,
      );
      if (!histWrite.ok) return histWrite;
      ssrHistoryWrite = histWrite.value;
    }
    if (topology.forwardFullDepthSsao === true) {
      const aoRes = builder.createTexture('standard-forward-ssao', {
        format: 'r8unorm',
        ...preScale,
      });
      if (!aoRes.ok) return aoRes;
      forwardSsaoMask = aoRes.value;
    }
  }
  if (
    topology.forwardScreenShadow !== undefined &&
    topology.supportsScene4Bgl &&
    !directOutput &&
    topology.deferredPath !== true
  ) {
    const fm = builder.createTexture(FORWARD_DIRECTIONAL_SHADOW_PASS, {
      format: topology.forwardScreenShadow.format,
      ...(topology.forwardScreenShadow.neutral
        ? { width: 1, height: 1 }
        : resolveInternalSceneSizeDesc(topology)),
    });
    if (!fm.ok) return fm;
    forwardShadowMask = fm.value;
  } else if (
    (topology.hasContactShadow === true || needsFallbackMsaaPrepassDepth) &&
    !directOutput
  ) {
    const cd = builder.createTexture('standard-contact-depth', { format: 'depth32float' });
    if (!cd.ok) return cd;
    contactDepth = cd.value;
    if (topology.hasContactShadow === true) {
      const cm = builder.createTexture('standard-contact-mask', { format: 'rgba8unorm' });
      if (!cm.ok) return cm;
      contactMask = cm.value;
    }
  }

  const needsLdrBuffer = needsStandardLdrBuffer(directOutput, topology, features);
  let ldrColor: KernelGraphTextureHandle | undefined;
  if (needsLdrBuffer) {
    const ldr = builder.createTexture('standard-ldr-color', {
      format: topology.outputFormat,
      colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    });
    if (!ldr.ok) return ldr;
    ldrColor = ldr.value;
  }

  let gbuffer: StandardGBufferTargets | undefined;
  let deferredGbuffer: DeferredGBufferTargets | undefined;
  if (topology.deferredPath === true && topology.supportsScene4Bgl && !directOutput) {
    const dgRes = allocateDeferredGBufferTargets(builder, topology);
    if (!dgRes.ok) return dgRes;
    deferredGbuffer = dgRes.value;
  } else if (topology.mrtGBuffer === true && topology.supportsScene4Bgl && !directOutput) {
    const gbRes = allocateGBufferTargets(
      builder,
      topology,
      topology.supportsDepth32FloatStencil8 === true ? 'depth32float-stencil8' : 'depth32float',
      topology.compactGbuffer === true,
    );
    if (!gbRes.ok) return gbRes;
    gbuffer = gbRes.value;
  }
  return ok({
    shadowDepth,
    staticShadowDepth,
    primaryShadowDepth,
    primaryShadowDummy,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactDepth,
    contactMask,
    forwardPrepassDepth,
    forwardHzb,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
    forwardShadowMask,
    ldrColor,
    gbuffer,
    deferredGbuffer,
  });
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
    const directRes = importDirectSceneTargets(builder, topology);
    if (!directRes.ok) return directRes;
    outputTarget = directRes.value[0] as KernelGraphTextureHandle;
    const hasSceneStageFeatures = hasActiveStageFeature(features, [
      'after-depth',
      'after-opaque',
      'before-medium',
      'before-transparent',
      'after-transparent',
      'scene',
    ]);
    if (directRes.value.length === 1 && hasSceneStageFeatures) {
      const transientFmt = topology.outputColorFormats?.[0] ?? topology.hdrFormat;
      const transientRes = builder.createTexture('standard-direct-scene-color', {
        format: transientFmt,
      });
      if (!transientRes.ok) return transientRes;
      hdrColor = transientRes.value;
      directUsesTransientSceneColor = true;
      if (sampleCount === 4) {
        const msaaRes = allocateDirectMsaaTargets(builder, topology, 1);
        if (!msaaRes.ok) return msaaRes;
        sceneColorTargets = msaaRes.value;
        resolveColorTargets = [hdrColor];
        msaaColor = msaaRes.value[0];
      } else {
        sceneColorTargets = [hdrColor];
      }
    } else {
      hdrColor = outputTarget;
      if (sampleCount === 4) {
        const msaaRes = allocateDirectMsaaTargets(builder, topology, directRes.value.length);
        if (!msaaRes.ok) return msaaRes;
        sceneColorTargets = msaaRes.value;
        resolveColorTargets = directRes.value;
        msaaColor = msaaRes.value[0];
      } else {
        sceneColorTargets = directRes.value;
      }
    }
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

  const optRes = allocateOptionalStandardTargets(builder, topology, features, directOutput);
  if (!optRes.ok) return optRes;
  const {
    shadowDepth,
    staticShadowDepth,
    primaryShadowDepth,
    primaryShadowDummy,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactDepth,
    contactMask,
    forwardPrepassDepth,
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
  const targets = createPipelineTargets({
    sceneColor: hdrColor,
    sceneDepth: mainDepth,
    ...(shadowDepth === undefined ? {} : { shadowMap: shadowDepth }),
    ...(ldrColor === undefined ? {} : { ldrColor }),
    ...(directOutput || topology.renderScale === undefined || topology.renderScale >= 0.999
      ? {}
      : { sceneScale: Math.max(0.5, Math.min(1, topology.renderScale)) }),
    ...(sceneExtent === undefined ? {} : { sceneExtent }),
    ...(topology.hasTransparent ? { hasTransparent: true } : {}),
    extras: {
      'pre-dof-color': hdrColor,
      ...(gbuffer === undefined
        ? {}
        : {
            gbufNormal: gbuffer.normal,
            gbufDiffuse: gbuffer.diffuse,
            gbufMetalRough: gbuffer.metalRough,
            gbufRoughness: gbuffer.roughness,
            gbufDepth: gbuffer.depth,
          }),
      ...(deferredGbuffer === undefined
        ? {}
        : {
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
          }),
      ...(deferredGbuffer?.screenAo === undefined ? {} : { deferredAo: deferredGbuffer.screenAo }),
      ...(msaaColor === undefined ? {} : { msaaColor }),
      ...(topology.waterUnderwater === true ? { 'water-underwater': mainDepth } : {}),
    },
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
    staticShadowDepth,
    primaryShadowDepth,
    primaryShadowDummy,
    opaqueDepthSnapshot,
    opaqueColorSnapshot,
    contactDepth,
    contactMask,
    forwardPrepassDepth,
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
  if (allocated.shadowDepth !== undefined) {
    const sh = addShadowPass(builder, allocated.shadowDepth, allocated.staticShadowDepth);
    if (!sh.ok) return sh;
    if (allocated.primaryShadowDepth !== undefined && allocated.primaryShadowDummy !== undefined) {
      const ext = addPrimaryShadowTileExtractPass(
        builder,
        allocated.shadowDepth,
        allocated.primaryShadowDepth,
        allocated.primaryShadowDummy,
      );
      if (!ext.ok) return ext;
    }
  }
  if (allocated.contactDepth !== undefined) {
    allocated.targets.setExtra?.('prepass-depth', allocated.contactDepth);
  }
  const mid = runFeatureStages(builder, features, allocated.targets, [
    'after-shadow',
    'environment',
  ]);
  if (!mid.ok) return mid;
  if (topology.directOutputMergedPass !== true) {
    const skyTarget = allocated.msaaColor ?? allocated.hdrColor;
    const directOutput =
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor;
    if (topology.hasBackgroundTexture) {
      const bg = addBackgroundTexturePass(builder, skyTarget, directOutput);
      if (!bg.ok) return bg;
    } else if (topology.hasSkybox) {
      const sky = addSkyboxPass(builder, skyTarget, directOutput);
      if (!sky.ok) return sky;
    }
  }
  return runFeatureStages(builder, features, allocated.targets, ['before-scene', 'before-opaque']);
}

function addGeometryPostSubpasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  _topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  isMsaa: boolean,
): Result<void, KernelError> {
  if (isMsaa && allocated.externalDepth !== undefined) {
    const resolveDepth = addDepthResolvePass(builder, allocated.mainDepth, allocated.externalDepth);
    if (!resolveDepth.ok) return resolveDepth;
  }
  return ok(undefined);
}

function addOptionalContactShadowPrepasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  if (allocated.contactDepth === undefined) {
    return ok(undefined);
  }
  return addContactShadowPrepasses(builder, allocated.contactDepth, allocated.contactMask);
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
    const snapRes = addDepthResolvePass(
      builder,
      allocated.mainDepth,
      allocated.opaqueDepthSnapshot,
      'standard-opaque-depth-snapshot',
      isMsaa,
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

function shouldResolveOpaqueColorForMsaa(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  isMsaa: boolean,
): boolean {
  return (
    isMsaa &&
    (!topology.hasTransparent ||
      topology.aoEnabled === true ||
      topology.hasWaterSlw === true ||
      topology.hasTransmission === true ||
      topology.hasOpaqueColorSnapshot === true ||
      hasActiveStageFeature(features, [
        'after-depth',
        'after-opaque',
        'before-medium',
        'before-transparent',
      ]))
  );
}

export interface KernelStandardPipelineRuntimeDeps {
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

function buildStandardGeometryPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<void, KernelError> {
  const csRes = addOptionalContactShadowPrepasses(builder, allocated);
  if (!csRes.ok) return csRes;
  const fwdPreRes = addForwardHzbAndSsaoPrepasses(builder, topology, allocated);
  if (!fwdPreRes.ok) return fwdPreRes;
  const isMsaa = allocated.msaaColor !== undefined;
  if (topology.directOutputMergedPass === true) {
    const merged = addDirectMergedScenePass(builder, topology, allocated, isMsaa);
    if (!merged.ok) return merged;
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
  }
  const opaqueResolve = shouldResolveOpaqueColorForMsaa(topology, features, isMsaa)
    ? allocated.resolveColorTargets
    : undefined;
  let deferredDecalFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  const sceneScale =
    topology.renderScale !== undefined && topology.renderScale < 0.999
      ? Math.max(0.5, Math.min(1, topology.renderScale))
      : 1;
  const scaledW = Math.max(1, Math.round((topology.surfaceWidth ?? 1) * sceneScale));
  const scaledH = Math.max(1, Math.round((topology.surfaceHeight ?? 1) * sceneScale));
  if (allocated.deferredGbuffer !== undefined) {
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
      allocated.deferredGbuffer,
      topology.hasSkybox || topology.hasBackgroundTexture === true,
      topology.hasStencil === true,
      topology.hasForwardOnlyDeferred === true,
      topology.compactGbuffer === true,
      deferredTwoPhase,
      false,
      !gbufferOcclusionRetest,
      !forwardOnlyOcclusionRetest,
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
        allocated.deferredGbuffer,
        false,
        topology.hasStencil === true,
        topology.hasForwardOnlyDeferred === true,
        topology.compactGbuffer === true,
        false,
        true,
        true,
        false,
      );
      if (!retestRes.ok) return retestRes;
    }
    deferredDecalFeature = features.find(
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
      ...allocated.deferredGbuffer,
      normalPacked:
        allocated.targets.extras.deferredGbufNormalPacked ?? allocated.deferredGbuffer.normalPacked,
      albedo: allocated.targets.extras.deferredGbufAlbedo ?? allocated.deferredGbuffer.albedo,
      specular: allocated.targets.extras.deferredGbufSpecular ?? allocated.deferredGbuffer.specular,
    };

    // Build ONE shared per-view conservative HZB Depth Pyramid for Deferred AO (SSAO/GTAO) & Deferred SSR.
    let sharedHzb: KernelDepthPyramidGraphOutput | undefined;
    if (
      (topology.deferredAo === true || topology.deferredSsr === true) &&
      deps?.depthPyramidShaders !== undefined
    ) {
      const hzbRes = addKernelDepthPyramidPasses(builder, {
        label: 'hzb',
        depth: allocated.mainDepth,
        width: scaledW,
        height: scaledH,
        paddedView: true,
        supportsCompute: topology.supportsScene4Bgl,
        shaders: deps.depthPyramidShaders,
      });
      if (!hzbRes.ok) return hzbRes;
      sharedHzb = hzbRes.value;
      allocated.targets.setExtra?.('hzb', sharedHzb.texture);
    }

    // Deferred AO: consumes GBuffer `normalPacked` + `temporal` + `mainDepth` + shared `hzb`.
    if (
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
          spatialFilter: topology.deferredGtaoSpatialFilter,
          temporalFilter: topology.deferredGtaoTemporalFilter,
          downsample: topology.deferredGtaoDownsample,
          useNormals: topology.deferredGtaoUseNormals,
          useCompute: topology.deferredGtaoCompute,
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
    );
    if (!litRes.ok) return litRes;

    // Deferred HZB SSR executes BEFORE `addDeferredForwardOpaquePass` (exact pre-deletion stage order).
    if (
      topology.deferredSsr === true &&
      sharedHzb !== undefined &&
      deps?.deferredSsrShaders !== undefined &&
      deps.historyPool !== undefined &&
      effectiveDgbuf.reflectionFallback !== undefined &&
      effectiveDgbuf.specularResponse !== undefined &&
      effectiveDgbuf.temporal !== undefined
    ) {
      const ssrRes = addKernelDeferredSsrPasses(builder, {
        hdrColor: allocated.hdrColor,
        mainDepth: allocated.mainDepth,
        normalPacked: effectiveDgbuf.normalPacked,
        reflectionFallback: effectiveDgbuf.reflectionFallback,
        specularResponse: effectiveDgbuf.specularResponse,
        sceneTemporal: effectiveDgbuf.temporal,
        hzb: sharedHzb,
        hdrFormat: topology.hdrFormat,
        width: scaledW,
        height: scaledH,
        historyPool: deps.historyPool,
        shaders: deps.deferredSsrShaders,
      });
      if (!ssrRes.ok) return ssrRes;
    }

    if (topology.hasForwardOnlyDeferred === true) {
      const fwdRes = addDeferredForwardOpaquePass(
        builder,
        allocated.hdrColor,
        allocated.mainDepth,
        allocated.shadowDepth,
        topology.hasStencil === true,
        allocated.targets.extras['light-function-atlas'],
        forwardOnlyOcclusionRetest,
        false,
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
    }
  } else if (
    allocated.forwardShadowMask !== undefined &&
    topology.forwardScreenShadow !== undefined
  ) {
    const preRes = addForwardDepthPrepass(
      builder,
      allocated.mainDepth,
      topology.hasStencil === true,
      topology.forwardPositionOnlyDepth !== false,
    );
    if (!preRes.ok) return preRes;
    const projRes = addForwardScreenShadowProjectionPass(
      builder,
      allocated.mainDepth,
      allocated.shadowDepth,
      allocated.forwardShadowMask,
      topology.forwardScreenShadow.neutral,
      topology.hasStencil === true,
    );
    if (!projRes.ok) return projRes;
    const opaqueRes = addForwardScreenShadowOpaquePass(
      builder,
      allocated.sceneColorTargets,
      allocated.mainDepth,
      allocated.shadowDepth,
      allocated.forwardShadowMask,
      topology.hasSkybox || topology.hasBackgroundTexture === true,
      topology.hasStencil === true,
      allocated.targets.extras['light-function-atlas'],
    );
    if (!opaqueRes.ok) return opaqueRes;

    // Forward HDRP SSAO runs at the opaque ambient stage (BEFORE transparents/water/fog/DoF!).
    if (
      topology.aoEnabled === true &&
      topology.directTargetOutput !== true &&
      deps?.hdrpAoShaders !== undefined
    ) {
      const fwdAoRes = addKernelForwardSsaoPasses(builder, {
        targets: allocated.targets,
        mainDepth: allocated.mainDepth,
        hdrFormat: topology.hdrFormat,
        isMsaaDepth: isMsaa,
        shaders: deps.hdrpAoShaders,
      });
      if (!fwdAoRes.ok) return fwdAoRes;
    }
  } else {
    const hasOcclusionRetest = !isMsaa && hasActiveStageFeature(features, ['after-opaque-visible']);
    const forwardTwoPhaseHzb =
      !hasOcclusionRetest &&
      topology.opaqueHzbTwoPhase === true &&
      !isMsaa &&
      topology.supportsScene4Bgl &&
      topology.directTargetOutput !== true &&
      topology.hasExternalDepthTarget !== true;
    const runForwardPositionOnlyPrepass =
      !forwardTwoPhaseHzb &&
      !hasOcclusionRetest &&
      topology.hasStencil !== true &&
      topology.forwardPositionOnlyDepth !== false &&
      topology.supportsScene4Bgl &&
      topology.directTargetOutput !== true &&
      topology.hasExternalDepthTarget !== true;
    if (runForwardPositionOnlyPrepass) {
      const preRes = addForwardDepthPrepass(builder, allocated.mainDepth, false, true);
      if (!preRes.ok) return preRes;
    }
    const opaque = addOpaqueScenePass(
      builder,
      allocated.sceneColorTargets,
      opaqueResolve,
      topology.hasWaterSlw === true || topology.hasTransparent,
      allocated.mainDepth,
      allocated.shadowDepth,
      topology.hasSkybox || topology.hasBackgroundTexture === true,
      topology.directTargetOutput === true && !allocated.directUsesTransientSceneColor,
      topology.hasExternalDepthTarget === true,
      isMsaa,
      topology.hasStencil === true,
      allocated.contactMask,
      allocated.targets.extras['light-function-atlas'],
      runForwardPositionOnlyPrepass,
      allocated.forwardHzb,
      allocated.ssrHistoryRead,
      allocated.forwardSsaoMask,
      forwardTwoPhaseHzb,
    );
    if (!opaque.ok) return opaque;

    const retest = addOptionalOcclusionRetest(builder, topology, features, allocated, isMsaa);
    if (!retest.ok) return retest;

    if (allocated.gbuffer !== undefined) {
      const gbufRes = addGBufferPass(builder, allocated.gbuffer, topology.compactGbuffer === true);
      if (!gbufRes.ok) return gbufRes;
    }

    // Forward HDRP SSAO runs at the opaque ambient stage (BEFORE transparents/water/fog/DoF!).
    if (
      topology.aoEnabled === true &&
      topology.directTargetOutput !== true &&
      deps?.hdrpAoShaders !== undefined
    ) {
      const fwdAoRes = addKernelForwardSsaoPasses(builder, {
        targets: allocated.targets,
        mainDepth: allocated.mainDepth,
        hdrFormat: topology.hdrFormat,
        isMsaaDepth: isMsaa,
        shaders: deps.hdrpAoShaders,
      });
      if (!fwdAoRes.ok) return fwdAoRes;
    }
  }

  // Unified graph-owned MSAA depth resolve: emit ONE single-sample depth texture when MSAA is
  // active and downstream 1x depth consumers (projected decals, points/lines, camera post effects,
  // or debug lines) are enabled.
  const needsResolvedDepth =
    isMsaa &&
    (topology.hasDebugLines ||
      features.some(
        (f) =>
          f.enabled !== false &&
          (f.name === 'kernel.projected-decals' ||
            f.name === 'kernel.points-lines' ||
            f.name === 'kernel.camera-post-effects'),
      ));
  if (needsResolvedDepth) {
    const sceneScale =
      topology.directTargetOutput !== true &&
      topology.renderScale !== undefined &&
      topology.renderScale < 0.999
        ? Math.max(0.5, Math.min(1, topology.renderScale))
        : undefined;
    const resolvedDepthRes = builder.createTexture('standard-resolved-depth', {
      format: 'depth32float',
      ...(sceneScale === undefined ? {} : { scale: sceneScale }),
    });
    if (!resolvedDepthRes.ok) return resolvedDepthRes;
    const resolvePassRes = addDepthResolvePass(
      builder,
      allocated.mainDepth,
      resolvedDepthRes.value,
      'standard-depth-resolve',
      true,
      sceneScale,
    );
    if (!resolvePassRes.ok) return resolvePassRes;
    allocated.targets.resolvedDepth = resolvedDepthRes.value;
    allocated.targets.setExtra('resolvedDepth', resolvedDepthRes.value);
  }
  if (allocated.contactDepth !== undefined) {
    allocated.targets.setExtra?.('prepass-depth', allocated.contactDepth);
  }

  const midFeatures = filterExcludedFeatures(features, [deferredDecalFeature]);

  // Preserve 1x after-opaque feature outputs (clouds, aerial perspective, decals, SSR, SSS, GI)
  // before 4x MSAA water/transparent passes render and resolve back into `hdrColor`.
  const syncMsaaColorIfNeeded = (): Result<void, KernelError> => {
    if (
      isMsaa &&
      allocated.msaaColor !== undefined &&
      allocated.targets.currentColor.id !== allocated.hdrColor.id &&
      (topology.hasWaterSlw === true ||
        topology.hasTransparent ||
        topology.hasSingleLayerMedium === true)
    ) {
      return addMsaaColorSyncPass(builder, allocated.targets.currentColor, allocated.msaaColor);
    }
    return ok(undefined);
  };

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
      topology.hasTransparent,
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
            topology.hasWaterSlw === true ? [2551, 5000] : undefined,
          );
    if (!transp.ok) return transp;
    if (isMsaa) {
      allocated.targets.setCurrentColor(allocated.hdrColor);
    }
    return ok(undefined);
  };

  if (topology.waterUnderwater === true) {
    // Underwater ordering (UE5 / historical standard-forward-lane): draw submerged transparents
    // BEFORE `before-medium` (Water SLW) and before opaque backdrop snapshots so submerged
    // transparents are visible through the refracted underside of the water surface.
    const preWater = runFeatureStages(builder, midFeatures, allocated.targets, [
      'after-depth',
      'after-opaque',
      'before-transparent',
    ]);
    if (!preWater.ok) return preWater;

    const preSyncRes = syncMsaaColorIfNeeded();
    if (!preSyncRes.ok) return preSyncRes;

    const transpRes = emitTransparentPhase(undefined);
    if (!transpRes.ok) return transpRes;

    const snapRes = addOptionalOpaqueSnapshots(builder, topology, allocated, isMsaa);
    if (!snapRes.ok) return snapRes;
    if (allocated.opaqueDepthSnapshot !== undefined) {
      allocated.targets.setExtra?.('opaque-depth', allocated.opaqueDepthSnapshot);
    }

    const waterStage = runFeatureStages(builder, midFeatures, allocated.targets, ['before-medium']);
    if (!waterStage.ok) return waterStage;

    const waterSyncRes = syncMsaaColorIfNeeded();
    if (!waterSyncRes.ok) return waterSyncRes;

    const waterSlwRes = emitWaterSlwPhase(snapRes.value);
    if (!waterSlwRes.ok) return waterSlwRes;
  } else {
    const mid = runFeatureStages(builder, midFeatures, allocated.targets, [
      'after-depth',
      'after-opaque',
      'before-medium',
      'before-transparent',
    ]);
    if (!mid.ok) return mid;

    const syncRes = syncMsaaColorIfNeeded();
    if (!syncRes.ok) return syncRes;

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
  if (!scaled) {
    return ok(allocated.targets.resolvedDepth ?? allocated.mainDepth);
  }
  const fullDepthRes = builder.createTexture('standard-debug-lines-depth', {
    format: 'depth32float',
  });
  if (!fullDepthRes.ok) return fullDepthRes;
  const res = addDepthResolvePass(
    builder,
    allocated.mainDepth,
    fullDepthRes.value,
    'standard-debug-lines-depth-resolve',
    isMsaa,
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

function addLinearDomainReadbackPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const snaps = addSnapshotCopyPasses(builder, topology, preTonemapHdr);
  if (!snaps.ok) return snaps;
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: preTonemapHdr,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;
  if (topology.hasLdrReadback === true) {
    const linearLdrRes = builder.createTexture('standard-linear-ldr', {
      format: topology.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_LDR,
    });
    if (!linearLdrRes.ok) return linearLdrRes;
    const linearPass = addTonemapLinearLdrPass(
      builder,
      preTonemapHdr,
      linearLdrRes.value,
      resolveTonemapAeBinding(allocated),
    );
    if (!linearPass.ok) return linearPass;
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: linearLdrRes.value,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  return ok(undefined);
}

function addLensEffectsOutputChain(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareTex: KernelGraphTextureHandle | undefined,
): Result<void, KernelError> {
  const snaps = addSnapshotCopyPasses(builder, topology, preTonemapHdr);
  if (!snaps.ok) return snaps;
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: preTonemapHdr,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;
  const linearLdrRes = builder.createTexture('standard-linear-ldr', {
    format: topology.hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!linearLdrRes.ok) return linearLdrRes;
  const ae = resolveTonemapAeBinding(allocated);
  if (glareTex !== undefined) {
    const consumer = resolveLensFlareConsumer(
      topology.lensFlareConsumerKind ?? 'grade',
      topology.lensFlarePortable === true,
    );
    const tm = addTonemapGlarePass(
      builder,
      consumer.passName,
      preTonemapHdr,
      glareTex,
      linearLdrRes.value,
      consumer.glareBinding,
      true,
      ae,
    );
    if (!tm.ok) return tm;
  } else {
    const tm = addTonemapLinearLdrPass(builder, preTonemapHdr, linearLdrRes.value, ae);
    if (!tm.ok) return tm;
  }
  let currentLdr = linearLdrRes.value;
  const linearLdrOutline = findActiveLinearLdrOutlineFeature(features);
  if (linearLdrOutline !== undefined) {
    allocated.targets.setCurrentColor(currentLdr);
    const outRes = builder.installFeatures(
      linearLdrOutline.stage,
      [linearLdrOutline],
      allocated.targets,
    );
    if (!outRes.ok) return outRes;
    currentLdr = allocated.targets.currentColor;
  }
  let debugLinesHandled = false;
  if (topology.hasDebugLines && topology.hasBarrelDistortion === true) {
    const debugDepthRes = resolveDebugOverlayDepth(builder, topology, allocated);
    if (!debugDepthRes.ok) return debugDepthRes;
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      currentLdr,
      debugDepthRes.value,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
    debugLinesHandled = true;
  }
  const smaaFeature = findActiveSmaaFeature(features);
  if (smaaFeature !== undefined) {
    allocated.targets.setCurrentColor(currentLdr);
    allocated.targets.setExtra('smaa-edge-source', preTonemapHdr);
    allocated.targets.setExtra('smaa-linear-ldr', currentLdr);
    const smaaRes = builder.installFeatures(smaaFeature.stage, [smaaFeature], allocated.targets);
    if (!smaaRes.ok) return smaaRes;
    currentLdr = allocated.targets.currentColor;
  }
  if (topology.hasBarrelDistortion === true) {
    const barrelRes = addBarrelDistortionPass(builder, currentLdr, topology.hdrFormat);
    if (!barrelRes.ok) return barrelRes;
    currentLdr = barrelRes.value;
  }
  if (
    topology.fxaaEnabled &&
    !(
      topology.hasLensEffectsOutput !== true &&
      (topology.hasBarrelDistortion === true || topology.hasLdrReadback === true)
    )
  ) {
    const fxaaRes = addLinearFxaaPass(builder, currentLdr, topology.hdrFormat);
    if (!fxaaRes.ok) return fxaaRes;
    currentLdr = fxaaRes.value;
  }
  if (topology.hasLensEffectsOutput === true) {
    const lensRes = addLensEffectsPass(builder, currentLdr, topology.hdrFormat);
    if (!lensRes.ok) return lensRes;
    currentLdr = lensRes.value;
  }
  if (topology.hasLdrReadback === true) {
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: currentLdr,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  const remainingPostFeatures = filterExcludedFeatures(features, [smaaFeature, linearLdrOutline]);
  const hasRemainingPost = hasActiveStageFeature(remainingPostFeatures, ['post', 'after-tonemap']);
  let encodedDest = allocated.outputTarget;
  if (hasRemainingPost) {
    const postEncRes = builder.createTexture('standard-post-encoded-ldr', {
      format: topology.outputFormat,
      colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    });
    if (!postEncRes.ok) return postEncRes;
    encodedDest = postEncRes.value;
  }
  if (
    topology.fxaaEnabled &&
    topology.hasLensEffectsOutput !== true &&
    (topology.hasBarrelDistortion === true || topology.hasLdrReadback === true)
  ) {
    const encTexRes = builder.createTexture('standard-encoded-ldr', {
      format: topology.outputFormat,
      colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    });
    if (!encTexRes.ok) return encTexRes;
    const enc = addOutputEncodingPass(builder, currentLdr, encTexRes.value);
    if (!enc.ok) return enc;
    const fxaa = addFxaaPass(builder, encTexRes.value, encodedDest, 'standard-final');
    if (!fxaa.ok) return fxaa;
  } else {
    const enc = addOutputEncodingPass(builder, currentLdr, encodedDest);
    if (!enc.ok) return enc;
  }
  allocated.targets.setCurrentColor(encodedDest);
  if (hasRemainingPost) {
    const covRes = ensurePostProcessCoveragePass(builder, remainingPostFeatures, allocated);
    if (!covRes.ok) return covRes;
    const postStages = runFeatureStages(builder, remainingPostFeatures, allocated.targets, [
      'post',
      'after-tonemap',
    ]);
    if (!postStages.ok) return postStages;
    if (allocated.targets.currentColor.id !== allocated.outputTarget.id) {
      const blit = addPresentBlitPass(
        builder,
        allocated.targets.currentColor,
        allocated.outputTarget,
      );
      if (!blit.ok) return blit;
      allocated.targets.setCurrentColor(allocated.outputTarget);
    }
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

function addGlareTonemapPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareTex: KernelGraphTextureHandle,
): Result<KernelGraphTextureHandle, KernelError> {
  const consumer = resolveLensFlareConsumer(
    topology.lensFlareConsumerKind ?? 'grade',
    topology.lensFlarePortable === true,
  );
  const hdrRb = builder.addReadbackPass('standard-hdr-readback', {
    source: preTonemapHdr,
    ticketId: (frame) => frame.hdrReadbackTicketId ?? 0,
    when: (frame) => frame.hdrReadbackTicketId !== undefined,
  });
  if (!hdrRb.ok) return hdrRb;
  const ae = resolveTonemapAeBinding(allocated);
  if (topology.hasLdrReadback === true) {
    const linearLdrRes = builder.createTexture('standard-linear-ldr', {
      format: topology.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_LDR,
    });
    if (!linearLdrRes.ok) return linearLdrRes;
    const linPass = addTonemapGlarePass(
      builder,
      'standard-tonemap-linear-ldr',
      preTonemapHdr,
      glareTex,
      linearLdrRes.value,
      consumer.glareBinding,
      true,
      ae,
    );
    if (!linPass.ok) return linPass;
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: linearLdrRes.value,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  const tonemapDest = allocated.ldrColor ?? allocated.outputTarget;
  const tm = addTonemapGlarePass(
    builder,
    consumer.passName,
    preTonemapHdr,
    glareTex,
    tonemapDest,
    consumer.glareBinding,
    false,
    ae,
  );
  if (!tm.ok) return tm;
  return ok(tonemapDest);
}

function buildStandardGlareInputs(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (topology.hasChromaticAberration === true) {
    const chrom = addChromaticAberrationPass(builder, allocated.targets, topology.hdrFormat);
    if (!chrom.ok) return chrom;
  }
  const surfW = Math.max(1, topology.surfaceWidth ?? 1);
  const surfH = Math.max(1, topology.surfaceHeight ?? 1);
  let halfScene: KernelGraphTextureHandle | undefined;
  if (topology.hasLensFlare === true) {
    const existingHalf = allocated.targets.extras['post-scene-color-half'];
    if (existingHalf !== undefined) {
      halfScene = existingHalf;
    } else {
      const halfRes = addHalfSceneDownsamplePass(
        builder,
        allocated.targets.currentColor,
        topology.hdrFormat,
        surfW,
        surfH,
      );
      if (!halfRes.ok) return halfRes;
      halfScene = halfRes.value;
    }
  }
  let bloomAccum: KernelGraphTextureHandle | undefined;
  if (topology.bloomEnabled) {
    const bloom = addBloomPasses(
      builder,
      allocated.targets,
      topology.hdrFormat,
      topology.bloomFormat ?? topology.hdrFormat,
      topology.bloomPrefilter === true,
      topology.hasLensFlare === true,
      surfW,
      surfH,
      topology.supportsScene4Bgl,
    );
    if (!bloom.ok) return bloom;
    bloomAccum = bloom.value;
  }
  if (topology.hasLensFlare !== true || halfScene === undefined) {
    return ok(undefined);
  }
  return addLensFlarePasses(builder, halfScene, topology.hdrFormat, bloomAccum, surfW, surfH);
}

function addStandardTonemapStage(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareTex: KernelGraphTextureHandle | undefined,
): Result<KernelGraphTextureHandle, KernelError> {
  if (glareTex !== undefined) {
    return addGlareTonemapPhase(builder, topology, allocated, preTonemapHdr, glareTex);
  }
  const linearReadbacks = addLinearDomainReadbackPasses(
    builder,
    topology,
    allocated,
    preTonemapHdr,
  );
  if (!linearReadbacks.ok) return linearReadbacks;
  const tonemapDest = allocated.ldrColor ?? allocated.outputTarget;
  const canLoadOutput =
    allocated.ldrColor === undefined &&
    (topology.hasExternalOutputTarget || (!topology.headless && !topology.hasReadback));
  const externalFmt = topology.hasExternalOutputTarget
    ? topology.outputColorFormats?.[0]
    : undefined;
  const useOutputShader =
    allocated.ldrColor !== undefined ||
    externalFmt === undefined ||
    externalFmt === topology.outputFormat;
  const tm = addTonemapPass(
    builder,
    allocated.targets.currentColor,
    tonemapDest,
    useOutputShader,
    canLoadOutput,
    resolveTonemapAeBinding(allocated),
  );
  if (!tm.ok) return tm;
  return ok(tonemapDest);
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
    if (allocated.targets.currentColor.id !== allocated.outputTarget.id) {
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
  const deferredGtaoFeature =
    topology.deferredGtao === true && allocated.deferredGbuffer?.screenAo !== undefined
      ? features.find((f) => f.enabled !== false && f.name === 'kernel.gtao')
      : undefined;
  const beforePostPool = filterExcludedFeatures(features, [deferredGtaoFeature]);
  if (topology.hasMotionBlur === true) {
    const isPreMotionBlur = (f: KernelRenderFeature<KernelStandardPipelineFrame>) =>
      f.stage === 'before-post' &&
      (f.name === 'kernel.gtao' || f.name === 'kernel.taa' || f.name === 'kernel.tsr');
    const preMbFeatures = beforePostPool.filter(isPreMotionBlur);
    const postMbFeatures = beforePostPool.filter(
      (f) => f.stage === 'before-post' && !isPreMotionBlur(f),
    );
    const preMbRes = runFeatureStages(builder, preMbFeatures, allocated.targets, ['before-post']);
    if (!preMbRes.ok) return preMbRes;
    const mbDepth =
      !topology.supportsScene4Bgl &&
      topology.sampleCount === 4 &&
      allocated.forwardPrepassDepth !== undefined
        ? allocated.forwardPrepassDepth
        : allocated.mainDepth;
    const mbUseMsaaDepth = mbDepth === allocated.mainDepth && topology.sampleCount === 4;
    const mbRes = addMotionBlurPass(
      builder,
      allocated.targets,
      mbDepth,
      topology.hdrFormat,
      mbUseMsaaDepth,
      topology.supportsScene4Bgl,
    );
    if (!mbRes.ok) return mbRes;
    const postMbRes = runFeatureStages(builder, postMbFeatures, allocated.targets, ['before-post']);
    if (!postMbRes.ok) return postMbRes;
  } else {
    const bpRes = runFeatureStages(builder, beforePostPool, allocated.targets, ['before-post']);
    if (!bpRes.ok) return bpRes;
  }
  const afterMbRes = runFeatureStages(builder, features, allocated.targets, ['after-motion-blur']);
  if (!afterMbRes.ok) return afterMbRes;
  const glareInputRes = buildStandardGlareInputs(builder, topology, allocated);
  if (!glareInputRes.ok) return glareInputRes;
  const glareTex = glareInputRes.value;

  const preTonemapHdr = allocated.targets.currentColor;
  allocated.targets.setExtra('smaa-edge-source', preTonemapHdr);
  const linearLdrOutline = findActiveLinearLdrOutlineFeature(features);
  if (
    topology.hasLensEffectsOutput === true ||
    topology.hasBarrelDistortion === true ||
    topology.hasLdrReadback === true ||
    linearLdrOutline !== undefined
  ) {
    return addLensEffectsOutputChain(
      builder,
      topology,
      features,
      allocated,
      preTonemapHdr,
      glareTex,
    );
  }

  const directSmaa = !topology.fxaaEnabled ? findActiveSmaaFeature(features) : undefined;
  if (directSmaa !== undefined) {
    const linRb = addLinearDomainReadbackPasses(builder, topology, allocated, preTonemapHdr);
    if (!linRb.ok) return linRb;
    const linearLdrRes = builder.createTexture('standard-linear-ldr', {
      format: topology.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_LDR,
    });
    if (!linearLdrRes.ok) return linearLdrRes;
    const ae = resolveTonemapAeBinding(allocated);
    if (glareTex !== undefined) {
      const consumer = resolveLensFlareConsumer(
        topology.lensFlareConsumerKind ?? 'grade',
        topology.lensFlarePortable === true,
      );
      const tm = addTonemapGlarePass(
        builder,
        consumer.passName,
        preTonemapHdr,
        glareTex,
        linearLdrRes.value,
        consumer.glareBinding,
        true,
        ae,
      );
      if (!tm.ok) return tm;
    } else {
      const tm = addTonemapLinearLdrPass(builder, preTonemapHdr, linearLdrRes.value, ae);
      if (!tm.ok) return tm;
    }
    const remainingPostFeatures = filterExcludedFeatures(features, [directSmaa]);
    const hasRemainingPost = hasActiveStageFeature(remainingPostFeatures, [
      'post',
      'after-tonemap',
    ]);
    let smaaDest = allocated.outputTarget;
    if (hasRemainingPost) {
      const smaaEncRes = builder.createTexture('standard-smaa-encoded', {
        format: topology.outputFormat,
        colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
      });
      if (!smaaEncRes.ok) return smaaEncRes;
      smaaDest = smaaEncRes.value;
    }
    allocated.targets.setCurrentColor(linearLdrRes.value);
    allocated.targets.setExtra('smaa-edge-source', preTonemapHdr);
    allocated.targets.setExtra('smaa-direct-output', smaaDest);
    const smaaRes = builder.installFeatures(directSmaa.stage, [directSmaa], allocated.targets);
    if (!smaaRes.ok) return smaaRes;
    if (hasRemainingPost) {
      const covRes = ensurePostProcessCoveragePass(builder, remainingPostFeatures, allocated);
      if (!covRes.ok) return covRes;
      const postStages = runFeatureStages(builder, remainingPostFeatures, allocated.targets, [
        'post',
        'after-tonemap',
      ]);
      if (!postStages.ok) return postStages;
      if (allocated.targets.currentColor.id !== allocated.outputTarget.id) {
        const blit = addPresentBlitPass(
          builder,
          allocated.targets.currentColor,
          allocated.outputTarget,
        );
        if (!blit.ok) return blit;
        allocated.targets.setCurrentColor(allocated.outputTarget);
      }
    }
    const afterPost = runFeatureStages(builder, features, allocated.targets, ['after-post']);
    if (!afterPost.ok) return afterPost;
    const extraRb = addExtraReadbackPasses(builder, topology);
    if (!extraRb.ok) return extraRb;
    return addStandardPresentFinalizePasses(builder, topology, features, allocated);
  }

  const tonemapRes = applyStandardTonemapOrSkip(
    builder,
    topology,
    features,
    allocated,
    preTonemapHdr,
    glareTex,
  );
  if (!tonemapRes.ok) return tonemapRes;

  const hasPostStageFeatures = hasActiveStageFeature(features, ['after-tonemap', 'post']);
  if (topology.fxaaEnabled) {
    let fxaaDst = allocated.outputTarget;
    if (hasPostStageFeatures) {
      const fxaaOutRes = builder.createTexture('standard-fxaa-out', {
        format: topology.outputFormat,
        colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
      });
      if (!fxaaOutRes.ok) return fxaaOutRes;
      fxaaDst = fxaaOutRes.value;
    }
    const fxaa = addFxaaPass(builder, allocated.targets.currentColor, fxaaDst);
    if (!fxaa.ok) return fxaa;
    allocated.targets.setCurrentColor(fxaaDst);
  }

  const covRes = ensurePostProcessCoveragePass(builder, features, allocated);
  if (!covRes.ok) return covRes;
  const postStages = runFeatureStages(builder, features, allocated.targets, [
    'post',
    'after-tonemap',
  ]);
  if (!postStages.ok) return postStages;

  if (allocated.targets.currentColor.id !== allocated.outputTarget.id) {
    const blit = addPresentBlitPass(
      builder,
      allocated.targets.currentColor,
      allocated.outputTarget,
      topology.hasUnderwaterPostProcess === true
        ? 'standard-current-output-present'
        : 'standard-present-copy',
    );
    if (!blit.ok) return blit;
    allocated.targets.setCurrentColor(allocated.outputTarget);
  }

  const afterPost = runFeatureStages(builder, features, allocated.targets, ['after-post']);
  if (!afterPost.ok) return afterPost;
  const extraRb = addExtraReadbackPasses(builder, topology);
  if (!extraRb.ok) return extraRb;
  return addStandardPresentFinalizePasses(builder, topology, features, allocated);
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
    build(builder, features) {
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

// Per-pipeline RenderPath RenderGraph target allocators (`Mobile1PassForward`, `DesktopForward`, `Deferred`).

import type {
  DeferredGBufferTargets,
  KernelAssetApi,
  KernelCustomDeferredGbufferQueue,
  KernelDeferredSsrShaders,
  KernelDepthPyramidShaders,
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
  KernelStandardPrepassMode,
  StandardForwardScreenRuntimeDeps,
  StandardGBufferTargets,
  StandardGraphTargets,
} from '@forgeax/engine-shader/kernel-frame';
import {
  FORWARD_DIRECTIONAL_SHADOW_PASS,
  PREPASS_CENTER_DEPTH_EXTRA_KEY,
  PREPASS_DISABLED_EXTRA_KEY,
  resolveRenderScaledExtent,
  resolveStandardPrepassPlan,
  SCENE_TEMPORAL_MSAA_EXTRA_KEY,
} from '@forgeax/engine-shader/kernel-frame';
import { COLOR_DOMAIN_DISPLAY_ENCODED, COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';
import { createPipelineTargets } from '../../graph/builder.js';
import type { RenderPluginSlotRegistry } from '../../graph/render-plugin-host.js';
import type { TemporalHistoryPool } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type { BufferId, ShaderProgramId, TextureOrTempId } from '../../handles.js';
import type { KernelScreenAoShaders } from '../../pipeline/features/gtao-feature.js';

export interface KernelWaterSlwShaders {
  readonly tileReset: ShaderProgramId;
  readonly tileClassifyCompact: ShaderProgramId;
  readonly tileClassifyFull: ShaderProgramId;
  readonly ssrTraceCompact: ShaderProgramId;
  readonly ssrTraceFull: ShaderProgramId;
  readonly reflectionCompositeCompact: ShaderProgramId;
  readonly reflectionCompositeFull: ShaderProgramId;
  readonly reflectionCompositeCompactVolFog?: ShaderProgramId | undefined;
  readonly reflectionCompositeFullVolFog?: ShaderProgramId | undefined;
  readonly hitColorDownsample: ShaderProgramId;
}

export interface KernelWaterSlwTileBuffers {
  readonly indirectArgsBuffer: BufferId;
  readonly tileListBuffer: BufferId;
  readonly maxTiles: number;
  ensureCapacity(width: number, height: number): Result<void, KernelError>;
  dispose(): void;
}

/**: TStaticBlendState<CW_RGB, BO_Add, BF_One, BF_SourceAlpha> */
export const WATER_SLW_COMPOSITE_BLEND_STATE: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

export function destroyKernelWaterSlwShaders(
  assets: Pick<KernelAssetApi, 'destroyShaderProgram'>,
  shaders: KernelWaterSlwShaders | undefined,
): void {
  if (shaders === undefined) return;
  for (const id of [
    shaders.tileReset,
    shaders.tileClassifyCompact,
    shaders.tileClassifyFull,
    shaders.ssrTraceCompact,
    shaders.ssrTraceFull,
    shaders.reflectionCompositeCompact,
    shaders.reflectionCompositeFull,
    shaders.reflectionCompositeCompactVolFog,
    shaders.reflectionCompositeFullVolFog,
    shaders.hitColorDownsample,
  ]) {
    if (id !== undefined && id !== 0) assets.destroyShaderProgram(id);
  }
}

export interface KernelWaterSlwWgsl {
  readonly tileClassify: string;
  readonly ssrTraceFull: string;
  readonly ssrTraceCompact: string;
  readonly reflectionComposite: string;
  readonly hitColorDownsample: string;
}

export function createKernelWaterSlwShaders(
  assets: Pick<KernelAssetApi, 'registerShaderProgram' | 'destroyShaderProgram'>,
  hdrFormat: GPUTextureFormat,
  wgsl: KernelWaterSlwWgsl,
): Result<KernelWaterSlwShaders, KernelError> {
  const tileCode = wgsl.tileClassify;
  const traceFullCode = wgsl.ssrTraceFull;
  const traceCompactCode = wgsl.ssrTraceCompact;
  const compositeCode = wgsl.reflectionComposite;
  if (
    !tileCode ||
    !traceFullCode ||
    !traceCompactCode ||
    !compositeCode ||
    !wgsl.hitColorDownsample
  ) {
    return kernelErr(
      'kernel-shader-compile-failed',
      'createKernelWaterSlwShaders',
      'waterSlwPlugin WGSL bundle',
      'missing Single-Layer Water WGSL exports from waterSlwPlugin',
    );
  }
  const created: ShaderProgramId[] = [];
  const rollback = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const reg = (desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) => {
    const r = assets.registerShaderProgram(desc);
    if (r.ok) created.push(r.value);
    else rollback();
    return r;
  };

  const tileReset = reg({
    code: tileCode,
    computeEntryPoint: 'water_tile_reset',
    layoutFamilyId: 0,
    label: 'water-slw.tile-reset',
  });
  if (!tileReset.ok) return tileReset;

  const tileClassifyCompact = reg({
    code: tileCode,
    computeEntryPoint: 'water_tile_classify_compact',
    layoutFamilyId: 0,
    label: 'water-slw.tile-classify-compact',
  });
  if (!tileClassifyCompact.ok) return tileClassifyCompact;

  const tileClassifyFull = reg({
    code: tileCode,
    computeEntryPoint: 'water_tile_classify_full',
    layoutFamilyId: 0,
    label: 'water-slw.tile-classify-full',
  });
  if (!tileClassifyFull.ok) return tileClassifyFull;

  const ssrTraceCompact = reg({
    code: traceCompactCode,
    computeEntryPoint: 'ssr_water_trace_gbuffer_compact_tiled_history',
    layoutFamilyId: 0,
    label: 'water-slw.ssr-trace-compact',
  });
  if (!ssrTraceCompact.ok) return ssrTraceCompact;

  const ssrTraceFull = reg({
    code: traceFullCode,
    computeEntryPoint: 'ssr_water_trace_gbuffer_full_tiled_history',
    layoutFamilyId: 0,
    label: 'water-slw.ssr-trace-full',
  });
  if (!ssrTraceFull.ok) return ssrTraceFull;

  const compositeColorTargets = [
    {
      format: hdrFormat,
      writeMask: 0x7,
      blendState: WATER_SLW_COMPOSITE_BLEND_STATE,
    },
  ] as const;

  const reflectionCompositeCompact = reg({
    code: compositeCode,
    vertexEntryPoint: 'vs_water_reflection_composite',
    fragmentEntryPoint: 'fs_water_reflection_composite_compact',
    layoutFamilyId: 0,
    colorTargets: compositeColorTargets,
    label: 'water-slw.reflection-composite-compact',
  });
  if (!reflectionCompositeCompact.ok) return reflectionCompositeCompact;

  const reflectionCompositeFull = reg({
    code: compositeCode,
    vertexEntryPoint: 'vs_water_reflection_composite',
    fragmentEntryPoint: 'fs_water_reflection_composite_full',
    layoutFamilyId: 0,
    colorTargets: compositeColorTargets,
    label: 'water-slw.reflection-composite-full',
  });
  if (!reflectionCompositeFull.ok) return reflectionCompositeFull;

  const hasVolFogEntries = compositeCode.includes('fs_water_reflection_composite_full_volfog');
  const reflectionCompositeCompactVolFog = hasVolFogEntries
    ? reg({
        code: compositeCode,
        vertexEntryPoint: 'vs_water_reflection_composite',
        fragmentEntryPoint: 'fs_water_reflection_composite_compact_volfog',
        layoutFamilyId: 0,
        colorTargets: compositeColorTargets,
        label: 'water-slw.reflection-composite-compact-volfog',
      })
    : undefined;
  if (reflectionCompositeCompactVolFog !== undefined && !reflectionCompositeCompactVolFog.ok) {
    return reflectionCompositeCompactVolFog;
  }

  const reflectionCompositeFullVolFog = hasVolFogEntries
    ? reg({
        code: compositeCode,
        vertexEntryPoint: 'vs_water_reflection_composite',
        fragmentEntryPoint: 'fs_water_reflection_composite_full_volfog',
        layoutFamilyId: 0,
        colorTargets: compositeColorTargets,
        label: 'water-slw.reflection-composite-full-volfog',
      })
    : undefined;
  if (reflectionCompositeFullVolFog !== undefined && !reflectionCompositeFullVolFog.ok) {
    return reflectionCompositeFullVolFog;
  }

  const hitColorDownsample = reg({
    code: wgsl.hitColorDownsample,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'water-slw.ssr-history-downsample',
  });
  if (!hitColorDownsample.ok) return hitColorDownsample;

  return ok({
    tileReset: tileReset.value,
    tileClassifyCompact: tileClassifyCompact.value,
    tileClassifyFull: tileClassifyFull.value,
    ssrTraceCompact: ssrTraceCompact.value,
    ssrTraceFull: ssrTraceFull.value,
    reflectionCompositeCompact: reflectionCompositeCompact.value,
    reflectionCompositeFull: reflectionCompositeFull.value,
    reflectionCompositeCompactVolFog: reflectionCompositeCompactVolFog?.value,
    reflectionCompositeFullVolFog: reflectionCompositeFullVolFog?.value,
    hitColorDownsample: hitColorDownsample.value,
  });
}

export function createKernelWaterSlwTileBuffers(
  assets: Pick<KernelAssetApi, 'createBuffer' | 'destroyBuffer'>,
  initialMaxTiles = 4096,
): Result<KernelWaterSlwTileBuffers, KernelError> {
  // GPUBufferUsage: COPY_SRC(0x04) | COPY_DST(0x08) | STORAGE(0x80) | INDIRECT(0x100)
  const indRes = assets.createBuffer(
    { size: 16, usage: 0x018c, label: 'water-slw.tile-indirect-args' },
    new Uint8Array(new Uint32Array([0, 1, 1, 0]).buffer),
  );
  if (!indRes.ok) return indRes;
  let maxTiles = Math.max(256, initialMaxTiles);
  const listRes = assets.createBuffer({
    size: maxTiles * 4,
    usage: 0x008c,
    label: 'water-slw.tile-list',
  });
  if (!listRes.ok) {
    assets.destroyBuffer(indRes.value);
    return listRes;
  }
  let indirectBuf: BufferId = indRes.value;
  let tileListBuf: BufferId = listRes.value;
  let disposed = false;

  return ok({
    get indirectArgsBuffer() {
      return indirectBuf;
    },
    get tileListBuffer() {
      return tileListBuf;
    },
    get maxTiles() {
      return maxTiles;
    },
    ensureCapacity(width: number, height: number): Result<void, KernelError> {
      if (disposed) return ok(undefined);
      const needed = Math.max(1, Math.ceil(width / 8) * Math.ceil(height / 8));
      if (needed <= maxTiles) return ok(undefined);
      const nextMax = Math.max(needed, maxTiles * 2);
      const nextRes = assets.createBuffer({
        size: nextMax * 4,
        usage: 0x008c,
        label: 'water-slw.tile-list',
      });
      if (!nextRes.ok) return nextRes;
      if (tileListBuf !== 0) assets.destroyBuffer(tileListBuf);
      tileListBuf = nextRes.value;
      maxTiles = nextMax;
      return ok(undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (indirectBuf !== 0) assets.destroyBuffer(indirectBuf);
      if (tileListBuf !== 0) assets.destroyBuffer(tileListBuf);
      indirectBuf = 0 as BufferId;
      tileListBuf = 0 as BufferId;
    },
  });
}

export interface KernelStandardPipelineRuntimeDeps extends StandardForwardScreenRuntimeDeps {
  readonly slots?: RenderPluginSlotRegistry | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly depthPyramidShaders?: KernelDepthPyramidShaders | undefined;
  readonly deferredSsrShaders?: KernelDeferredSsrShaders | undefined;
  readonly screenAoShaders?: KernelScreenAoShaders | undefined;
  readonly waterSlwShaders?: KernelWaterSlwShaders | undefined;
  readonly waterSlwBuffers?: KernelWaterSlwTileBuffers | undefined;
  readonly slwDeferredQueues?: readonly KernelCustomDeferredGbufferQueue[] | undefined;
  readonly onGtaoHistoryAdvance?: ((frames: number) => void) | undefined;
}

export function findActiveTemporalUpscalerOpaqueMeasureFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): KernelRenderFeature<KernelStandardPipelineFrame> | undefined {
  for (const f of features) {
    if (
      f.enabled !== false &&
      f.stage === 'after-opaque' &&
      (f.name === 'kernel.temporalUpscaler.opaque' || f.name.endsWith('.opaque'))
    ) {
      return f;
    }
  }
  return undefined;
}

export function filterExcludedFeatures(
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

export function hasActiveStageFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  stages: readonly string[],
): boolean {
  for (const f of features) {
    if (f.enabled !== false && stages.includes(f.stage)) return true;
  }
  return false;
}

export function hasTonemapReplacingPostFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  topology: KernelStandardGraphTopology,
): boolean {
  if (
    topology.fxaaEnabled ||
    topology.hasUnderwaterPostProcess === true ||
    topology.hasBarrelDistortion === true ||
    topology.hasLdrReadback === true
  ) {
    return false;
  }
  for (const f of features) {
    if (f.enabled !== false && f.stage === 'post' && f.replacesTonemap === true) return true;
  }
  return false;
}

export function runFeatureStages(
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

function isScaledDirectSceneOutput(topology: KernelStandardGraphTopology): boolean {
  return (
    topology.directTargetOutput === true &&
    !topology.hasExternalOutputTarget &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999
  );
}

function resolveInternalSceneExtent(
  topology: KernelStandardGraphTopology,
): { readonly width: number; readonly height: number } | undefined {
  if (
    (topology.directTargetOutput === true && !isScaledDirectSceneOutput(topology)) ||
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
    topology.fixedSceneScale,
  );
}

export function resolveInternalSceneSizeDesc(topology: KernelStandardGraphTopology): {
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
} {
  const extent = resolveInternalSceneExtent(topology);
  if (extent !== undefined) return { width: extent.width, height: extent.height };
  if (
    (topology.directTargetOutput !== true || isScaledDirectSceneOutput(topology)) &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999
  ) {
    return {
      scale: topology.fixedSceneScale
        ? topology.renderScale
        : Math.max(0.5, Math.min(1, topology.renderScale)),
    };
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
  scaleDesc?: ReturnType<typeof resolveInternalSceneSizeDesc>,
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
      ...(scaleDesc ?? {}),
    });
    if (!msaaRes.ok) return msaaRes;
    handles.push(msaaRes.value);
  }
  return ok(handles);
}

export function resolveStandardDepthFormat(
  topology: KernelStandardGraphTopology,
): GPUTextureFormat {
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
        ? builder.importTexture('deferred-depth', { format: depthFmt, ...scaleDesc }, () => {
            const slot = deferredHistoryPool.acquire('deferred.depth', {
              width: deferredDepthW,
              height: deferredDepthH,
              format: depthFmt,
              usage: 0x01 | 0x04 | 0x10,
              exactLabel: 'deferred-depth',
            });
            return slot.ok ? slot.value.write : (0 as TextureOrTempId);
          })
        : builder.createTexture(
            topology.deferredPath === true ? 'deferred-depth' : 'standard-scene-depth',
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
  slots?: RenderPluginSlotRegistry,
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
  const csmSlot = slots?.get('csm-shadow');
  const typedShadows =
    csmSlot === undefined
      ? ok({
          csmShadowDepth: undefined,
          staticCsmShadowDepth: undefined,
          spotShadowDepth: undefined,
          pointShadowDepth: undefined,
        })
      : csmSlot.importTypedShadowTargets(builder, topology);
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

function allocateForwardPrepassAndSsrAuxTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  prepassMode: KernelStandardPrepassMode,
  needsMsaaDepthResolve: boolean,
  scaleDesc: ReturnType<typeof resolveInternalSceneSizeDesc>,
): Result<
  {
    readonly prepassCenterDepth: KernelGraphTextureHandle | undefined;
    readonly msaaTemporal: KernelGraphTextureHandle | undefined;
    readonly resolvedScreenDepth: KernelGraphTextureHandle | undefined;
    readonly resolvedScreenTemporal: KernelGraphTextureHandle | undefined;
    readonly forwardSsaoMask: KernelGraphTextureHandle | undefined;
    readonly ssrHistoryRead: KernelGraphTextureHandle | undefined;
    readonly ssrHistoryWrite: KernelGraphTextureHandle | undefined;
  },
  KernelError
> {
  let prepassCenterDepth: KernelGraphTextureHandle | undefined;
  let msaaTemporal: KernelGraphTextureHandle | undefined;
  let resolvedScreenDepth: KernelGraphTextureHandle | undefined;
  let resolvedScreenTemporal: KernelGraphTextureHandle | undefined;
  let forwardSsaoMask: KernelGraphTextureHandle | undefined;
  let ssrHistoryRead: KernelGraphTextureHandle | undefined;
  let ssrHistoryWrite: KernelGraphTextureHandle | undefined;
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
  return ok({
    prepassCenterDepth,
    msaaTemporal,
    resolvedScreenDepth,
    resolvedScreenTemporal,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
  });
}

function allocateOptionalStandardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  directOutput: boolean,
  mainDepth: KernelGraphTextureHandle,
  slots?: RenderPluginSlotRegistry,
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
  const depthRes = importShadowAndDepthTargets(builder, topology, slots);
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

  const scaleDesc = resolveInternalSceneSizeDesc(topology);
  const { prepassMode, needsMsaaDepthResolve } = resolveGraphPrepassPlan(topology, features);
  const fwdAuxRes =
    !directOutput && topology.deferredPath !== true
      ? allocateForwardPrepassAndSsrAuxTargets(
          builder,
          topology,
          prepassMode,
          needsMsaaDepthResolve,
          scaleDesc,
        )
      : ok({
          prepassCenterDepth: undefined,
          msaaTemporal: undefined,
          resolvedScreenDepth: undefined,
          resolvedScreenTemporal: undefined,
          forwardSsaoMask: undefined,
          ssrHistoryRead: undefined,
          ssrHistoryWrite: undefined,
        });
  if (!fwdAuxRes.ok) return fwdAuxRes;
  const {
    prepassCenterDepth,
    msaaTemporal,
    resolvedScreenDepth,
    resolvedScreenTemporal,
    forwardSsaoMask,
    ssrHistoryRead,
    ssrHistoryWrite,
  } = fwdAuxRes.value;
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

export function resolveGraphPrepassPlan(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): { readonly prepassMode: KernelStandardPrepassMode; readonly needsMsaaDepthResolve: boolean } {
  if (topology.prepassMode !== undefined) {
    return {
      prepassMode: topology.prepassMode,
      needsMsaaDepthResolve: topology.needsMsaaDepthResolve === true,
    };
  }
  return resolveStandardPrepassPlan(topology, features);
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
  const scaledDirect = isScaledDirectSceneOutput(topology);
  const scaleDesc = scaledDirect ? resolveInternalSceneSizeDesc(topology) : undefined;
  if (
    directRes.value.length === 1 &&
    (hasSceneStageFeatures ||
      topology.directNeedsPresentBlit === true ||
      topology.planarDepthPrefilter === true ||
      topology.hasTransmission === true ||
      scaledDirect)
  ) {
    const transientFmt = topology.outputColorFormats?.[0] ?? topology.hdrFormat;
    const transientRes = builder.createTexture('standard-direct-scene-color', {
      format: transientFmt,
      ...(scaleDesc ?? {}),
    });
    if (!transientRes.ok) return transientRes;
    const hdrColor = transientRes.value;
    if (sampleCount === 4) {
      const msaaRes = allocateDirectMsaaTargets(builder, topology, 1, scaleDesc);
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
function buildOptionalStandardTargetDimensions(
  topology: KernelStandardGraphTopology,
  directOutput: boolean,
  sceneExtent: { readonly width: number; readonly height: number } | undefined,
) {
  const hasScaledScene =
    (!directOutput || isScaledDirectSceneOutput(topology)) &&
    topology.renderScale !== undefined &&
    topology.renderScale < 0.999;
  const scale = topology.renderScale ?? 1;
  const hasSurfaceExtent =
    topology.surfaceWidth !== undefined &&
    topology.surfaceHeight !== undefined &&
    topology.surfaceWidth > 0 &&
    topology.surfaceHeight > 0;
  return {
    ...(hasScaledScene
      ? { sceneScale: topology.fixedSceneScale ? scale : Math.max(0.5, Math.min(1, scale)) }
      : {}),
    ...(sceneExtent === undefined ? {} : { sceneExtent }),
    ...(hasSurfaceExtent
      ? {
          surfaceExtent: {
            width: Math.max(1, (topology.surfaceWidth ?? 1) | 0),
            height: Math.max(1, (topology.surfaceHeight ?? 1) | 0),
          },
        }
      : {}),
    ...(topology.hasTransparent ? { hasTransparent: true as const } : {}),
  };
}

export function allocateStandardTargets(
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
      'select Forward for MSAA or single-sample antialiasing (FXAA, SMAA, TAA, TemporalUpscaler) for Deferred',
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
    deps?.slots,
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
    ...(msaaColor === undefined ? {} : { msaaColor }),
    sceneDepth: mainDepth,
    hdrFormat: topology.hdrFormat,
    ...(shadowDepth === undefined
      ? {}
      : {
          shadowMap: shadowDepth,
          shadowMapArrayLayers: Math.max(1, topology.csmArrayLayers ?? 1),
        }),
    ...(ldrColor === undefined ? {} : { ldrColor }),
    ...buildOptionalStandardTargetDimensions(topology, directOutput, sceneExtent),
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

export function allocateMobile1PassForwardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<StandardGraphTargets, KernelError> {
  return allocateStandardTargets(
    builder,
    { ...topology, directTargetOutput: true, deferredPath: false },
    features,
    deps,
  );
}

export function allocateDesktopForwardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<StandardGraphTargets, KernelError> {
  return allocateStandardTargets(
    builder,
    { ...topology, directTargetOutput: false, deferredPath: false },
    features,
    deps,
  );
}

export function allocateDeferredPipelineTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  deps?: KernelStandardPipelineRuntimeDeps,
): Result<StandardGraphTargets, KernelError> {
  return allocateStandardTargets(
    builder,
    { ...topology, directTargetOutput: false, deferredPath: true },
    features,
    deps,
  );
}

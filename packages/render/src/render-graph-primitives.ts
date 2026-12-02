// @forgeax/engine-render - low-level record/encode graph primitives.
//
// Standard owns pass topology through typed-render-graph-primitives. This module
// retains the RHI-facing record helpers used by that typed graph: SSAO record
// closures, fullscreen dispatch, depth resolution, and encoding.
//
// Public graph assembly does not depend on legacy add* wrappers.
import type {
  GraphResourceResolver,
  GraphTextureView,
  ResolveContext,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  RhiComputePassEncoder,
  RhiRenderPassEncoder,
  Sampler,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { bgBuf, bgSamp, bgView } from './assembly/bgl-helpers';
import {
  buildFullscreenPostProcessPass,
  createFullscreenBindGroup,
} from './fullscreen-post-process-pass';
import { samplerDescriptor, textureView2dDescriptor } from './gpu-resource';
import { buildBeginRenderPassDescriptor } from './pipeline-spec';
import { PostProcessError } from './post-process-errors';
import { getOrCreateFromChain } from './record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from './record/render-context';
import { recordFxaaPass } from './record/skybox-post-pass';
import type { RenderPipelineContext } from './render-contract';
import {
  getOrCreateSsaoBuffers,
  getOrCreateSsaoFallbackTexture,
  type SsaoBuffers,
} from './ssao-buffers';
import type { DeferredAoNormalLayout } from './ssao-config';
import { SSR_SCENE_COLOR_HISTORY_PROGRAM } from './ssr/scene-color-input';
import { getTemporalGpuState, stageTemporalGpuWrite } from './temporal/gpu';
import { recordContext } from './world/view-record-context';

type DepthResolutionContext = Pick<_InternalRenderPipelineContext, 'runtime'> & {
  readonly frameState: {
    readonly compiledFrameGraph?: {
      readonly targets: {
        readonly getColorTargetTexture: (key: string) => Texture | undefined;
      };
    } | null;
  };
};

type RenderGraphRecordContext = _InternalRenderPipelineContext & {
  readonly frameState: _InternalRenderPipelineContext['frameState'] & {
    readonly compiledFrameGraph: {
      readonly targets: {
        readonly getColorTargetDescriptor: (
          key: string,
        ) => { readonly format: TextureFormat } | undefined;
        readonly getColorTargetView: (key: string) => TextureView | undefined;
        readonly getColorTargetTexture: (key: string) => Texture | undefined;
      };
    } | null;
  };
};

function requireRenderGraphRecordContext(ctx: RenderPipelineContext): RenderGraphRecordContext {
  if (!('frameState' in ctx) || !('bindGroupCounts' in ctx) || !('geometryDepthKey' in ctx)) {
    throw new Error('typed render graph frame lacks the built-in record context');
  }
  return ctx as RenderGraphRecordContext;
}

/**
 * Resolve a depth-only view of a graph color target by key.
 *
 * On dawn the BindGroup validation rejects a default-view (aspect=all on a
 * depth+stencil texture) with "Multiple aspects (Depth|Stencil) selected".
 * A separate createTextureView({aspect:'depth-only'}) is required.
 *
 * @param internals - internal render pipeline context
 * @param key - graph color-target key to resolve depth from
 * @param label - debug label for the depth-only TextureView
 * @returns a depth-only TextureView, or null if the graph / texture is absent
 *   or creation fires a structured error
 */
export function resolveDepthOnlyView(
  internals: DepthResolutionContext,
  key: string,
  label: string,
  preferredKey?: string | null,
): TextureView | null {
  const graph = internals.frameState.compiledFrameGraph?.targets;
  if (graph === undefined) return null;
  const preferredTexture =
    preferredKey === null || preferredKey === undefined
      ? undefined
      : graph.getColorTargetTexture(preferredKey);
  const tex = preferredTexture ?? graph.getColorTargetTexture(key);
  if (tex === undefined) return null;
  const res = internals.runtime.device.createTextureView(
    tex as never,
    textureView2dDescriptor(label, undefined, 'depth-only'),
  );
  if (!res.ok) {
    internals.runtime.errorRegistry.fire(res.error);
    return null;
  }
  return res.value;
}

interface SsaoCompanions {
  ssaoFilteringSampler: Sampler;
  ssaoDepthSampler: Sampler;
  ssaoFallbackRawView: TextureView;
}

function ensureSsaoRecordCompanions(
  internals: _InternalRenderPipelineContext,
): SsaoCompanions | null {
  const pp = internals.pipelineState.perPassResources;
  const device = internals.runtime.device;
  const ensureSampler = (
    current: Sampler | null,
    label: string,
    address: 'repeat' | 'clamp-to-edge',
  ): Sampler | null => {
    if (current !== null) return current;
    const res = device.createSampler(samplerDescriptor(label, 'nearest', address));
    if (!res.ok) {
      internals.runtime.errorRegistry.fire(res.error);
      return null;
    }
    return res.value;
  };
  // Despite the field name, ssaoFilteringSampler is non-filtering (NEAREST) for unfilterable float textures.
  pp.ssaoFilteringSampler = ensureSampler(pp.ssaoFilteringSampler, 'ssao-noise-sampler', 'repeat');
  if (pp.ssaoFilteringSampler === null) return null;
  pp.ssaoDepthSampler = ensureSampler(pp.ssaoDepthSampler, 'ssao-depth-sampler', 'clamp-to-edge');
  if (pp.ssaoDepthSampler === null) return null;
  if (pp.ssaoFallbackRawView === null) {
    const fb = getOrCreateSsaoFallbackTexture(internals.runtime);
    if (fb === null) return null;
    pp.ssaoFallbackRawView = fb.view;
  }
  return pp as SsaoCompanions;
}

function ssaoBindGroupEntries(
  buffers: SsaoBuffers,
  companions: SsaoCompanions,
  normal: TextureView | null,
  depth: TextureView,
  raw: TextureView,
): readonly BindGroupEntry[] {
  return [
    bgBuf(0, buffers.uniformBuffer),
    bgBuf(1, buffers.kernelBuffer),
    bgView(2, buffers.noiseView),
    bgSamp(3, companions.ssaoFilteringSampler),
    // The depth-only layout has no normal slot.
    ...(normal === null ? [] : [bgView(4, normal)]),
    bgView(5, depth),
    bgSamp(6, companions.ssaoDepthSampler),
    bgView(7, raw),
    bgSamp(8, companions.ssaoFilteringSampler),
  ];
}

export interface GtaoComputePassViews {
  readonly gbufferV2?: boolean;
  readonly output: TextureView;
  readonly normal: TextureView;
  readonly depth: TextureView;
  readonly width: number;
  readonly height: number;
}

/** Encode the production raw GTAO entry into the graph-owned storage target. */
export function recordGtaoComputePass(
  context: _InternalRenderPipelineContext,
  pass: RhiComputePassEncoder,
  views: GtaoComputePassViews,
): void {
  const requireGtao = (ok: boolean, expected: string, hint: string) => {
    if (!ok) throw RhiError.featureNotEnabled(expected, hint);
  };
  const { runtime, pipelineState } = context;
  const pp = pipelineState.perPassResources.getLegacyGtaoResources?.();
  const pipeline = views.gbufferV2 === true ? pp?.gbuffer?.() : pp?.pipeline;
  const layout = pp?.layout;
  requireGtao(
    pipeline != null && layout != null,
    'the selected GTAO compute entry and bind-group layout are available',
    'prepare a compute-capable shader generation or select the admitted GTAO fragment entry',
  );
  const config = context.frameState.installedPipelineConfig?.ambientOcclusion;
  requireGtao(
    config?.enabled === true && config.method === 'gtao',
    'the GTAO compute entry is selected only for the GTAO algorithm',
    'retain the SSAO fragment path when algorithm is hemisphere SSAO',
  );
  const buffers = getOrCreateSsaoBuffers(runtime);
  requireGtao(
    buffers !== null,
    'GTAO uniform resources are allocated for the current device generation',
    'repair the SSAO resource preparation failure before recording GTAO',
  );
  const written = (buffers as SsaoBuffers).uniformPage.upload(
    runtime.device.queue,
    (buffers as SsaoBuffers).uniformBuffer,
    context.camera,
    config,
  );
  if (!written.ok) throw written.error;
  const group = getOrCreateFromChain(
    context.frameState.postProcessBgCache,
    [
      layout as BindGroupLayout,
      (buffers as SsaoBuffers).uniformBuffer,
      views.normal,
      views.depth,
      views.output,
    ],
    'gtao-compute-bind-group',
    () =>
      runtime.device
        .createBindGroup({
          label: 'gtao-compute-bind-group',
          layout: layout as BindGroupLayout,
          entries: [
            bgBuf(0, (buffers as SsaoBuffers).uniformBuffer),
            bgView(4, views.normal),
            bgView(5, views.depth),
            bgView(9, views.output),
          ],
        })
        .unwrap(),
    context.bindGroupCounts,
  );
  pass.setPipeline(pipeline as NonNullable<typeof pipeline>);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(views.width / 8), Math.ceil(views.height / 8), 1);
}

type SsaoStage = 'calc' | 'blur';

interface SsaoRasterViews {
  readonly output: TextureView;
  readonly normal?: TextureView | undefined;
  readonly depth: TextureView;
  readonly depthCacheKey?: TextureView | undefined;
  readonly raw?: TextureView | undefined;
  readonly gbufferLayout?: DeferredAoNormalLayout | undefined;
}

/** Named-target graphs supply a pooled depth key and a separate depth-only sampled view. */
interface NamedSsaoTargets {
  readonly resolve: ResolveContext | undefined;
  readonly output: string | undefined;
  readonly normal: string | undefined;
  readonly depth: string | undefined;
  readonly raw: string | undefined;
}

function namedSsaoViews(
  context: _InternalRenderPipelineContext,
  targets: NamedSsaoTargets,
  stage: SsaoStage,
): SsaoRasterViews | undefined {
  const { resolve, depth, output, normal, raw } = targets;
  if (resolve === undefined || output === undefined || normal === undefined || depth === undefined)
    return undefined;
  const destination = resolve.resolve(output) as TextureView | undefined;
  const normalView = resolve.resolve(normal) as TextureView | undefined;
  const rawView = raw === undefined ? undefined : (resolve.resolve(raw) as TextureView | undefined);
  if (destination == null || normalView == null || (stage === 'blur' && rawView == null))
    return undefined;
  const sampled = resolveDepthOnlyView(context, depth, 'ssao-hdr-depth-only-view');
  const pooled = resolve.resolve(depth) as TextureView | undefined;
  if (sampled === null || pooled == null) return undefined;
  return {
    output: destination,
    normal: normalView,
    depth: sampled,
    depthCacheKey: pooled,
    raw: rawView,
  };
}

function ssaoRasterGroup(
  context: _InternalRenderPipelineContext,
  layout: BindGroupLayout,
  label: string,
  views: SsaoRasterViews,
  buffers: SsaoBuffers,
  companions: SsaoCompanions,
) {
  const depthKey = views.depthCacheKey ?? views.depth;
  const raw = views.raw ?? companions.ssaoFallbackRawView;
  const keys =
    views.normal === undefined
      ? [raw, depthKey]
      : views.raw === undefined
        ? [views.normal, depthKey]
        : [views.raw, views.normal, depthKey];
  return getOrCreateFromChain(
    context.frameState.postProcessBgCache,
    keys,
    label,
    () => {
      const created = context.runtime.device.createBindGroup({
        label: `${label}-bg`,
        layout,
        entries: ssaoBindGroupEntries(buffers, companions, views.normal ?? null, views.depth, raw),
      });
      if (!created.ok) throw created.error;
      return created.value;
    },
    context.bindGroupCounts,
  );
}

const SSAO_LABELS = {
  calc: { normal: 'ssao-calc', depth: 'ssao-calc-depth' },
  blur: { normal: 'ssao-blur', depth: 'ssao-blur-depth' },
} as const;

/** Normal and depth-reconstructed AO use the same uniform page, filtering resources and draw. */
export function recordSsaoRaster(
  context: _InternalRenderPipelineContext,
  stage: SsaoStage,
  targets: SsaoRasterViews | NamedSsaoTargets,
  graphPass?: RhiRenderPassEncoder,
): void {
  const perPass = context.pipelineState.perPassResources;
  const pp = perPass.getLegacySsaoResources?.();
  const named = 'resolve' in targets;
  const depthOnly = !named && targets.normal === undefined;
  const programs = depthOnly
    ? pp?.depth
    : !named && targets.gbufferLayout !== undefined
      ? pp?.gbuffer(targets.gbufferLayout)
      : pp?.normal;
  const pipeline = programs?.[stage];
  const layout = programs?.layout;
  const label = SSAO_LABELS[stage][depthOnly ? 'depth' : 'normal'];
  if (pipeline == null || layout == null)
    throw new PostProcessError({
      code: 'post-process-not-found',
      detail: { id: `forgeax::post::${label}` },
    });
  const views = named ? namedSsaoViews(context, targets, stage) : targets;
  if (views === undefined) return;
  const buffers = getOrCreateSsaoBuffers(context.runtime);
  if (buffers === null) return;
  const companions = ensureSsaoRecordCompanions(context);
  if (companions === null) return;
  if (stage === 'calc') {
    const write = buffers.uniformPage.upload(
      context.runtime.device.queue,
      buffers.uniformBuffer,
      context.camera,
      context.frameState.installedPipelineConfig?.ambientOcclusion,
    );
    if (!write.ok) {
      context.runtime.errorRegistry.fire(write.error);
      return;
    }
  }
  const group = ssaoRasterGroup(context, layout, label, views, buffers, companions);
  const pass =
    graphPass ??
    context.encoder.beginRenderPass(
      buildBeginRenderPassDescriptor(
        {
          colorFormats: [stage === 'calc' ? 'rgba8unorm' : 'r8unorm'],
          depthFormat: undefined,
          sampleCount: 1,
        },
        { colorViews: [views.output] },
        'post-process',
      ) as never,
    );
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.draw(3, 1, 0, 0);
  if (graphPass === undefined) pass.end();
}

export function recordSsaoCalcPass(
  context: _InternalRenderPipelineContext,
  resolve?: ResolveContext,
  output?: string,
  normal?: string,
  depth?: string,
): void {
  recordSsaoRaster(context, 'calc', { resolve, output, normal, depth, raw: undefined });
}

export function recordSsaoBlurPass(
  context: _InternalRenderPipelineContext,
  resolve?: ResolveContext,
  output?: string,
  raw?: string,
  normal?: string,
  depth?: string,
): void {
  recordSsaoRaster(context, 'blur', { resolve, output, normal, depth, raw });
}

export interface FullscreenPassInputs {
  readonly name: string;
  readonly shader: string;
  readonly input: GraphTextureView;
  readonly depth: GraphTextureView | undefined;
  readonly named: ReadonlyMap<string, GraphTextureView>;
  readonly outputFormats: readonly GPUTextureFormat[];
  readonly fragmentEntryPoint: string | undefined;
  readonly msaaDepth: boolean | undefined;
}

export function encodeFullscreenPass(
  ctx: RenderPipelineContext,
  pass: RhiRenderPassEncoder,
  inputs: FullscreenPassInputs,
  resources: GraphResourceResolver,
  paramsOverride?: Uint8Array,
): void {
  const { shader, name } = inputs;
  const inputView = resources.textureView(inputs.input).unwrap();
  const declaredDepth =
    inputs.depth === undefined ? null : resources.textureView(inputs.depth).unwrap();
  if (shader === 'fxaa') {
    recordFxaaPass(
      requireRenderGraphRecordContext(ctx),
      inputView,
      pass,
      paramsOverride,
      inputs.outputFormats[0],
    );
    return;
  }
  const runtime = ctx.runtime;
  const entry = runtime.lookupPostProcess?.(shader);
  if (entry === undefined)
    throw new PostProcessError({ code: 'post-process-not-found', detail: { id: shader } });
  const built = buildFullscreenPostProcessPass(runtime, entry, inputs.msaaDepth ?? ctx.msaaActive);
  if (built === null) return;
  let depthView = declaredDepth;
  if (depthView === null && built.depthKey !== undefined) {
    const frame = requireRenderGraphRecordContext(ctx);
    depthView = resolveDepthOnlyView(
      frame,
      built.depthKey,
      'post-process-scene-depth-only-view',
      frame.geometryDepthKey,
    );
    if (depthView === null)
      throw new PostProcessError({
        code: 'fullscreen-input-not-found',
        detail: { readsKey: built.depthKey, passName: name },
      });
  }

  let paramsBuffer: Buffer | null = null;
  if (entry.params !== undefined) {
    paramsBuffer = runtime.getPostProcessParamsBuffer?.(shader, 'write') ?? null;
    if (paramsBuffer !== null) {
      const data = paramsOverride ?? ctx.postProcessParams.get(shader);
      if (data !== undefined && data.byteLength !== entry.params.byteSize)
        throw new PostProcessError({
          code: 'params-update-size-mismatch',
          detail: { byteSize: entry.params.byteSize, actualLength: data.byteLength },
        });
      const written = runtime.device.queue.writeBuffer(
        paramsBuffer,
        0,
        data ?? entry.params.defaultValue,
      );
      if (!written.ok) return;
    }
  } else if (built.depthKey !== undefined) {
    paramsBuffer = runtime.getPostProcessParamsBuffer?.(shader) ?? null;
  }
  let additional: { binding: number; view: TextureView }[] | undefined;
  for (const { binding, key } of built.extraColorBindings) {
    const target = inputs.named.get(key);
    if (target === undefined)
      throw new PostProcessError({
        code: 'fullscreen-input-not-found',
        detail: { readsKey: key, passName: name },
      });
    additional ??= [];
    additional.push({ binding, view: resources.textureView(target).unwrap() });
  }
  const group = createFullscreenBindGroup(
    runtime.device,
    built.bindGroupLayout,
    built.primaryDepth ? (depthView ?? inputView) : inputView,
    built.sampler,
    paramsBuffer,
    built.primaryDepth ? null : depthView,
    built.depthKey === undefined ? null : built.depthSampler,
    additional,
  );
  if (group === null) return;
  const pipeline = runtime.getPostProcessPipeline?.(
    shader,
    built.bindGroupLayout,
    inputs.outputFormats,
    entry,
    inputs.fragmentEntryPoint,
  );
  if (pipeline == null) return;
  pass.setBindGroup(1, group);
  built.draw(pass, pipeline);
  if (shader === SSR_SCENE_COLOR_HISTORY_PROGRAM.name) {
    const internal = requireRenderGraphRecordContext(ctx);
    const state = getTemporalGpuState(
      internal.frameState,
      runtime.device,
      recordContext(internal.runtime).deviceScope,
      ctx.targetW,
      ctx.targetH,
      false,
      internal.camera,
      'scene-color',
    );
    stageTemporalGpuWrite(internal.frameState, state);
  }
}

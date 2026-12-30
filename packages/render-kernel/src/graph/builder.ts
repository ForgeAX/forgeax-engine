// Low-frequency device-agnostic RenderGraph compiler targeting RenderKernel.
// Validates RAW/WAR/WAW access ordering, same-pass read+write hazards, uninitialized transient
// reads, derives GPU texture usages, optimizes MSAA `storeOp: 'auto'`, and groups compatible
// adjacent raster passes into an immutable CompiledKernelGraph.

import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import { textureFormatBytesPerPixel } from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import type { BufferId, TextureOrTempId } from '../handles.js';

let kernelRenderGraphCompileCounter = 0;

/** Total number of `KernelRenderGraphBuilder.compile()` invocations in this process. */
export function getKernelRenderGraphCompileCount(): number {
  return kernelRenderGraphCompileCounter;
}

import {
  buildCompiledTextureSlot,
  type CompiledBufferSlot,
  type CompiledGraphPassEntry,
  CompiledKernelGraph,
} from './compiled.js';
import {
  type CompiledRasterBatch,
  hasStencilAspect,
  type PlacedColorAttachment,
  planRasterBatches,
  RasterBatchCandidates,
  staticColorSubresourceKey,
  unwrapTextureHandle,
} from './raster-batching.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphBufferHandle,
  KernelGraphColorAttachmentInfo,
  KernelGraphComputePassDesc,
  KernelGraphCopyBufferPassDesc,
  KernelGraphCopyTexturePassDesc,
  KernelGraphCopyTextureToBufferPassDesc,
  KernelGraphDependencyInfo,
  KernelGraphDepthAttachment,
  KernelGraphDepthAttachmentInfo,
  KernelGraphImportedTextureDesc,
  KernelGraphLoadOp,
  KernelGraphMipGenFilter,
  KernelGraphNativeUiPassDesc,
  KernelGraphPassInfo,
  KernelGraphPassKind,
  KernelGraphRasterBatchInfo,
  KernelGraphRasterPassDesc,
  KernelGraphReadbackPassDesc,
  KernelGraphResourceInfo,
  KernelGraphResourceOrigin,
  KernelGraphSurfaceCachePreparePassDesc,
  KernelGraphTextureDesc,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelGraphTextureViewDesc,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
  MutableKernelPipelineTargets,
} from './types.js';

/** Creates a mutable target carrier supporting ping-pong `currentColor` handoff across features. */
export function createPipelineTargets(init: {
  readonly sceneColor: KernelGraphTextureHandle;
  readonly msaaColor?: KernelGraphTextureHandle;
  readonly outputTarget: KernelGraphTextureHandle;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly sceneDepth?: KernelGraphTextureHandle;
  readonly resolvedDepth?: KernelGraphTextureHandle;
  readonly shadowMap?: KernelGraphTextureHandle;
  readonly shadowMapArrayLayers?: number | undefined;
  readonly ldrColor?: KernelGraphTextureHandle;
  readonly sceneScale?: number;
  readonly sceneExtent?: { readonly width: number; readonly height: number };
  readonly surfaceExtent?: { readonly width: number; readonly height: number } | undefined;
  readonly hasTransparent?: boolean | undefined;
  readonly extras?: Readonly<Record<string, KernelGraphTextureHandle>>;
}): MutableKernelPipelineTargets {
  const extras: Record<string, KernelGraphTextureHandle> = { ...(init.extras ?? {}) };
  const extraBuffers: Record<string, KernelGraphBufferHandle> = {};
  const extraBufferResolvers: Record<string, () => BufferId> = {};
  const extraMeta: Record<string, unknown> = {};
  const targets: MutableKernelPipelineTargets = {
    sceneColor: init.sceneColor,
    ...(init.msaaColor === undefined ? {} : { msaaColor: init.msaaColor }),
    ...(init.hdrFormat === undefined ? {} : { hdrFormat: init.hdrFormat }),
    ...(init.sceneDepth === undefined ? {} : { sceneDepth: init.sceneDepth }),
    ...(init.resolvedDepth === undefined ? {} : { resolvedDepth: init.resolvedDepth }),
    ...(init.shadowMap === undefined ? {} : { shadowMap: init.shadowMap }),
    ...(init.shadowMapArrayLayers === undefined
      ? {}
      : { shadowMapArrayLayers: init.shadowMapArrayLayers }),
    ...(init.ldrColor === undefined ? {} : { ldrColor: init.ldrColor }),
    ...(init.sceneScale === undefined ? {} : { sceneScale: init.sceneScale }),
    ...(init.sceneExtent === undefined ? {} : { sceneExtent: init.sceneExtent }),
    ...(init.surfaceExtent === undefined ? {} : { surfaceExtent: init.surfaceExtent }),
    ...(init.hasTransparent === true ? { hasTransparent: true } : {}),
    currentColor: init.sceneColor,
    outputTarget: init.outputTarget,
    extras,
    extraBuffers,
    extraBufferResolvers,
    extraMeta,
    setCurrentColor(next: KernelGraphTextureHandle) {
      targets.currentColor = next;
    },
    setExtra(name: string, handle: KernelGraphTextureHandle) {
      extras[name] = handle;
    },
    setExtraBuffer(name: string, handle: KernelGraphBufferHandle, resolveId?: () => BufferId) {
      extraBuffers[name] = handle;
      if (resolveId !== undefined) extraBufferResolvers[name] = resolveId;
    },
    setExtraMeta(name: string, value: unknown) {
      extraMeta[name] = value;
    },
  };
  return targets;
}

function orderStageFeatures<Frame>(
  stage: KernelRenderFeatureStage,
  stageFeatures: readonly KernelRenderFeature<Frame>[],
  alreadyInstalled: ReadonlySet<string>,
): Result<readonly KernelRenderFeature<Frame>[], KernelError> {
  const byName = new Map<string, KernelRenderFeature<Frame>>();
  const prereqs = new Map<string, Set<string>>();
  for (const f of stageFeatures) {
    if (byName.has(f.name) || alreadyInstalled.has(f.name)) {
      return kernelErr(
        'kernel-handle-invalid',
        `KernelRenderGraphBuilder.installFeatures(${stage})`,
        'unique feature name',
        `duplicate feature '${f.name}'`,
      );
    }
    byName.set(f.name, f);
    prereqs.set(f.name, new Set());
  }
  for (const f of stageFeatures) {
    const fPrereqs = prereqs.get(f.name) as Set<string>;
    for (const depName of f.dependencies ?? []) {
      if (byName.has(depName)) {
        fPrereqs.add(depName);
      } else if (!alreadyInstalled.has(depName)) {
        return kernelErr(
          'kernel-handle-invalid',
          `KernelRenderGraphBuilder.installFeatures(${stage})`,
          `installed dependency '${depName}'`,
          `feature '${f.name}' depends on '${depName}' which is not installed in stage '${stage}' or an earlier stage`,
        );
      }
    }
    for (const afterName of f.after ?? []) {
      if (afterName !== f.name && byName.has(afterName)) {
        fPrereqs.add(afterName);
      }
    }
    for (const beforeName of f.before ?? []) {
      if (beforeName !== f.name && byName.has(beforeName)) {
        (prereqs.get(beforeName) as Set<string>).add(f.name);
      }
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: KernelRenderFeature<Frame>[] = [];

  const visit = (feature: KernelRenderFeature<Frame>): Result<void, KernelError> => {
    if (visited.has(feature.name)) return ok(undefined);
    if (visiting.has(feature.name)) {
      return kernelErr(
        'kernel-pass-resource-conflict',
        `KernelRenderGraphBuilder.installFeatures(${stage})`,
        'acyclic feature dependencies',
        `dependency cycle detected involving feature '${feature.name}'`,
      );
    }
    visiting.add(feature.name);
    for (const depName of prereqs.get(feature.name) ?? []) {
      const sameStageDep = byName.get(depName);
      if (sameStageDep !== undefined) {
        const depRes = visit(sameStageDep);
        if (!depRes.ok) return depRes;
      }
    }
    visiting.delete(feature.name);
    visited.add(feature.name);
    ordered.push(feature);
    return ok(undefined);
  };

  for (const f of stageFeatures) {
    const res = visit(f);
    if (!res.ok) return res;
  }
  return ok(ordered);
}

const USAGE_COPY_SRC = 0x01;
const USAGE_COPY_DST = 0x02;
const USAGE_TEXTURE_BINDING = 0x04;
const USAGE_STORAGE_BINDING = 0x08;
const USAGE_RENDER_ATTACHMENT = 0x10;

interface DeclaredTexture<Frame> {
  readonly id: number;
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
  readonly width?: number;
  readonly height?: number;
  readonly scale: number;
  readonly sampleCount: 1 | 4;
  readonly mipLevelCount: number;
  readonly fullMipChain?: boolean;
  readonly arrayLayerCount: number;
  readonly dimension: '2d' | '3d';
  readonly colorDomain: number;
  readonly usage: number;
  readonly resolve?: (frame: Frame) => TextureOrTempId;
}

type DeclaredPass<Frame> =
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly desc: KernelGraphRasterPassDesc<Frame>;
    }
  | {
      readonly kind: 'compute';
      readonly name: string;
      readonly desc: KernelGraphComputePassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-texture';
      readonly name: string;
      readonly desc: KernelGraphCopyTexturePassDesc<Frame>;
    }
  | {
      readonly kind: 'native-ui';
      readonly name: string;
      readonly desc: KernelGraphNativeUiPassDesc;
    }
  | {
      readonly kind: 'surface-cache-prepare';
      readonly name: string;
      readonly desc: KernelGraphSurfaceCachePreparePassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-buffer';
      readonly name: string;
      readonly desc: KernelGraphCopyBufferPassDesc<Frame>;
    }
  | {
      readonly kind: 'copy-texture-to-buffer';
      readonly name: string;
      readonly desc: KernelGraphCopyTextureToBufferPassDesc<Frame>;
    }
  | {
      readonly kind: 'mipgen';
      readonly name: string;
      readonly target: KernelGraphTextureHandle;
      readonly when?: (frame: Frame) => boolean;
      readonly filter?: (
        frame: Frame,
        format: GPUTextureFormat,
      ) => KernelGraphMipGenFilter | undefined;
    }
  | {
      readonly kind: 'readback';
      readonly name: string;
      readonly desc: KernelGraphReadbackPassDesc<Frame>;
    };

interface TextureTracking {
  derivedUsage: number;
  initialized: boolean;
  firstPass: number;
  lastPass: number;
  lastWriter: number;
  lastReaders: number[];
  /** Pass index of the most recent unconditional sole color-resolve to this transient texture, if unobserved since. */
  resolvedPass: number;
  /** Static subresource key of that unobserved resolve. */
  resolvedView: string | undefined;
  /** Static subresource key cleared on `firstPass` (unconditional, sole access, `loadOp === 'clear'`). */
  firstClear: string | undefined;
  /** Number of times this texture was touched in `lastPass` (detects repeated/multi-role access within one pass). */
  lastPassTouchCount: number;
}

interface ResolveCandidate {
  readonly textureId: number;
  readonly prevPass: number;
  readonly prevView: string | undefined;
  readonly key: string | undefined;
}

function touchTex(track: TextureTracking, passIndex: number, usageBit: number): void {
  track.derivedUsage |= usageBit;
  if (track.firstPass === -1) track.firstPass = passIndex;
  if (track.lastPass === passIndex) {
    track.lastPassTouchCount += 1;
  } else {
    track.lastPass = passIndex;
    track.lastPassTouchCount = 1;
  }
  track.resolvedPass = -1;
  track.resolvedView = undefined;
}

/**
 * True when a multisampled texture is strictly transient and private to render-attachment
 * passes (never persistent/imported/surface, and never used for sampling, storage, or copies).
 */
function privateSamples<Frame>(
  decl: DeclaredTexture<Frame> | undefined,
  track: TextureTracking | undefined,
): boolean {
  if (decl === undefined || track === undefined) return false;
  if (decl.origin !== 'transient') return false;
  if (decl.sampleCount <= 1) return false;
  return ((decl.usage | track.derivedUsage) & ~USAGE_RENDER_ATTACHMENT) === 0;
}

function addOmittedResolve(
  omittedResolves: Map<number, Set<number>>,
  passIndex: number,
  resolveTextureId: number,
): void {
  let set = omittedResolves.get(passIndex);
  if (set === undefined) {
    set = new Set<number>();
    omittedResolves.set(passIndex, set);
  }
  set.add(resolveTextureId);
}

function formatLoadOp<Frame>(
  op: KernelGraphLoadOp<Frame> | undefined,
  defaultOp: 'clear' | 'load',
): 'clear' | 'load' | 'dynamic' {
  if (op === undefined) return defaultOp;
  return typeof op === 'function' ? 'dynamic' : op;
}

function toColorAttachmentInfo<Frame>(
  a: PlacedColorAttachment<Frame>,
): KernelGraphColorAttachmentInfo {
  const target = unwrapTextureHandle(a.target).name;
  const resolveTarget =
    a.resolveTarget === undefined ? undefined : unwrapTextureHandle(a.resolveTarget).name;
  return Object.freeze({
    target,
    ...(resolveTarget === undefined ? {} : { resolveTarget }),
    resolveOmitted: a.resolveOmitted,
    loadOp: typeof a.loadOp === 'function' ? 'dynamic' : a.loadOp,
    storeOp: a.storeOp,
    requestedStoreOp: a.requestedStoreOp,
  });
}

function toDepthAttachmentInfo<Frame>(
  d: KernelGraphDepthAttachment<Frame> | undefined,
): KernelGraphDepthAttachmentInfo | undefined {
  if (d === undefined) return undefined;
  const target = unwrapTextureHandle(d.target).name;
  return Object.freeze({
    target,
    loadOp: formatLoadOp(d.loadOp, 'clear'),
    storeOp: d.storeOp ?? 'store',
    readOnly: d.readOnly === true,
    ...(d.stencilLoadOp === undefined
      ? {}
      : { stencilLoadOp: typeof d.stencilLoadOp === 'function' ? 'dynamic' : d.stencilLoadOp }),
    ...(d.stencilStoreOp === undefined ? {} : { stencilStoreOp: d.stencilStoreOp }),
    stencilReadOnly: d.stencilReadOnly === true,
  });
}

function recordRead(
  track: TextureTracking,
  texName: string,
  passIndex: number,
  passName: string,
  passNames: readonly string[],
  deps: KernelGraphDependencyInfo[],
): Result<void, KernelError> {
  if (!track.initialized) {
    return kernelErr(
      'kernel-pass-resource-conflict',
      `KernelRenderGraph(${passName})`,
      `initialized texture '${texName}'`,
      `graph-created texture '${texName}' is read before any pass writes to it`,
    );
  }
  if (track.lastWriter >= 0 && track.lastWriter !== passIndex) {
    deps.push({
      kind: 'RAW',
      resource: texName,
      fromPass: passNames[track.lastWriter] ?? '',
      toPass: passName,
    });
  }
  track.lastReaders.push(passIndex);
  return ok(undefined);
}

function recordWrite(
  track: TextureTracking,
  texName: string,
  passIndex: number,
  passName: string,
  passNames: readonly string[],
  deps: KernelGraphDependencyInfo[],
): void {
  if (track.lastWriter >= 0 && track.lastWriter !== passIndex) {
    deps.push({
      kind: 'WAW',
      resource: texName,
      fromPass: passNames[track.lastWriter] ?? '',
      toPass: passName,
    });
  }
  for (const r of track.lastReaders) {
    if (r !== passIndex) {
      deps.push({ kind: 'WAR', resource: texName, fromPass: passNames[r] ?? '', toPass: passName });
    }
  }
  track.initialized = true;
  track.lastWriter = passIndex;
  track.lastReaders.length = 0;
}

function textureRefsOverlap(a: KernelGraphTextureRef, b: KernelGraphTextureRef): boolean {
  if (unwrapTextureHandle(a).id !== unwrapTextureHandle(b).id) return false;
  const aMipStart = a.kind === 'graph-texture-view' ? a.baseMipLevel : 0;
  const aMipEnd =
    a.kind === 'graph-texture-view' && a.mipLevelCount !== undefined
      ? a.baseMipLevel + Math.max(1, a.mipLevelCount)
      : Number.POSITIVE_INFINITY;
  const bMipStart = b.kind === 'graph-texture-view' ? b.baseMipLevel : 0;
  const bMipEnd =
    b.kind === 'graph-texture-view' && b.mipLevelCount !== undefined
      ? b.baseMipLevel + Math.max(1, b.mipLevelCount)
      : Number.POSITIVE_INFINITY;
  if (aMipStart >= bMipEnd || bMipStart >= aMipEnd) return false;
  if (a.kind === 'graph-texture-view' && b.kind === 'graph-texture-view') {
    if (a.baseArrayLayer !== b.baseArrayLayer) return false;
  }
  return true;
}

/**
 * True when a read names one mip of a texture and every attachment of the pass on that texture
 * writes another, fixed mip: the reduction step of a mip chain. Disjoint subresources of one
 * texture may be sampled and written in the same pass.
 */
function readsOtherMipThanWritten<Frame>(
  ref: KernelGraphTextureRef,
  desc: KernelGraphRasterPassDesc<Frame>,
): boolean {
  if (ref.kind !== 'graph-texture-view' || ref.mipLevelCount !== 1) return false;
  const id = ref.texture.id;
  if (
    desc.depthAttachment !== undefined &&
    unwrapTextureHandle(desc.depthAttachment.target).id === id
  )
    return false;
  for (const a of desc.colorAttachments) {
    if (a.resolveTarget !== undefined && unwrapTextureHandle(a.resolveTarget).id === id)
      return false;
    if (unwrapTextureHandle(a.target).id !== id) continue;
    if (typeof a.mipLevel !== 'number' || a.mipLevel === ref.baseMipLevel) return false;
  }
  return true;
}

function collectRasterWrittenRefs<Frame>(
  desc: KernelGraphRasterPassDesc<Frame>,
): readonly KernelGraphTextureRef[] {
  const written: KernelGraphTextureRef[] = [];
  for (const a of desc.colorAttachments) {
    written.push(a.target);
    if (a.resolveTarget !== undefined) written.push(a.resolveTarget);
  }
  if (desc.depthAttachment !== undefined && !desc.depthAttachment.readOnly) {
    written.push(desc.depthAttachment.target);
  }
  return written;
}

export interface KernelRenderGraphCompileOptions {
  readonly surfaceSize: { readonly width: number; readonly height: number };
}

export class KernelRenderGraphBuilder<Frame> implements KernelRenderGraphBuilderLike<Frame> {
  private readonly textures: DeclaredTexture<Frame>[] = [];
  private readonly textureNames = new Set<string>();
  private readonly buffers: CompiledBufferSlot<Frame>[] = [];
  private readonly bufferNames = new Set<string>();
  private readonly passes: DeclaredPass<Frame>[] = [];
  private readonly passNames = new Set<string>();
  private readonly installedFeatures: {
    readonly name: string;
    readonly stage: KernelRenderFeatureStage;
  }[] = [];

  createTexture(
    name: string,
    desc: KernelGraphTextureDesc,
  ): Result<KernelGraphTextureHandle, KernelError> {
    if (this.textureNames.has(name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderGraphBuilder.createTexture',
        'unique texture name',
        `duplicate texture '${name}'`,
      );
    }
    const id = this.textures.length;
    this.textureNames.add(name);
    this.textures.push({
      id,
      name,
      origin: 'transient',
      format: desc.format,
      ...(desc.width === undefined ? {} : { width: desc.width }),
      ...(desc.height === undefined ? {} : { height: desc.height }),
      scale: desc.scale ?? 1,
      sampleCount: desc.dimension === '3d' ? 1 : (desc.sampleCount ?? 1),
      mipLevelCount: desc.mipLevelCount === 0 ? 0 : Math.max(1, desc.mipLevelCount ?? 1),
      ...(desc.fullMipChain === true ? { fullMipChain: true } : {}),
      arrayLayerCount: Math.max(1, desc.depth ?? desc.arrayLayerCount ?? 1),
      dimension: desc.dimension ?? '2d',
      colorDomain: desc.colorDomain ?? COLOR_DOMAIN_LINEAR_HDR,
      usage: desc.usage ?? 0,
    });
    return ok({ kind: 'graph-texture', id, name, origin: 'transient', format: desc.format });
  }

  importTexture(
    name: string,
    desc: KernelGraphImportedTextureDesc,
    resolve: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError> {
    if (this.textureNames.has(name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderGraphBuilder.importTexture',
        'unique texture name',
        `duplicate texture '${name}'`,
      );
    }
    const id = this.textures.length;
    this.textureNames.add(name);
    this.textures.push({
      id,
      name,
      origin: 'imported',
      format: desc.format,
      ...(desc.width === undefined ? {} : { width: desc.width }),
      ...(desc.height === undefined ? {} : { height: desc.height }),
      scale: 1,
      sampleCount: desc.dimension === '3d' ? 1 : (desc.sampleCount ?? 1),
      mipLevelCount: desc.mipLevelCount === 0 ? 0 : Math.max(1, desc.mipLevelCount ?? 1),
      arrayLayerCount: Math.max(1, desc.depth ?? desc.arrayLayerCount ?? 1),
      dimension: desc.dimension ?? '2d',
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      usage: 0,
      resolve,
    });
    return ok({ kind: 'graph-texture', id, name, origin: 'imported', format: desc.format });
  }

  importSurface(
    name: string,
    desc: { readonly format: GPUTextureFormat },
    resolve?: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError> {
    if (this.textureNames.has(name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderGraphBuilder.importSurface',
        'unique surface name',
        `duplicate texture '${name}'`,
      );
    }
    const id = this.textures.length;
    this.textureNames.add(name);
    this.textures.push({
      id,
      name,
      origin: 'surface',
      format: desc.format,
      scale: 1,
      sampleCount: 1,
      mipLevelCount: 1,
      arrayLayerCount: 1,
      dimension: '2d',
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      usage: 0,
      ...(resolve === undefined ? {} : { resolve }),
    });
    return ok({ kind: 'graph-texture', id, name, origin: 'surface', format: desc.format });
  }

  importBuffer(
    name: string,
    resolve: (frame: Frame) => BufferId,
  ): Result<KernelGraphBufferHandle, KernelError> {
    if (this.bufferNames.has(name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderGraphBuilder.importBuffer',
        'unique buffer name',
        `duplicate buffer '${name}'`,
      );
    }
    const id = this.buffers.length;
    this.bufferNames.add(name);
    this.buffers.push({ id, name, resolve });
    return ok({ kind: 'graph-buffer', id, name });
  }

  view(
    texture: KernelGraphTextureHandle,
    desc: KernelGraphTextureViewDesc,
  ): KernelGraphTextureViewHandle {
    return {
      kind: 'graph-texture-view',
      texture,
      baseMipLevel: desc.baseMipLevel ?? 0,
      ...(desc.mipLevelCount === undefined ? {} : { mipLevelCount: desc.mipLevelCount }),
      baseArrayLayer: desc.baseArrayLayer ?? 0,
      aspect: desc.aspect ?? 'all',
    };
  }

  private registerPassName(name: string): Result<void, KernelError> {
    if (this.passNames.has(name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderGraphBuilder',
        'unique pass name',
        `duplicate pass '${name}'`,
      );
    }
    this.passNames.add(name);
    return ok(undefined);
  }

  addRasterPass(name: string, desc: KernelGraphRasterPassDesc<Frame>): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'raster', name, desc });
    return ok(undefined);
  }

  addComputePass(name: string, desc: KernelGraphComputePassDesc<Frame>): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'compute', name, desc });
    return ok(undefined);
  }

  addCopyTexturePass(
    name: string,
    desc: KernelGraphCopyTexturePassDesc<Frame>,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'copy-texture', name, desc });
    return ok(undefined);
  }

  addNativeUiPass(name: string, desc: KernelGraphNativeUiPassDesc): Result<void, KernelError> {
    const backdrop = this.textures[desc.backdrop.id];
    const output = this.textures[desc.output.id];
    if (
      backdrop === undefined ||
      backdrop.name !== desc.backdrop.name ||
      output?.origin !== 'imported' ||
      output.name !== desc.output.name
    ) {
      return kernelErr(
        'kernel-handle-invalid',
        `KernelRenderGraph(${name})`,
        'a graph backdrop and an imported native UI output',
        `backdrop '${desc.backdrop.name}' or imported output '${desc.output.name}' is invalid for this graph`,
      );
    }
    if (backdrop.id === output.id) {
      return kernelErr(
        'kernel-pass-resource-conflict',
        `KernelRenderGraph(${name})`,
        'distinct backdrop and UI output textures',
        `backdrop and output both reference texture '${output.name}'`,
      );
    }
    if (desc.background !== undefined) {
      const bg = this.textures[desc.background.id];
      if (bg === undefined || bg.name !== desc.background.name) {
        return kernelErr(
          'kernel-handle-invalid',
          `KernelRenderGraph(${name})`,
          'a valid graph background texture for fused native UI pass',
          `background '${desc.background.name}' is invalid for this graph`,
        );
      }
      if (bg.id === backdrop.id || bg.id === output.id) {
        return kernelErr(
          'kernel-pass-resource-conflict',
          `KernelRenderGraph(${name})`,
          'distinct background, backdrop, and UI output textures',
          `background '${bg.name}' aliases backdrop or output`,
        );
      }
    }
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'native-ui', name, desc });
    return ok(undefined);
  }

  addSurfaceCachePreparePass(
    name: string,
    desc: KernelGraphSurfaceCachePreparePassDesc<Frame>,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'surface-cache-prepare', name, desc });
    return ok(undefined);
  }

  addCopyBufferPass(
    name: string,
    desc: KernelGraphCopyBufferPassDesc<Frame>,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'copy-buffer', name, desc });
    return ok(undefined);
  }

  addCopyTextureToBufferPass(
    name: string,
    desc: KernelGraphCopyTextureToBufferPassDesc<Frame>,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'copy-texture-to-buffer', name, desc });
    return ok(undefined);
  }

  addMipGenPass(
    name: string,
    target: KernelGraphTextureHandle,
    when?: (frame: Frame) => boolean,
    filter?: (frame: Frame, format: GPUTextureFormat) => KernelGraphMipGenFilter | undefined,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({
      kind: 'mipgen',
      name,
      target,
      ...(when === undefined ? {} : { when }),
      ...(filter === undefined ? {} : { filter }),
    });
    return ok(undefined);
  }

  addReadbackPass(
    name: string,
    desc: KernelGraphReadbackPassDesc<Frame>,
  ): Result<void, KernelError> {
    const check = this.registerPassName(name);
    if (!check.ok) return check;
    this.passes.push({ kind: 'readback', name, desc });
    return ok(undefined);
  }

  textureWriteRevision(texture: KernelGraphTextureHandle): number {
    let writes = 0;
    for (const pass of this.passes) {
      if (pass.kind === 'raster') {
        for (const att of pass.desc.colorAttachments ?? []) {
          if (unwrapTextureHandle(att.target).id === texture.id) writes++;
        }
      } else if (pass.kind === 'compute') {
        for (const w of pass.desc.textureWrites ?? []) {
          if (unwrapTextureHandle(w).id === texture.id) writes++;
        }
      } else if (pass.kind === 'copy-texture') {
        if (unwrapTextureHandle(pass.desc.destination).id === texture.id) writes++;
      }
    }
    return writes;
  }

  private readonly installedFeatureNames = new Set<string>();

  installFeatures(
    stage: KernelRenderFeatureStage,
    features: readonly KernelRenderFeature<Frame>[],
    targets: KernelPipelineTargets,
  ): Result<void, KernelError> {
    const active = features.filter((f) => f.stage === stage && f.enabled !== false);
    if (active.length === 0) return ok(undefined);
    const orderedRes = orderStageFeatures(stage, active, this.installedFeatureNames);
    if (!orderedRes.ok) return orderedRes;
    for (const feature of orderedRes.value) {
      const res = feature.install(this, targets);
      if (!res.ok) return res;
      this.installedFeatureNames.add(feature.name);
      this.installedFeatures.push({ name: feature.name, stage });
    }
    return ok(undefined);
  }

  compile(
    options: KernelRenderGraphCompileOptions,
  ): Result<CompiledKernelGraph<Frame>, KernelError> {
    const surfaceW = Math.max(1, Math.floor(options.surfaceSize.width));
    const surfaceH = Math.max(1, Math.floor(options.surfaceSize.height));
    const tracking: TextureTracking[] = this.textures.map((t) => ({
      derivedUsage: t.usage,
      initialized: t.origin !== 'transient',
      firstPass: -1,
      lastPass: -1,
      lastWriter: -1,
      lastReaders: [],
      resolvedPass: -1,
      resolvedView: undefined,
      firstClear: undefined,
      lastPassTouchCount: 0,
    }));
    const deps: KernelGraphDependencyInfo[] = [];
    const omittedResolves = new Map<number, Set<number>>();
    const passNameList = this.passes.map((p) => p.name);

    const analysisErr = this.analyzePasses(tracking, passNameList, deps, omittedResolves);
    if (analysisErr !== undefined) return analysisErr;

    const resourceInfos = this.buildResourceInfos(tracking, surfaceW, surfaceH);
    const { compiledPasses, compiledBatches, passInfos, rasterBatchInfos } =
      this.lowerPassesAndBatches(tracking, omittedResolves);
    const compiledTexSlots = this.textures.map((t, i) => {
      const infoItem = resourceInfos[i];
      if (infoItem === undefined) {
        throw new Error(`KernelRenderGraphBuilder: missing resource info for slot ${i}`);
      }
      const extentKnown =
        t.origin !== 'imported' ||
        (t.width !== undefined && t.width > 0 && t.height !== undefined && t.height > 0);
      return buildCompiledTextureSlot(i, infoItem, t.colorDomain, t.resolve, extentKnown);
    });
    const info: CompiledKernelGraphInfo = Object.freeze({
      surfaceSize: Object.freeze({ width: surfaceW, height: surfaceH }),
      resources: Object.freeze(resourceInfos),
      passes: Object.freeze(passInfos),
      rasterBatches: Object.freeze(rasterBatchInfos),
      dependencies: Object.freeze(deps),
      installedFeatures: Object.freeze([...this.installedFeatures]),
    });
    kernelRenderGraphCompileCounter += 1;
    return ok(
      new CompiledKernelGraph(
        info.surfaceSize,
        compiledTexSlots,
        [...this.buffers],
        compiledPasses,
        compiledBatches,
        info,
      ),
    );
  }

  private analyzePasses(
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
    omittedResolves: Map<number, Set<number>>,
  ): Result<never, KernelError> | undefined {
    for (let i = 0; i < this.passes.length; i++) {
      const p = this.passes[i];
      if (p === undefined) continue;
      const res = this.analyzeSinglePass(p, i, tracking, passNames, deps, omittedResolves);
      if (!res.ok) return res;
    }
    return undefined;
  }

  private analyzeSinglePass(
    pass: DeclaredPass<Frame>,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
    omittedResolves: Map<number, Set<number>>,
  ): Result<void, KernelError> {
    switch (pass.kind) {
      case 'raster':
        return this.analyzeRasterPass(
          pass.name,
          pass.desc,
          index,
          tracking,
          passNames,
          deps,
          omittedResolves,
        );
      case 'compute':
        return this.analyzeComputePass(pass.name, pass.desc, index, tracking, passNames, deps);
      case 'copy-texture':
        return this.analyzeCopyTexturePass(pass.name, pass.desc, index, tracking, passNames, deps);
      case 'mipgen':
        return this.analyzeMipGenPass(pass.name, pass.target, index, tracking, passNames, deps);
      case 'readback':
        return this.analyzeReadbackPass(pass.name, pass.desc, index, tracking, passNames, deps);
      case 'surface-cache-prepare':
        return ok(undefined);
      case 'native-ui': {
        const { backdrop, output, background } = pass.desc;
        const inputTrack = tracking[backdrop.id] as TextureTracking;
        const outputTrack = tracking[output.id] as TextureTracking;
        if (background !== undefined) {
          const bgTrack = tracking[background.id] as TextureTracking;
          touchTex(bgTrack, index, USAGE_TEXTURE_BINDING);
          const bgRead = recordRead(bgTrack, background.name, index, pass.name, passNames, deps);
          if (!bgRead.ok) return bgRead;
          touchTex(inputTrack, index, USAGE_RENDER_ATTACHMENT | USAGE_COPY_SRC);
          recordWrite(inputTrack, backdrop.name, index, pass.name, passNames, deps);
        } else {
          touchTex(inputTrack, index, USAGE_COPY_SRC);
          const read = recordRead(inputTrack, backdrop.name, index, pass.name, passNames, deps);
          if (!read.ok) return read;
        }
        touchTex(outputTrack, index, USAGE_RENDER_ATTACHMENT);
        recordWrite(outputTrack, output.name, index, pass.name, passNames, deps);
        return ok(undefined);
      }
      case 'copy-buffer':
        return ok(undefined);
      case 'copy-texture-to-buffer': {
        const srcH = unwrapTextureHandle(pass.desc.source);
        const srcTrack = tracking[srcH.id] as TextureTracking;
        touchTex(srcTrack, index, USAGE_COPY_SRC);
        return recordRead(srcTrack, srcH.name, index, pass.name, passNames, deps);
      }
    }
  }

  private analyzeComputePass(
    passName: string,
    desc: KernelGraphComputePassDesc<Frame>,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    const writtenRefs = desc.textureWrites ?? [];
    if (desc.textureReads !== undefined && writtenRefs.length > 0) {
      for (const ref of desc.textureReads) {
        const h = unwrapTextureHandle(ref);
        if (writtenRefs.some((w) => textureRefsOverlap(ref, w))) {
          return kernelErr(
            'kernel-pass-resource-conflict',
            `KernelRenderGraph(${passName})`,
            'disjoint textureReads and textureWrites in compute pass',
            `texture '${h.name}' is both read and storage-written in the same compute pass`,
          );
        }
      }
    }
    const readRes = this.analyzeTextureReads(
      passName,
      desc.textureReads,
      index,
      tracking,
      passNames,
      deps,
    );
    if (!readRes.ok) return readRes;
    if (desc.textureWrites !== undefined) {
      for (const ref of desc.textureWrites) {
        const h = unwrapTextureHandle(ref);
        const track = tracking[h.id];
        if (track === undefined) continue;
        touchTex(track, index, USAGE_STORAGE_BINDING | USAGE_TEXTURE_BINDING);
        recordWrite(track, h.name, index, passName, passNames, deps);
      }
    }
    return ok(undefined);
  }

  private analyzeTextureReads(
    passName: string,
    reads: readonly KernelGraphTextureRef[] | undefined,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    if (reads === undefined) return ok(undefined);
    for (const ref of reads) {
      const h = unwrapTextureHandle(ref);
      const track = tracking[h.id];
      if (track === undefined) continue;
      touchTex(track, index, USAGE_TEXTURE_BINDING);
      const r = recordRead(track, h.name, index, passName, passNames, deps);
      if (!r.ok) return r;
    }
    return ok(undefined);
  }

  private analyzeRasterPass(
    passName: string,
    desc: KernelGraphRasterPassDesc<Frame>,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
    omittedResolves: Map<number, Set<number>>,
  ): Result<void, KernelError> {
    const writtenRefs = collectRasterWrittenRefs(desc);
    const readRes = this.analyzeRasterReads(
      passName,
      desc,
      writtenRefs,
      index,
      tracking,
      passNames,
      deps,
    );
    if (!readRes.ok) return readRes;
    const resolveCandidates: ResolveCandidate[] = [];
    const colorRes = this.analyzeRasterColors(
      passName,
      desc.colorAttachments,
      index,
      tracking,
      passNames,
      deps,
      resolveCandidates,
    );
    if (!colorRes.ok) return colorRes;
    const depthRes = this.analyzeRasterDepth(
      passName,
      desc.depthAttachment,
      index,
      tracking,
      passNames,
      deps,
    );
    if (!depthRes.ok) return depthRes;

    // Track unconditional sole-access color resolves (for intermediate resolve elision) and
    // unconditional sole-access first clears (for MSAA storeOp: 'auto' discard placement).
    if (desc.when === undefined) {
      for (const candidate of resolveCandidates) {
        const rDecl = this.textures[candidate.textureId];
        const rTrack = tracking[candidate.textureId];
        if (
          rDecl?.origin !== 'transient' ||
          rTrack === undefined ||
          candidate.key === undefined ||
          rTrack.lastPass !== index ||
          rTrack.lastPassTouchCount !== 1
        ) {
          continue;
        }
        rTrack.resolvedPass = index;
        rTrack.resolvedView = candidate.key;
        if (candidate.prevPass >= 0 && candidate.prevView === candidate.key) {
          addOmittedResolve(omittedResolves, candidate.prevPass, candidate.textureId);
        }
      }
      for (const a of desc.colorAttachments) {
        if (a.loadOp !== 'clear') continue;
        const h = unwrapTextureHandle(a.target);
        const track = tracking[h.id];
        const targetKey = staticColorSubresourceKey(a.target, a.mipLevel, a.arrayLayer);
        if (
          track !== undefined &&
          targetKey !== undefined &&
          track.firstPass === index &&
          track.lastPass === index &&
          track.lastPassTouchCount === 1
        ) {
          track.firstClear = targetKey;
        }
      }
    }
    return ok(undefined);
  }

  private analyzeRasterReads(
    passName: string,
    desc: KernelGraphRasterPassDesc<Frame>,
    writtenRefs: readonly KernelGraphTextureRef[],
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    if (desc.reads === undefined) return ok(undefined);
    for (const ref of desc.reads) {
      const h = unwrapTextureHandle(ref);
      if (
        writtenRefs.some((w) => textureRefsOverlap(ref, w)) &&
        !readsOtherMipThanWritten(ref, desc)
      ) {
        return kernelErr(
          'kernel-pass-resource-conflict',
          `KernelRenderGraph(${passName})`,
          `non-conflicting access to '${h.name}'`,
          `texture '${h.name}' cannot be both written as an attachment and sampled in the same pass`,
        );
      }
      const track = tracking[h.id];
      if (track === undefined) continue;
      touchTex(track, index, USAGE_TEXTURE_BINDING);
      const r = recordRead(track, h.name, index, passName, passNames, deps);
      if (!r.ok) return r;
    }
    return ok(undefined);
  }

  private analyzeRasterColors(
    passName: string,
    attachments: KernelGraphRasterPassDesc<Frame>['colorAttachments'],
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
    resolveCandidates: ResolveCandidate[],
  ): Result<void, KernelError> {
    for (const a of attachments) {
      const h = unwrapTextureHandle(a.target);
      const track = tracking[h.id];
      if (track === undefined) continue;
      touchTex(track, index, USAGE_RENDER_ATTACHMENT);
      if (a.loadOp === 'load' || typeof a.loadOp === 'function') {
        const r = recordRead(track, h.name, index, passName, passNames, deps);
        if (!r.ok) return r;
      }
      recordWrite(track, h.name, index, passName, passNames, deps);
      if (a.resolveTarget !== undefined) {
        const rh = unwrapTextureHandle(a.resolveTarget);
        const rTrack = tracking[rh.id];
        if (rTrack !== undefined) {
          resolveCandidates.push({
            textureId: rh.id,
            prevPass: rTrack.resolvedPass,
            prevView: rTrack.resolvedView,
            key: staticColorSubresourceKey(a.resolveTarget, a.mipLevel, a.arrayLayer),
          });
          touchTex(rTrack, index, USAGE_RENDER_ATTACHMENT);
          recordWrite(rTrack, rh.name, index, passName, passNames, deps);
        }
      }
    }
    return ok(undefined);
  }

  private analyzeRasterDepth(
    passName: string,
    depth: KernelGraphRasterPassDesc<Frame>['depthAttachment'],
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    if (depth === undefined) return ok(undefined);
    const dh = unwrapTextureHandle(depth.target);
    const dTrack = tracking[dh.id];
    if (dTrack === undefined) return ok(undefined);
    touchTex(dTrack, index, USAGE_RENDER_ATTACHMENT);
    if (depth.readOnly || depth.loadOp === 'load') {
      const r = recordRead(dTrack, dh.name, index, passName, passNames, deps);
      if (!r.ok) return r;
    }
    if (!depth.readOnly) {
      recordWrite(dTrack, dh.name, index, passName, passNames, deps);
    }
    return ok(undefined);
  }

  private analyzeCopyTexturePass(
    passName: string,
    desc: KernelGraphCopyTexturePassDesc<Frame>,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    const srcH = unwrapTextureHandle(desc.source);
    const dstH = unwrapTextureHandle(desc.destination);
    if (srcH.id === dstH.id) {
      return kernelErr(
        'kernel-pass-resource-conflict',
        `KernelRenderGraph(${passName})`,
        'distinct source and destination textures',
        `copy-texture cannot copy '${srcH.name}' onto itself`,
      );
    }
    const srcTrack = tracking[srcH.id];
    const dstTrack = tracking[dstH.id];
    if (srcTrack !== undefined) {
      touchTex(srcTrack, index, USAGE_COPY_SRC);
      const r = recordRead(srcTrack, srcH.name, index, passName, passNames, deps);
      if (!r.ok) return r;
    }
    if (dstTrack !== undefined) {
      touchTex(dstTrack, index, USAGE_COPY_DST);
      recordWrite(dstTrack, dstH.name, index, passName, passNames, deps);
    }
    return ok(undefined);
  }

  private analyzeMipGenPass(
    passName: string,
    target: KernelGraphTextureHandle,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    const track = tracking[target.id];
    if (track === undefined) return ok(undefined);
    touchTex(track, index, USAGE_TEXTURE_BINDING | USAGE_RENDER_ATTACHMENT);
    const r = recordRead(track, target.name, index, passName, passNames, deps);
    if (!r.ok) return r;
    recordWrite(track, target.name, index, passName, passNames, deps);
    return ok(undefined);
  }

  private analyzeReadbackPass(
    passName: string,
    desc: KernelGraphReadbackPassDesc<Frame>,
    index: number,
    tracking: TextureTracking[],
    passNames: readonly string[],
    deps: KernelGraphDependencyInfo[],
  ): Result<void, KernelError> {
    const h = unwrapTextureHandle(desc.source);
    const track = tracking[h.id];
    if (track === undefined) return ok(undefined);
    touchTex(track, index, USAGE_COPY_SRC);
    return recordRead(track, h.name, index, passName, passNames, deps);
  }

  private buildResourceInfos(
    tracking: readonly TextureTracking[],
    surfaceW: number,
    surfaceH: number,
  ): KernelGraphResourceInfo[] {
    return this.textures.map((t, i) => {
      const tr = tracking[i];
      const width =
        t.width !== undefined && t.width > 0
          ? t.width
          : Math.max(1, Math.round(surfaceW * t.scale));
      const height =
        t.height !== undefined && t.height > 0
          ? t.height
          : Math.max(1, Math.round(surfaceH * t.scale));
      const bpp = textureFormatBytesPerPixel(t.format);
      const maxMips = Math.max(1, Math.floor(Math.log2(Math.max(width, height))) + 1);
      const mipLevelCount =
        (t.mipLevelCount === 0 || t.fullMipChain === true) && t.sampleCount === 1
          ? maxMips
          : Math.min(Math.max(1, t.mipLevelCount), maxMips);
      let estimatedBytes = 0;
      if (t.origin === 'transient') {
        for (let m = 0; m < mipLevelCount; m++) {
          const mw = Math.max(1, width >>> m);
          const mh = Math.max(1, height >>> m);
          estimatedBytes += mw * mh * bpp * t.sampleCount * t.arrayLayerCount;
        }
      }
      return {
        name: t.name,
        origin: t.origin,
        format: t.format,
        width,
        height,
        sampleCount: t.sampleCount,
        mipLevelCount,
        arrayLayerCount: t.arrayLayerCount,
        dimension: t.dimension,
        derivedUsage:
          (tr?.derivedUsage ?? 0) ||
          (t.dimension === '3d'
            ? USAGE_STORAGE_BINDING | USAGE_TEXTURE_BINDING
            : USAGE_RENDER_ATTACHMENT | USAGE_TEXTURE_BINDING),
        firstPass: tr?.firstPass ?? -1,
        lastPass: tr?.lastPass ?? -1,
        estimatedBytes,
      };
    });
  }

  private placeColorAttachments(
    passIndex: number,
    desc: KernelGraphRasterPassDesc<Frame>,
    tracking: readonly TextureTracking[],
    omittedForPass: ReadonlySet<number> | undefined,
    lastSubgraph: number,
  ): {
    readonly placedColorAttachments: readonly PlacedColorAttachment<Frame>[];
    readonly autoDiscarded: readonly string[];
  } {
    const autoDiscarded: string[] = [];
    const placedColorAttachments = desc.colorAttachments.map((a): PlacedColorAttachment<Frame> => {
      const resolveHandle =
        a.resolveTarget === undefined ? undefined : unwrapTextureHandle(a.resolveTarget);
      const omit = resolveHandle !== undefined && omittedForPass?.has(resolveHandle.id) === true;
      const requestedStoreOp = a.storeOp ?? 'store';
      let storeOp: 'store' | 'discard';
      if (requestedStoreOp === 'discard') {
        storeOp = 'discard';
      } else if (requestedStoreOp === 'auto') {
        const targetHandle = unwrapTextureHandle(a.target);
        const decl = this.textures[targetHandle.id];
        const tr = tracking[targetHandle.id];
        const targetKey = staticColorSubresourceKey(a.target, a.mipLevel, a.arrayLayer);
        // The first clear must be unconditional. The last writer need not be:
        // skipping it publishes nothing and the preceding pass still stores its samples.
        // A merged tail must also respect the preceding writer's store contract.
        if (
          !omit &&
          a.resolveTarget !== undefined &&
          targetKey !== undefined &&
          privateSamples(decl, tr) &&
          tr?.lastPass === passIndex &&
          lastSubgraph < passIndex &&
          tr.firstClear === targetKey
        ) {
          autoDiscarded.push(targetHandle.name);
          storeOp = 'discard';
        } else {
          storeOp = 'store';
        }
      } else {
        storeOp = 'store';
      }
      return Object.freeze({
        target: a.target,
        ...(omit || a.resolveTarget === undefined ? {} : { resolveTarget: a.resolveTarget }),
        resolveOmitted: omit,
        ...(a.mipLevel === undefined ? {} : { mipLevel: a.mipLevel }),
        ...(a.arrayLayer === undefined ? {} : { arrayLayer: a.arrayLayer }),
        loadOp: a.loadOp,
        storeOp,
        requestedStoreOp,
        ...(a.clearColor === undefined ? {} : { clearColor: a.clearColor }),
      });
    });
    return {
      placedColorAttachments: Object.freeze(placedColorAttachments),
      autoDiscarded: Object.freeze(autoDiscarded),
    };
  }

  private lowerPassesAndBatches(
    tracking: readonly TextureTracking[],
    omittedResolves: ReadonlyMap<number, ReadonlySet<number>>,
  ): {
    compiledPasses: CompiledGraphPassEntry<Frame>[];
    compiledBatches: readonly (CompiledRasterBatch<Frame> | undefined)[];
    passInfos: KernelGraphPassInfo[];
    rasterBatchInfos: KernelGraphRasterBatchInfo[];
  } {
    const compiledPasses: CompiledGraphPassEntry<Frame>[] = [];
    const autoDiscardedByPass: (readonly string[])[] = [];
    const candidates = new RasterBatchCandidates<Frame>();
    // KernelRenderGraph passes declare all accesses explicitly (no opaque subgraph barriers).
    const lastSubgraph = -1;

    // 1. Place color attachments (elide unobserved intermediate resolves & resolve storeOp: 'auto')
    //    and collect consecutive compatible raster batch candidates BEFORE planning batches.
    for (let i = 0; i < this.passes.length; i++) {
      const p = this.passes[i];
      if (p === undefined) continue;
      if (p.kind === 'raster') {
        const depthTex =
          p.desc.depthAttachment === undefined
            ? undefined
            : this.textures[unwrapTextureHandle(p.desc.depthAttachment.target).id];
        const depthHasStencil = depthTex !== undefined && hasStencilAspect(depthTex.format);
        candidates.append(i, p.desc, depthHasStencil);

        const placed = this.placeColorAttachments(
          i,
          p.desc,
          tracking,
          omittedResolves.get(i),
          lastSubgraph,
        );
        compiledPasses.push({
          kind: 'raster',
          name: p.name,
          labelId: i + 1,
          desc: p.desc,
          placedColorAttachments: placed.placedColorAttachments,
        });
        autoDiscardedByPass.push(placed.autoDiscarded);
      } else {
        compiledPasses.push(this.lowerNonRasterPass(p, i));
        autoDiscardedByPass.push(Object.freeze([]));
      }
    }

    // 2. Plan real GPU raster batches from placed attachments and consecutive candidates.
    const compiledBatches = planRasterBatches(compiledPasses, candidates.finish());

    // 3. Emit truthful logical pass & GPU raster-batch inspection records.
    const passInfos: KernelGraphPassInfo[] = [];
    const rasterBatchInfos: KernelGraphRasterBatchInfo[] = [];
    let nextBatchId = 0;
    let activeBatchId = -1;

    for (let i = 0; i < compiledPasses.length; i++) {
      const entry = compiledPasses[i];
      if (entry === undefined) continue;
      if (entry.kind === 'raster') {
        const batch = compiledBatches[i];
        const passColorInfos = Object.freeze(
          entry.placedColorAttachments.map(toColorAttachmentInfo),
        );
        const passDepthInfo = toDepthAttachmentInfo(entry.desc.depthAttachment);
        if (batch !== undefined) {
          if (batch.first === i) {
            activeBatchId = nextBatchId++;
            const batchColorInfos = Object.freeze(
              batch.colorAttachments.map(toColorAttachmentInfo),
            );
            const batchDepthInfo = toDepthAttachmentInfo(batch.depthAttachment);
            rasterBatchInfos.push(
              Object.freeze({
                batchId: activeBatchId,
                first: batch.first,
                last: batch.last,
                name: batch.name,
                names: batch.names,
                ...(batch.tailWhen === undefined
                  ? {}
                  : { nameWithoutTail: batch.names.slice(0, -1).join(' + ') }),
                colorAttachments: batchColorInfos,
                ...(batchDepthInfo === undefined ? {} : { depthAttachment: batchDepthInfo }),
              }),
            );
          }
          passInfos.push(
            Object.freeze({
              name: entry.name,
              kind: 'raster' as const,
              index: i,
              rasterBatch: activeBatchId,
              rasterBatchNames: batch.names,
              autoDiscardedAttachments: autoDiscardedByPass[i] ?? Object.freeze([]),
              colorAttachments: passColorInfos,
              ...(passDepthInfo === undefined ? {} : { depthAttachment: passDepthInfo }),
            }),
          );
        } else {
          const batchId = nextBatchId++;
          rasterBatchInfos.push(
            Object.freeze({
              batchId,
              first: i,
              last: i,
              name: entry.name,
              names: Object.freeze([entry.name]),
              colorAttachments: passColorInfos,
              ...(passDepthInfo === undefined ? {} : { depthAttachment: passDepthInfo }),
            }),
          );
          passInfos.push(
            Object.freeze({
              name: entry.name,
              kind: 'raster' as const,
              index: i,
              rasterBatch: batchId,
              autoDiscardedAttachments: autoDiscardedByPass[i] ?? Object.freeze([]),
              colorAttachments: passColorInfos,
              ...(passDepthInfo === undefined ? {} : { depthAttachment: passDepthInfo }),
            }),
          );
        }
      } else {
        passInfos.push(
          Object.freeze({
            name: entry.name,
            kind: entry.kind as KernelGraphPassKind,
            index: i,
            rasterBatch: -1,
            autoDiscardedAttachments: Object.freeze([]),
          }),
        );
      }
    }

    return { compiledPasses, compiledBatches, passInfos, rasterBatchInfos };
  }

  private lowerNonRasterPass(
    p: Exclude<DeclaredPass<Frame>, { kind: 'raster' }>,
    index: number,
  ): CompiledGraphPassEntry<Frame> {
    if (p.kind === 'compute') {
      return { kind: 'compute', name: p.name, labelId: index + 1, desc: p.desc };
    }
    if (p.kind === 'copy-texture') {
      return { kind: 'copy-texture', name: p.name, desc: p.desc };
    }
    if (p.kind === 'native-ui') {
      return { kind: 'native-ui', name: p.name, desc: p.desc };
    }
    if (p.kind === 'surface-cache-prepare') {
      return { kind: 'surface-cache-prepare', name: p.name, desc: p.desc };
    }
    if (p.kind === 'copy-buffer') {
      return { kind: 'copy-buffer', name: p.name, desc: p.desc };
    }
    if (p.kind === 'copy-texture-to-buffer') {
      return { kind: 'copy-texture-to-buffer', name: p.name, desc: p.desc };
    }
    if (p.kind === 'mipgen') {
      return {
        kind: 'mipgen',
        name: p.name,
        labelId: index + 1,
        target: p.target,
        ...(p.when === undefined ? {} : { when: p.when }),
        ...(p.filter === undefined ? {} : { filter: p.filter }),
      };
    }
    return { kind: 'readback', name: p.name, desc: p.desc };
  }
}

/** Compiles a declarative `KernelRenderPipeline` with ordered user `KernelRenderFeature`s. */
export function compileKernelRenderPipeline<Frame>(
  pipeline: KernelRenderPipeline<Frame>,
  features: readonly KernelRenderFeature<Frame>[],
  options: KernelRenderGraphCompileOptions,
): Result<CompiledKernelGraph<Frame>, KernelError> {
  const builder = new KernelRenderGraphBuilder<Frame>();
  const buildRes = pipeline.build(builder, features);
  if (!buildRes.ok) return buildRes;
  return builder.compile(options);
}

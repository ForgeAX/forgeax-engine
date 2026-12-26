// Authoritative consecutive raster pass batching for KernelRenderGraph.
// Preserves logical pass membership and per-member encoding while joining compatible adjacent
// raster passes into a single GPU beginRenderPass/endRenderPass lifetime.

import type {
  KernelGraphClearColor,
  KernelGraphColorAttachment,
  KernelGraphColorStoreOp,
  KernelGraphDepthAttachment,
  KernelGraphLoadOp,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
} from './types.js';

export function unwrapTextureHandle(ref: KernelGraphTextureRef): KernelGraphTextureHandle {
  return ref.kind === 'graph-texture' ? ref : ref.texture;
}

export function hasStencilAspect(format: GPUTextureFormat): boolean {
  return (
    format === 'depth24plus-stencil8' || format === 'depth32float-stencil8' || format === 'stencil8'
  );
}

/**
 * Returns a canonical static subresource key for a color attachment target or resolve target,
 * or `undefined` when `mipLevel`/`arrayLayer` varies dynamically per frame.
 */
export function staticColorSubresourceKey<Frame>(
  ref: KernelGraphTextureRef,
  mipLevel?: number | ((frame: Frame) => number),
  arrayLayer?: number | ((frame: Frame) => number),
): string | undefined {
  if (typeof mipLevel === 'function' || typeof arrayLayer === 'function') return undefined;
  const h = unwrapTextureHandle(ref);
  const mip = mipLevel ?? (ref.kind === 'graph-texture-view' ? ref.baseMipLevel : 0);
  const layer = arrayLayer ?? (ref.kind === 'graph-texture-view' ? ref.baseArrayLayer : 0);
  const aspect = ref.kind === 'graph-texture-view' ? ref.aspect : 'all';
  return `${h.id}:${mip}:${layer}:${aspect}`;
}

/** Color attachment after `placeColorAttachments` resolves `storeOp: 'auto'` and elides redundant resolves. */
export interface PlacedColorAttachment<Frame> {
  readonly target: KernelGraphTextureRef;
  readonly resolveTarget?: KernelGraphTextureRef | undefined;
  readonly resolveOmitted: boolean;
  readonly mipLevel?: number | ((frame: Frame) => number) | undefined;
  readonly arrayLayer?: number | ((frame: Frame) => number) | undefined;
  readonly loadOp: KernelGraphLoadOp<Frame>;
  readonly storeOp: 'store' | 'discard';
  readonly requestedStoreOp: KernelGraphColorStoreOp;
  readonly clearColor?: KernelGraphClearColor<Frame> | undefined;
}

/** Input pass shape required by `planRasterBatches` after `placeColorAttachments`. */
export type PlacedGraphPass<Frame> =
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly labelId: number;
      readonly desc: KernelGraphRasterPassDesc<Frame>;
      readonly placedColorAttachments: readonly PlacedColorAttachment<Frame>[];
    }
  | {
      readonly kind: Exclude<string, 'raster'>;
      readonly name: string;
    };

/** Logical membership remains intact; only the native attachment lifetime is joined. */
export interface CompiledRasterBatch<Frame> {
  readonly first: number;
  readonly last: number;
  readonly labelId: number;
  readonly tailWhen?: (frame: Frame) => boolean;
  readonly name: string;
  readonly names: readonly string[];
  readonly colorAttachments: readonly PlacedColorAttachment<Frame>[];
  readonly depthAttachment: KernelGraphDepthAttachment<Frame> | undefined;
}

export interface RasterCandidate {
  readonly first: number;
  readonly end: number;
  readonly checkPlacement: boolean;
}

function sameDepthTarget<Frame>(
  a: KernelGraphDepthAttachment<Frame>,
  b: KernelGraphDepthAttachment<Frame>,
): boolean {
  if (unwrapTextureHandle(a.target).id !== unwrapTextureHandle(b.target).id) return false;
  const aMip = a.target.kind === 'graph-texture-view' ? a.target.baseMipLevel : 0;
  const bMip = b.target.kind === 'graph-texture-view' ? b.target.baseMipLevel : 0;
  if (aMip !== bMip) return false;
  const aLayer = a.target.kind === 'graph-texture-view' ? a.target.baseArrayLayer : 0;
  const bLayer = b.target.kind === 'graph-texture-view' ? b.target.baseArrayLayer : 0;
  if (aLayer !== bLayer) return false;
  const aAspect = a.target.kind === 'graph-texture-view' ? a.target.aspect : 'all';
  const bAspect = b.target.kind === 'graph-texture-view' ? b.target.aspect : 'all';
  return aAspect === bAspect;
}

function joinDepth<Frame>(
  a: KernelGraphDepthAttachment<Frame> | undefined,
  b: KernelGraphDepthAttachment<Frame> | undefined,
  depthHasStencil: boolean,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  // In KernelRenderGraph, an omitted depth `loadOp` defaults to `'clear'`, and an omitted
  // `stencilLoadOp` on a depth-stencil format defaults to clearing stencil to 0.
  return (
    sameDepthTarget(a, b) &&
    (a.readOnly === true) === (b.readOnly === true) &&
    (a.stencilReadOnly === true) === (b.stencilReadOnly === true) &&
    (a.readOnly === true || b.loadOp === 'load') &&
    (a.stencilReadOnly === true ||
      (!depthHasStencil && b.stencilLoadOp === undefined) ||
      b.stencilLoadOp === 'load') &&
    (a.readOnly === true || a.storeOp === undefined || a.storeOp === 'store') &&
    (a.stencilReadOnly === true || a.stencilStoreOp === undefined || a.stencilStoreOp === 'store')
  );
}

function sameColorAxis<Frame>(
  aVal: number | ((frame: Frame) => number) | undefined,
  bVal: number | ((frame: Frame) => number) | undefined,
  aBase: number,
  bBase: number,
): boolean {
  if (typeof aVal === 'function' || typeof bVal === 'function') {
    return aVal === bVal;
  }
  return (aVal ?? aBase) === (bVal ?? bBase);
}

function sameColorTarget<Frame>(
  a: KernelGraphColorAttachment<Frame>,
  b: KernelGraphColorAttachment<Frame>,
): boolean {
  if (unwrapTextureHandle(a.target).id !== unwrapTextureHandle(b.target).id) return false;
  const aView = a.target.kind === 'graph-texture-view' ? a.target : undefined;
  const bView = b.target.kind === 'graph-texture-view' ? b.target : undefined;
  if ((aView?.aspect ?? 'all') !== (bView?.aspect ?? 'all')) return false;
  if (!sameColorAxis(a.mipLevel, b.mipLevel, aView?.baseMipLevel ?? 0, bView?.baseMipLevel ?? 0)) {
    return false;
  }
  return sameColorAxis(
    a.arrayLayer,
    b.arrayLayer,
    aView?.baseArrayLayer ?? 0,
    bView?.baseArrayLayer ?? 0,
  );
}

/** Skipping a conditional tail must leave the preceding store and resolve decisions intact. */
function canEndBatch<Frame>(pass: KernelGraphRasterPassDesc<Frame>): boolean {
  return (
    pass.when === undefined ||
    (pass.allowEarlyWhen === true &&
      pass.depthAttachment === undefined &&
      pass.colorAttachments.length > 0)
  );
}

/** Undefined breaks the run. A true result leaves a store or resolve decision open. */
function consecutiveAttachments<Frame>(
  previous: KernelGraphRasterPassDesc<Frame>,
  next: KernelGraphRasterPassDesc<Frame>,
  depthHasStencil: boolean,
): boolean | undefined {
  if (
    previous.colorAttachments.length !== next.colorAttachments.length ||
    !joinDepth(previous.depthAttachment, next.depthAttachment, depthHasStencil)
  ) {
    return undefined;
  }
  let checkPlacement = next.when !== undefined;
  for (let i = 0; i < previous.colorAttachments.length; i++) {
    const a = previous.colorAttachments[i];
    const b = next.colorAttachments[i];
    if (a === undefined || b === undefined) return undefined;
    const aStore = a.storeOp ?? 'store';
    if (
      !sameColorTarget(a, b) ||
      (aStore !== 'store' && aStore !== 'auto') ||
      b.loadOp !== 'load'
    ) {
      return undefined;
    }
    checkPlacement ||= a.resolveTarget !== undefined || a.storeOp === 'auto';
  }
  return checkPlacement;
}

/**
 * Find possible native runs as passes are declared. Color store and resolve placement may still
 * change, so only immutable boundaries split a candidate.
 */
export class RasterBatchCandidates<Frame> {
  private previous: KernelGraphRasterPassDesc<Frame> | undefined;
  private previousId = -1;
  private first: number | undefined;
  private checkPlacement = false;
  private ranges: RasterCandidate[] | undefined;

  append(id: number, current: KernelGraphRasterPassDesc<Frame>, depthHasStencil: boolean): void {
    const previous = this.previous;
    const previousId = this.previousId;
    this.previous = current;
    this.previousId = id;
    if (previous !== undefined && previousId + 1 === id) {
      const placement = consecutiveAttachments(previous, current, depthHasStencil);
      if (placement !== undefined && previous.when === undefined && canEndBatch(current)) {
        this.first ??= previousId;
        this.checkPlacement ||= placement;
        return;
      }
    }
    this.endRun(previousId + 1);
  }

  finish(): readonly RasterCandidate[] | undefined {
    this.endRun(this.previousId + 1);
    return this.ranges;
  }

  private endRun(end: number): void {
    if (this.first === undefined) return;
    this.ranges ??= [];
    this.ranges.push({ first: this.first, end, checkPlacement: this.checkPlacement });
    this.first = undefined;
    this.checkPlacement = false;
  }
}

/** Other uses of an attachment's backing, even from a different mip, cannot share its pass. */
function admitRasterUses<Frame>(
  descriptor: KernelGraphRasterPassDesc<Frame>,
  placedColors: readonly PlacedColorAttachment<Frame>[],
  attachments: ReadonlySet<number>,
  reads: Set<number>,
): boolean {
  if (descriptor.reads !== undefined) {
    for (const ref of descriptor.reads) {
      const id = unwrapTextureHandle(ref).id;
      if (attachments.has(id)) return false;
      reads.add(id);
    }
  }
  for (const attachment of placedColors) {
    if (
      attachment.resolveTarget !== undefined &&
      reads.has(unwrapTextureHandle(attachment.resolveTarget).id)
    ) {
      return false;
    }
  }
  return true;
}

const NO_RASTER_BATCHES: readonly undefined[] = Object.freeze([]);

type RasterPlacedEntry<Frame> = Extract<PlacedGraphPass<Frame>, { kind: 'raster' }>;

// A conditional tail may share an unconditional resolve only if both outcomes publish
// the same subresource and preserve the same samples. Check after resolve placement:
// an intermediate resolve can have been elided by a subsequent unconditional writer.
function canJoinPlacedColors<Frame>(
  previous: RasterPlacedEntry<Frame>,
  next: RasterPlacedEntry<Frame>,
): boolean {
  const conditional = next.desc.when !== undefined;
  return previous.placedColorAttachments.every((a, index) => {
    if (a.storeOp !== 'store') return false;
    if (!conditional) return a.resolveTarget === undefined;
    const b = next.placedColorAttachments[index];
    if (!b) return false;
    // For two automatic stores the last use can discard private samples even
    // when the tail draw is skipped. Never override an explicit store.
    if (
      b.storeOp !== a.storeOp &&
      !(a.requestedStoreOp === 'auto' && b.requestedStoreOp === 'auto')
    )
      return false;
    if (!a.resolveTarget || !b.resolveTarget) return a.resolveTarget === b.resolveTarget;
    if (unwrapTextureHandle(a.resolveTarget).origin !== 'transient') return false;
    const key = staticColorSubresourceKey(a.resolveTarget, a.mipLevel, a.arrayLayer);
    return (
      key !== undefined &&
      key === staticColorSubresourceKey(b.resolveTarget, b.mipLevel, b.arrayLayer)
    );
  });
}

function batchFromRange<Frame>(
  passes: readonly PlacedGraphPass<Frame>[],
  first: number,
  last: number,
  initial: RasterPlacedEntry<Frame>,
  final: RasterPlacedEntry<Frame>,
): CompiledRasterBatch<Frame> {
  const names: string[] = [];
  for (let i = first; i <= last; i++) {
    names.push((passes[i] as PlacedGraphPass<Frame>).name);
  }
  const initialDepth = initial.desc.depthAttachment;
  const finalDepth = final.desc.depthAttachment;
  const depthAttachment: KernelGraphDepthAttachment<Frame> | undefined =
    initialDepth === undefined
      ? undefined
      : Object.freeze({
          target: initialDepth.target,
          ...(initialDepth.loadOp === undefined ? {} : { loadOp: initialDepth.loadOp }),
          ...(finalDepth?.storeOp === undefined ? {} : { storeOp: finalDepth.storeOp }),
          ...(initialDepth.readOnly === undefined ? {} : { readOnly: initialDepth.readOnly }),
          ...(initialDepth.clearDepth === undefined ? {} : { clearDepth: initialDepth.clearDepth }),
          ...(initialDepth.stencilLoadOp === undefined
            ? {}
            : { stencilLoadOp: initialDepth.stencilLoadOp }),
          ...(finalDepth?.stencilStoreOp === undefined
            ? {}
            : { stencilStoreOp: finalDepth.stencilStoreOp }),
          ...(initialDepth.stencilReadOnly === undefined
            ? {}
            : { stencilReadOnly: initialDepth.stencilReadOnly }),
          ...(initialDepth.clearStencil === undefined
            ? {}
            : { clearStencil: initialDepth.clearStencil }),
        });

  return Object.freeze({
    first,
    last,
    labelId: initial.labelId,
    ...(final.desc.when === undefined ? {} : { tailWhen: final.desc.when }),
    names: Object.freeze(names),
    name: names.join(' + '),
    colorAttachments: Object.freeze(
      initial.placedColorAttachments.map((attachment, i) => {
        const finalColor = final.placedColorAttachments[i];
        const resolveTarget = finalColor?.resolveTarget;
        return Object.freeze({
          target: attachment.target,
          ...(resolveTarget === undefined ? {} : { resolveTarget }),
          resolveOmitted: finalColor?.resolveOmitted ?? false,
          ...(attachment.mipLevel === undefined ? {} : { mipLevel: attachment.mipLevel }),
          ...(attachment.arrayLayer === undefined ? {} : { arrayLayer: attachment.arrayLayer }),
          loadOp: attachment.loadOp,
          storeOp: finalColor?.storeOp ?? attachment.storeOp,
          requestedStoreOp: finalColor?.requestedStoreOp ?? attachment.requestedStoreOp,
          ...(attachment.clearColor === undefined ? {} : { clearColor: attachment.clearColor }),
        });
      }),
    ),
    depthAttachment,
  });
}

/** Use only the stream's candidate runs and the final attachment placement. */
export function planRasterBatches<Frame>(
  passes: readonly PlacedGraphPass<Frame>[],
  candidates: readonly RasterCandidate[] | undefined,
): readonly (CompiledRasterBatch<Frame> | undefined)[] {
  if (candidates === undefined) return NO_RASTER_BATCHES;
  const batches: (CompiledRasterBatch<Frame> | undefined)[] = [];
  const attachments = new Set<number>();
  const reads = new Set<number>();

  for (const candidate of candidates) {
    let first = candidate.first;
    while (first + 1 < candidate.end) {
      const initial = passes[first] as RasterPlacedEntry<Frame>;
      let final = initial;
      let last = first;
      while (last + 1 < candidate.end) {
        const next = passes[last + 1] as RasterPlacedEntry<Frame>;
        if (candidate.checkPlacement && !canJoinPlacedColors(final, next)) break;
        if (last === first) {
          reads.clear();
          attachments.clear();
          for (const attachment of initial.placedColorAttachments) {
            attachments.add(unwrapTextureHandle(attachment.target).id);
          }
          if (initial.desc.depthAttachment !== undefined) {
            attachments.add(unwrapTextureHandle(initial.desc.depthAttachment.target).id);
          }
          if (!admitRasterUses(initial.desc, initial.placedColorAttachments, attachments, reads)) {
            break;
          }
        }
        if (!admitRasterUses(next.desc, next.placedColorAttachments, attachments, reads)) break;
        final = next;
        last++;
      }
      if (last > first) {
        const batch = batchFromRange(passes, first, last, initial, final);
        for (let i = first; i <= last; i++) batches[i] = batch;
      }
      first = last + 1;
    }
  }
  return batches;
}

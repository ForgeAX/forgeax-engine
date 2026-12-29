// Standardized double-buffered persistent temporal history texture pool for KernelRenderGraph features
// (GTAO, TAA, Volumetric Fog, SSR). Eliminates per-feature ad-hoc history lifetime management,
// guarantees automatic reallocation & invalidation on resize/format change, and releases all GPU
// textures deterministically on dispose.

import type { KernelOwnedAssetApi } from './kernel-interfaces.js';
import type { TextureId } from './kernel-primitives.js';
import {
  gpuTextureFormatToCode,
  type KernelError,
  kernelErr,
  ok,
  type Result,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RG32_UINT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
} from './kernel-primitives.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export interface TemporalHistoryDesc {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode | GPUTextureFormat;
  readonly dimension?: '2d' | '3d';
  /** Depth slice count for `'3d'` textures (or array layers for `'2d'`). Defaults to `1`. */
  readonly depth?: number;
  readonly mipLevelCount?: number;
  /** Optional explicit WebGPU texture usage bitmask (defaults to sampled + render/storage + copy). */
  readonly usage?: number;
  /** Optional custom label prefix (defaults to `history.${key}.`). */
  readonly labelPrefix?: string | undefined;
  /** Optional exact label assigned to both ping-pong textures (overrides `labelPrefix`). */
  readonly exactLabel?: string | undefined;
  /** When true, upload zero-filled initial bytes on creation so RHI tapes see seeded history. */
  readonly seedZeros?: boolean | undefined;
}

export interface TemporalHistorySlot {
  readonly key: string;
  /** Texture written on the previous frame (safe to sample as history in this frame). */
  readonly read: TextureId;
  /** Texture target to write on the current frame. */
  readonly write: TextureId;
  /** False on the first frame after creation, resize, format change, or explicit invalidation. */
  readonly historyValid: boolean;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly dimension: '2d' | '3d';
  readonly format: TextureFormatCode;
  readonly generation: number;
}

export interface TemporalHistoryBatchFilter {
  readonly epochs?: Iterable<number> | undefined;
  readonly viewKeys?: Iterable<string> | undefined;
}

export interface TemporalHistoryCommitContext {
  readonly epochs: ReadonlySet<number>;
  readonly viewKeys: ReadonlySet<string>;
  readonly unscoped: boolean;
}

interface HistorySpecShape {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly dimension: '2d' | '3d';
  readonly format: TextureFormatCode;
  readonly mipLevelCount: number;
  readonly usage: number;
}

interface StagedResizePair extends HistorySpecShape {
  readonly texA: TextureId;
  readonly texB: TextureId;
  stagedEpoch: number;
}

interface InternalHistoryEntry extends HistorySpecShape {
  readonly key: string;
  readonly viewKey: string;
  texA: TextureId;
  texB: TextureId;
  parity: 0 | 1;
  valid: boolean;
  touchedThisFrame: boolean;
  touchedEpoch: number;
  width: number;
  height: number;
  depth: number;
  dimension: '2d' | '3d';
  format: TextureFormatCode;
  mipLevelCount: number;
  usage: number;
  generation: number;
  pendingResize?: StagedResizePair | undefined;
}

function historySpecMatches(a: HistorySpecShape, b: HistorySpecShape): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.depth === b.depth &&
    a.dimension === b.dimension &&
    a.format === b.format &&
    a.mipLevelCount === b.mipLevelCount &&
    a.usage === b.usage
  );
}

export interface TemporalHistoryEntryLifecycle {
  readonly committedTextures: number;
  readonly stagedTextures: number;
  readonly committedBytes: number;
  readonly stagedBytes: number;
  readonly committedExtent: readonly [number, number] | null;
  readonly stagedExtent: readonly [number, number] | null;
}

function formatCodeBytesPerPixel(format: TextureFormatCode): number {
  if (format === TEXTURE_FORMAT_R8_UNORM) return 1;
  if (format === TEXTURE_FORMAT_R16_FLOAT || format === TEXTURE_FORMAT_RG8_UNORM) return 2;
  if (
    format === TEXTURE_FORMAT_RGBA16_FLOAT ||
    format === TEXTURE_FORMAT_RG32_FLOAT ||
    format === TEXTURE_FORMAT_RG32_UINT
  ) {
    return 8;
  }
  if (format === TEXTURE_FORMAT_RGBA32_FLOAT) return 16;
  return 4;
}
function defaultUsageForDimension(dimension: '2d' | '3d'): number {
  return dimension === '3d'
    ? GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST
    : GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST;
}

/**
 * Shared double-buffered temporal history pool owned by `KernelStandardSceneRenderer`
 * (or instantiated standalone over any `KernelOwnedAssetApi`).
 */
export class TemporalHistoryPool {
  private readonly assets: KernelOwnedAssetApi;
  private readonly entries = new Map<string, InternalHistoryEntry>();
  private readonly commitHooks = new Map<string, (ctx: TemporalHistoryCommitContext) => void>();
  private readonly discardHooks = new Map<string, (ctx: TemporalHistoryCommitContext) => void>();
  private nextTouchEpoch = 1;
  private activeTouchEpoch = 1;
  private isDisposed = false;

  constructor(assets: KernelOwnedAssetApi) {
    this.assets = assets;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  get slotCount(): number {
    return this.entries.size;
  }

  get currentTouchEpoch(): number {
    return this.activeTouchEpoch;
  }

  /** Starts an isolated submission-scope epoch so commit/discard never bleeds across views or batches. */
  beginTouchEpoch(): number {
    this.activeTouchEpoch = ++this.nextTouchEpoch;
    return this.activeTouchEpoch;
  }

  private static scopedKey(key: string, viewKey?: string): string {
    return viewKey === undefined || viewKey === 'main' ? key : `${viewKey}::${key}`;
  }

  /**
   * Acquires (or reallocates on spec change) the ping-pong texture pair for `key`
   * scoped to `viewKey` (defaults to `'main'`; XR stereo views use `'xr.eye.0'` /
   * `'xr.eye.1'` to prevent cross-eye temporal contamination).
   * Marks the entry touched in the current frame so `advanceFrame()` swaps `read`/`write`
   * and promotes `historyValid = true` for the next frame.
   */
  acquire(
    key: string,
    desc: TemporalHistoryDesc,
    viewKey = 'main',
    touch = true,
  ): Result<TemporalHistorySlot, KernelError> {
    const scoped = TemporalHistoryPool.scopedKey(key, viewKey);
    if (this.isDisposed) {
      return kernelErr(
        'kernel-disposed',
        'TemporalHistoryPool.acquire',
        'live history pool',
        `cannot acquire history slot '${scoped}' after dispose`,
      );
    }
    const width = Math.max(1, desc.width | 0);
    const height = Math.max(1, desc.height | 0);
    const format: TextureFormatCode =
      typeof desc.format === 'number' ? desc.format : gpuTextureFormatToCode(desc.format);
    const dimension: '2d' | '3d' = desc.dimension ?? '2d';
    const depth = Math.max(1, (desc.depth ?? 1) | 0);
    const mipLevelCount = Math.max(1, (desc.mipLevelCount ?? 1) | 0);
    const usage = desc.usage ?? defaultUsageForDimension(dimension);

    const spec: HistorySpecShape = {
      width,
      height,
      depth,
      dimension,
      format,
      mipLevelCount,
      usage,
    };
    const existing = this.entries.get(scoped);
    if (existing !== undefined && historySpecMatches(existing, spec)) {
      this.destroyPendingResize(existing);
      if (touch) {
        existing.touchedThisFrame = true;
        existing.touchedEpoch = this.activeTouchEpoch;
      }
      return ok(this.toSlot(existing));
    }

    if (existing?.valid) {
      return this.acquireStagedResize(existing, scoped, spec, desc, touch);
    }

    const nextGen = (existing?.generation ?? 0) + 1;
    if (existing !== undefined) {
      this.destroyPendingResize(existing);
      this.assets.destroyTexture(existing.texA);
      this.assets.destroyTexture(existing.texB);
      this.entries.delete(scoped);
    }

    const pairRes = this.createPair(
      scoped,
      width,
      height,
      depth,
      dimension,
      format,
      mipLevelCount,
      usage,
      desc.labelPrefix,
      desc.seedZeros === true,
      desc.exactLabel,
    );
    if (!pairRes.ok) return pairRes;

    const entry: InternalHistoryEntry = {
      key: scoped,
      viewKey,
      texA: pairRes.value.texA,
      texB: pairRes.value.texB,
      parity: 0,
      valid: false,
      touchedThisFrame: touch,
      touchedEpoch: touch ? this.activeTouchEpoch : 0,
      ...spec,
      generation: nextGen,
    };
    this.entries.set(scoped, entry);
    return ok(this.toSlot(entry));
  }

  private acquireStagedResize(
    existing: InternalHistoryEntry,
    scoped: string,
    spec: HistorySpecShape,
    desc: TemporalHistoryDesc,
    touch: boolean,
  ): Result<TemporalHistorySlot, KernelError> {
    if (existing.pendingResize !== undefined && historySpecMatches(existing.pendingResize, spec)) {
      existing.pendingResize.stagedEpoch = this.activeTouchEpoch;
      existing.touchedThisFrame = touch;
      existing.touchedEpoch = touch ? this.activeTouchEpoch : 0;
      return ok(this.toPendingSlot(existing, existing.pendingResize));
    }
    this.destroyPendingResize(existing);
    const pairRes = this.createPair(
      scoped,
      spec.width,
      spec.height,
      spec.depth,
      spec.dimension,
      spec.format,
      spec.mipLevelCount,
      spec.usage,
      desc.labelPrefix,
      desc.seedZeros === true,
      desc.exactLabel,
    );
    if (!pairRes.ok) return pairRes;
    const pending: StagedResizePair = {
      texA: pairRes.value.texA,
      texB: pairRes.value.texB,
      ...spec,
      stagedEpoch: this.activeTouchEpoch,
    };
    existing.pendingResize = pending;
    existing.touchedThisFrame = touch;
    existing.touchedEpoch = touch ? this.activeTouchEpoch : 0;
    return ok(this.toPendingSlot(existing, pending));
  }

  private destroyPendingResize(entry: InternalHistoryEntry): number {
    const p = entry.pendingResize;
    if (p === undefined) return 0;
    this.assets.destroyTexture(p.texA);
    this.assets.destroyTexture(p.texB);
    entry.pendingResize = undefined;
    return 2;
  }

  private promotePendingResize(entry: InternalHistoryEntry): void {
    const p = entry.pendingResize;
    if (p === undefined) {
      entry.parity = entry.parity === 0 ? 1 : 0;
      return;
    }
    this.assets.destroyTexture(entry.texA);
    this.assets.destroyTexture(entry.texB);
    entry.texA = p.texA;
    entry.texB = p.texB;
    entry.width = p.width;
    entry.height = p.height;
    entry.depth = p.depth;
    entry.dimension = p.dimension;
    entry.format = p.format;
    entry.mipLevelCount = p.mipLevelCount;
    entry.usage = p.usage;
    entry.generation += 1;
    entry.parity = 1;
    entry.pendingResize = undefined;
  }

  /** Reads an existing slot without allocating or marking touched. */
  peek(key: string, viewKey = 'main'): TemporalHistorySlot | undefined {
    const entry = this.entries.get(TemporalHistoryPool.scopedKey(key, viewKey));
    return entry === undefined ? undefined : this.toSlot(entry);
  }

  /** Reports committed and pre-submit staged ping-pong texture counts & descriptor bytes for `key`. */
  peekEntryLifecycle(key: string, viewKey = 'main'): TemporalHistoryEntryLifecycle {
    const entry = this.entries.get(TemporalHistoryPool.scopedKey(key, viewKey));
    if (entry === undefined) {
      return {
        committedTextures: 0,
        stagedTextures: 0,
        committedBytes: 0,
        stagedBytes: 0,
        committedExtent: null,
        stagedExtent: null,
      };
    }
    const committedBpp = formatCodeBytesPerPixel(entry.format);
    const committedBytes = 2 * entry.width * entry.height * entry.depth * committedBpp;
    const pending = entry.pendingResize;
    const stagedBytes =
      pending === undefined
        ? 0
        : 2 *
          pending.width *
          pending.height *
          pending.depth *
          formatCodeBytesPerPixel(pending.format);
    return {
      committedTextures: 2,
      stagedTextures: pending === undefined ? 0 : 2,
      committedBytes,
      stagedBytes,
      committedExtent: [entry.width, entry.height],
      stagedExtent: pending === undefined ? null : [pending.width, pending.height],
    };
  }

  /**
   * Advances ping-pong parity for every slot touched during the submitted frame,
   * flipping the newly written texture into `read` and setting `historyValid = true`.
   */
  registerCommitHook(key: string, onCommit: (ctx: TemporalHistoryCommitContext) => void): void {
    if (!this.isDisposed) {
      this.commitHooks.set(key, onCommit);
    }
  }

  unregisterCommitHook(key: string): void {
    this.commitHooks.delete(key);
  }

  registerDiscardHook(key: string, onDiscard: (ctx: TemporalHistoryCommitContext) => void): void {
    if (!this.isDisposed) {
      this.discardHooks.set(key, onDiscard);
    }
  }

  unregisterDiscardHook(key: string): void {
    this.discardHooks.delete(key);
  }

  private static resolveFilterSets(filter?: TemporalHistoryBatchFilter): {
    readonly epochSet: Set<number> | undefined;
    readonly viewSet: Set<string> | undefined;
    readonly unscoped: boolean;
  } {
    const epochSet = filter?.epochs !== undefined ? new Set(filter.epochs) : undefined;
    const viewSet = filter?.viewKeys !== undefined ? new Set(filter.viewKeys) : undefined;
    return {
      epochSet,
      viewSet,
      unscoped: epochSet === undefined && viewSet === undefined,
    };
  }

  private static epochViewMatchesFilter(
    epoch: number,
    viewKey: string,
    epochSet: Set<number> | undefined,
    viewSet: Set<string> | undefined,
  ): boolean {
    if (epochSet !== undefined && !epochSet.has(epoch)) return false;
    if (viewSet !== undefined && !viewSet.has(viewKey)) return false;
    return true;
  }

  private static entryMatchesFilter(
    entry: InternalHistoryEntry,
    epochSet: Set<number> | undefined,
    viewSet: Set<string> | undefined,
  ): boolean {
    return TemporalHistoryPool.epochViewMatchesFilter(
      entry.touchedEpoch,
      entry.viewKey,
      epochSet,
      viewSet,
    );
  }

  advanceFrame(filter?: TemporalHistoryBatchFilter): void {
    const hasHooks = this.commitHooks.size > 0;
    if (this.entries.size === 0 && !hasHooks) return;
    const { epochSet, viewSet, unscoped } = TemporalHistoryPool.resolveFilterSets(filter);
    if (
      (epochSet !== undefined && epochSet.size === 0) ||
      (viewSet !== undefined && viewSet.size === 0)
    ) {
      return;
    }
    let committedEpochs: Set<number> | undefined;
    let committedViews: Set<string> | undefined;
    if (hasHooks) {
      committedEpochs = new Set<number>(epochSet);
      committedViews = new Set<string>(viewSet);
    }
    for (const entry of this.entries.values()) {
      if (!entry.touchedThisFrame) {
        if (
          entry.pendingResize !== undefined &&
          TemporalHistoryPool.epochViewMatchesFilter(
            entry.pendingResize.stagedEpoch,
            entry.viewKey,
            epochSet,
            viewSet,
          )
        ) {
          this.destroyPendingResize(entry);
        }
        continue;
      }
      if (!TemporalHistoryPool.entryMatchesFilter(entry, epochSet, viewSet)) continue;
      committedEpochs?.add(entry.touchedEpoch);
      committedViews?.add(entry.viewKey);
      this.promotePendingResize(entry);
      entry.valid = true;
      entry.touchedThisFrame = false;
      entry.touchedEpoch = 0;
    }
    if (!hasHooks) return;
    const ctx: TemporalHistoryCommitContext = {
      epochs: committedEpochs as Set<number>,
      viewKeys: committedViews as Set<string>,
      unscoped,
    };
    for (const onCommit of this.commitHooks.values()) {
      onCommit(ctx);
    }
  }

  /**
   * Discards uncommitted touched flags and any staged resize pairs for a failed queue submit
   * or aborted frame batch without flipping ping-pong parity or destroying committed history.
   */
  discardPendingFrame(filter?: TemporalHistoryBatchFilter): void {
    const { epochSet, viewSet, unscoped } = TemporalHistoryPool.resolveFilterSets(filter);
    if (
      (epochSet !== undefined && epochSet.size === 0) ||
      (viewSet !== undefined && viewSet.size === 0)
    ) {
      return;
    }
    const discardedEpochs = new Set<number>(epochSet);
    const discardedViews = new Set<string>(viewSet);
    for (const entry of this.entries.values()) {
      if (
        entry.touchedThisFrame &&
        TemporalHistoryPool.entryMatchesFilter(entry, epochSet, viewSet)
      ) {
        discardedEpochs.add(entry.touchedEpoch);
        discardedViews.add(entry.viewKey);
        this.destroyPendingResize(entry);
        entry.touchedThisFrame = false;
        entry.touchedEpoch = 0;
        continue;
      }
      if (
        entry.pendingResize !== undefined &&
        TemporalHistoryPool.epochViewMatchesFilter(
          entry.pendingResize.stagedEpoch,
          entry.viewKey,
          epochSet,
          viewSet,
        )
      ) {
        discardedEpochs.add(entry.pendingResize.stagedEpoch);
        discardedViews.add(entry.viewKey);
        this.destroyPendingResize(entry);
      }
    }
    const ctx: TemporalHistoryCommitContext = {
      epochs: discardedEpochs,
      viewKeys: discardedViews,
      unscoped,
    };
    for (const onDiscard of this.discardHooks.values()) {
      onDiscard(ctx);
    }
  }

  /** Clears touched state without firing discard hooks (e.g. when `skipTemporal` leaves read slots intact). */
  unmarkTouched(filter: TemporalHistoryBatchFilter): void {
    const { epochSet, viewSet } = TemporalHistoryPool.resolveFilterSets(filter);
    for (const entry of this.entries.values()) {
      if (!entry.touchedThisFrame) continue;
      if (!TemporalHistoryPool.entryMatchesFilter(entry, epochSet, viewSet)) continue;
      entry.touchedThisFrame = false;
      entry.touchedEpoch = 0;
    }
  }

  /** Invalidates history for a single key (e.g. camera teleport / scene cut). */
  invalidate(key: string, viewKey = 'main'): void {
    const entry = this.entries.get(TemporalHistoryPool.scopedKey(key, viewKey));
    if (entry !== undefined) {
      this.destroyPendingResize(entry);
      entry.valid = false;
      entry.touchedThisFrame = false;
      entry.touchedEpoch = 0;
    }
  }

  /** Invalidates all temporal history slots owned by a specific view (e.g. `'xr.eye.0'`). */
  invalidateView(viewKey: string): void {
    for (const entry of this.entries.values()) {
      if (entry.viewKey !== viewKey) continue;
      this.destroyPendingResize(entry);
      entry.valid = false;
      entry.touchedThisFrame = false;
      entry.touchedEpoch = 0;
    }
  }

  /** Invalidates all temporal history slots (e.g. camera cut, XR teleport, or level transition). */
  invalidateAll(): void {
    for (const entry of this.entries.values()) {
      this.destroyPendingResize(entry);
      entry.valid = false;
      entry.touchedThisFrame = false;
      entry.touchedEpoch = 0;
    }
  }

  /** Releases GPU textures for a single slot immediately. */
  release(key: string, viewKey = 'main'): void {
    const scoped = TemporalHistoryPool.scopedKey(key, viewKey);
    const entry = this.entries.get(scoped);
    if (entry === undefined) return;
    this.destroyPendingResize(entry);
    this.assets.destroyTexture(entry.texA);
    this.assets.destroyTexture(entry.texB);
    this.entries.delete(scoped);
  }

  /** Releases all GPU textures owned by a specific view (e.g. when an XR session ends). */
  releaseView(viewKey: string): void {
    for (const [scoped, entry] of this.entries) {
      if (entry.viewKey !== viewKey) continue;
      this.destroyPendingResize(entry);
      this.assets.destroyTexture(entry.texA);
      this.assets.destroyTexture(entry.texB);
      this.entries.delete(scoped);
    }
  }

  /** Drops cached texture handles after GPU device loss without invoking destroyTexture on the fresh device. */
  resetForRecovery(): void {
    this.entries.clear();
  }

  releaseAll(): number {
    if (this.isDisposed || this.entries.size === 0) return 0;
    let released = 0;
    for (const entry of this.entries.values()) {
      released += this.destroyPendingResize(entry);
      this.assets.destroyTexture(entry.texA);
      this.assets.destroyTexture(entry.texB);
      released += 2;
    }
    this.entries.clear();
    return released;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    for (const entry of this.entries.values()) {
      this.destroyPendingResize(entry);
      this.assets.destroyTexture(entry.texA);
      this.assets.destroyTexture(entry.texB);
    }
    this.entries.clear();
    this.commitHooks.clear();
    this.discardHooks.clear();
  }

  private createPair(
    key: string,
    width: number,
    height: number,
    depth: number,
    dimension: '2d' | '3d',
    format: TextureFormatCode,
    mipLevelCount: number,
    usage: number,
    labelPrefix?: string,
    seedZeros = false,
    exactLabel?: string,
  ): Result<{ readonly texA: TextureId; readonly texB: TextureId }, KernelError> {
    const prefix = labelPrefix ?? `history.${key}.`;
    const labelA = exactLabel ?? `${prefix}a`;
    const labelB = exactLabel ?? `${prefix}b`;
    let initialBytes: Uint8Array | undefined;
    if (seedZeros && dimension === '2d' && mipLevelCount === 1) {
      const bpp =
        format === TEXTURE_FORMAT_RGBA32_FLOAT
          ? 16
          : format === TEXTURE_FORMAT_RGBA16_FLOAT ||
              format === TEXTURE_FORMAT_RG32_FLOAT ||
              format === TEXTURE_FORMAT_RG32_UINT
            ? 8
            : format === TEXTURE_FORMAT_R16_FLOAT || format === TEXTURE_FORMAT_RG8_UNORM
              ? 2
              : format === TEXTURE_FORMAT_R8_UNORM
                ? 1
                : 4;
      initialBytes = new Uint8Array(width * height * depth * bpp);
    }
    const aRes = this.assets.createTexture(
      {
        width,
        height,
        format,
        usage,
        mipLevelCount,
        arrayLayerCount: depth,
        dimension,
        label: labelA,
      },
      initialBytes,
    );
    if (!aRes.ok) return aRes;
    const bRes = this.assets.createTexture(
      {
        width,
        height,
        format,
        usage,
        mipLevelCount,
        arrayLayerCount: depth,
        dimension,
        label: labelB,
      },
      initialBytes,
    );
    if (!bRes.ok) {
      this.assets.destroyTexture(aRes.value);
      return bRes;
    }
    return ok({ texA: aRes.value, texB: bRes.value });
  }

  private toPendingSlot(entry: InternalHistoryEntry, p: StagedResizePair): TemporalHistorySlot {
    return {
      key: entry.key,
      read: p.texA,
      write: p.texB,
      historyValid: false,
      width: p.width,
      height: p.height,
      depth: p.depth,
      dimension: p.dimension,
      format: p.format,
      generation: entry.generation + 1,
    };
  }

  private toSlot(entry: InternalHistoryEntry): TemporalHistorySlot {
    return {
      key: entry.key,
      read: entry.parity === 0 ? entry.texA : entry.texB,
      write: entry.parity === 0 ? entry.texB : entry.texA,
      historyValid: entry.valid,
      width: entry.width,
      height: entry.height,
      depth: entry.depth,
      dimension: entry.dimension,
      format: entry.format,
      generation: entry.generation,
    };
  }
}

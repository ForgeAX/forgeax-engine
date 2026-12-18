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

interface InternalHistoryEntry {
  readonly key: string;
  readonly viewKey: string;
  texA: TextureId;
  texB: TextureId;
  parity: 0 | 1;
  valid: boolean;
  touchedThisFrame: boolean;
  width: number;
  height: number;
  depth: number;
  dimension: '2d' | '3d';
  format: TextureFormatCode;
  mipLevelCount: number;
  usage: number;
  generation: number;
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

    const existing = this.entries.get(scoped);
    if (
      existing !== undefined &&
      existing.width === width &&
      existing.height === height &&
      existing.depth === depth &&
      existing.dimension === dimension &&
      existing.format === format &&
      existing.mipLevelCount === mipLevelCount &&
      existing.usage === usage
    ) {
      existing.touchedThisFrame = true;
      return ok(this.toSlot(existing));
    }

    // Release old-resolution history textures BEFORE allocating the replacement pair so
    // dynamic renderScale / viewport resizes never retain 2x history RT memory simultaneously.
    const nextGen = (existing?.generation ?? 0) + 1;
    if (existing !== undefined) {
      this.assets.destroyTexture(existing.texA);
      this.assets.destroyTexture(existing.texB);
      this.entries.delete(key);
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
      touchedThisFrame: true,
      width,
      height,
      depth,
      dimension,
      format,
      mipLevelCount,
      usage,
      generation: nextGen,
    };
    this.entries.set(scoped, entry);
    return ok(this.toSlot(entry));
  }

  /** Reads an existing slot without allocating or marking touched. */
  peek(key: string, viewKey = 'main'): TemporalHistorySlot | undefined {
    const entry = this.entries.get(TemporalHistoryPool.scopedKey(key, viewKey));
    return entry === undefined ? undefined : this.toSlot(entry);
  }

  /**
   * Advances ping-pong parity for every slot touched during the submitted frame,
   * flipping the newly written texture into `read` and setting `historyValid = true`.
   */
  advanceFrame(): void {
    for (const entry of this.entries.values()) {
      if (!entry.touchedThisFrame) continue;
      entry.parity = entry.parity === 0 ? 1 : 0;
      entry.valid = true;
      entry.touchedThisFrame = false;
    }
  }

  /** Invalidates history for a single key (e.g. camera teleport / scene cut). */
  invalidate(key: string, viewKey = 'main'): void {
    const entry = this.entries.get(TemporalHistoryPool.scopedKey(key, viewKey));
    if (entry !== undefined) {
      entry.valid = false;
      entry.touchedThisFrame = false;
    }
  }

  /** Invalidates all temporal history slots owned by a specific view (e.g. `'xr.eye.0'`). */
  invalidateView(viewKey: string): void {
    for (const entry of this.entries.values()) {
      if (entry.viewKey !== viewKey) continue;
      entry.valid = false;
      entry.touchedThisFrame = false;
    }
  }

  /** Invalidates all temporal history slots (e.g. camera cut, XR teleport, or level transition). */
  invalidateAll(): void {
    for (const entry of this.entries.values()) {
      entry.valid = false;
      entry.touchedThisFrame = false;
    }
  }

  /** Releases GPU textures for a single slot immediately. */
  release(key: string, viewKey = 'main'): void {
    const scoped = TemporalHistoryPool.scopedKey(key, viewKey);
    const entry = this.entries.get(scoped);
    if (entry === undefined) return;
    this.assets.destroyTexture(entry.texA);
    this.assets.destroyTexture(entry.texB);
    this.entries.delete(scoped);
  }

  /** Releases all GPU textures owned by a specific view (e.g. when an XR session ends). */
  releaseView(viewKey: string): void {
    for (const [scoped, entry] of this.entries) {
      if (entry.viewKey !== viewKey) continue;
      this.assets.destroyTexture(entry.texA);
      this.assets.destroyTexture(entry.texB);
      this.entries.delete(scoped);
    }
  }

  /**
   * Releases all currently allocated temporal history texture pairs without marking the pool
   * disposed. Subsequent frames transparently re-acquire fresh history textures with
   * `historyValid = false`.
   */
  /** Drops cached texture handles after GPU device loss without invoking destroyTexture on the fresh device. */
  resetForRecovery(): void {
    this.entries.clear();
  }

  releaseAll(): number {
    if (this.isDisposed || this.entries.size === 0) return 0;
    let released = 0;
    for (const entry of this.entries.values()) {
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
      this.assets.destroyTexture(entry.texA);
      this.assets.destroyTexture(entry.texB);
    }
    this.entries.clear();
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

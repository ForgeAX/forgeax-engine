// Zero-allocation GPU-driven indirect batch table, HZB pyramid planner, persistent
// incremental frustum cull cache, and persistent per-object bounds/history table for RenderKernel.

export interface GpuIndirectBatchDevice {
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer;
  readonly queue: {
    writeBuffer(
      buffer: GPUBuffer,
      bufferOffset: number,
      data: Uint8Array,
      dataOffset?: number,
      size?: number,
    ): void;
  };
}

const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_INDIRECT = 0x0100;

/** Reverse-Z HZB pyramid storage format (`r32float`, 4 bytes/texel). */
export const HZB_PYRAMID_FORMAT = 'r32float' as const;
const HZB_BYTES_PER_TEXEL = 4;

export interface HzbPyramidLevelDesc {
  readonly level: number;
  readonly width: number;
  readonly height: number;
}

export interface HzbPyramidPlan {
  readonly width: number;
  readonly height: number;
  readonly format: typeof HZB_PYRAMID_FORMAT;
  readonly mipCount: number;
  readonly levels: readonly HzbPyramidLevelDesc[];
  readonly totalBytes: number;
}

/**
 * Derive the complete WebGPU floor-halved HZB mip pyramid plan and exact byte budget
 * without allocating GPU resources.
 */
export function buildHzbPyramidPlan(width: number, height: number): HzbPyramidPlan {
  const w0 = Math.max(1, Math.floor(width));
  const h0 = Math.max(1, Math.floor(height));
  const levels: HzbPyramidLevelDesc[] = [];
  let w = w0;
  let h = h0;
  let level = 0;
  let totalTexels = 0;
  while (true) {
    levels.push({ level, width: w, height: h });
    totalTexels += w * h;
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >>> 1);
    h = Math.max(1, h >>> 1);
    level += 1;
  }
  return {
    width: w0,
    height: h0,
    format: HZB_PYRAMID_FORMAT,
    mipCount: levels.length,
    levels,
    totalBytes: totalTexels * HZB_BYTES_PER_TEXEL,
  };
}

/** Exact GPU byte footprint of one `r32float` HZB mip pyramid of size `width x height`. */
export function computeHzbPyramidBytes(width: number, height: number): number {
  let w = Math.max(1, Math.floor(width));
  let h = Math.max(1, Math.floor(height));
  let texels = 0;
  while (true) {
    texels += w * h;
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >>> 1);
    h = Math.max(1, h >>> 1);
  }
  return texels * HZB_BYTES_PER_TEXEL;
}

/**
 * Pure CPU reference for exact conservative NPOT Reverse-Z min-depth HZB reduction
 * matching `hzb-occlusion-downsample.wgsl`.
 */
export function reduceReverseZHzbLevelCpu(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const out = new Float32Array(dstW * dstH);
  for (let dy = 0; dy < dstH; dy++) {
    const startY = Math.floor((dy * srcH) / dstH);
    const endY = Math.min(Math.floor((dy * srcH + srcH + dstH - 1) / dstH), srcH);
    for (let dx = 0; dx < dstW; dx++) {
      const startX = Math.floor((dx * srcW) / dstW);
      const endX = Math.min(Math.floor((dx * srcW + srcW + dstW - 1) / dstW), srcW);
      let m = 1.0;
      for (let sy = startY; sy < endY; sy++) {
        const rowOff = sy * srcW;
        for (let sx = startX; sx < endX; sx++) {
          const d = src[rowOff + sx] as number;
          const valid = Number.isFinite(d) && d > 0.0 && d <= 1.0;
          const v = valid ? d : 0.0;
          if (v < m) m = v;
        }
      }
      out[dy * dstW + dx] = m;
    }
  }
  return out;
}

/**
 * Zero-allocation persistent indirect draw argument table (`DrawIndexedIndirectArgs`, 20 B/slot).
 * Deduplicates identical `(indexCount, instanceCount, firstIndex, baseVertex, firstInstance)`
 * tuples per frame using an open-addressed integer hash table (zero string allocations), and
 * tracks dirty slot ranges across frames so steady frames upload zero bytes.
 */
export class GpuDrivenIndirectBatchTable {
  readonly capacity: number;
  private readonly words: Uint32Array;
  private readonly bytes: Uint8Array;
  private readonly bucketMask: number;
  private readonly bucketSlots: Int32Array;
  private gpuBuffer: GPUBuffer | undefined;
  private activeCount = 0;
  private uploadedHighWater = 0;
  private dirtyMin = 0;
  private dirtyMax = -1;
  private lastUploadedBytes = 0;

  constructor(capacity = 4096) {
    this.capacity = Math.max(16, capacity);
    this.words = new Uint32Array(this.capacity * 5);
    this.bytes = new Uint8Array(this.words.buffer);
    let tableSize = 64;
    while (tableSize < this.capacity * 2) tableSize <<= 1;
    this.bucketMask = tableSize - 1;
    this.bucketSlots = new Int32Array(tableSize);
    this.bucketSlots.fill(-1);
    this.dirtyMin = this.capacity;
    this.dirtyMax = -1;
  }

  get count(): number {
    return this.activeCount;
  }

  get lastUploadByteCount(): number {
    return this.lastUploadedBytes;
  }

  get bufferBytes(): number {
    return this.gpuBuffer !== undefined ? this.words.byteLength : 0;
  }

  beginFrame(): void {
    this.activeCount = 0;
    this.bucketSlots.fill(-1);
    this.dirtyMin = this.capacity;
    this.dirtyMax = -1;
  }

  cancelFrame(): void {
    this.activeCount = 0;
    this.bucketSlots.fill(-1);
    this.dirtyMin = this.capacity;
    this.dirtyMax = -1;
  }

  ensureBuffer(device: GpuIndirectBatchDevice): GPUBuffer | undefined {
    if (this.gpuBuffer !== undefined) return this.gpuBuffer;
    try {
      const buf = device.createBuffer({
        label: 'kernel.gbuffer.indirect',
        size: this.words.byteLength,
        usage: GPU_USAGE_INDIRECT | GPU_USAGE_COPY_DST,
      });
      this.gpuBuffer = buf;
      this.uploadedHighWater = 0;
      return buf;
    } catch {
      return undefined;
    }
  }

  /**
   * Records or reuses an indirect draw slot and returns its byte offset in the GPU indirect
   * buffer, or `-1` when capacity is exhausted. Zero heap allocations.
   */
  record(
    indexCount: number,
    instanceCount: number,
    firstIndex: number,
    baseVertex: number,
    firstInstance: number,
  ): number {
    const ic = indexCount >>> 0;
    const inst = instanceCount >>> 0;
    const fi = firstIndex >>> 0;
    const bv = (baseVertex | 0) >>> 0;
    const finst = firstInstance >>> 0;

    let h = 2166136261 >>> 0;
    h = Math.imul(h ^ ic, 16777619) >>> 0;
    h = Math.imul(h ^ inst, 16777619) >>> 0;
    h = Math.imul(h ^ fi, 16777619) >>> 0;
    h = Math.imul(h ^ bv, 16777619) >>> 0;
    h = Math.imul(h ^ finst, 16777619) >>> 0;

    let bucket = h & this.bucketMask;
    while (true) {
      const existing = this.bucketSlots[bucket] as number;
      if (existing < 0) break;
      const base = existing * 5;
      if (
        this.words[base] === ic &&
        this.words[base + 1] === inst &&
        this.words[base + 2] === fi &&
        this.words[base + 3] === bv &&
        this.words[base + 4] === finst
      ) {
        return existing * 20;
      }
      bucket = (bucket + 1) & this.bucketMask;
    }

    if (this.activeCount >= this.capacity) return -1;
    const slot = this.activeCount;
    this.activeCount = slot + 1;
    this.bucketSlots[bucket] = slot;

    const base = slot * 5;
    const changed =
      slot >= this.uploadedHighWater ||
      this.words[base] !== ic ||
      this.words[base + 1] !== inst ||
      this.words[base + 2] !== fi ||
      this.words[base + 3] !== bv ||
      this.words[base + 4] !== finst;
    if (changed) {
      this.words[base] = ic;
      this.words[base + 1] = inst;
      this.words[base + 2] = fi;
      this.words[base + 3] = bv;
      this.words[base + 4] = finst;
      if (slot < this.dirtyMin) this.dirtyMin = slot;
      if (slot > this.dirtyMax) this.dirtyMax = slot;
    }
    return slot * 20;
  }

  /** Uploads only the dirty contiguous slot range to the GPU buffer. Zero allocations. */
  uploadBeforeSubmit(device: GpuIndirectBatchDevice): number {
    this.lastUploadedBytes = 0;
    if (this.gpuBuffer === undefined || this.activeCount === 0) {
      this.beginFrame();
      return 0;
    }
    let uploaded = 0;
    if (this.dirtyMax >= this.dirtyMin) {
      const startByte = this.dirtyMin * 20;
      const byteLen = (this.dirtyMax - this.dirtyMin + 1) * 20;
      device.queue.writeBuffer(this.gpuBuffer, startByte, this.bytes, startByte, byteLen);
      uploaded = byteLen;
    }
    if (this.activeCount > this.uploadedHighWater) {
      this.uploadedHighWater = this.activeCount;
    }
    this.lastUploadedBytes = uploaded;
    this.beginFrame();
    return uploaded;
  }

  /** Reclaims the GPU indirect buffer and resets resident tracking (hooked into `trimPoolTextures()`). */
  trim(_device?: GpuIndirectBatchDevice): number {
    const freed = this.gpuBuffer !== undefined ? this.words.byteLength : 0;
    if (this.gpuBuffer !== undefined) {
      this.gpuBuffer.destroy();
      this.gpuBuffer = undefined;
    }
    this.uploadedHighWater = 0;
    this.lastUploadedBytes = 0;
    this.beginFrame();
    return freed;
  }

  dispose(device?: GpuIndirectBatchDevice): void {
    this.trim(device);
  }
}

export interface PersistentFrustumCullStats {
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly testedRows: number;
  readonly reusedCamera: boolean;
}

/**
 * Incremental persistent CPU frustum cull cache (adapted for RenderKernel).
 * Retains per-row visibility across frames: when camera frustum planes are unchanged,
 * re-tests only rows marked dirty; when the camera moves, performs a zero-allocation
 * contiguous sweep over active rows.
 */
export class PersistentFrustumCullCache {
  private readonly planes = new Float32Array(24);
  private readonly prevPlanes = new Float32Array(24);
  private hasPlanes = false;
  private capacity = 0;
  private visibleBits = new Uint32Array(0);
  private dirtyBits = new Uint32Array(0);
  private activeRowCount = 0;
  private visibleRowCount = 0;

  private ensureCapacity(rowCount: number): void {
    if (rowCount <= this.capacity) return;
    let nextCap = Math.max(64, this.capacity || 64);
    while (nextCap < rowCount) nextCap <<= 1;
    const words = (nextCap + 31) >>> 5;
    const nextVis = new Uint32Array(words);
    const nextDirty = new Uint32Array(words);
    nextVis.set(this.visibleBits);
    nextDirty.set(this.dirtyBits);
    // Newly allocated rows default to dirty so they are evaluated on first use.
    nextDirty.fill(0xffff_ffff, this.dirtyBits.length);
    this.visibleBits = nextVis;
    this.dirtyBits = nextDirty;
    this.capacity = nextCap;
  }

  invalidateRow(row: number): void {
    if (row < 0) return;
    this.ensureCapacity(row + 1);
    const w = row >>> 5;
    this.dirtyBits[w] = ((this.dirtyBits[w] as number) | (1 << (row & 31))) >>> 0;
  }

  invalidateAll(): void {
    this.hasPlanes = false;
    this.dirtyBits.fill(0xffff_ffff);
  }

  reset(): void {
    this.hasPlanes = false;
    this.activeRowCount = 0;
    this.visibleRowCount = 0;
    this.visibleBits.fill(0);
    this.dirtyBits.fill(0xffff_ffff);
  }

  isRowVisible(row: number): boolean {
    if (row < 0 || row >= this.activeRowCount) return false;
    return (((this.visibleBits[row >>> 5] as number) >>> (row & 31)) & 1) !== 0;
  }

  /**
   * Updates visibility for `rowCount` contiguous world AABBs (`worldBoundsMinMax`: 6 floats/row).
   * Returns exact test vs reuse statistics with zero heap allocations.
   */
  update(
    viewProj: ArrayLike<number>,
    worldBoundsMinMax: Float32Array,
    rowCount: number,
  ): PersistentFrustumCullStats {
    this.ensureCapacity(rowCount);
    extractNormalizedFrustumPlanes(viewProj, this.planes);

    let cameraUnchanged = this.hasPlanes;
    if (cameraUnchanged) {
      for (let i = 0; i < 24; i++) {
        if (Math.abs((this.planes[i] as number) - (this.prevPlanes[i] as number)) > 1e-6) {
          cameraUnchanged = false;
          break;
        }
      }
    }

    if (!cameraUnchanged) {
      this.prevPlanes.set(this.planes);
      this.hasPlanes = true;
    }

    const prevCount = this.activeRowCount;
    this.activeRowCount = rowCount;
    let tested = 0;
    let visible = 0;

    if (!cameraUnchanged) {
      const usedWords = (rowCount + 31) >>> 5;
      this.visibleBits.fill(0, 0, usedWords);
      this.dirtyBits.fill(0, 0, usedWords);
      for (let row = 0; row < rowCount; row++) {
        tested += 1;
        const off = row * 6;
        const vis = aabbIntersectsPlanes(
          worldBoundsMinMax[off] as number,
          worldBoundsMinMax[off + 1] as number,
          worldBoundsMinMax[off + 2] as number,
          worldBoundsMinMax[off + 3] as number,
          worldBoundsMinMax[off + 4] as number,
          worldBoundsMinMax[off + 5] as number,
          this.planes,
        );
        if (vis) {
          const w = row >>> 5;
          this.visibleBits[w] = ((this.visibleBits[w] as number) | (1 << (row & 31))) >>> 0;
          visible += 1;
        }
      }
    } else {
      // Mark newly grown tail rows dirty.
      for (let row = prevCount; row < rowCount; row++) {
        const w = row >>> 5;
        this.dirtyBits[w] = ((this.dirtyBits[w] as number) | (1 << (row & 31))) >>> 0;
      }
      const usedWords = (rowCount + 31) >>> 5;
      for (let w = 0; w < usedWords; w++) {
        let dirtyWord = this.dirtyBits[w] as number;
        if (dirtyWord !== 0) {
          this.dirtyBits[w] = 0;
          let visWord = this.visibleBits[w] as number;
          const baseRow = w << 5;
          while (dirtyWord !== 0) {
            const bit = dirtyWord & -dirtyWord;
            const lane = 31 - Math.clz32(bit);
            dirtyWord ^= bit;
            const row = baseRow + lane;
            if (row >= rowCount) break;
            tested += 1;
            const off = row * 6;
            const vis = aabbIntersectsPlanes(
              worldBoundsMinMax[off] as number,
              worldBoundsMinMax[off + 1] as number,
              worldBoundsMinMax[off + 2] as number,
              worldBoundsMinMax[off + 3] as number,
              worldBoundsMinMax[off + 4] as number,
              worldBoundsMinMax[off + 5] as number,
              this.planes,
            );
            if (vis) visWord = (visWord | bit) >>> 0;
            else visWord = (visWord & ~bit) >>> 0;
          }
          this.visibleBits[w] = visWord;
        }
        const finalWord =
          w === usedWords - 1 && (rowCount & 31) !== 0
            ? ((this.visibleBits[w] as number) & ((1 << (rowCount & 31)) - 1)) >>> 0
            : (this.visibleBits[w] as number);
        visible += popcount32(finalWord);
      }
    }

    this.visibleRowCount = visible;
    return {
      totalRows: rowCount,
      visibleRows: this.visibleRowCount,
      testedRows: tested,
      reusedCamera: cameraUnchanged,
    };
  }
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x5555_5555);
  v = (v & 0x3333_3333) + ((v >>> 2) & 0x3333_3333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f_0f0f, 0x0101_0101) >>> 24) & 0xff;
}

/** Extracts 6 normalized Gribb-Hartmann frustum planes (WebGPU [0, 1] depth) from column-major VP. */
export function extractNormalizedFrustumPlanes(
  m: ArrayLike<number>,
  out: Float32Array,
): Float32Array {
  const m0 = m[0] as number;
  const m1 = m[1] as number;
  const m2 = m[2] as number;
  const m3 = m[3] as number;
  const m4 = m[4] as number;
  const m5 = m[5] as number;
  const m6 = m[6] as number;
  const m7 = m[7] as number;
  const m8 = m[8] as number;
  const m9 = m[9] as number;
  const m10 = m[10] as number;
  const m11 = m[11] as number;
  const m12 = m[12] as number;
  const m13 = m[13] as number;
  const m14 = m[14] as number;
  const m15 = m[15] as number;

  const setPlane = (idx: number, a: number, b: number, c: number, d: number): void => {
    const len = Math.hypot(a, b, c);
    const inv = len > 1e-12 ? 1 / len : 1;
    const o = idx * 4;
    out[o] = a * inv;
    out[o + 1] = b * inv;
    out[o + 2] = c * inv;
    out[o + 3] = d * inv;
  };

  setPlane(0, m3 + m0, m7 + m4, m11 + m8, m15 + m12); // Left
  setPlane(1, m3 - m0, m7 - m4, m11 - m8, m15 - m12); // Right
  setPlane(2, m3 + m1, m7 + m5, m11 + m9, m15 + m13); // Bottom
  setPlane(3, m3 - m1, m7 - m5, m11 - m9, m15 - m13); // Top
  setPlane(4, m2, m6, m10, m14); // z >= 0
  setPlane(5, m3 - m2, m7 - m6, m11 - m10, m15 - m14); // z <= w
  return out;
}

function aabbIntersectsPlanes(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  planes: Float32Array,
): boolean {
  for (let i = 0; i < 24; i += 4) {
    const a = planes[i] as number;
    const b = planes[i + 1] as number;
    const c = planes[i + 2] as number;
    const d = planes[i + 3] as number;
    const px = a >= 0 ? maxX : minX;
    const py = b >= 0 ? maxY : minY;
    const pz = c >= 0 ? maxZ : minZ;
    if (a * px + b * py + c * pz + d < 0) return false;
  }
  return true;
}

/** 112 bytes/row matching `PrevObjectTemporalGpu` in `gpu-driven-occlusion-cull.wgsl`. */
export const OCCLUSION_BOUNDS_ROW_FLOATS = 28;
export const OCCLUSION_BOUNDS_ROW_BYTES = OCCLUSION_BOUNDS_ROW_FLOATS * 4;

export const OCCLUSION_BOUNDS_FLAG_VALID = 1 << 0;
export const OCCLUSION_BOUNDS_FLAG_FRUSTUM_CULLED = 1 << 1;
export const OCCLUSION_BOUNDS_FLAG_BYPASS_OCCLUSION = 1 << 2;

export interface OcclusionBoundsRowSource {
  readonly world: Float32Array;
  readonly worldOffset: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly frustumCulled: boolean;
  readonly bypassOcclusion?: boolean | undefined;
}

/**
 * Zero-allocation persistent per-object bounds + previous-frame world matrix table
 * for general GPU-driven 2-phase HZB occlusion culling (boundsMode = 1).
 * Temporal history (`prevWorld` and `prevViewProj`) advances strictly on `commitFrame()`
 * after GPU submission succeeds.
 */
export class PersistentObjectBoundsTable {
  private rowCapacity = 0;
  private tableF32 = new Float32Array(0);
  private tableU32 = new Uint32Array(0);
  private tableBytes = new Uint8Array(0);

  private committedPrevWorldCap = 0;
  private committedPrevWorlds = new Float32Array(0);
  private readonly objectSlotById = new Map<number, number>();
  private readonly freeSlots: number[] = [];
  private nextSlot = 0;
  private readonly pendingObjectIds: number[] = [];
  private readonly pendingRowIndices: number[] = [];
  private pendingWorldFloats = new Float32Array(0);
  private pendingCount = 0;

  private readonly committedViewProj = new Float32Array(16);
  private readonly pendingViewProj = new Float32Array(16);
  private hasCommittedFrame = false;

  private ensureRowCapacity(rows: number): void {
    const needed = Math.max(1, rows);
    if (needed <= this.rowCapacity) return;
    let next = Math.max(64, this.rowCapacity || 64);
    while (next < needed) next <<= 1;
    const f32 = new Float32Array(next * OCCLUSION_BOUNDS_ROW_FLOATS);
    this.rowCapacity = next;
    this.tableF32 = f32;
    this.tableU32 = new Uint32Array(f32.buffer);
    this.tableBytes = new Uint8Array(f32.buffer);
  }

  private ensurePrevWorldCapacity(slotCount: number): void {
    if (slotCount <= this.committedPrevWorldCap) return;
    let next = Math.max(64, this.committedPrevWorldCap || 64);
    while (next < slotCount) next <<= 1;
    const grown = new Float32Array(next * 16);
    grown.set(this.committedPrevWorlds);
    this.committedPrevWorlds = grown;
    this.committedPrevWorldCap = next;
  }

  private ensurePendingWorldCapacity(count: number): void {
    if (count * 16 <= this.pendingWorldFloats.length) return;
    let next = Math.max(64, Math.floor(this.pendingWorldFloats.length / 16) || 64);
    while (next < count) next <<= 1;
    this.pendingWorldFloats = new Float32Array(next * 16);
  }

  get prevViewProj(): Float32Array {
    return this.hasCommittedFrame ? this.committedViewProj : this.pendingViewProj;
  }

  get historyValid(): boolean {
    return this.hasCommittedFrame;
  }

  /** Removes a retired render object ID and recycles its dense history slot. */
  removeObject(objectId: number): void {
    const slot = this.objectSlotById.get(objectId);
    if (slot !== undefined) {
      this.objectSlotById.delete(objectId);
      this.freeSlots.push(slot);
    }
  }

  /**
   * Packs the GPU-ready `PrevObjectTemporalGpu` table indexed directly by dense scene row.
   * Returns a view slice (`bytes`, `byteLength`, `resetHzb`) without per-object allocations.
   */
  prepare(
    sceneRowToObjectId: ArrayLike<number>,
    resolveObject: (objectId: number) => OcclusionBoundsRowSource | undefined,
    currViewProj: ArrayLike<number>,
    forceResetHzb = false,
  ): {
    readonly bytes: Uint8Array;
    readonly byteLength: number;
    readonly rowCount: number;
    readonly currVp: Float32Array;
    readonly prevVp: Float32Array;
    readonly resetHzb: boolean;
  } {
    const rowCount = sceneRowToObjectId.length;
    this.ensureRowCapacity(rowCount);
    this.ensurePendingWorldCapacity(Math.max(1, rowCount));
    for (let i = 0; i < 16; i++) {
      this.pendingViewProj[i] = currViewProj[i] as number;
    }

    const resetHzb = forceResetHzb || !this.hasCommittedFrame;
    this.pendingCount = 0;
    this.pendingObjectIds.length = 0;
    this.pendingRowIndices.length = 0;

    for (let row = 0; row < rowCount; row++) {
      const objId = sceneRowToObjectId[row] as number;
      const src = resolveObject(objId);
      const base = row * OCCLUSION_BOUNDS_ROW_FLOATS;
      if (src === undefined) {
        this.tableU32[base + 24] = 0; // invalid bounds -> conservatively visible
        continue;
      }

      const existingSlot = this.objectSlotById.get(objId);
      const wOff = src.worldOffset;
      if (!resetHzb && existingSlot !== undefined) {
        const pOff = existingSlot * 16;
        for (let k = 0; k < 16; k++) {
          this.tableF32[base + k] = this.committedPrevWorlds[pOff + k] as number;
        }
      } else {
        for (let k = 0; k < 16; k++) {
          this.tableF32[base + k] = src.world[wOff + k] as number;
        }
      }

      this.tableF32[base + 16] = src.boundsMin[0];
      this.tableF32[base + 17] = src.boundsMin[1];
      this.tableF32[base + 18] = src.boundsMin[2];
      this.tableF32[base + 19] = 0;
      this.tableF32[base + 20] = src.boundsMax[0];
      this.tableF32[base + 21] = src.boundsMax[1];
      this.tableF32[base + 22] = src.boundsMax[2];
      this.tableF32[base + 23] = 0;
      let flags = OCCLUSION_BOUNDS_FLAG_VALID;
      if (src.frustumCulled) flags |= OCCLUSION_BOUNDS_FLAG_FRUSTUM_CULLED;
      if (src.bypassOcclusion === true) flags |= OCCLUSION_BOUNDS_FLAG_BYPASS_OCCLUSION;
      this.tableU32[base + 24] = flags >>> 0;
      this.tableU32[base + 25] = 0;
      this.tableU32[base + 26] = 0;
      this.tableU32[base + 27] = 0;

      const pIdx = this.pendingCount;
      this.pendingObjectIds.push(objId);
      this.pendingRowIndices.push(row);
      const pwOff = pIdx * 16;
      for (let k = 0; k < 16; k++) {
        this.pendingWorldFloats[pwOff + k] = src.world[wOff + k] as number;
      }
      this.pendingCount = pIdx + 1;
    }

    const byteLength = Math.max(OCCLUSION_BOUNDS_ROW_BYTES, rowCount * OCCLUSION_BOUNDS_ROW_BYTES);
    return {
      bytes: this.tableBytes,
      byteLength,
      rowCount,
      currVp: this.pendingViewProj,
      prevVp: resetHzb ? this.pendingViewProj : this.committedViewProj,
      resetHzb,
    };
  }

  /** Commits the prepared frame's world matrices and camera VP into previous-frame history. */
  commitFrame(): void {
    this.committedViewProj.set(this.pendingViewProj);
    for (let i = 0; i < this.pendingCount; i++) {
      const objId = this.pendingObjectIds[i] as number;
      let slot = this.objectSlotById.get(objId);
      if (slot === undefined) {
        slot = this.freeSlots.length > 0 ? (this.freeSlots.pop() as number) : this.nextSlot++;
        this.objectSlotById.set(objId, slot);
        this.ensurePrevWorldCapacity(slot + 1);
      }
      const dstOff = slot * 16;
      const srcOff = i * 16;
      for (let k = 0; k < 16; k++) {
        this.committedPrevWorlds[dstOff + k] = this.pendingWorldFloats[srcOff + k] as number;
      }
    }
    this.hasCommittedFrame = true;
    this.pendingCount = 0;
    this.pendingObjectIds.length = 0;
    this.pendingRowIndices.length = 0;
  }

  /** Discards uncommitted frame state (e.g. failed submit), leaving prior history intact. */
  discardPreparedFrame(): void {
    this.pendingCount = 0;
    this.pendingObjectIds.length = 0;
    this.pendingRowIndices.length = 0;
  }

  /** Resets temporal history (e.g. on resize, camera cut, device recovery, or `trimPoolTextures()`). */
  resetHistory(): void {
    this.hasCommittedFrame = false;
    this.discardPreparedFrame();
  }

  clear(): void {
    this.resetHistory();
    this.objectSlotById.clear();
    this.freeSlots.length = 0;
    this.nextSlot = 0;
  }
}

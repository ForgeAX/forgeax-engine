/**
 * Universal chunked NativeSlab pool for O(N) high-frequency numeric tables.
 *
 * Mirrors Rust `kernel-core/src/slab.rs` layout and semantics bit-for-bit:
 * - Fixed 128 KiB append-only chunks (existing TypedArray subarray views never relocate).
 * - O(1) free-list slot recycling with detach-on-free semantics.
 * - Per-slot dirty bitset for O(dirty) hierarchy propagation and zero-copy FXK1 delta flushing.
 *
 * Shared by both `@forgeax/engine-three` (Object3D.matrixWorld / Skeleton) and
 * `@forgeax/engine-render` (ECS LocalTransform / GlobalTransform / Hierarchy / BoneMatrices).
 */

export const SLAB_CHUNK_BYTES = 128 * 1024;
export const INVALID_SLAB_SLOT = 0xffff_ffff;

/** 48 B local TRS row = 12 f32/u32 lanes: [px,py,pz,pad, rx,ry,rz,rw, sx,sy,sz,flags]. */
export const LOCAL_TRS_FLOATS = 12;
/** 64 B column-major mat4x4<f32> = 16 f32 lanes. */
export const MAT4_FLOATS = 16;

export interface SlabTransformFlushTarget {
  setTransforms(objectIds: Uint32Array, matrices: Float32Array, count: number): void;
}

export class Float32SlabTable {
  readonly strideFloats: number;
  readonly slotsPerChunk: number;
  private readonly chunks: Float32Array[] = [];
  private aliveBits = new Uint32Array(0);
  private dirtyBits = new Uint32Array(0);
  private readonly freeSlots: number[] = [];
  private highWater = 0;
  private liveCount = 0;

  constructor(strideFloats: number) {
    if (strideFloats <= 0) {
      throw new RangeError(`Float32SlabTable strideFloats must be > 0, got ${strideFloats}`);
    }
    this.strideFloats = strideFloats;
    this.slotsPerChunk = Math.max(64, Math.floor(SLAB_CHUNK_BYTES / (strideFloats * 4)));
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get count(): number {
    return this.liveCount;
  }

  get capacityHighWater(): number {
    return this.highWater;
  }

  private ensureSlotCapacity(slot: number): void {
    const neededChunks = Math.floor(slot / this.slotsPerChunk) + 1;
    while (this.chunks.length < neededChunks) {
      this.chunks.push(new Float32Array(this.slotsPerChunk * this.strideFloats));
    }
    const neededWords = Math.ceil((this.chunks.length * this.slotsPerChunk) / 32);
    if (this.aliveBits.length < neededWords) {
      const nextAlive = new Uint32Array(neededWords);
      nextAlive.set(this.aliveBits);
      this.aliveBits = nextAlive;
      const nextDirty = new Uint32Array(neededWords);
      nextDirty.set(this.dirtyBits);
      this.dirtyBits = nextDirty;
    }
  }

  alloc(): number {
    const slot = this.freeSlots.length > 0 ? (this.freeSlots.pop() as number) : this.highWater++;
    this.ensureSlotCapacity(slot);
    const word = slot >>> 5;
    const mask = 1 << (slot & 31);
    this.aliveBits[word] = (this.aliveBits[word] ?? 0) | mask;
    this.dirtyBits[word] = (this.dirtyBits[word] ?? 0) | mask;
    this.liveCount += 1;
    return slot;
  }

  ensureSlot(slot: number): void {
    this.ensureSlotCapacity(slot);
    if (slot >= this.highWater) {
      this.highWater = slot + 1;
    }
    const word = slot >>> 5;
    const mask = 1 << (slot & 31);
    const prevAlive = this.aliveBits[word] ?? 0;
    if ((prevAlive & mask) === 0) {
      this.aliveBits[word] = prevAlive | mask;
      this.liveCount += 1;
    }
    this.dirtyBits[word] = (this.dirtyBits[word] ?? 0) | mask;
  }

  free(slot: number): boolean {
    if (slot < 0 || slot >= this.highWater) return false;
    const word = slot >>> 5;
    const mask = 1 << (slot & 31);
    const prevAlive = this.aliveBits[word] ?? 0;
    if ((prevAlive & mask) === 0) return false;
    this.aliveBits[word] = prevAlive & ~mask;
    this.dirtyBits[word] = (this.dirtyBits[word] ?? 0) & ~mask;
    const view = this.view(slot);
    view.fill(0);
    this.freeSlots.push(slot);
    this.liveCount -= 1;
    return true;
  }

  isAlive(slot: number): boolean {
    if (slot < 0 || slot >= this.highWater) return false;
    return ((this.aliveBits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0;
  }

  isDirty(slot: number): boolean {
    if (slot < 0 || slot >= this.highWater) return false;
    return ((this.dirtyBits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0;
  }

  markDirty(slot: number): void {
    if (this.isAlive(slot)) {
      const word = slot >>> 5;
      this.dirtyBits[word] = (this.dirtyBits[word] ?? 0) | (1 << (slot & 31));
    }
  }

  clearDirty(slot: number): void {
    const word = slot >>> 5;
    if (word < this.dirtyBits.length) {
      this.dirtyBits[word] = (this.dirtyBits[word] ?? 0) & ~(1 << (slot & 31));
    }
  }

  clearAllDirty(): void {
    this.dirtyBits.fill(0);
  }

  /**
   * Returns a stable zero-copy `Float32Array` subarray view for `slot`.
   * Because chunks are append-only, this view remains valid until `free(slot)`.
   */
  view(slot: number): Float32Array {
    const ci = Math.floor(slot / this.slotsPerChunk);
    const offset = (slot - ci * this.slotsPerChunk) * this.strideFloats;
    const chunk = this.chunks[ci];
    if (chunk === undefined) {
      throw new RangeError(`Float32SlabTable chunk ${ci} out of bounds for slot ${slot}`);
    }
    return chunk.subarray(offset, offset + this.strideFloats);
  }

  chunk(chunkIndex: number): Float32Array {
    const chunk = this.chunks[chunkIndex];
    if (chunk === undefined) {
      throw new RangeError(`Float32SlabTable chunk ${chunkIndex} out of bounds`);
    }
    return chunk;
  }

  forEachDirtySlot(fn: (slot: number, chunk: Float32Array, floatOffset: number) => void): void {
    const words = this.dirtyBits.length;
    const spc = this.slotsPerChunk;
    const stride = this.strideFloats;
    for (let w = 0; w < words; w += 1) {
      let bits = ((this.dirtyBits[w] ?? 0) & (this.aliveBits[w] ?? 0)) >>> 0;
      this.dirtyBits[w] = 0;
      if (bits === 0) {
        continue;
      }
      const base = w << 5;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const tz = 31 - Math.clz32(lsb);
        const slot = base + tz;
        const ci = Math.floor(slot / spc);
        const chunk = this.chunks[ci];
        if (chunk !== undefined) {
          const floatOffset = (slot - ci * spc) * stride;
          fn(slot, chunk, floatOffset);
        }
        bits ^= lsb;
      }
    }
  }
}

/**
 * Unified 4-table SceneSlabSet matching Rust `kernel-core::slab::SceneSlabs`.
 */
export class SceneSlabSet {
  readonly localTransforms = new Float32SlabTable(LOCAL_TRS_FLOATS);
  readonly globalTransforms = new Float32SlabTable(MAT4_FLOATS);
  readonly boneMatrices = new Float32SlabTable(MAT4_FLOATS);

  private parentSlots = new Uint32Array(0);
  private slotObjectIds = new Uint32Array(0);
  private topoOrder = new Uint32Array(0);
  private topoLen = 0;
  private hierarchyDirty = false;
  private scratchIds = new Uint32Array(256);
  private scratchMats = new Float32Array(256 * 16);
  private readonly tmpLocal = new Float32Array(16);

  private ensureMetaCapacity(slot: number): void {
    if (slot < this.parentSlots.length) return;
    let nextCap = Math.max(256, this.parentSlots.length * 2);
    while (nextCap <= slot) nextCap *= 2;
    const nextParents = new Uint32Array(nextCap);
    nextParents.fill(INVALID_SLAB_SLOT);
    nextParents.set(this.parentSlots);
    this.parentSlots = nextParents;
    const nextObjs = new Uint32Array(nextCap);
    nextObjs.set(this.slotObjectIds);
    this.slotObjectIds = nextObjs;
  }

  allocTransformSlot(objectId = 0, parentSlot = INVALID_SLAB_SLOT): number {
    const slot = this.globalTransforms.alloc();
    this.localTransforms.ensureSlot(slot);
    this.ensureMetaCapacity(slot);
    const l = this.localTransforms.view(slot);
    l[0] = 0;
    l[1] = 0;
    l[2] = 0;
    l[3] = 0;
    l[4] = 0;
    l[5] = 0;
    l[6] = 0;
    l[7] = 1;
    l[8] = 1;
    l[9] = 1;
    l[10] = 1;
    l[11] = 0;
    const g = this.globalTransforms.view(slot);
    g.fill(0);
    g[0] = 1;
    g[5] = 1;
    g[10] = 1;
    g[15] = 1;
    this.parentSlots[slot] = parentSlot >>> 0;
    this.slotObjectIds[slot] = objectId >>> 0;
    this.hierarchyDirty = true;
    return slot;
  }

  freeTransformSlot(slot: number): void {
    this.localTransforms.free(slot);
    this.globalTransforms.free(slot);
    if (slot < this.parentSlots.length) {
      this.parentSlots[slot] = INVALID_SLAB_SLOT;
      this.slotObjectIds[slot] = 0;
    }
    this.hierarchyDirty = true;
  }

  bindSlotObject(slot: number, objectId: number): void {
    this.ensureMetaCapacity(slot);
    this.slotObjectIds[slot] = objectId >>> 0;
  }

  setParent(slot: number, parentSlot: number): void {
    this.ensureMetaCapacity(slot);
    const p = parentSlot >>> 0;
    if (this.parentSlots[slot] !== p) {
      this.parentSlots[slot] = p;
      this.hierarchyDirty = true;
      this.localTransforms.markDirty(slot);
    }
  }

  setLocalTrs(
    slot: number,
    px: number,
    py: number,
    pz: number,
    rx = 0,
    ry = 0,
    rz = 0,
    rw = 1,
    sx = 1,
    sy = 1,
    sz = 1,
  ): void {
    const l = this.localTransforms.view(slot);
    l[0] = px;
    l[1] = py;
    l[2] = pz;
    l[4] = rx;
    l[5] = ry;
    l[6] = rz;
    l[7] = rw;
    l[8] = sx;
    l[9] = sy;
    l[10] = sz;
    this.localTransforms.markDirty(slot);
  }

  private computeSlotDepth(slot: number, hw: number): number {
    let d = 0;
    let cur = this.parentSlots[slot] ?? INVALID_SLAB_SLOT;
    while (cur !== INVALID_SLAB_SLOT && cur < hw && this.globalTransforms.isAlive(cur) && d < 255) {
      d += 1;
      cur = this.parentSlots[cur] ?? INVALID_SLAB_SLOT;
    }
    return d;
  }

  private bucketSortTopoOrder(
    alive: Uint32Array,
    aliveCount: number,
    depths: Uint16Array,
    maxDepth: number,
  ): void {
    const counts = new Uint32Array(maxDepth + 1);
    for (let i = 0; i < aliveCount; i += 1) {
      const d = depths[alive[i] ?? 0] ?? 0;
      counts[d] = (counts[d] ?? 0) + 1;
    }
    const offsets = new Uint32Array(maxDepth + 1);
    let acc = 0;
    for (let d = 0; d <= maxDepth; d += 1) {
      offsets[d] = acc;
      acc += counts[d] ?? 0;
    }
    for (let i = 0; i < aliveCount; i += 1) {
      const slot = alive[i] ?? 0;
      const d = depths[slot] ?? 0;
      const dst = offsets[d] ?? 0;
      offsets[d] = dst + 1;
      this.topoOrder[dst] = slot;
    }
  }

  private rebuildTopoOrder(): void {
    const hw = this.globalTransforms.capacityHighWater;
    const live = this.globalTransforms.count;
    if (this.topoOrder.length < live) {
      this.topoOrder = new Uint32Array(Math.max(live, 64));
    }
    if (live === 0) {
      this.topoLen = 0;
      this.hierarchyDirty = false;
      return;
    }
    const depths = new Uint16Array(hw);
    const alive = new Uint32Array(live);
    let aliveCount = 0;
    let maxDepth = 0;
    for (let slot = 0; slot < hw; slot += 1) {
      if (!this.globalTransforms.isAlive(slot)) continue;
      alive[aliveCount++] = slot;
      const d = this.computeSlotDepth(slot, hw);
      depths[slot] = d;
      if (d > maxDepth) maxDepth = d;
    }
    this.bucketSortTopoOrder(alive, aliveCount, depths, maxDepth);
    this.topoLen = aliveCount;
    this.hierarchyDirty = false;
  }

  /**
   * Pure-TS reference hierarchy propagation matching Rust `SceneSlabs::propagate_hierarchy_transforms`.
   * Marks only actually changed global transform slots dirty.
   */
  propagateHierarchy(): number {
    if (this.hierarchyDirty) {
      this.rebuildTopoOrder();
    }
    let updated = 0;
    const tmp = this.tmpLocal;
    for (let i = 0; i < this.topoLen; i += 1) {
      const slot = this.topoOrder[i] ?? 0;
      const parent = this.parentSlots[slot] ?? INVALID_SLAB_SLOT;
      const parentDirty = parent !== INVALID_SLAB_SLOT && this.globalTransforms.isDirty(parent);
      const localDirty = this.localTransforms.isDirty(slot);
      if (!localDirty && !parentDirty) continue;

      const l = this.localTransforms.view(slot);
      composeTrsInto(l, tmp);
      this.localTransforms.clearDirty(slot);

      const g = this.globalTransforms.view(slot);
      if (parent !== INVALID_SLAB_SLOT) {
        const pg = this.globalTransforms.view(parent);
        mulMat4Into(pg, tmp, g);
      } else {
        g.set(tmp);
      }
      this.globalTransforms.markDirty(slot);
      updated += 1;
    }
    return updated;
  }

  /**
   * Packs only dirty bound `globalTransforms` slots into scratch buffers and flushes once.
   */
  flushDirtyGlobals(target: SlabTransformFlushTarget): number {
    let count = 0;
    this.globalTransforms.forEachDirtySlot((slot, chunk, floatOffset) => {
      const oid = slot < this.slotObjectIds.length ? (this.slotObjectIds[slot] ?? 0) : 0;
      if (oid === 0) return;
      if (count >= this.scratchIds.length) {
        const nextCap = this.scratchIds.length * 2;
        const nextIds = new Uint32Array(nextCap);
        nextIds.set(this.scratchIds);
        this.scratchIds = nextIds;
        const nextMats = new Float32Array(nextCap * 16);
        nextMats.set(this.scratchMats);
        this.scratchMats = nextMats;
      }
      this.scratchIds[count] = oid;
      this.scratchMats.set(chunk.subarray(floatOffset, floatOffset + 16), count * 16);
      count += 1;
    });
    if (count > 0) {
      target.setTransforms(this.scratchIds, this.scratchMats, count);
    }
    return count;
  }
}

function composeTrsInto(l: Float32Array, out: Float32Array): void {
  const x = l[4] ?? 0;
  const y = l[5] ?? 0;
  const z = l[6] ?? 0;
  const w = l[7] ?? 1;
  const sx = l[8] ?? 1;
  const sy = l[9] ?? 1;
  const sz = l[10] ?? 1;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = l[0] ?? 0;
  out[13] = l[1] ?? 0;
  out[14] = l[2] ?? 0;
  out[15] = 1;
}

function mulMat4Into(a: Float32Array, b: Float32Array, out: Float32Array): void {
  for (let col = 0; col < 4; col += 1) {
    const o = col * 4;
    const b0 = b[o] ?? 0;
    const b1 = b[o + 1] ?? 0;
    const b2 = b[o + 2] ?? 0;
    const b3 = b[o + 3] ?? 0;
    for (let row = 0; row < 4; row += 1) {
      out[o + row] =
        (a[row] ?? 0) * b0 +
        (a[row + 4] ?? 0) * b1 +
        (a[row + 8] ?? 0) * b2 +
        (a[row + 12] ?? 0) * b3;
    }
  }
}

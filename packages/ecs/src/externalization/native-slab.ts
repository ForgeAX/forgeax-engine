// Universal 128 KiB chunked 4-table NativeSlab externalization for ECS high-frequency numeric tables:
// LocalTransform (48 B), GlobalTransform (64 B), Hierarchy (16 B: parentSlot, objectId, depth, order), BoneMatrices (64 B).
// Bit-identical with Rust `kernel-core::slab::SceneSlabs` with zero C-ABI expansion.

import { defineResource } from '../resource';
import type { World } from '../world';

export const ECS_SLAB_CHUNK_BYTES = 128 * 1024;
export const ECS_INVALID_SLAB_SLOT = 0xffff_ffff;
export const ECS_LOCAL_TRS_FLOATS = 12;
export const ECS_MAT4_FLOATS = 16;
export const ECS_HIERARCHY_WORDS = 4;

export interface EcsSkinBoneBinding {
  readonly boneTransformSlot: number;
  readonly rootInvSlot: number;
  readonly dstJointIndex: number;
  readonly invBindMatrix: Float32Array;
}

export interface EcsKernelSlabFlushSink {
  slabUpsertNodes(nodes: Uint32Array, count: number): void;
  slabFreeSlots(slots: Uint32Array, count: number): void;
  slabSetLocalTrs(slots: Uint32Array, rows: Float32Array, count: number): void;
  slabComputeSkinJoints?(bindings: readonly EcsSkinBoneBinding[]): void;
}

export class EcsChunkedFloat32Slab {
  readonly strideFloats: number;
  readonly slotsPerChunk: number;
  private readonly chunks: Float32Array[] = [];
  private aliveBits = new Uint32Array(0);
  private dirtyBits = new Uint32Array(0);
  private readonly freeSlots: number[] = [];
  private readonly trackFreeList: boolean;
  private highWater = 0;
  private liveCount = 0;

  constructor(strideFloats: number, trackFreeList = true) {
    if (strideFloats <= 0) throw new RangeError(`strideFloats must be > 0, got ${strideFloats}`);
    this.strideFloats = strideFloats;
    this.trackFreeList = trackFreeList;
    this.slotsPerChunk = Math.max(64, Math.floor(ECS_SLAB_CHUNK_BYTES / (strideFloats * 4)));
  }

  get freeSlotCount(): number {
    return this.freeSlots.length;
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

  private ensureCapacity(slot: number): void {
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
    const popped = this.freeSlots.pop();
    const slot = popped !== undefined ? popped : this.highWater++;
    this.ensureCapacity(slot);
    const w = slot >>> 5;
    const m = 1 << (slot & 31);
    this.aliveBits[w] = (this.aliveBits[w] ?? 0) | m;
    this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) | m;
    this.liveCount += 1;
    return slot;
  }

  ensureSlot(slot: number): void {
    this.ensureCapacity(slot);
    if (slot >= this.highWater) this.highWater = slot + 1;
    const w = slot >>> 5;
    const m = 1 << (slot & 31);
    const aliveWord = this.aliveBits[w] ?? 0;
    if ((aliveWord & m) === 0) {
      this.aliveBits[w] = aliveWord | m;
      this.liveCount += 1;
    }
    this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) | m;
  }

  freeSlotWithoutRecycle(slot: number): boolean {
    if (slot < 0 || slot >= this.highWater) return false;
    const w = slot >>> 5;
    const m = 1 << (slot & 31);
    const aliveWord = this.aliveBits[w] ?? 0;
    if ((aliveWord & m) === 0) return false;
    this.aliveBits[w] = aliveWord & ~m;
    this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) & ~m;
    this.view(slot).fill(0);
    this.liveCount -= 1;
    return true;
  }

  free(slot: number): boolean {
    if (!this.freeSlotWithoutRecycle(slot)) return false;
    if (this.trackFreeList) this.freeSlots.push(slot);
    return true;
  }

  isAlive(slot: number): boolean {
    return (
      slot >= 0 &&
      slot < this.highWater &&
      ((this.aliveBits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0
    );
  }

  isDirty(slot: number): boolean {
    return (
      slot >= 0 &&
      slot < this.highWater &&
      ((this.dirtyBits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0
    );
  }

  markDirty(slot: number): void {
    if (this.isAlive(slot)) {
      const w = slot >>> 5;
      this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) | (1 << (slot & 31));
    }
  }

  clearDirty(slot: number): void {
    const w = slot >>> 5;
    if (w < this.dirtyBits.length) {
      this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) & ~(1 << (slot & 31));
    }
  }

  markAllDirty(): void {
    this.dirtyBits.set(this.aliveBits);
  }

  clearAllDirty(): void {
    this.dirtyBits.fill(0);
  }

  view(slot: number): Float32Array {
    const ci = Math.floor(slot / this.slotsPerChunk);
    const off = (slot - ci * this.slotsPerChunk) * this.strideFloats;
    const chunk = this.chunks[ci];
    if (chunk === undefined) throw new RangeError(`Unallocated slab chunk ${ci} for slot ${slot}`);
    return chunk.subarray(off, off + this.strideFloats);
  }

  copyInto(slot: number, out: Float32Array, dstOffset = 0): boolean {
    if (!this.isAlive(slot)) return false;
    const stride = this.strideFloats;
    if (dstOffset < 0 || dstOffset + stride > out.length) return false;
    const ci = Math.floor(slot / this.slotsPerChunk);
    const chunk = this.chunks[ci];
    if (chunk === undefined) return false;
    const off = (slot - ci * this.slotsPerChunk) * stride;
    for (let i = 0; i < stride; i += 1) {
      out[dstOffset + i] = chunk[off + i] as number;
    }
    return true;
  }

  drainDirty(fn: (slot: number, chunk: Float32Array, floatOffset: number) => void): number {
    let drained = 0;
    const spc = this.slotsPerChunk;
    const stride = this.strideFloats;
    for (let w = 0; w < this.dirtyBits.length; w += 1) {
      let bits = ((this.dirtyBits[w] ?? 0) & (this.aliveBits[w] ?? 0)) >>> 0;
      this.dirtyBits[w] = 0;
      if (bits === 0) continue;
      const base = w << 5;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const slot = base + (31 - Math.clz32(lsb));
        const ci = Math.floor(slot / spc);
        const chunk = this.chunks[ci];
        if (chunk !== undefined) {
          fn(slot, chunk, (slot - ci * spc) * stride);
          drained += 1;
        }
        bits ^= lsb;
      }
    }
    return drained;
  }
}

export class EcsChunkedUint32Slab {
  readonly strideWords: number;
  readonly slotsPerChunk: number;
  private readonly chunks: Uint32Array[] = [];
  private aliveBits = new Uint32Array(0);
  private dirtyBits = new Uint32Array(0);
  private highWater = 0;

  constructor(strideWords: number) {
    this.strideWords = strideWords;
    this.slotsPerChunk = Math.max(64, Math.floor(ECS_SLAB_CHUNK_BYTES / (strideWords * 4)));
  }

  get capacityHighWater(): number {
    return this.highWater;
  }

  isAlive(slot: number): boolean {
    return (
      slot >= 0 &&
      slot < this.highWater &&
      ((this.aliveBits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0
    );
  }

  ensureSlot(slot: number): void {
    const neededChunks = Math.floor(slot / this.slotsPerChunk) + 1;
    while (this.chunks.length < neededChunks) {
      this.chunks.push(new Uint32Array(this.slotsPerChunk * this.strideWords));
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
    if (slot >= this.highWater) this.highWater = slot + 1;
    const w = slot >>> 5;
    const m = 1 << (slot & 31);
    this.aliveBits[w] = (this.aliveBits[w] ?? 0) | m;
    this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) | m;
  }

  free(slot: number): void {
    if (slot < 0 || slot >= this.highWater) return;
    const w = slot >>> 5;
    const m = 1 << (slot & 31);
    this.aliveBits[w] = (this.aliveBits[w] ?? 0) & ~m;
    this.dirtyBits[w] = (this.dirtyBits[w] ?? 0) & ~m;
    this.view(slot).fill(0);
  }

  markAllDirty(): void {
    this.dirtyBits.set(this.aliveBits);
  }

  view(slot: number): Uint32Array {
    const ci = Math.floor(slot / this.slotsPerChunk);
    const off = (slot - ci * this.slotsPerChunk) * this.strideWords;
    const chunk = this.chunks[ci];
    if (chunk === undefined) throw new RangeError(`Unallocated u32 chunk ${ci} for slot ${slot}`);
    return chunk.subarray(off, off + this.strideWords);
  }

  drainDirty(fn: (slot: number, view: Uint32Array) => void): number {
    let drained = 0;
    for (let w = 0; w < this.dirtyBits.length; w += 1) {
      let bits = ((this.dirtyBits[w] ?? 0) & (this.aliveBits[w] ?? 0)) >>> 0;
      this.dirtyBits[w] = 0;
      if (bits === 0) continue;
      const base = w << 5;
      while (bits !== 0) {
        const lsb = bits & -bits;
        const slot = base + (31 - Math.clz32(lsb));
        fn(slot, this.view(slot));
        drained += 1;
        bits ^= lsb;
      }
    }
    return drained;
  }
}

export class EcsNativeSlabSet {
  readonly localTransforms = new EcsChunkedFloat32Slab(ECS_LOCAL_TRS_FLOATS, false);
  readonly globalTransforms = new EcsChunkedFloat32Slab(ECS_MAT4_FLOATS, true);
  readonly hierarchy = new EcsChunkedUint32Slab(ECS_HIERARCHY_WORDS);
  readonly boneMatrices = new EcsChunkedFloat32Slab(ECS_MAT4_FLOATS, false);

  private readonly entityToSlot = new Map<number, number>();
  private readonly freedSlots: number[] = [];
  private readonly skinBindings = new Map<number, EcsSkinBoneBinding[]>();
  private readonly pendingSkinUpdates: EcsSkinBoneBinding[] = [];
  private topologyOrder = new Uint32Array(0);
  private topologyDirty = false;
  private skinDirty = false;
  private scratchUpsertNodes = new Uint32Array(256 * 3);
  private scratchFreeSlots = new Uint32Array(128);
  private scratchTrsSlots = new Uint32Array(256);
  private scratchTrsRows = new Float32Array(256 * ECS_LOCAL_TRS_FLOATS);

  slotOfEntity(entityKey: number): number | undefined {
    return this.entityToSlot.get(entityKey);
  }

  get topologicalOrder(): Uint32Array {
    if (this.topologyDirty) this.rebuildTopologicalOrder();
    return this.topologyOrder;
  }

  private rebuildTopologicalOrder(): void {
    const hw = this.hierarchy.capacityHighWater;
    const buckets: number[][] = [];
    let liveTotal = 0;
    for (let slot = 0; slot < hw; slot += 1) {
      if (!this.hierarchy.isAlive(slot)) continue;
      let depth = 0;
      let cur = this.hierarchy.view(slot)[0] ?? ECS_INVALID_SLAB_SLOT;
      let guard = 0;
      while (cur !== ECS_INVALID_SLAB_SLOT && this.hierarchy.isAlive(cur) && guard < 256) {
        depth += 1;
        cur = this.hierarchy.view(cur)[0] ?? ECS_INVALID_SLAB_SLOT;
        guard += 1;
      }
      const h = this.hierarchy.view(slot);
      h[2] = depth >>> 0;
      let bucket = buckets[depth];
      if (bucket === undefined) {
        bucket = [];
        buckets[depth] = bucket;
      }
      bucket.push(slot);
      liveTotal += 1;
    }
    const order = new Uint32Array(liveTotal);
    let idx = 0;
    for (let d = 0; d < buckets.length; d += 1) {
      const bucket = buckets[d];
      if (bucket === undefined) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const slot = bucket[i] ?? 0;
        order[idx] = slot;
        this.hierarchy.view(slot)[3] = idx >>> 0;
        idx += 1;
      }
    }
    this.topologyOrder = order;
    this.topologyDirty = false;
  }

  ensureEntitySlot(
    entityKey: number,
    objectId?: number,
    parentSlot = ECS_INVALID_SLAB_SLOT,
  ): number {
    const existing = this.entityToSlot.get(entityKey);
    if (existing !== undefined) {
      this.setTopology(existing, parentSlot, objectId);
      return existing;
    }
    const slot = this.globalTransforms.alloc();
    this.localTransforms.ensureSlot(slot);
    this.hierarchy.ensureSlot(slot);
    const l = this.localTransforms.view(slot);
    l.fill(0);
    l[7] = 1;
    l[8] = 1;
    l[9] = 1;
    l[10] = 1;
    const g = this.globalTransforms.view(slot);
    g.fill(0);
    g[0] = 1;
    g[5] = 1;
    g[10] = 1;
    g[15] = 1;
    const h = this.hierarchy.view(slot);
    h[0] = parentSlot >>> 0;
    h[1] = (objectId ?? 0) >>> 0;
    h[2] = 0;
    h[3] = 0;
    this.entityToSlot.set(entityKey, slot);
    this.topologyDirty = true;
    return slot;
  }

  setTopology(slot: number, parentSlot: number, objectId?: number): void {
    const h = this.hierarchy.view(slot);
    const nextParent = parentSlot >>> 0;
    const prevParent = h[0] ?? ECS_INVALID_SLAB_SLOT;
    const prevObj = h[1] ?? 0;
    const nextObj = objectId === undefined ? prevObj : objectId >>> 0;
    if (prevParent !== nextParent || prevObj !== nextObj) {
      this.hierarchy.ensureSlot(slot);
      h[0] = nextParent;
      h[1] = nextObj;
      this.localTransforms.markDirty(slot);
      if (prevParent !== nextParent) this.topologyDirty = true;
    }
  }

  writeLocalTrs(
    slot: number,
    pos: ArrayLike<number>,
    quat: ArrayLike<number>,
    scale: ArrayLike<number>,
  ): void {
    const l = this.localTransforms.view(slot);
    l[0] = pos[0] ?? 0;
    l[1] = pos[1] ?? 0;
    l[2] = pos[2] ?? 0;
    l[3] = 0;
    l[4] = quat[0] ?? 0;
    l[5] = quat[1] ?? 0;
    l[6] = quat[2] ?? 0;
    l[7] = quat[3] ?? 1;
    l[8] = scale[0] ?? 1;
    l[9] = scale[1] ?? 1;
    l[10] = scale[2] ?? 1;
    l[11] = 0;
    this.localTransforms.markDirty(slot);
  }

  removeEntity(entityKey: number): boolean {
    const slot = this.entityToSlot.get(entityKey);
    if (slot === undefined) return false;
    this.entityToSlot.delete(entityKey);
    const oldSkins = this.skinBindings.get(entityKey);
    if (oldSkins !== undefined) {
      for (const b of oldSkins) {
        this.boneMatrices.freeSlotWithoutRecycle(b.dstJointIndex);
        this.pendingSkinUpdates.push({ ...b, boneTransformSlot: ECS_INVALID_SLAB_SLOT });
      }
      this.skinBindings.delete(entityKey);
      this.skinDirty = true;
    }
    this.localTransforms.freeSlotWithoutRecycle(slot);
    this.globalTransforms.free(slot);
    this.hierarchy.free(slot);
    this.freedSlots.push(slot);
    this.topologyDirty = true;
    return true;
  }

  setEntitySkinBindings(entityKey: number, bindings: readonly EcsSkinBoneBinding[]): void {
    const prev = this.skinBindings.get(entityKey);
    if (bindings.length === 0) {
      if (prev !== undefined) {
        for (const b of prev) {
          this.boneMatrices.freeSlotWithoutRecycle(b.dstJointIndex);
          this.pendingSkinUpdates.push({ ...b, boneTransformSlot: ECS_INVALID_SLAB_SLOT });
        }
        this.skinBindings.delete(entityKey);
        this.skinDirty = true;
      }
      return;
    }
    if (prev !== undefined && prev.length > 0) {
      const nextJoints = new Set<number>();
      for (const b of bindings) nextJoints.add(b.dstJointIndex);
      for (const old of prev) {
        if (!nextJoints.has(old.dstJointIndex)) {
          this.boneMatrices.freeSlotWithoutRecycle(old.dstJointIndex);
          this.pendingSkinUpdates.push({ ...old, boneTransformSlot: ECS_INVALID_SLAB_SLOT });
        }
      }
    }
    for (const b of bindings) {
      this.boneMatrices.ensureSlot(b.dstJointIndex);
      this.pendingSkinUpdates.push(b);
    }
    this.skinBindings.set(entityKey, [...bindings]);
    this.skinDirty = true;
  }

  markSkinDirty(): void {
    if (this.skinBindings.size > 0) this.skinDirty = true;
  }

  markAllDirtyForReplay(): void {
    this.hierarchy.markAllDirty();
    this.localTransforms.markAllDirty();
    this.globalTransforms.markAllDirty();
    if (this.skinBindings.size > 0) this.skinDirty = true;
  }

  private propagateDirtyGlobals(
    onObjectWorld?: (objectId: number, world: Float32Array) => void,
  ): void {
    const order = this.topologicalOrder;
    const tmp = SCRATCH_COMPOSE_MAT4;
    for (let i = 0; i < order.length; i += 1) {
      const slot = order[i] ?? 0;
      const h = this.hierarchy.view(slot);
      const parent = h[0] ?? ECS_INVALID_SLAB_SLOT;
      const parentAlive = parent !== ECS_INVALID_SLAB_SLOT && this.hierarchy.isAlive(parent);
      const parentDirty = parentAlive && this.globalTransforms.isDirty(parent);
      if (!this.globalTransforms.isDirty(slot) && !parentDirty) continue;
      composeSlabTrsInto(this.localTransforms.view(slot), tmp);
      const g = this.globalTransforms.view(slot);
      if (parentAlive) {
        mulSlabMat4Into(this.globalTransforms.view(parent), tmp, g);
      } else {
        g.set(tmp);
      }
      this.globalTransforms.markDirty(slot);
      const oid = h[1] ?? 0;
      if (oid > 0 && onObjectWorld !== undefined) onObjectWorld(oid, g);
    }
    this.globalTransforms.clearAllDirty();
  }

  flushToKernel(
    sink: EcsKernelSlabFlushSink,
    onObjectWorld?: (objectId: number, world: Float32Array) => void,
  ): {
    readonly upsertedNodes: number;
    readonly freedSlots: number;
    readonly dirtyLocalRows: number;
    readonly skinJoints: number;
  } {
    if (this.topologyDirty) this.rebuildTopologicalOrder();
    let freedCount = 0;
    if (this.freedSlots.length > 0) {
      freedCount = this.freedSlots.length;
      if (this.scratchFreeSlots.length < freedCount) {
        this.scratchFreeSlots = new Uint32Array(freedCount * 2);
      }
      for (let i = 0; i < freedCount; i += 1) {
        this.scratchFreeSlots[i] = (this.freedSlots[i] ?? 0) >>> 0;
      }
      this.freedSlots.length = 0;
      sink.slabFreeSlots(this.scratchFreeSlots, freedCount);
    }

    let nodeCount = 0;
    this.hierarchy.drainDirty((slot, view) => {
      if ((nodeCount + 1) * 3 > this.scratchUpsertNodes.length) {
        const next = new Uint32Array(this.scratchUpsertNodes.length * 2);
        next.set(this.scratchUpsertNodes);
        this.scratchUpsertNodes = next;
      }
      const o = nodeCount * 3;
      this.scratchUpsertNodes[o] = slot >>> 0;
      this.scratchUpsertNodes[o + 1] = view[0] ?? ECS_INVALID_SLAB_SLOT;
      this.scratchUpsertNodes[o + 2] = view[1] ?? 0;
      this.globalTransforms.markDirty(slot);
      nodeCount += 1;
    });
    if (nodeCount > 0) {
      sink.slabUpsertNodes(this.scratchUpsertNodes, nodeCount);
    }

    let trsCount = 0;
    this.localTransforms.drainDirty((slot, chunk, floatOffset) => {
      if (trsCount >= this.scratchTrsSlots.length) {
        const nextCap = this.scratchTrsSlots.length * 2;
        const nextSlots = new Uint32Array(nextCap);
        nextSlots.set(this.scratchTrsSlots);
        this.scratchTrsSlots = nextSlots;
        const nextRows = new Float32Array(nextCap * ECS_LOCAL_TRS_FLOATS);
        nextRows.set(this.scratchTrsRows);
        this.scratchTrsRows = nextRows;
      }
      this.scratchTrsSlots[trsCount] = slot >>> 0;
      this.scratchTrsRows.set(
        chunk.subarray(floatOffset, floatOffset + ECS_LOCAL_TRS_FLOATS),
        trsCount * ECS_LOCAL_TRS_FLOATS,
      );
      this.globalTransforms.markDirty(slot);
      trsCount += 1;
    });
    if (trsCount > 0) {
      sink.slabSetLocalTrs(this.scratchTrsSlots, this.scratchTrsRows, trsCount);
    }
    if (nodeCount > 0 || trsCount > 0) {
      this.propagateDirtyGlobals(onObjectWorld);
    }

    let skinCount = 0;
    if (this.skinDirty && sink.slabComputeSkinJoints !== undefined) {
      const toSend =
        this.pendingSkinUpdates.length > 0
          ? [...this.pendingSkinUpdates]
          : [...this.skinBindings.values()].flat();
      this.pendingSkinUpdates.length = 0;
      skinCount = toSend.length;
      if (skinCount > 0) sink.slabComputeSkinJoints(toSend);
      this.skinDirty = false;
    }

    return {
      upsertedNodes: nodeCount,
      freedSlots: freedCount,
      dirtyLocalRows: trsCount,
      skinJoints: skinCount,
    };
  }
}

export const ECS_NATIVE_SLAB_RESOURCE = defineResource<EcsNativeSlabSet>('EcsNativeSlabSet');

export function attachWorldNativeSlabs(
  world: World,
  slabs: EcsNativeSlabSet = new EcsNativeSlabSet(),
): EcsNativeSlabSet {
  if (world.hasResource(ECS_NATIVE_SLAB_RESOURCE)) {
    return world.getResource(ECS_NATIVE_SLAB_RESOURCE);
  }
  world.insertResource(ECS_NATIVE_SLAB_RESOURCE, slabs);
  return slabs;
}

export function getWorldNativeSlabs(world: World): EcsNativeSlabSet | undefined {
  return world.hasResource(ECS_NATIVE_SLAB_RESOURCE)
    ? world.getResource(ECS_NATIVE_SLAB_RESOURCE)
    : undefined;
}

const SCRATCH_COMPOSE_MAT4 = new Float32Array(ECS_MAT4_FLOATS);

// Match kernel-core/src/slab.rs at each f32 operation. Rounding only when
// storing a matrix can move the same surface across a depth comparison.
const f32 = Math.fround;

function composeSlabTrsInto(l: Float32Array, out: Float32Array): void {
  const x = l[4] ?? 0;
  const y = l[5] ?? 0;
  const z = l[6] ?? 0;
  const w = l[7] ?? 1;
  const sx = l[8] ?? 1;
  const sy = l[9] ?? 1;
  const sz = l[10] ?? 1;
  const x2 = f32(x + x);
  const y2 = f32(y + y);
  const z2 = f32(z + z);
  const xx = f32(x * x2);
  const xy = f32(x * y2);
  const xz = f32(x * z2);
  const yy = f32(y * y2);
  const yz = f32(y * z2);
  const zz = f32(z * z2);
  const wx = f32(w * x2);
  const wy = f32(w * y2);
  const wz = f32(w * z2);
  out[0] = f32(1 - f32(yy + zz)) * sx;
  out[1] = f32(xy + wz) * sx;
  out[2] = f32(xz - wy) * sx;
  out[3] = 0;
  out[4] = f32(xy - wz) * sy;
  out[5] = f32(1 - f32(xx + zz)) * sy;
  out[6] = f32(yz + wx) * sy;
  out[7] = 0;
  out[8] = f32(xz + wy) * sz;
  out[9] = f32(yz - wx) * sz;
  out[10] = f32(1 - f32(xx + yy)) * sz;
  out[11] = 0;
  out[12] = l[0] ?? 0;
  out[13] = l[1] ?? 0;
  out[14] = l[2] ?? 0;
  out[15] = 1;
}

function mulSlabMat4Into(a: Float32Array, b: Float32Array, out: Float32Array): void {
  for (let col = 0; col < 4; col += 1) {
    const o = col * 4;
    const b0 = b[o] as number;
    const b1 = b[o + 1] as number;
    const b2 = b[o + 2] as number;
    const b3 = b[o + 3] as number;
    for (let row = 0; row < 4; row++) {
      const x = f32((a[row] as number) * b0);
      const y = f32((a[4 + row] as number) * b1);
      const z = f32((a[8 + row] as number) * b2);
      const w = f32((a[12 + row] as number) * b3);
      out[o + row] = f32(f32(x + y) + z) + w;
    }
  }
}

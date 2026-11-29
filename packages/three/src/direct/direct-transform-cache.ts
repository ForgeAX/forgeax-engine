// Single-pass SoA transform propagation cache for ThreeDirectSceneSink.
// Eliminates redundant Three.js `scene.updateMatrixWorld(false)` subtree cascades
// (where an unmoved root with `matrixAutoUpdate=true` forces `multiplyMatrices` on
// all static descendants every frame) without mutating any Three.js object hidden class.

import type { Object3D } from 'three/src/Three.Core.js';

const MAX_DENSE_NODE_ID = 262_144;
const TRS_STRIDE = 10;
// Interleaved Int32 metadata per slot: [epoch, parentId, parentWorldVer, worldVer] (16 bytes = 1 cache line)
const META_STRIDE = 4;

interface RawQuaternionFields {
  /** @internal */
  readonly _x: number;
  /** @internal */
  readonly _y: number;
  /** @internal */
  readonly _z: number;
  /** @internal */
  readonly _w: number;
}

export class DirectTransformCache {
  private readonly slotById: Int32Array = new Int32Array(MAX_DENSE_NODE_ID).fill(-1);
  private readonly overflowSlots = new Map<number, number>();

  private capacity = 1024;
  private nextSlot = 0;
  private readonly freeSlots: number[] = [];

  private nodeTrs = new Float64Array(this.capacity * TRS_STRIDE);
  private nodeMeta = new Int32Array(this.capacity * META_STRIDE);
  private nodeThreeId = new Int32Array(this.capacity);
  private liveSlots = new Int32Array(this.capacity);
  private liveCount = 0;

  private worldVerCounter = 1;
  /** World-matrix version of the most recently synced node. */
  lastWorldVer = 0;

  private ensureCapacity(slot: number): void {
    if (slot < this.capacity) return;
    const nextCap = this.capacity * 2;

    const nextTrs = new Float64Array(nextCap * TRS_STRIDE);
    nextTrs.set(this.nodeTrs);
    this.nodeTrs = nextTrs;

    const nextMeta = new Int32Array(nextCap * META_STRIDE);
    nextMeta.set(this.nodeMeta);
    this.nodeMeta = nextMeta;

    const nextThreeId = new Int32Array(nextCap);
    nextThreeId.set(this.nodeThreeId);
    this.nodeThreeId = nextThreeId;

    const nextLive = new Int32Array(nextCap);
    nextLive.set(this.liveSlots);
    this.liveSlots = nextLive;

    this.capacity = nextCap;
  }

  private allocSlot(threeId: number, epoch: number): number {
    const slot = this.freeSlots.length > 0 ? (this.freeSlots.pop() as number) : this.nextSlot++;
    this.ensureCapacity(slot);
    if (threeId >= 0 && threeId < MAX_DENSE_NODE_ID) {
      this.slotById[threeId] = slot;
    } else {
      this.overflowSlots.set(threeId, slot);
    }
    this.nodeThreeId[slot] = threeId;
    const mBase = slot << 2;
    this.nodeMeta[mBase] = epoch;
    this.nodeMeta[mBase + 1] = -2;
    this.nodeMeta[mBase + 2] = 0;
    this.nodeMeta[mBase + 3] = 0;
    this.liveSlots[this.liveCount++] = slot;
    return slot;
  }

  private nextWorldVer(): number {
    let next = (this.worldVerCounter + 1) | 0;
    if (next === 0) next = 1;
    this.worldVerCounter = next;
    return next;
  }

  /**
   * Synchronizes `obj.matrix` and `obj.matrixWorld` for a single visible node during
   * the fused scene walk. Returns `true` iff `obj.matrixWorld` was updated this frame.
   * Sets `this.lastWorldVer` to the node's current world-matrix version for children.
   */
  syncNode(obj: Object3D, parent: Object3D | null, parentWorldVer: number, epoch: number): boolean {
    const id = obj.id;
    let slot =
      id >= 0 && id < MAX_DENSE_NODE_ID
        ? (this.slotById[id] as number)
        : (this.overflowSlots.get(id) ?? -1);
    let isNew = false;
    if (slot < 0) {
      slot = this.allocSlot(id, epoch);
      isNew = true;
    }
    const meta = this.nodeMeta;
    const mBase = slot << 2;
    meta[mBase] = epoch;

    const parentId = parent !== null ? parent.id : -1;
    const parentChanged =
      isNew || meta[mBase + 1] !== parentId || meta[mBase + 2] !== parentWorldVer;

    if (obj.matrixAutoUpdate) {
      return this.syncAutoUpdateNode(
        obj,
        parent,
        slot,
        mBase,
        parentId,
        parentWorldVer,
        parentChanged,
        isNew,
      );
    }

    if (!parentChanged && !obj.matrixWorldNeedsUpdate) {
      this.lastWorldVer = meta[mBase + 3] as number;
      return false;
    }

    if (obj.matrixWorldAutoUpdate !== false) {
      if (parent === null) {
        obj.matrixWorld.copy(obj.matrix);
      } else {
        obj.matrixWorld.multiplyMatrices(parent.matrixWorld, obj.matrix);
      }
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    const nextVer = this.nextWorldVer();
    meta[mBase + 3] = nextVer;
    this.lastWorldVer = nextVer;
    return true;
  }

  private syncAutoUpdateNode(
    obj: Object3D,
    parent: Object3D | null,
    slot: number,
    mBase: number,
    parentId: number,
    parentWorldVer: number,
    parentChanged: boolean,
    isNew: boolean,
  ): boolean {
    const p = obj.position;
    const q = obj.quaternion as unknown as RawQuaternionFields;
    const s = obj.scale;
    const base = slot * TRS_STRIDE;
    const trs = this.nodeTrs;
    const trsChanged =
      isNew ||
      trs[base] !== p.x ||
      trs[base + 1] !== p.y ||
      trs[base + 2] !== p.z ||
      trs[base + 3] !== q._x ||
      trs[base + 4] !== q._y ||
      trs[base + 5] !== q._z ||
      trs[base + 6] !== q._w ||
      trs[base + 7] !== s.x ||
      trs[base + 8] !== s.y ||
      trs[base + 9] !== s.z;

    const meta = this.nodeMeta;
    if (!trsChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      this.lastWorldVer = meta[mBase + 3] as number;
      return false;
    }

    if (trsChanged) {
      trs[base] = p.x;
      trs[base + 1] = p.y;
      trs[base + 2] = p.z;
      trs[base + 3] = q._x;
      trs[base + 4] = q._y;
      trs[base + 5] = q._z;
      trs[base + 6] = q._w;
      trs[base + 7] = s.x;
      trs[base + 8] = s.y;
      trs[base + 9] = s.z;
    }
    obj.updateMatrix();
    if (obj.matrixWorldAutoUpdate !== false) {
      if (parent === null) {
        obj.matrixWorld.copy(obj.matrix);
      } else {
        obj.matrixWorld.multiplyMatrices(parent.matrixWorld, obj.matrix);
      }
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    const nextVer = this.nextWorldVer();
    meta[mBase + 3] = nextVer;
    this.lastWorldVer = nextVer;
    return true;
  }

  /**
   * Reclaims slots of nodes that were not visited within the recent multi-pass grace window
   * so storage stays bounded while temporary visibility toggles (reflection / AO passes)
   * keep static subtrees warm without matrix recomputation.
   */
  sweepUnvisited(epoch: number, graceEpochs = 4): void {
    const meta = this.nodeMeta;
    const live = this.liveSlots;
    const minKeepEpoch = epoch - graceEpochs;
    let i = this.liveCount;
    while (i > 0) {
      i -= 1;
      const slot = live[i] as number;
      if ((meta[slot << 2] as number) < minKeepEpoch) {
        const threeId = this.nodeThreeId[slot] as number;
        if (threeId >= 0 && threeId < MAX_DENSE_NODE_ID) {
          this.slotById[threeId] = -1;
        } else {
          this.overflowSlots.delete(threeId);
        }
        this.freeSlots.push(slot);
        const lastIdx = --this.liveCount;
        if (i !== lastIdx) {
          live[i] = live[lastIdx] as number;
        }
      }
    }
  }

  dispose(): void {
    for (let i = 0; i < this.liveCount; i++) {
      const slot = this.liveSlots[i] as number;
      const threeId = this.nodeThreeId[slot] as number;
      if (threeId >= 0 && threeId < MAX_DENSE_NODE_ID) {
        this.slotById[threeId] = -1;
      }
    }
    this.overflowSlots.clear();
    this.freeSlots.length = 0;
    this.liveCount = 0;
    this.nextSlot = 0;
  }
}

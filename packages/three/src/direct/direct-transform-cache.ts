// Single-pass SoA transform propagation cache for ThreeDirectSceneSink.
// Eliminates redundant Three.js `scene.updateMatrixWorld(false)` subtree cascades
// (where an unmoved root with `matrixAutoUpdate=true` forces `multiplyMatrices` on
// all static descendants every frame) without mutating any Three.js object hidden class.

import type { Object3D } from 'three/src/Three.Core.js';

const TRS_STRIDE = 10;
const META_STRIDE = 4;
const PAGE_SHIFT = 6;
const PAGE_SIZE = 1 << PAGE_SHIFT;
const PAGE_MASK = PAGE_SIZE - 1;

class TransformPage {
  readonly trs = new Float64Array(PAGE_SIZE * TRS_STRIDE);
  readonly meta = new Int32Array(PAGE_SIZE * META_STRIDE);
  readonly ids: number[] = [];
}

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

const MAX_DENSE_NODE_ID = 262_144;

export class DirectTransformCache {
  private readonly slotById: (number | undefined)[] = [];
  private readonly overflowSlots = new Map<number, number>();

  private readonly pages: TransformPage[] = [];
  private size = 0;

  private worldVerCounter = 1;
  /** World-matrix version of the most recently synced node. */
  lastWorldVer = 0;

  private indexSlot(id: number, slot: number | undefined): void {
    if (id >= 0 && id < MAX_DENSE_NODE_ID) this.slotById[id] = slot;
    else if (slot === undefined) this.overflowSlots.delete(id);
    else this.overflowSlots.set(id, slot);
  }

  private allocSlot(id: number): number {
    const slot = this.size++;
    const local = slot & PAGE_MASK;
    if (local === 0) this.pages.push(new TransformPage());
    const page = this.pages[slot >>> PAGE_SHIFT] as TransformPage;
    page.ids[local] = id;
    this.indexSlot(id, slot);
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
    const previous =
      id >= 0 && id < MAX_DENSE_NODE_ID ? this.slotById[id] : this.overflowSlots.get(id);
    const isNew = previous === undefined;
    const slot = previous ?? this.allocSlot(id);
    const page = this.pages[slot >>> PAGE_SHIFT] as TransformPage;
    const local = slot & PAGE_MASK;
    const meta = page.meta;
    const mBase = local * META_STRIDE;
    meta[mBase] = epoch;

    const parentId = parent !== null ? parent.id : -1;
    const parentChanged =
      isNew || meta[mBase + 1] !== parentId || meta[mBase + 2] !== parentWorldVer;

    const autoUpdate = obj.matrixAutoUpdate;
    // A manually authored local matrix replaces the previously composed TRS.
    if (!autoUpdate) page.trs[local * TRS_STRIDE] = Number.NaN;
    const trsChanged = autoUpdate && this.updateTrs(obj, page.trs, local * TRS_STRIDE, isNew);
    if (!trsChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      this.lastWorldVer = meta[mBase + 3] as number;
      return false;
    }
    if (autoUpdate) obj.updateMatrix();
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

  private updateTrs(obj: Object3D, trs: Float64Array, base: number, isNew: boolean): boolean {
    const p = obj.position;
    const q = obj.quaternion as unknown as RawQuaternionFields;
    const s = obj.scale;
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
    return trsChanged;
  }

  /**
   * Reclaims slots of nodes that were not visited within the recent multi-pass grace window
   * so storage stays bounded while temporary visibility toggles (reflection / AO passes)
   * keep static subtrees warm without matrix recomputation.
   */
  sweepUnvisited(epoch: number, graceEpochs = 4): void {
    const minEpoch = epoch - graceEpochs;
    for (let slot = this.size - 1; slot >= 0; slot--) {
      const page = this.pages[slot >>> PAGE_SHIFT] as TransformPage;
      const local = slot & PAGE_MASK;
      if ((page.meta[local * META_STRIDE] as number) >= minEpoch) continue;
      this.indexSlot(page.ids[local] as number, undefined);
      const tail = --this.size;
      const last = this.pages[tail >>> PAGE_SHIFT] as TransformPage;
      const lastLocal = tail & PAGE_MASK;
      if (tail !== slot) {
        const id = last.ids[lastLocal] as number;
        this.indexSlot(id, slot);
        page.ids[local] = id;
        for (let k = 0; k < META_STRIDE; k++)
          page.meta[local * META_STRIDE + k] = last.meta[lastLocal * META_STRIDE + k] as number;
        for (let k = 0; k < TRS_STRIDE; k++)
          page.trs[local * TRS_STRIDE + k] = last.trs[lastLocal * TRS_STRIDE + k] as number;
      }
      last.ids.pop();
      if (lastLocal === 0) this.pages.pop();
    }
  }

  dispose(): void {
    this.slotById.length = this.pages.length = this.size = 0;
    this.overflowSlots.clear();
  }
}

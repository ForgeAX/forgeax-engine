// Single-pass SoA transform propagation cache for ThreeDirectSceneSink.
// Eliminates redundant Three.js `scene.updateMatrixWorld(false)` subtree cascades
// (where an unmoved root with `matrixAutoUpdate=true` forces `multiplyMatrices` on
// all static descendants every frame) without mutating any Three.js object hidden class.

import { Object3D } from 'three/src/Three.Core.js';

const TRS_STRIDE = 10;
const META_STRIDE = 4;
const PAGE_SHIFT = 6;
const PAGE_SIZE = 1 << PAGE_SHIFT;
const PAGE_MASK = PAGE_SIZE - 1;
const DEFAULT_UPDATE_MATRIX = Object3D.prototype.updateMatrix;

class TransformPage {
  readonly trs = new Float64Array(PAGE_SIZE * TRS_STRIDE);
  readonly meta = new Int32Array(PAGE_SIZE * META_STRIDE);
  readonly manualLocal: (Float64Array | undefined)[] = new Array<Float64Array | undefined>(
    PAGE_SIZE,
  );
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

interface Vec3Fields {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface FastTransformObject3D extends Object3D {
  readonly isCamera?: boolean;
  readonly isSkinnedMesh?: boolean;
}

function isAffineMat4(e: ArrayLike<number>): boolean {
  return e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1;
}

function composeAndMulAffine(
  me: number[],
  pe: ArrayLike<number>,
  we: number[],
  p: Vec3Fields,
  q: RawQuaternionFields,
  s: Vec3Fields,
): void {
  const x = q._x;
  const y = q._y;
  const z = q._z;
  const w = q._w;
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
  const sx = s.x;
  const sy = s.y;
  const sz = s.z;
  const b00 = (1 - (yy + zz)) * sx;
  const b10 = (xy + wz) * sx;
  const b20 = (xz - wy) * sx;
  const b01 = (xy - wz) * sy;
  const b11 = (1 - (xx + zz)) * sy;
  const b21 = (yz + wx) * sy;
  const b02 = (xz + wy) * sz;
  const b12 = (yz - wx) * sz;
  const b22 = (1 - (xx + yy)) * sz;
  const px = p.x;
  const py = p.y;
  const pz = p.z;

  me[0] = b00;
  me[1] = b10;
  me[2] = b20;
  me[3] = 0;
  me[4] = b01;
  me[5] = b11;
  me[6] = b21;
  me[7] = 0;
  me[8] = b02;
  me[9] = b12;
  me[10] = b22;
  me[11] = 0;
  me[12] = px;
  me[13] = py;
  me[14] = pz;
  me[15] = 1;

  const a00 = pe[0] as number;
  const a10 = pe[1] as number;
  const a20 = pe[2] as number;
  const a01 = pe[4] as number;
  const a11 = pe[5] as number;
  const a21 = pe[6] as number;
  const a02 = pe[8] as number;
  const a12 = pe[9] as number;
  const a22 = pe[10] as number;

  we[0] = a00 * b00 + a01 * b10 + a02 * b20;
  we[1] = a10 * b00 + a11 * b10 + a12 * b20;
  we[2] = a20 * b00 + a21 * b10 + a22 * b20;
  we[3] = 0;

  we[4] = a00 * b01 + a01 * b11 + a02 * b21;
  we[5] = a10 * b01 + a11 * b11 + a12 * b21;
  we[6] = a20 * b01 + a21 * b11 + a22 * b21;
  we[7] = 0;

  we[8] = a00 * b02 + a01 * b12 + a02 * b22;
  we[9] = a10 * b02 + a11 * b12 + a12 * b22;
  we[10] = a20 * b02 + a21 * b12 + a22 * b22;
  we[11] = 0;

  we[12] = a00 * px + a01 * py + a02 * pz + (pe[12] as number);
  we[13] = a10 * px + a11 * py + a12 * pz + (pe[13] as number);
  we[14] = a20 * px + a21 * py + a22 * pz + (pe[14] as number);
  we[15] = 1;
}

function multiplyAffineMat4(out: number[], a: ArrayLike<number>, b: ArrayLike<number>): void {
  const a00 = a[0] as number;
  const a10 = a[1] as number;
  const a20 = a[2] as number;
  const a01 = a[4] as number;
  const a11 = a[5] as number;
  const a21 = a[6] as number;
  const a02 = a[8] as number;
  const a12 = a[9] as number;
  const a22 = a[10] as number;

  const b00 = b[0] as number;
  const b10 = b[1] as number;
  const b20 = b[2] as number;
  const b01 = b[4] as number;
  const b11 = b[5] as number;
  const b21 = b[6] as number;
  const b02 = b[8] as number;
  const b12 = b[9] as number;
  const b22 = b[10] as number;
  const b03 = b[12] as number;
  const b13 = b[13] as number;
  const b23 = b[14] as number;

  out[0] = a00 * b00 + a01 * b10 + a02 * b20;
  out[1] = a10 * b00 + a11 * b10 + a12 * b20;
  out[2] = a20 * b00 + a21 * b10 + a22 * b20;
  out[3] = 0;

  out[4] = a00 * b01 + a01 * b11 + a02 * b21;
  out[5] = a10 * b01 + a11 * b11 + a12 * b21;
  out[6] = a20 * b01 + a21 * b11 + a22 * b21;
  out[7] = 0;

  out[8] = a00 * b02 + a01 * b12 + a02 * b22;
  out[9] = a10 * b02 + a11 * b12 + a12 * b22;
  out[10] = a20 * b02 + a21 * b12 + a22 * b22;
  out[11] = 0;

  out[12] = a00 * b03 + a01 * b13 + a02 * b23 + (a[12] as number);
  out[13] = a10 * b03 + a11 * b13 + a12 * b23 + (a[13] as number);
  out[14] = a20 * b03 + a21 * b13 + a22 * b23 + (a[14] as number);
  out[15] = 1;
}

function propagateFallbackWorld(obj: Object3D, parent: Object3D | null): void {
  if (obj.matrixWorldAutoUpdate === false) return;
  if (parent === null) {
    obj.matrixWorld.copy(obj.matrix);
    return;
  }
  const pe = parent.matrixWorld.elements;
  const me = obj.matrix.elements;
  if (isAffineMat4(pe) && isAffineMat4(me)) {
    multiplyAffineMat4(obj.matrixWorld.elements, pe, me);
    return;
  }
  obj.matrixWorld.multiplyMatrices(parent.matrixWorld, obj.matrix);
}

function trsDiffers(
  trs: Float64Array,
  tBase: number,
  p: { readonly x: number; readonly y: number; readonly z: number },
  q: RawQuaternionFields,
  s: { readonly x: number; readonly y: number; readonly z: number },
): boolean {
  return (
    trs[tBase + 3] !== q._x ||
    trs[tBase + 4] !== q._y ||
    trs[tBase + 5] !== q._z ||
    trs[tBase + 6] !== q._w ||
    trs[tBase] !== p.x ||
    trs[tBase + 1] !== p.y ||
    trs[tBase + 2] !== p.z ||
    trs[tBase + 7] !== s.x ||
    trs[tBase + 8] !== s.y ||
    trs[tBase + 9] !== s.z
  );
}

function updateAutoWorldTransform(
  obj: Object3D,
  fast: FastTransformObject3D,
  parent: Object3D | null,
  p: { readonly x: number; readonly y: number; readonly z: number },
  q: RawQuaternionFields,
  s: { readonly x: number; readonly y: number; readonly z: number },
  trsChanged: boolean,
): void {
  const canFast = obj.updateMatrix === DEFAULT_UPDATE_MATRIX && fast.pivot == null;
  if (canFast && parent !== null && obj.matrixWorldAutoUpdate !== false) {
    const pe = parent.matrixWorld.elements;
    if (isAffineMat4(pe)) {
      if (trsChanged || obj.matrixWorldNeedsUpdate) {
        composeAndMulAffine(obj.matrix.elements, pe, obj.matrixWorld.elements, p, q, s);
      } else {
        multiplyAffineMat4(obj.matrixWorld.elements, pe, obj.matrix.elements);
      }
      return;
    }
    obj.updateMatrix();
    obj.matrixWorld.multiplyMatrices(parent.matrixWorld, obj.matrix);
    return;
  }
  if (!canFast || trsChanged || obj.matrixWorldNeedsUpdate) {
    obj.updateMatrix();
  }
  propagateFallbackWorld(obj, parent);
}

const MAX_DENSE_NODE_ID = 262_144;

function manualMatrixElementsDiffer(
  saved: ArrayLike<number>,
  elements: ArrayLike<number>,
): boolean {
  return (
    saved[12] !== elements[12] ||
    saved[13] !== elements[13] ||
    saved[14] !== elements[14] ||
    saved[0] !== elements[0] ||
    saved[5] !== elements[5] ||
    saved[10] !== elements[10] ||
    saved[1] !== elements[1] ||
    saved[2] !== elements[2] ||
    saved[4] !== elements[4] ||
    saved[6] !== elements[6] ||
    saved[8] !== elements[8] ||
    saved[9] !== elements[9] ||
    saved[3] !== elements[3] ||
    saved[7] !== elements[7] ||
    saved[11] !== elements[11] ||
    saved[15] !== elements[15]
  );
}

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
    page.manualLocal[local] = undefined;
    this.indexSlot(id, slot);
    return slot;
  }

  private manualLocalMatrixChanged(
    page: TransformPage,
    local: number,
    elements: ArrayLike<number>,
  ): boolean {
    let saved = page.manualLocal[local];
    if (saved === undefined) {
      saved = new Float64Array(16);
      for (let k = 0; k < 16; k++) saved[k] = elements[k] as number;
      page.manualLocal[local] = saved;
      return true;
    }
    let changed = false;
    for (let k = 0; k < 16; k++) {
      const v = elements[k] as number;
      if (saved[k] !== v) {
        saved[k] = v;
        changed = true;
      }
    }
    return changed;
  }

  private updateDerivedWorldMatrices(obj: Object3D): void {
    if ((obj as FastTransformObject3D).isCamera === true) {
      const cam = obj as Object3D & {
        readonly matrixWorldInverse: {
          copy: (m: Object3D['matrixWorld']) => { invert: () => void };
        };
      };
      cam.matrixWorldInverse.copy(obj.matrixWorld).invert();
    }
    if ((obj as FastTransformObject3D).isSkinnedMesh === true) {
      const skinned = obj as Object3D & {
        readonly bindMode?: string;
        readonly bindMatrix: Object3D['matrixWorld'];
        readonly bindMatrixInverse: {
          copy: (m: Object3D['matrixWorld']) => { invert: () => void };
        };
      };
      if (skinned.bindMode === 'attached') {
        skinned.bindMatrixInverse.copy(obj.matrixWorld).invert();
      } else if (skinned.bindMode === 'detached') {
        skinned.bindMatrixInverse.copy(skinned.bindMatrix).invert();
      }
    }
  }

  private syncManualNode(
    obj: Object3D,
    parent: Object3D | null,
    page: TransformPage,
    local: number,
    meta: Int32Array,
    mBase: number,
    parentId: number,
    parentWorldVer: number,
    parentChanged: boolean,
  ): boolean {
    const tBase = local * TRS_STRIDE;
    // Recompose from TRS if this object later switches back to automatic matrices.
    if (!Number.isNaN(page.trs[tBase])) page.trs[tBase] = Number.NaN;
    const autoWorld = obj.matrixWorldAutoUpdate !== false;
    let manualLocalChanged = false;
    if (autoWorld) {
      const elements = obj.matrix.elements;
      const saved = page.manualLocal[local];
      if (saved !== undefined) {
        if (manualMatrixElementsDiffer(saved, elements)) {
          for (let k = 0; k < 16; k++) saved[k] = elements[k] as number;
          manualLocalChanged = true;
        }
      } else {
        manualLocalChanged = this.manualLocalMatrixChanged(page, local, elements);
      }
    }
    if (!manualLocalChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      this.lastWorldVer = meta[mBase + 3] as number;
      return false;
    }
    propagateFallbackWorld(obj, parent);
    if (autoWorld) {
      const fast = obj as FastTransformObject3D;
      if (fast.isCamera === true || fast.isSkinnedMesh === true) {
        this.updateDerivedWorldMatrices(obj);
      }
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    let nextVer = (this.worldVerCounter + 1) | 0;
    if (nextVer === 0) nextVer = 1;
    this.worldVerCounter = nextVer;
    meta[mBase + 3] = nextVer;
    this.lastWorldVer = nextVer;
    return true;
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
    const mBase = local << 2;
    meta[mBase] = epoch;

    const parentId = parent !== null ? parent.id : -1;
    const parentChanged =
      isNew || meta[mBase + 1] !== parentId || meta[mBase + 2] !== parentWorldVer;

    if (!obj.matrixAutoUpdate) {
      return this.syncManualNode(
        obj,
        parent,
        page,
        local,
        meta,
        mBase,
        parentId,
        parentWorldVer,
        parentChanged,
      );
    }

    const p = obj.position;
    const q = obj.quaternion as unknown as RawQuaternionFields;
    const s = obj.scale;
    const trs = page.trs;
    const tBase = local * TRS_STRIDE;

    const trsChanged = isNew || trsDiffers(trs, tBase, p, q, s);

    if (!trsChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      this.lastWorldVer = meta[mBase + 3] as number;
      return false;
    }

    if (trsChanged) {
      if (Number.isNaN(trs[tBase])) {
        page.manualLocal[local] = undefined;
      }
      trs[tBase] = p.x;
      trs[tBase + 1] = p.y;
      trs[tBase + 2] = p.z;
      trs[tBase + 3] = q._x;
      trs[tBase + 4] = q._y;
      trs[tBase + 5] = q._z;
      trs[tBase + 6] = q._w;
      trs[tBase + 7] = s.x;
      trs[tBase + 8] = s.y;
      trs[tBase + 9] = s.z;
    }

    const fast = obj as FastTransformObject3D;
    updateAutoWorldTransform(obj, fast, parent, p, q, s, trsChanged);

    if (
      obj.matrixWorldAutoUpdate !== false &&
      (fast.isCamera === true || fast.isSkinnedMesh === true)
    ) {
      this.updateDerivedWorldMatrices(obj);
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    let nextVer = (this.worldVerCounter + 1) | 0;
    if (nextVer === 0) nextVer = 1;
    this.worldVerCounter = nextVer;
    meta[mBase + 3] = nextVer;
    this.lastWorldVer = nextVer;
    return true;
  }

  /** Returns the positive world-matrix version if `obj` was auto-synced at `epoch`, else 0. */
  getTrackedWorldVer(obj: Object3D, epoch: number): number {
    if (!obj.matrixAutoUpdate || obj.matrixWorldAutoUpdate === false) return 0;
    const id = obj.id;
    const slot = id >= 0 && id < MAX_DENSE_NODE_ID ? this.slotById[id] : this.overflowSlots.get(id);
    if (slot === undefined) return 0;
    const page = this.pages[slot >>> PAGE_SHIFT] as TransformPage;
    const mBase = (slot & PAGE_MASK) * META_STRIDE;
    return page.meta[mBase] === epoch ? (page.meta[mBase + 3] as number) : 0;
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
        page.manualLocal[local] = last.manualLocal[lastLocal];
        for (let k = 0; k < META_STRIDE; k++)
          page.meta[local * META_STRIDE + k] = last.meta[lastLocal * META_STRIDE + k] as number;
        for (let k = 0; k < TRS_STRIDE; k++)
          page.trs[local * TRS_STRIDE + k] = last.trs[lastLocal * TRS_STRIDE + k] as number;
      }
      last.manualLocal[lastLocal] = undefined;
      last.ids.pop();
      if (lastLocal === 0) this.pages.pop();
    }
  }

  dispose(): void {
    this.slotById.length = this.pages.length = this.size = 0;
    this.overflowSlots.clear();
  }
}

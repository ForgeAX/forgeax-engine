import { f32ToBits } from './command-stream.js';
import type { MaterialId, MeshId, RenderObjectId } from './handles.js';
import { ChangedShadowBoundsTracker } from './pipeline/shadow-cache.js';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_STATIC,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  type SceneDeltaWriter,
  type SceneTransformRow,
  type UpsertObjectInput,
} from './scene-delta.js';

export function quantizeDistSqU16(dx: number, dy: number, dz: number): number {
  return (f32ToBits(dx * dx + dy * dy + dz * dz) >>> 15) & 0xffff;
}

export interface KernelSceneObjectInput {
  readonly entityId: number;
  readonly meshKey: string | number;
  readonly materialKey: string | number;
  /** Column-major 4x4 world matrix. */
  readonly worldMatrix: ArrayLike<number>;
  readonly submeshIndex?: number | undefined;
  readonly layerMask?: number | undefined;
  readonly visible?: boolean | undefined;
  readonly castShadow?: boolean | undefined;
  readonly receiveShadow?: boolean | undefined;
  readonly frustumCulled?: boolean | undefined;
  /** Optional mobility hint (`'static'` admits the caster to the persistent static shadow layer). */
  readonly mobility?: 'static' | 'dynamic' | undefined;
  readonly lodFade?: number | undefined;
  /** Optional unsigned 16-bit render-order priority (`[0, 65535]`, defaults to `entityId & 0xffff`). */
  readonly renderOrder?: number | undefined;
}

export function sceneObjectFlags(
  obj: KernelSceneObjectInput,
  transparent: boolean,
  masked: boolean,
  castShadow: boolean,
  isStatic = false,
): number {
  return (
    (obj.visible !== false ? OBJ_FLAG_VISIBLE : 0) |
    (castShadow ? OBJ_FLAG_CAST_SHADOW : 0) |
    (obj.receiveShadow !== false ? OBJ_FLAG_RECEIVE_SHADOW : 0) |
    (obj.frustumCulled !== false ? OBJ_FLAG_FRUSTUM_CULLED : 0) |
    (transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (masked || (obj.lodFade !== undefined && obj.lodFade !== 0) ? OBJ_FLAG_MASKED : 0) |
    (isStatic ? OBJ_FLAG_STATIC : 0)
  );
}

export interface KernelSceneMatrixSlot<T extends Float32Array | Float64Array>
  extends SceneTransformRow<T> {
  slot: number;
}

/** Dense, bounded matrix pages. The scene adapter owns row identity and source precision. */
export class KernelSceneMatrixPages<T extends Float32Array | Float64Array> {
  private readonly slots: KernelSceneMatrixSlot<T>[] = [];
  readonly empty: T;
  constructor(private readonly arrayType: new (length: number) => T) {
    this.empty = new arrayType(0);
  }

  add<R extends KernelSceneMatrixSlot<T>>(row: R): R {
    const slot = this.slots.length;
    const last = this.slots[slot - 1];
    const hasRoom = last !== undefined && last.offset + 16 < last.world.length;
    row.slot = slot;
    row.world = hasRoom ? last.world : new this.arrayType(Math.min(slot + 1, 64) * 16);
    row.offset = hasRoom ? last.offset + 16 : 0;
    this.slots.push(row);
    return row;
  }

  remove(row: KernelSceneMatrixSlot<T>): void {
    const last = this.slots.pop() as KernelSceneMatrixSlot<T>;
    if (last !== row) {
      // Fill the hole with the last live row so an emptied tail page becomes collectible.
      for (let k = 0; k < 16; k++)
        row.world[row.offset + k] = last.world[last.offset + k] as number;
      last.slot = row.slot;
      last.world = row.world;
      last.offset = row.offset;
      this.slots[row.slot] = last;
    }
  }

  clear(): void {
    this.slots.length = 0;
  }
}

/** Fixed slot count per transform slab chunk (`2048 * 64 B = 128 KiB`, never relocated). */
export const KERNEL_TRANSFORM_SLAB_CHUNK_SLOTS = 2048;

export interface KernelTransformSlabSlot {
  readonly chunkIndex: number;
  readonly slotIndex: number;
  /** Persistent 16-float subarray view into the chunk's contiguous `Float32Array`. */
  readonly view: Float32Array;
  objectId: number;
  freed: boolean;
}

interface TransformSlabChunk {
  readonly objectIds: Uint32Array;
  readonly matrices: Float32Array;
  readonly freeList: number[];
  highWater: number;
  usedCount: number;
}

/**
 * Chunked, non-relocating contiguous `Float32Array` transform slab (`128 KiB` per chunk).
 *
 * Designed as a general low-level render-kernel channel shared by Three.js adapters
 * (`Object3D.matrixWorld.elements` direct binding) and future native ECS `GlobalTransform`
 * contiguous columns:
 * - Chunks never reallocate or move, so handed-out `subarray` views stay valid until freed.
 * - `free(slot, detachTarget)` copies the slot's 16 floats into an independent `Float32Array(16)`
 *   on `detachTarget.elements` before recycling the slot, preventing stale JS references from
 *   corrupting reused slots.
 * - `writeToDelta(writer)` emits each active chunk prefix `[0..highWater)` in two bulk `Uint8Array.set`
 *   calls (zero per-object JS loop), leaving dirty filtering to Rust `OP_SET_TRANSFORMS`.
 */
export class KernelTransformSlab {
  private readonly chunks: TransformSlabChunk[] = [];
  private activeSlotCount = 0;
  private readonly chunkSlots: number;

  constructor(chunkSlots = KERNEL_TRANSFORM_SLAB_CHUNK_SLOTS) {
    this.chunkSlots = Math.max(1, chunkSlots | 0);
  }

  get activeCount(): number {
    return this.activeSlotCount;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  allocate(objectId: number, initialElements?: ArrayLike<number>): KernelTransformSlabSlot {
    let chunkIndex = -1;
    let chunk: TransformSlabChunk | undefined;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i] as TransformSlabChunk;
      if (c.usedCount < this.chunkSlots) {
        chunkIndex = i;
        chunk = c;
        break;
      }
    }
    if (chunk === undefined) {
      chunkIndex = this.chunks.length;
      chunk = {
        objectIds: new Uint32Array(this.chunkSlots),
        matrices: new Float32Array(this.chunkSlots * 16),
        freeList: [],
        highWater: 0,
        usedCount: 0,
      };
      this.chunks.push(chunk);
    }
    const slotIndex =
      chunk.freeList.length > 0 ? (chunk.freeList.pop() as number) : chunk.highWater;
    if (slotIndex >= chunk.highWater) {
      chunk.highWater = slotIndex + 1;
    }
    const base = slotIndex * 16;
    const view = chunk.matrices.subarray(base, base + 16);
    if (initialElements !== undefined) {
      for (let k = 0; k < 16; k++) {
        view[k] = initialElements[k] as number;
      }
    } else {
      view.fill(0);
      view[0] = 1;
      view[5] = 1;
      view[10] = 1;
      view[15] = 1;
    }
    chunk.objectIds[slotIndex] = objectId >>> 0;
    chunk.usedCount += 1;
    this.activeSlotCount += 1;
    return {
      chunkIndex,
      slotIndex,
      view,
      objectId: objectId >>> 0,
      freed: false,
    };
  }

  rebindObjectId(slot: KernelTransformSlabSlot, objectId: number): void {
    if (slot.freed) return;
    const chunk = this.chunks[slot.chunkIndex];
    if (chunk === undefined) return;
    const id = objectId >>> 0;
    chunk.objectIds[slot.slotIndex] = id;
    slot.objectId = id;
  }

  free(
    slot: KernelTransformSlabSlot,
    detachTarget?: { elements: ArrayLike<number> } | undefined,
  ): void {
    if (slot.freed) return;
    // Detach on Free: copy back to a standalone Float32Array(16) before releasing the slot.
    if (detachTarget !== undefined && detachTarget.elements === slot.view) {
      detachTarget.elements = new Float32Array(slot.view);
    }
    slot.freed = true;
    slot.objectId = 0;
    const chunk = this.chunks[slot.chunkIndex];
    if (chunk === undefined) return;
    chunk.objectIds[slot.slotIndex] = 0;
    chunk.usedCount = Math.max(0, chunk.usedCount - 1);
    this.activeSlotCount = Math.max(0, this.activeSlotCount - 1);
    if (slot.slotIndex + 1 === chunk.highWater) {
      let hw = slot.slotIndex;
      while (hw > 0 && chunk.objectIds[hw - 1] === 0) {
        hw -= 1;
      }
      chunk.highWater = hw;
      if (chunk.freeList.length > 0) {
        let write = 0;
        for (let i = 0; i < chunk.freeList.length; i++) {
          const idx = chunk.freeList[i] as number;
          if (idx < hw) chunk.freeList[write++] = idx;
        }
        chunk.freeList.length = write;
      }
    } else {
      chunk.freeList.push(slot.slotIndex);
    }
  }

  writeToDelta(writer: SceneDeltaWriter): number {
    if (this.activeSlotCount === 0) return 0;
    let total = 0;
    const useBulkSlab = typeof writer.setTransformSlab === 'function';
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i] as TransformSlabChunk;
      const hw = chunk.highWater;
      if (hw > 0 && chunk.usedCount > 0) {
        if (useBulkSlab) {
          writer.setTransformSlab(chunk.objectIds, chunk.matrices, hw);
        } else {
          writer.setTransforms(chunk.objectIds, chunk.matrices, hw);
        }
        total += hw;
      }
    }
    return total;
  }

  clear(): void {
    this.chunks.length = 0;
    this.activeSlotCount = 0;
  }
}

type SceneObjectRecord = {
  -readonly [K in Exclude<
    keyof Required<UpsertObjectInput>,
    'submeshCount'
  >]: Required<UpsertObjectInput>[K];
} & KernelSceneMatrixSlot<Float32Array> & {
    entityId: number;
    meshKey: string | number;
    materialKey: string | number;
    stamp: number;
    skinned: boolean;
    params: Float32Array;
  };

const NO_DRAW_PARAMS = new Float32Array(8);
const VISIBLE_TRANSPARENT = OBJ_FLAG_VISIBLE | OBJ_FLAG_TRANSPARENT;
const VISIBLE_SHADOW_CASTER = OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW;

function worldMatrixDiffers(row: SceneTransformRow, src: ArrayLike<number>): boolean {
  const { world, offset } = row;
  for (let i = 0; i < 16; ++i) {
    const next = src[i] as number;
    if (world[offset + i] !== next && world[offset + i] !== Math.fround(next)) return true;
  }
  return false;
}

function copyWorldIfChanged(row: SceneTransformRow, src: ArrayLike<number>): boolean {
  const { world, offset } = row;
  for (let i = 0; i < 16; ++i) {
    const next = src[i] as number;
    if (world[offset + i] !== next && world[offset + i] !== Math.fround(next)) {
      for (; i < 16; ++i) world[offset + i] = src[i] as number;
      return true;
    }
  }
  return false;
}

/** Tracks the admitted entity rows for both full and incremental kernel scene publication. */
// Source ids below this bound are also indexed by position; larger ids stay in the Map only.
const DENSE_ROW_LIMIT = 1 << 20;

function sameOrderAndSubmesh(
  row: SceneObjectRecord,
  entityOrder: number,
  submeshStart: number,
): boolean {
  return row.entityOrder === entityOrder && row.submeshStart === submeshStart;
}

function resolveSceneObjectEntityOrder(obj: KernelSceneObjectInput): number {
  return obj.renderOrder !== undefined
    ? Math.max(0, Math.min(65535, Math.trunc(obj.renderOrder)))
    : obj.entityId & 0xffff;
}

export class KernelSceneObjects {
  readonly rows = new Map<number, SceneObjectRecord>();
  private readonly byObjectId = new Map<number, SceneObjectRecord>();
  /** Rows whose source id is a small integer, for the per-row lookups of a transform batch. */
  private readonly denseRows: (SceneObjectRecord | undefined)[] = [];
  readonly upserts: UpsertObjectInput[] = [];
  readonly removed: RenderObjectId[] = [];
  private readonly matrices = new KernelSceneMatrixPages<Float32Array>(Float32Array);
  readonly transforms: SceneTransformRow[] = [];
  private packedMatrices: Float32Array | undefined;
  private packedCount = 0;
  private packedStart = 0;
  readonly drawParams: SceneObjectRecord[] = [];
  private stamp = 0;
  private seen = 0;
  private nextId = 1;
  private readonly allocateIdFn: (() => RenderObjectId) | undefined;
  private readonly onRemoveFn: ((id: RenderObjectId) => void) | undefined;
  transparent = 0;
  skinned = 0;
  staticShadowCasters = 0;
  dynamicShadowCasters = 0;
  readonly staticShadowChanges = new ChangedShadowBoundsTracker();
  readonly dynamicShadowChanges = new ChangedShadowBoundsTracker();

  constructor(allocateId?: () => RenderObjectId, onRemove?: (id: RenderObjectId) => void) {
    this.allocateIdFn = allocateId;
    this.onRemoveFn = onRemove;
  }

  private allocObjectId(): RenderObjectId {
    return this.allocateIdFn !== undefined
      ? this.allocateIdFn()
      : (this.nextId++ as RenderObjectId);
  }

  begin(): void {
    this.stamp++;
    this.seen = 0;
    this.packedStart = this.packedCount = 0;
    this.packedMatrices = undefined;
    this.upserts.length = this.removed.length = this.transforms.length = this.drawParams.length = 0;
  }

  write(writer: SceneDeltaWriter): void {
    writer.removeObjects(this.removed);
    writer.upsertObjects(this.upserts);
    writer.setTransformRows(
      this.transforms,
      this.packedMatrices,
      this.packedStart,
      this.packedCount,
    );
    writer.setDrawParamRows(this.drawParams);
    this.packedMatrices = undefined;
    this.packedStart = this.packedCount = 0;
  }

  clear(): void {
    this.begin();
    this.rows.clear();
    this.byObjectId.clear();
    this.denseRows.length = 0;
    this.matrices.clear();
    this.nextId = 1;
    this.transparent = this.skinned = 0;
    this.staticShadowCasters = this.dynamicShadowCasters = 0;
    this.staticShadowChanges.reset();
    this.dynamicShadowChanges.reset();
  }

  private recordShadowBounds(row: SceneObjectRecord, isStatic: boolean): void {
    const tracker = isStatic ? this.staticShadowChanges : this.dynamicShadowChanges;
    tracker.recordTransformedBox(row.localBoundsMin, row.localBoundsMax, row.world, row.offset);
  }

  update(
    obj: KernelSceneObjectInput,
    meshId: MeshId,
    materialId: MaterialId,
    bounds: {
      readonly boundsMin: UpsertObjectInput['localBoundsMin'];
      readonly boundsMax: UpsertObjectInput['localBoundsMax'];
    },
    flags: number,
    queue: number,
    skinSlot: number,
    skinned: boolean,
  ): SceneObjectRecord {
    const { entityId, meshKey, materialKey } = obj;
    const submeshStart = obj.submeshIndex ?? 0;
    const layerMask = (obj.layerMask ?? 0xffff_ffff) >>> 0;
    const entityOrder = resolveSceneObjectEntityOrder(obj);
    let row = this.rows.get(entityId);
    if (row === undefined) {
      const effectiveFlags =
        obj.mobility === 'static' && !skinned && skinSlot === 0
          ? flags | OBJ_FLAG_STATIC
          : flags & ~OBJ_FLAG_STATIC;
      row = this.matrices.add({
        world: this.matrices.empty,
        offset: 0,
        slot: 0,
        objectId: this.allocObjectId(),
        meshId,
        materialId,
        meshKey,
        materialKey,
        localBoundsMin: bounds.boundsMin,
        localBoundsMax: bounds.boundsMax,
        entityId,
        entityOrder,
        submeshStart,
        layerMask,
        objFlags: effectiveFlags,
        queue,
        skinSlot,
        skinned,
        stamp: this.stamp,
        params: NO_DRAW_PARAMS,
      });
      this.seen++;
      this.rows.set(entityId, row);
      this.byObjectId.set(row.objectId, row);
      if (entityId >= 0 && entityId < DENSE_ROW_LIMIT) this.denseRows[entityId] = row;
      this.upserts.push(row);
      copyWorldIfChanged(row, obj.worldMatrix);
      this.transforms.push(row);
      this.count(row, 1);
      if ((effectiveFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
        this.recordShadowBounds(row, (effectiveFlags & OBJ_FLAG_STATIC) !== 0);
      }
      return row;
    }
    if (row.stamp !== this.stamp) {
      row.stamp = this.stamp;
      this.seen++;
    }
    if (row.meshKey !== meshKey) row.meshKey = meshKey;
    if (row.materialKey !== materialKey) row.materialKey = materialKey;
    const prevFlags = row.objFlags;
    const wasShadowCaster = (prevFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const wasStatic = (prevFlags & OBJ_FLAG_STATIC) !== 0;
    const moved = worldMatrixDiffers(row, obj.worldMatrix);
    // Moving a declared-static caster demotes it to dynamic (matching ShadowCasterClassifier).
    const nextStatic =
      obj.mobility === 'static' &&
      !skinned &&
      skinSlot === 0 &&
      !moved &&
      (wasStatic || !wasShadowCaster);
    const effectiveFlags = nextStatic ? flags | OBJ_FLAG_STATIC : flags & ~OBJ_FLAG_STATIC;
    const metaChanged =
      row.meshId !== meshId ||
      row.materialId !== materialId ||
      row.queue !== queue ||
      row.objFlags !== effectiveFlags ||
      row.skinSlot !== skinSlot ||
      !sameOrderAndSubmesh(row, entityOrder, submeshStart) ||
      row.layerMask !== layerMask ||
      row.skinned !== skinned;
    const nowShadowCaster = (effectiveFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    if (wasShadowCaster && (metaChanged || moved)) {
      // Record OLD world AABB before overwriting transform so vacated shadow tiles invalidate cleanly.
      this.recordShadowBounds(row, wasStatic);
    }
    if (moved) {
      copyWorldIfChanged(row, obj.worldMatrix);
    }
    if (metaChanged) {
      this.count(row, -1);
      row.meshId = meshId;
      row.materialId = materialId;
      row.submeshStart = submeshStart;
      row.layerMask = layerMask;
      row.entityOrder = entityOrder;
      row.objFlags = effectiveFlags;
      row.queue = queue;
      row.skinSlot = skinSlot;
      row.skinned = skinned;
      row.localBoundsMin = bounds.boundsMin;
      row.localBoundsMax = bounds.boundsMax;
      this.upserts.push(row);
      this.count(row, 1);
    }
    if (moved) this.transforms.push(row);
    if (nowShadowCaster && (metaChanged || moved)) {
      this.recordShadowBounds(row, nextStatic);
    }
    return row;
  }

  private readonly paramScratchF32 = new Float32Array(8);
  private readonly paramScratchU32 = new Uint32Array(this.paramScratchF32.buffer);

  private packParamScratch(
    values: readonly number[] | undefined,
    affine: number,
    slot: number,
    invMask: number,
    paramX: number,
  ): void {
    const nextF = this.paramScratchF32;
    const nextU = this.paramScratchU32;
    for (let i = 0; i < 6; i++) {
      nextF[i] = values?.[i] ?? 0;
    }
    nextF[6] = affine;
    nextF[7] = slot;
    if (paramX !== 0 && nextF[4] === 0) nextF[4] = paramX;
    if (invMask !== 0 && nextF[5] === 0) nextU[5] = invMask;
  }

  updateParams(
    row: SceneObjectRecord,
    values: readonly number[] | undefined,
    affine: number,
    slot: number,
    rawParamYU32 = 0,
    paramX = 0,
  ): void {
    const last = row.params;
    const invMask = rawParamYU32 >>> 0;
    if (values === undefined && affine === 0 && slot === 0 && invMask === 0 && paramX === 0) {
      if (last !== NO_DRAW_PARAMS) {
        row.params = NO_DRAW_PARAMS;
        this.drawParams.push(row);
      }
      return;
    }
    this.packParamScratch(values, affine, slot, invMask, paramX);
    const nextU = this.paramScratchU32;
    const lastU = new Uint32Array(last.buffer, last.byteOffset, 8);
    let changed = false;
    for (let i = 0; i < 8; i++) {
      if (lastU[i] !== nextU[i]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    if (last === NO_DRAW_PARAMS) row.params = new Float32Array(8);
    const dstU = new Uint32Array(row.params.buffer, row.params.byteOffset, 8);
    dstU.set(nextU);
    this.drawParams.push(row);
  }

  updateVisibleSurfaceCandidates(candidateByEntityId: ReadonlyMap<number, number>): boolean {
    let changed = false;
    for (const [entityId, row] of this.rows) {
      if (row.skinned || row.skinSlot !== 0) continue;
      const cand = candidateByEntityId.get(entityId) ?? 0;
      if ((row.params[7] ?? 0) === cand) continue;
      if (row.params === NO_DRAW_PARAMS) row.params = new Float32Array(8);
      row.params[7] = cand;
      this.drawParams.push(row);
      changed = true;
    }
    return changed;
  }

  private count(row: SceneObjectRecord, sign: number): void {
    if ((row.objFlags & VISIBLE_TRANSPARENT) === VISIBLE_TRANSPARENT) this.transparent += sign;
    if (row.skinned) this.skinned += sign;
    if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
      if ((row.objFlags & OBJ_FLAG_STATIC) !== 0) this.staticShadowCasters += sign;
      else this.dynamicShadowCasters += sign;
    }
  }

  getObjectId(entityId: number): number | undefined {
    const row =
      entityId >= 0 && entityId < DENSE_ROW_LIMIT
        ? this.denseRows[entityId]
        : this.rows.get(entityId);
    return row?.objectId;
  }

  getEntityIdForObjectId(objectId: number): number | undefined {
    for (const [entityId, row] of this.rows) {
      if (row.objectId === objectId) return entityId;
    }
    return undefined;
  }

  remove(entityId: number): void {
    const row = this.rows.get(entityId);
    if (row === undefined) return;
    if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
      this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
    }
    this.count(row, -1);
    this.removed.push(row.objectId);
    this.onRemoveFn?.(row.objectId);
    this.rows.delete(entityId);
    this.byObjectId.delete(row.objectId);
    if (entityId >= 0 && entityId < DENSE_ROW_LIMIT) this.denseRows[entityId] = undefined;
    this.matrices.remove(row);
  }

  removeAll(): void {
    for (const row of this.rows.values()) {
      if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
        this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
      }
      this.removed.push(row.objectId);
      this.onRemoveFn?.(row.objectId);
    }
    this.rows.clear();
    this.byObjectId.clear();
    this.denseRows.length = 0;
    this.matrices.clear();
    this.transparent = 0;
    this.skinned = 0;
    this.staticShadowCasters = 0;
    this.dynamicShadowCasters = 0;
  }

  getByObjectId(objectId: number): SceneObjectRecord | undefined {
    return this.byObjectId.get(objectId);
  }

  finishSnapshot(): void {
    if (this.seen === this.rows.size) return;
    for (const row of this.rows.values()) {
      if (row.stamp !== this.stamp) this.remove(row.entityId);
    }
  }

  moveBatch(ids: ArrayLike<number>, matrices: Float32Array, count: number): void {
    const start = this.transforms.length;
    for (let i = 0; i < count; i++) {
      const id = ids[i] as number;
      const row = id >= 0 && id < DENSE_ROW_LIMIT ? this.denseRows[id] : this.rows.get(id);
      if (row === undefined) continue;
      const isShadowCaster = (row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
      const wasStatic = (row.objFlags & OBJ_FLAG_STATIC) !== 0;
      if (isShadowCaster) this.recordShadowBounds(row, wasStatic);
      const offset = i * 16;
      for (let k = 0; k < 16; k++) row.world[row.offset + k] = matrices[offset + k] as number;
      if (wasStatic) {
        this.count(row, -1);
        row.objFlags &= ~OBJ_FLAG_STATIC;
        this.upserts.push(row);
        this.count(row, 1);
      }
      if (isShadowCaster) this.recordShadowBounds(row, false);
      this.transforms.push(row);
    }
    if (count > 0 && this.transforms.length - start === count && matrices.length >= count * 16) {
      this.packedStart = start;
      this.packedCount = count;
      this.packedMatrices = matrices;
    }
  }
}

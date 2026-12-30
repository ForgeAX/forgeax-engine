const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);
function f32ToBits(v: number): number {
  _f32Scratch[0] = v;
  return (_u32Scratch[0] as number) >>> 0;
}

import type { MaterialId, MeshId, RenderObjectId } from './kernel-primitives.js';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RAY_TRACING_FAR_FIELD,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_RT_ONLY,
  OBJ_FLAG_SKIP_RT,
  OBJ_FLAG_STATIC,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
  type SceneTransformRow,
  type UpsertObjectInput,
} from './scene-delta.js';
import { aabbIntersectsFrustum, ChangedShadowBoundsTracker } from './shadow-cache.js';

export function quantizeDistSqU16(dx: number, dy: number, dz: number): number {
  return (f32ToBits(dx * dx + dy * dy + dz * dz) >>> 15) & 0xffff;
}

export interface KernelSceneObjectInput {
  readonly entityId: number;
  readonly meshKey: string | number;
  readonly materialKey: string | number;
  /** Column-major 4x4 world matrix. */
  readonly worldMatrix: ArrayLike<number>;
  /** Optional authoritative world-space bounds matrix (e.g. world-space skinned casters whose `worldMatrix` is identity). */
  readonly shadowBoundsMatrix?: ArrayLike<number> | undefined;
  readonly submeshIndex?: number | undefined;
  readonly layerMask?: number | undefined;
  readonly visible?: boolean | undefined;
  readonly castShadow?: boolean | undefined;
  readonly receiveShadow?: boolean | undefined;
  readonly frustumCulled?: boolean | undefined;
  /** Optional mobility hint (`'static'` admits the caster to the persistent static shadow layer). */
  readonly mobility?: 'static' | 'dynamic' | undefined;
  readonly lodFade?: number | undefined;
  /** Far-Field ray-tracing layer opt-in for distant coarse landscape/architecture proxies. */
  readonly rayTracingFarField?: boolean | undefined;
  /** Exclude this raster row from ray tracing and Surface Cache (e.g. discrete raster LOD slots). */
  readonly skipRayTracing?: boolean | undefined;
  /** Admit this row only to ray tracing and Surface Cache (paired with `visible: false`). */
  readonly rayTracingOnly?: boolean | undefined;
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
    (isStatic ? OBJ_FLAG_STATIC : 0) |
    (obj.rayTracingFarField === true ? OBJ_FLAG_RAY_TRACING_FAR_FIELD : 0) |
    (obj.skipRayTracing === true ? OBJ_FLAG_SKIP_RT : 0) |
    (obj.rayTracingOnly === true ? OBJ_FLAG_RT_ONLY : 0)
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
  /** Persistent 8-double view over the same 64-byte slot for fast 8-word equality checks. */
  readonly viewF64: Float64Array;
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
    const viewF64 = new Float64Array(chunk.matrices.buffer, base * 4, 8);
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
      viewF64,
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

export type SceneObjectRecord = {
  -readonly [K in Exclude<
    keyof Required<UpsertObjectInput>,
    'submeshCount'
  >]: Required<UpsertObjectInput>[K];
} & KernelSceneMatrixSlot<Float32Array> & {
    entityId: number;
    meshKey: string | number;
    materialKey: string | number;
    /** Untranslated model origin while a single ECS view owns this row. */
    rebasedAt?: number | undefined;
    absoluteOrigin?: [number, number, number] | undefined;
    /** Authoritative world-space bounds matrix for casters whose GPU `world` is identity (e.g. world-space skinning). */
    shadowBoundsWorld?: Float32Array | undefined;
    /** Untranslated origin matching `shadowBoundsWorld` while a PVT-rebased ECS view owns this row. */
    shadowBoundsOrigin?: [number, number, number] | undefined;
    /** undefined for a plain row, null for a batch without a conservative aggregate. */
    instanceShadowMin?: readonly [number, number, number] | null | undefined;
    instanceShadowMax?: readonly [number, number, number] | null | undefined;
    baseQueue?: number | undefined;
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

function rowShadowWorld(row: SceneObjectRecord): Float32Array {
  return row.shadowBoundsWorld ?? row.world;
}

function rowShadowOffset(row: SceneObjectRecord): number {
  return row.shadowBoundsWorld !== undefined ? 0 : row.offset;
}

function shadowBoundsDiffers(
  existing: Float32Array | undefined,
  next: ArrayLike<number> | undefined,
): boolean {
  if (existing === undefined && next === undefined) return false;
  if (existing === undefined || next === undefined) return true;
  for (let i = 0; i < 16; ++i) {
    const v = next[i] as number;
    if (existing[i] !== v && existing[i] !== Math.fround(v)) return true;
  }
  return false;
}

function syncRowShadowBounds(row: SceneObjectRecord, next: ArrayLike<number> | undefined): void {
  if (next === undefined) {
    row.shadowBoundsWorld = undefined;
    row.shadowBoundsOrigin = undefined;
    return;
  }
  const dst = row.shadowBoundsWorld ?? new Float32Array(16);
  for (let i = 0; i < 16; ++i) dst[i] = next[i] as number;
  row.shadowBoundsWorld = dst;
}

function rebaseRowShadowBounds(
  row: SceneObjectRecord,
  translation: readonly [number, number, number],
): boolean {
  const sbOrigin = row.shadowBoundsOrigin;
  const sbWorld = row.shadowBoundsWorld;
  if (!sbOrigin || !sbWorld) return false;
  const sx = Math.fround(sbOrigin[0] + translation[0]);
  const sy = Math.fround(sbOrigin[1] + translation[1]);
  const sz = Math.fround(sbOrigin[2] + translation[2]);
  if (sbWorld[12] === sx && sbWorld[13] === sy && sbWorld[14] === sz) return false;
  sbWorld[12] = sx;
  sbWorld[13] = sy;
  sbWorld[14] = sz;
  return true;
}

export interface MutableTranslucencyCountAccumulator {
  standardTransparentCount: number;
  waterSlwCount: number;
  trackedStandardTotal: number;
  trackedWaterSlwTotal: number;
  standardTransparentConservative: boolean;
  waterSlwConservative: boolean;
}

function isRowBoundsVisibleInFrustum(row: SceneObjectRecord, planes24: Float32Array): boolean {
  const lMin = row.instanceShadowMin ?? row.localBoundsMin;
  const lMax = row.instanceShadowMax ?? row.localBoundsMax;
  if (lMin[0] > lMax[0] || lMin[1] > lMax[1] || lMin[2] > lMax[2]) return true;
  const w = rowShadowWorld(row);
  const off = rowShadowOffset(row);
  const cx = 0.5 * (lMin[0] + lMax[0]);
  const cy = 0.5 * (lMin[1] + lMax[1]);
  const cz = 0.5 * (lMin[2] + lMax[2]);
  const ex = 0.5 * (lMax[0] - lMin[0]);
  const ey = 0.5 * (lMax[1] - lMin[1]);
  const ez = 0.5 * (lMax[2] - lMin[2]);
  const m0 = w[off] as number;
  const m1 = w[off + 1] as number;
  const m2 = w[off + 2] as number;
  const m4 = w[off + 4] as number;
  const m5 = w[off + 5] as number;
  const m6 = w[off + 6] as number;
  const m8 = w[off + 8] as number;
  const m9 = w[off + 9] as number;
  const m10 = w[off + 10] as number;
  const wcx = m0 * cx + m4 * cy + m8 * cz + (w[off + 12] as number);
  const wcy = m1 * cx + m5 * cy + m9 * cz + (w[off + 13] as number);
  const wcz = m2 * cx + m6 * cy + m10 * cz + (w[off + 14] as number);
  const wex = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const wey = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const wez = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;
  if (
    !Number.isFinite(wcx) ||
    !Number.isFinite(wcy) ||
    !Number.isFinite(wcz) ||
    !Number.isFinite(wex) ||
    !Number.isFinite(wey) ||
    !Number.isFinite(wez)
  ) {
    return true;
  }
  return aabbIntersectsFrustum(
    wcx - wex,
    wcy - wey,
    wcz - wez,
    wcx + wex,
    wcy + wey,
    wcz + wez,
    planes24,
  );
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

function isNextRowStatic(
  mobility: KernelSceneObjectInput['mobility'],
  skinned: boolean,
  skinSlot: number,
  shadowMoved: boolean,
  wasStatic: boolean,
  wasShadowCaster: boolean,
): boolean {
  return (
    mobility === 'static' &&
    !skinned &&
    skinSlot === 0 &&
    !shadowMoved &&
    (wasStatic || !wasShadowCaster)
  );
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
  private readonly viewOffset: [number, number, number] = [0, 0, 0];
  private stamp = 0;
  private seen = 0;
  private nextId = 1;
  private readonly allocateIdFn: (() => RenderObjectId) | undefined;
  private readonly onRemoveFn: ((id: RenderObjectId) => void) | undefined;
  private beforeClearShadowCastersFn: ((objects: KernelSceneObjects) => void) | undefined;
  private readonly skinnedCasters = new Set<SceneObjectRecord>();
  private readonly transparentRows = new Set<SceneObjectRecord>();
  transparent = 0;
  waterSlw = 0;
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

  setBeforeClearShadowCastersHook(hook: ((objects: KernelSceneObjects) => void) | undefined): void {
    this.beforeClearShadowCastersFn = hook;
  }

  clear(): void {
    if (
      this.beforeClearShadowCastersFn !== undefined &&
      (this.staticShadowCasters + this.dynamicShadowCasters > 0 ||
        this.staticShadowChanges.hasChanges ||
        this.dynamicShadowChanges.hasChanges)
    ) {
      this.beforeClearShadowCastersFn(this);
    }
    this.begin();
    this.rows.clear();
    this.byObjectId.clear();
    this.skinnedCasters.clear();
    this.transparentRows.clear();
    this.denseRows.length = 0;
    this.matrices.clear();
    this.nextId = 1;
    this.transparent = this.waterSlw = this.skinned = 0;
    this.staticShadowCasters = this.dynamicShadowCasters = 0;
    this.staticShadowChanges.reset();
    this.dynamicShadowChanges.reset();
  }

  private emitRowWorldBounds(
    row: SceneObjectRecord,
    emit: (
      minX: number,
      minY: number,
      minZ: number,
      maxX: number,
      maxY: number,
      maxZ: number,
    ) => void,
  ): void {
    const lMin = row.instanceShadowMin ?? row.localBoundsMin;
    const lMax = row.instanceShadowMax ?? row.localBoundsMax;
    const w = rowShadowWorld(row);
    const off = rowShadowOffset(row);
    const cx = 0.5 * (lMin[0] + lMax[0]);
    const cy = 0.5 * (lMin[1] + lMax[1]);
    const cz = 0.5 * (lMin[2] + lMax[2]);
    const ex = 0.5 * Math.abs(lMax[0] - lMin[0]);
    const ey = 0.5 * Math.abs(lMax[1] - lMin[1]);
    const ez = 0.5 * Math.abs(lMax[2] - lMin[2]);
    const m0 = w[off] ?? 1;
    const m1 = w[off + 1] ?? 0;
    const m2 = w[off + 2] ?? 0;
    const m4 = w[off + 4] ?? 0;
    const m5 = w[off + 5] ?? 1;
    const m6 = w[off + 6] ?? 0;
    const m8 = w[off + 8] ?? 0;
    const m9 = w[off + 9] ?? 0;
    const m10 = w[off + 10] ?? 1;
    const wcx = m0 * cx + m4 * cy + m8 * cz + (w[off + 12] ?? 0);
    const wcy = m1 * cx + m5 * cy + m9 * cz + (w[off + 13] ?? 0);
    const wcz = m2 * cx + m6 * cy + m10 * cz + (w[off + 14] ?? 0);
    const wex = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
    const wey = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
    const wez = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;
    emit(wcx - wex, wcy - wey, wcz - wez, wcx + wex, wcy + wey, wcz + wez);
  }

  collectAllShadowCasterWorldBounds(
    emit: (
      minX: number,
      minY: number,
      minZ: number,
      maxX: number,
      maxY: number,
      maxZ: number,
    ) => void,
  ): number {
    let n = 0;
    for (const row of this.rows.values()) {
      if ((row.objFlags & VISIBLE_SHADOW_CASTER) !== VISIBLE_SHADOW_CASTER) continue;
      this.emitRowWorldBounds(row, emit);
      n += 1;
    }
    return n;
  }

  collectShadowBoundsForMaterialIds(
    materialIds: readonly (MaterialId | undefined)[],
    emit: (
      minX: number,
      minY: number,
      minZ: number,
      maxX: number,
      maxY: number,
      maxZ: number,
    ) => void,
  ): number {
    let n = 0;
    for (const row of this.rows.values()) {
      if (!materialIds.includes(row.materialId)) continue;
      if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
        this.emitRowWorldBounds(row, emit);
        n += 1;
      }
    }
    return n;
  }

  updateMeshBoundsAndCollectShadowWorldBounds(
    meshId: MeshId,
    nextBounds?: {
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
    },
    emit?:
      | ((
          minX: number,
          minY: number,
          minZ: number,
          maxX: number,
          maxY: number,
          maxZ: number,
        ) => void)
      | undefined,
  ): number {
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.meshId !== meshId) continue;
      const isCaster = (row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
      if (isCaster && emit !== undefined) {
        this.emitRowWorldBounds(row, emit);
        n += 1;
      }
      if (nextBounds !== undefined) {
        row.localBoundsMin = nextBounds.boundsMin;
        row.localBoundsMax = nextBounds.boundsMax;
        if (isCaster && emit !== undefined) this.emitRowWorldBounds(row, emit);
      }
    }
    return n;
  }

  private recordShadowBounds(row: SceneObjectRecord, isStatic: boolean): void {
    const tracker = isStatic ? this.staticShadowChanges : this.dynamicShadowChanges;
    if (row.instanceShadowMin === null || row.instanceShadowMax === null) {
      tracker.markUnbounded();
      return;
    }
    tracker.recordTransformedBox(
      row.instanceShadowMin ?? row.localBoundsMin,
      row.instanceShadowMax ?? row.localBoundsMax,
      rowShadowWorld(row),
      rowShadowOffset(row),
    );
  }

  /** A partition may already have replaced the row's culling box. Keep its last published
   * corners separately, including when instances only move within the padded box. */
  recordInstanceBatch(row: SceneObjectRecord | undefined, batch: SceneInstancedBatchInput): void {
    if (!row) {
      this.staticShadowChanges.markUnbounded();
      this.dynamicShadowChanges.markUnbounded();
      return;
    }
    const casts = (row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const fixed = (row.objFlags & OBJ_FLAG_STATIC) !== 0;
    if (casts) this.recordShadowBounds(row, fixed);
    const bounds = batch.shadowBounds;
    row.instanceShadowMin = bounds?.boundsMin ?? null;
    row.instanceShadowMax = bounds?.boundsMax ?? null;
    if (casts) this.recordShadowBounds(row, fixed);
    if (batch.instanceCount <= 0) {
      row.instanceShadowMin = undefined;
      row.instanceShadowMax = undefined;
    }
  }

  /** Fold the partition's pending edits into the owner before either consumer resets them. */
  consumeShadowChanges(partition: KernelSceneObjects, retiring = false): void {
    if (partition.staticShadowChanges.hasChanges) {
      this.staticShadowChanges.mergeFrom(partition.staticShadowChanges);
      partition.staticShadowChanges.reset();
    }
    if (partition.dynamicShadowChanges.hasChanges) {
      this.dynamicShadowChanges.mergeFrom(partition.dynamicShadowChanges);
      partition.dynamicShadowChanges.reset();
    }
    if (retiring) {
      for (const row of partition.rows.values()) {
        if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
          this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
        }
      }
    }
  }

  /** Records world AABBs of active skinned shadow casters into `dynamicShadowChanges` (avoids full-layer VSM invalidation). */
  recordSkinnedShadowChanges(): void {
    if (this.skinnedCasters.size === 0) return;
    for (const row of this.skinnedCasters) {
      this.recordShadowBounds(row, false);
    }
  }

  private insertNewRow(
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
    entityOrder: number,
    submeshStart: number,
    layerMask: number,
  ): SceneObjectRecord {
    const { entityId, meshKey, materialKey } = obj;
    const effectiveFlags =
      obj.mobility === 'static' && !skinned && skinSlot === 0
        ? flags | OBJ_FLAG_STATIC
        : flags & ~OBJ_FLAG_STATIC;
    const row = this.matrices.add({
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
      baseQueue: queue,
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
    syncRowShadowBounds(row, obj.shadowBoundsMatrix);
    this.transforms.push(row);
    this.count(row, 1);
    if ((effectiveFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
      this.recordShadowBounds(row, (effectiveFlags & OBJ_FLAG_STATIC) !== 0);
    }
    return row;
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
    const row = this.rows.get(entityId);
    if (row === undefined) {
      return this.insertNewRow(
        obj,
        meshId,
        materialId,
        bounds,
        flags,
        queue,
        skinSlot,
        skinned,
        entityOrder,
        submeshStart,
        layerMask,
      );
    }
    this.touchExistingRowKeys(row, meshKey, materialKey);
    const prevFlags = row.objFlags;
    const wasShadowCaster = (prevFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const wasStatic = (prevFlags & OBJ_FLAG_STATIC) !== 0;
    const moved = worldMatrixDiffers(row, obj.worldMatrix);
    const boundsMoved = shadowBoundsDiffers(row.shadowBoundsWorld, obj.shadowBoundsMatrix);
    const shadowMoved = moved || boundsMoved;
    // Moving a declared-static caster demotes it to dynamic (matching ShadowCasterClassifier).
    const nextStatic = isNextRowStatic(
      obj.mobility,
      skinned,
      skinSlot,
      shadowMoved,
      wasStatic,
      wasShadowCaster,
    );
    const effectiveFlags = nextStatic ? flags | OBJ_FLAG_STATIC : flags & ~OBJ_FLAG_STATIC;
    const metaChanged = this.hasRowMetaChanged(
      row,
      meshId,
      materialId,
      queue,
      effectiveFlags,
      skinSlot,
      entityOrder,
      submeshStart,
      layerMask,
      skinned,
    );
    const nowShadowCaster = (effectiveFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const shadowDirty = metaChanged || shadowMoved;
    if (wasShadowCaster && shadowDirty) {
      // Record OLD world AABB before overwriting transform so vacated shadow tiles invalidate cleanly.
      this.recordShadowBounds(row, wasStatic);
    }
    if (moved) copyWorldIfChanged(row, obj.worldMatrix);
    if (boundsMoved) syncRowShadowBounds(row, obj.shadowBoundsMatrix);
    if (metaChanged) {
      this.applyUpdatedRowMeta(
        row,
        meshId,
        materialId,
        submeshStart,
        layerMask,
        entityOrder,
        effectiveFlags,
        queue,
        skinSlot,
        skinned,
        bounds,
      );
    }
    if (moved && row.rebasedAt !== this.stamp) this.transforms.push(row);
    if (nowShadowCaster && shadowDirty) {
      this.recordShadowBounds(row, nextStatic);
    }
    return row;
  }

  private applyUpdatedRowMeta(
    row: SceneObjectRecord,
    meshId: MeshId,
    materialId: MaterialId,
    submeshStart: number,
    layerMask: number,
    entityOrder: number,
    effectiveFlags: number,
    queue: number,
    skinSlot: number,
    skinned: boolean,
    bounds: {
      readonly boundsMin: UpsertObjectInput['localBoundsMin'];
      readonly boundsMax: UpsertObjectInput['localBoundsMax'];
    },
  ): void {
    this.count(row, -1);
    row.meshId = meshId;
    row.materialId = materialId;
    row.submeshStart = submeshStart;
    row.layerMask = layerMask;
    row.entityOrder = entityOrder;
    row.objFlags = effectiveFlags;
    row.queue = queue;
    row.baseQueue = queue;
    row.skinSlot = skinSlot;
    row.skinned = skinned;
    row.localBoundsMin = bounds.boundsMin;
    row.localBoundsMax = bounds.boundsMax;
    this.upserts.push(row);
    this.count(row, 1);
  }

  private touchExistingRowKeys(
    row: SceneObjectRecord,
    meshKey: KernelSceneObjectInput['meshKey'],
    materialKey: KernelSceneObjectInput['materialKey'],
  ): void {
    if (row.stamp !== this.stamp) {
      row.stamp = this.stamp;
      this.seen++;
    }
    if (row.meshKey !== meshKey) row.meshKey = meshKey;
    if (row.materialKey !== materialKey) row.materialKey = materialKey;
  }

  private hasRowMetaChanged(
    row: SceneObjectRecord,
    meshId: MeshId,
    materialId: MaterialId,
    queue: number,
    effectiveFlags: number,
    skinSlot: number,
    entityOrder: number,
    submeshStart: number,
    layerMask: number,
    skinned: boolean,
  ): boolean {
    if (
      row.meshId !== meshId ||
      row.materialId !== materialId ||
      (row.baseQueue ?? row.queue) !== queue ||
      row.objFlags !== effectiveFlags
    ) {
      return true;
    }
    return (
      row.skinSlot !== skinSlot ||
      !sameOrderAndSubmesh(row, entityOrder, submeshStart) ||
      row.layerMask !== layerMask ||
      row.skinned !== skinned
    );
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
    const isMaskedCaster =
      (row.objFlags & (VISIBLE_SHADOW_CASTER | OBJ_FLAG_MASKED)) ===
      (VISIBLE_SHADOW_CASTER | OBJ_FLAG_MASKED);
    if (values === undefined && affine === 0 && slot === 0 && invMask === 0 && paramX === 0) {
      if (last !== NO_DRAW_PARAMS) {
        const hadAlphaOrFade = (last[3] ?? 0) !== 0 || (last[6] ?? 0) !== 0;
        row.params = NO_DRAW_PARAMS;
        this.drawParams.push(row);
        if (isMaskedCaster && hadAlphaOrFade) {
          this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
        }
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
    const alphaOrFadeChanged = lastU[3] !== nextU[3] || lastU[6] !== nextU[6];
    if (last === NO_DRAW_PARAMS) row.params = new Float32Array(8);
    const dstU = new Uint32Array(row.params.buffer, row.params.byteOffset, 8);
    dstU.set(nextU);
    this.drawParams.push(row);
    if (isMaskedCaster && alphaOrFadeChanged) {
      this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
    }
  }

  updateQueueOverrides(resolveQueue: (row: SceneObjectRecord) => number): boolean {
    let changed = false;
    for (const row of this.rows.values()) {
      const nextQ = resolveQueue(row);
      if (row.queue === nextQ) continue;
      if ((row.objFlags & VISIBLE_TRANSPARENT) === VISIBLE_TRANSPARENT) {
        if (row.queue === 2550) this.waterSlw -= 1;
        if (nextQ === 2550) this.waterSlw += 1;
      }
      row.queue = nextQ;
      this.upserts.push(row);
      changed = true;
    }
    return changed;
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
    if ((row.objFlags & VISIBLE_TRANSPARENT) === VISIBLE_TRANSPARENT) {
      this.transparent += sign;
      if (sign > 0) this.transparentRows.add(row);
      else this.transparentRows.delete(row);
      if (row.queue === 2550) this.waterSlw += sign;
    }
    if (row.skinned && (row.objFlags & OBJ_FLAG_RT_ONLY) === 0) this.skinned += sign;
    if ((row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER) {
      if (row.skinned) {
        if (sign > 0) this.skinnedCasters.add(row);
        else this.skinnedCasters.delete(row);
      }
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
    return this.byObjectId.get(objectId)?.entityId;
  }

  updateRowTintByObjectId(
    objectId: number,
    r: number,
    g: number,
    b: number,
    a: number,
    writer: SceneDeltaWriter,
  ): boolean {
    const row = this.byObjectId.get(objectId);
    if (row === undefined) return false;
    const fr = Math.fround(r);
    const fg = Math.fround(g);
    const fb = Math.fround(b);
    const fa = Math.fround(a);
    const last = row.params;
    if (last[0] === fr && last[1] === fg && last[2] === fb && last[3] === fa) {
      return false;
    }
    const alphaChanged = last[3] !== fa;
    if (last === NO_DRAW_PARAMS) {
      row.params = new Float32Array(8);
    }
    row.params[0] = fr;
    row.params[1] = fg;
    row.params[2] = fb;
    row.params[3] = fa;
    writer.setDrawParams([row.objectId], row.params, 1);
    if (
      alphaChanged &&
      (row.objFlags & (VISIBLE_SHADOW_CASTER | OBJ_FLAG_MASKED)) ===
        (VISIBLE_SHADOW_CASTER | OBJ_FLAG_MASKED)
    ) {
      this.recordShadowBounds(row, (row.objFlags & OBJ_FLAG_STATIC) !== 0);
    }
    return true;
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
    this.skinnedCasters.clear();
    this.transparentRows.clear();
    this.denseRows.length = 0;
    this.matrices.clear();
    this.transparent = 0;
    this.waterSlw = 0;
    this.skinned = 0;
    this.staticShadowCasters = 0;
    this.dynamicShadowCasters = 0;
  }

  getByObjectId(objectId: number): SceneObjectRecord | undefined {
    return this.byObjectId.get(objectId);
  }

  /**
   * Accumulates per-view visible standard-transparent vs Single-Layer Water (`queue === 2550`)
   * counts over the tracked visible transparent subset (`O(T)` with `O(1)` empty fast path).
   * Accounts for `instanceShadowMin/Max` aggregate instance bounds and unbounded batches (`null`).
   */
  accumulateVisibleTranslucencyCounts(
    planes24: Float32Array,
    layerMask: number,
    out: MutableTranslucencyCountAccumulator,
    isExternallyInstanced?: (entityId: number) => boolean,
  ): void {
    if (this.transparentRows.size === 0) return;
    for (const row of this.transparentRows) {
      const isWaterSlw = row.queue === 2550;
      if (isWaterSlw) out.trackedWaterSlwTotal += 1;
      else out.trackedStandardTotal += 1;
      if ((row.layerMask & layerMask) === 0) continue;
      const unboundedInstance =
        row.instanceShadowMin === null ||
        row.instanceShadowMax === null ||
        isExternallyInstanced?.(row.entityId) === true;
      const alwaysVisible =
        unboundedInstance ||
        row.skinned ||
        row.skinSlot !== 0 ||
        (row.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0;
      if (alwaysVisible || isRowBoundsVisibleInFrustum(row, planes24)) {
        if (isWaterSlw) {
          out.waterSlwCount += 1;
          if (unboundedInstance) out.waterSlwConservative = true;
        } else {
          out.standardTransparentCount += 1;
          if (unboundedInstance) out.standardTransparentConservative = true;
        }
      }
    }
  }

  /** Mirrored writes have already been submitted in render space. */
  private rememberRenderPosition(row: SceneObjectRecord): void {
    const origin = row.absoluteOrigin;
    if (!origin) return;
    for (let i = 0; i < 3; i++)
      origin[i] = (row.world[row.offset + 12 + i] ?? 0) - (this.viewOffset[i] ?? 0);
  }

  mirrorWorldByObjectId(
    objectId: number,
    matrix: ArrayLike<number>,
    writer?: SceneDeltaWriter,
  ): void {
    const row = this.byObjectId.get(objectId);
    if (row === undefined) return;
    const moved = worldMatrixDiffers(row, matrix);
    const isShadowCaster = (row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const wasStatic = (row.objFlags & OBJ_FLAG_STATIC) !== 0;
    if (isShadowCaster) this.recordShadowBounds(row, wasStatic);
    for (let k = 0; k < 16; k++) row.world[row.offset + k] = matrix[k] as number;
    this.rememberRenderPosition(row);
    let nextStatic = wasStatic;
    if (wasStatic && moved) {
      this.count(row, -1);
      row.objFlags &= ~OBJ_FLAG_STATIC;
      this.count(row, 1);
      nextStatic = false;
      writer?.upsertObjects([row]);
    }
    if (isShadowCaster) this.recordShadowBounds(row, nextStatic);
  }

  finishSnapshot(): void {
    if (this.seen === this.rows.size) return;
    for (const row of this.rows.values()) {
      if (row.stamp !== this.stamp) this.remove(row.entityId);
    }
  }

  /** A view origin change moves the coordinate frame, not the primitive.
   * Invalidate both caster bounds without demoting static meshes or rebuilding
   * their material, submesh, skin or instance bindings. */
  rebaseView(translation: readonly [number, number, number]): void {
    const current = this.viewOffset;
    if (
      current[0] === translation[0] &&
      current[1] === translation[1] &&
      current[2] === translation[2]
    )
      return;
    current[0] = translation[0];
    current[1] = translation[1];
    current[2] = translation[2];
    for (const row of this.rows.values()) {
      this.rebaseRow(row, translation);
    }
  }

  private rebaseRow(row: SceneObjectRecord, translation: readonly [number, number, number]): void {
    const origin = row.absoluteOrigin;
    const sbOrigin = row.shadowBoundsOrigin;
    if (!origin && !sbOrigin) return;
    const { world, offset, objFlags } = row;
    const i = offset + 12;
    let worldChanged = false;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    if (origin) {
      nx = Math.fround(origin[0] + translation[0]);
      ny = Math.fround(origin[1] + translation[1]);
      nz = Math.fround(origin[2] + translation[2]);
      worldChanged = world[i] !== nx || world[i + 1] !== ny || world[i + 2] !== nz;
    }
    const hasBoundsRebase = sbOrigin !== undefined && row.shadowBoundsWorld !== undefined;
    if (!worldChanged && !hasBoundsRebase) return;
    const casts = (objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
    const fixed = (objFlags & OBJ_FLAG_STATIC) !== 0;
    if (casts) this.recordShadowBounds(row, fixed);
    if (worldChanged) {
      world[i] = nx;
      world[i + 1] = ny;
      world[i + 2] = nz;
      // The writer reads the final value, including any object edit later in this batch.
      row.rebasedAt = this.stamp;
      this.transforms.push(row);
    }
    const boundsChanged = rebaseRowShadowBounds(row, translation);
    if (casts && (worldChanged || boundsChanged)) this.recordShadowBounds(row, fixed);
  }

  private copyMovedWorld(
    row: SceneObjectRecord,
    matrices: Float32Array,
    offset: number,
    absolute: boolean,
  ): void {
    for (let k = 0; k < 16; k++) row.world[row.offset + k] = matrices[offset + k] as number;
    if (!absolute) {
      if (row.absoluteOrigin) this.rememberRenderPosition(row);
      return;
    }
    row.absoluteOrigin ??= [0, 0, 0];
    const position = row.absoluteOrigin;
    for (let i = 0; i < 3; i++) {
      const v = matrices[offset + 12 + i] ?? 0;
      position[i] = v;
      row.world[row.offset + 12 + i] = v + (this.viewOffset[i] ?? 0);
    }
  }

  moveBatch(ids: ArrayLike<number>, matrices: Float32Array, count: number, absolute = false): void {
    const start = this.transforms.length;
    for (let i = 0; i < count; i++) {
      const id = ids[i] as number;
      const row = id >= 0 && id < DENSE_ROW_LIMIT ? this.denseRows[id] : this.rows.get(id);
      if (row === undefined) continue;
      const isShadowCaster = (row.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER;
      const wasStatic = (row.objFlags & OBJ_FLAG_STATIC) !== 0;
      if (isShadowCaster) this.recordShadowBounds(row, wasStatic);
      const offset = i * 16;
      this.copyMovedWorld(row, matrices, offset, absolute);
      if (wasStatic) {
        this.count(row, -1);
        row.objFlags &= ~OBJ_FLAG_STATIC;
        this.upserts.push(row);
        this.count(row, 1);
      }
      if (isShadowCaster) this.recordShadowBounds(row, false);
      if (row.rebasedAt !== this.stamp) this.transforms.push(row);
    }
    // The caller's packed buffer is already render-space only in the unshifted path.
    if (
      !absolute &&
      count > 0 &&
      this.transforms.length - start === count &&
      matrices.length >= count * 16
    ) {
      this.packedStart = start;
      this.packedCount = count;
      this.packedMatrices = matrices;
    }
  }
}

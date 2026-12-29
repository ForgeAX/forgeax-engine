// Zero-allocation binary FXK1 SceneDelta encoder (bit-identical with Rust kernel-core::scene).

import type { RenderKernelExecutionTarget } from './kernel-interfaces.js';
import type {
  LightId,
  MaterialId,
  MeshId,
  RenderObjectId,
  TextureId,
} from './kernel-primitives.js';
import { kernelErr } from './kernel-primitives.js';
import { isDirectionalShadowCaster } from './math.js';
import type { KernelStandardLightInput } from './pipeline-types.js';

export const SCENE_DELTA_MAGIC = 0x4658_4b31; // "FXK1"
export const SCENE_DELTA_VERSION = 2;
export const SCENE_DELTA_HEADER_BYTES = 64;

export const DELTA_FLAG_BASELINE = 1 << 0;
export const DELTA_FLAG_TEMPORAL_RESET = 1 << 1;
export const DELTA_FLAG_CLEAR_SCENE = 1 << 2;

export const OP_UPSERT_OBJECTS = 0x01;
export const OP_REMOVE_OBJECTS = 0x02;
export const OP_SET_TRANSFORMS = 0x03;
export const OP_SET_SKIN_JOINTS = 0x04;
export const OP_SET_DRAW_PARAMS = 0x05;
export const OP_UPDATE_MATERIAL_PARAMS = 0x06;
export const OP_UPDATE_MATERIAL_BINDINGS = 0x07;
export const OP_SET_LIGHTS = 0x08;
export const OP_SET_ENVIRONMENT = 0x09;
export const OP_SET_INSTANCES = 0x0a;
export const OP_SET_CLUSTER_DATA = 0x0b;
export const OP_SLAB_UPSERT_NODES = 0x0c;
export const OP_SLAB_FREE_SLOTS = 0x0d;
export const OP_SLAB_SET_LOCAL_TRS = 0x0e;
export const OP_SLAB_COMPUTE_SKIN_JOINTS = 0x0f;
export const OP_SET_INSTANCE_PAYLOAD = 0x10;

export interface SlabSkinJointBindingInput {
  readonly boneTransformSlot: number;
  readonly rootInvSlot: number;
  readonly dstJointIndex: number;
  readonly invBindMatrix: ArrayLike<number>;
}

const INSTANCES_FLAG_MEMBER_BOUNDS = 1 << 3;
export const INSTANCES_FLAG_HAS_COLORS = 1 << 0;
export const INSTANCES_FLAG_WRITE_INSTANCE_INDEX = 1 << 1;
export const INSTANCES_FLAG_MATRICES_ARE_WORLD_SPACE = 1 << 2;
export const INSTANCES_FLAG_HAS_CUSTOM_DATA = 1 << 4;
export const INSTANCES_FLAG_HAS_RANDOMS = 1 << 5;

export const OBJ_FLAG_VISIBLE = 1 << 0;
export const OBJ_FLAG_CAST_SHADOW = 1 << 1;
export const OBJ_FLAG_RECEIVE_SHADOW = 1 << 2;
export const OBJ_FLAG_FRUSTUM_CULLED = 1 << 3;
export const OBJ_FLAG_TRANSPARENT = 1 << 4;
export const OBJ_FLAG_MASKED = 1 << 5;
export const OBJ_FLAG_GPU_DRIVEN = 1 << 6;
export const OBJ_FLAG_STATIC = 1 << 7;
export const OBJ_FLAG_RAY_TRACING_FAR_FIELD = 1 << 8;
/** Raster-only scene row excluded from TLAS/BLAS/Surface Cache (e.g. raster LOD slots). */
export const OBJ_FLAG_SKIP_RT = 1 << 9;
/** RT & Surface-Cache-only proxy row (`OBJ_FLAG_VISIBLE == 0`, skipped by raster/cull passes). */
export const OBJ_FLAG_RT_ONLY = 1 << 10;

export const LIGHT_KIND_DIRECTIONAL = 0;
export const LIGHT_KIND_POINT = 1;
export const LIGHT_KIND_SPOT = 2;
export const LIGHT_KIND_RECT = 3;

export const UPSERT_RECORD_WORDS = 14;
export const LIGHT_RECORD_WORDS = 24;

export interface UpsertObjectInput {
  readonly objectId: RenderObjectId;
  readonly meshId: MeshId;
  readonly submeshStart?: number;
  readonly submeshCount?: number;
  readonly materialId: MaterialId;
  readonly layerMask?: number;
  readonly objFlags?: number;
  readonly skinSlot?: number;
  readonly queue?: number;
  readonly entityOrder?: number;
  readonly localBoundsMin: readonly [number, number, number];
  readonly localBoundsMax: readonly [number, number, number];
}

export interface SceneTransformRow<T extends Float32Array | Float64Array = Float32Array> {
  readonly objectId: RenderObjectId;
  world: T;
  offset: number;
}

/** Consecutive mesh instances sharing an optional RGB attribute and per-object TSL params. */
export interface SceneInstanceParams {
  readonly rows: readonly { readonly objectId: RenderObjectId; readonly skinSlot: number }[];
  colors: ArrayLike<number> | undefined;
  /** When true, writes local 0-based instance index into `params1.x`. */
  instanceIndices?: boolean | undefined;
  /** Optional per-object scalar value written into `params1.y` (e.g. TSL `reference()`). */
  objectParamY?: number | undefined;
  /** Optional per-object scalar value written into `params1.z` (e.g. receiveShadow / detached skin flag). */
  objectParamZ?: number | undefined;
  /** Optional first row index to emit when only appended rows need parameter upload. */
  startIndex?: number | undefined;
}

/** Packed per-object GPU instanced batch payload (`OP_SET_INSTANCES = 0x0A`). */
export interface SceneInstancedBatchInput {
  readonly objectId: RenderObjectId;
  readonly instanceCount: number;
  /** CPU-only aggregate after all member transforms. Published corners must stay immutable. */
  readonly shadowBounds?:
    | {
        readonly boundsMin: readonly [number, number, number];
        readonly boundsMax: readonly [number, number, number];
      }
    | undefined;
  /** Mesh-local min.xyz and max.xyz, before applying any member transform. */
  readonly memberBounds?: ArrayLike<number> | undefined;
  readonly paramY?: number | undefined;
  readonly paramZ?: number | undefined;
  readonly flags?: number | undefined;
  readonly matrices?: ArrayLike<number> | undefined;
  readonly colors?: ArrayLike<number> | undefined;
  /** UE 5.9 `NumCustomDataFloats` per instance (0 when unused). */
  readonly numCustomDataFloats?: number | undefined;
  /** Contiguous `numCustomDataFloats * instanceCount` floats. */
  readonly customData?: ArrayLike<number> | undefined;
  /** Per-instance UE 5.9 `PerInstanceRandom` values in `[0, 1)` (`instanceCount` floats). */
  readonly randoms?: ArrayLike<number> | undefined;
}

/** Single-object UE 5.9 `FInstanceSceneData` payload row (`OP_SET_INSTANCE_PAYLOAD = 0x10`). */
export interface SceneObjectInstancePayloadInput {
  readonly objectId: RenderObjectId;
  readonly randomId: number;
  readonly customData?: ArrayLike<number> | undefined;
}

export interface LightInput {
  readonly lightId: LightId;
  readonly kind: 0 | 1 | 2;
  readonly castShadow: boolean;
  readonly cascadeCount?: number;
  readonly layerMask?: number;
  readonly range?: number;
  readonly position: readonly [number, number, number];
  readonly intensity: number;
  readonly direction: readonly [number, number, number];
  readonly outerConeCos?: number;
  readonly color: readonly [number, number, number];
  /** UE 5.9 `IndirectLightingIntensity` multiplier for Lumen GI/reflections (defaults to `1.0`). */
  readonly indirectLightingIntensity?: number;
}

const ORIGIN = [0, 0, 0] as const;
const DOWN = [0, -1, 0] as const;
type SceneLight = LightInput | KernelStandardLightInput;
function resolveLightSlotMeta(l: SceneLight): number {
  if (l.kind === 'rect') {
    const rectExtra = l as {
      readonly twoSided?: boolean | undefined;
      readonly rectTwoSided?: boolean | undefined;
    };
    return rectExtra.twoSided === true || rectExtra.rectTwoSided === true ? 1 : 0;
  }
  return l.cascadeCount ?? 1;
}

function lightKind(kind: SceneLight['kind']): number {
  if (typeof kind === 'number') return kind;
  if (kind === 'directional') return LIGHT_KIND_DIRECTIONAL;
  if (kind === 'point') return LIGHT_KIND_POINT;
  if (kind === 'rect') return LIGHT_KIND_RECT;
  return LIGHT_KIND_SPOT;
}

export interface EnvironmentInput {
  readonly skylightColor: readonly [number, number, number];
  readonly skylightIntensity: number;
  readonly groundColor: readonly [number, number, number];
  readonly fogMode: number;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly fogNear: number;
  readonly fogFar: number;
  readonly iblTextureId: TextureId | 0;
}

/**
 * Reusable zero-allocation FXK1 binary writer.
 * Can write directly into an owned ArrayBuffer OR a WASM linear memory slice.
 */
export class SceneDeltaWriter {
  private buffer: ArrayBuffer;
  private u8: Uint8Array;
  private dv: DataView;
  private byteCursor = SCENE_DELTA_HEADER_BYTES;
  private opCount = 0;
  private externalResize?: (minBytes: number) => Uint8Array;
  private clearedScene = false;
  private slabPoseChanged = false;
  /** Scoped to the current partition write. Never retained by a packet or its retry. */
  onInstanceBatch?: ((batch: SceneInstancedBatchInput) => void) | undefined;

  get hasSlabPoseChanges(): boolean {
    return this.slabPoseChanged;
  }

  private readonly rowOps: number[] = [];

  get isSceneClearDelta(): boolean {
    return this.clearedScene;
  }

  get sceneRowOps(): readonly number[] {
    return this.rowOps;
  }

  constructor(initialBytes = 64 * 1024) {
    this.buffer = new ArrayBuffer(initialBytes);
    this.u8 = new Uint8Array(this.buffer);
    this.dv = new DataView(this.buffer);
  }

  /** Rebinds this writer onto an external backing view (e.g. WASM linear memory). */
  bindExternal(view: Uint8Array, resize: (minBytes: number) => Uint8Array): void {
    this.buffer = view.buffer as ArrayBuffer;
    this.u8 = view;
    this.dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    this.externalResize = resize;
  }

  reset(
    epoch: number,
    revision: number,
    baseRevision: number,
    flags: number,
    elapsedSeconds = 0,
    deltaSeconds = 1 / 60,
    sampleTimeSeconds = elapsedSeconds,
    sortConfigBits = 0,
  ): this {
    this.ensureCapacity(SCENE_DELTA_HEADER_BYTES);
    this.dv.setUint32(0, SCENE_DELTA_MAGIC, true);
    this.dv.setUint32(4, SCENE_DELTA_VERSION, true);
    this.dv.setUint32(8, epoch >>> 0, true);
    this.dv.setUint32(12, revision >>> 0, true);
    this.dv.setUint32(16, baseRevision >>> 0, true);
    this.dv.setUint32(20, flags >>> 0, true);
    this.dv.setUint32(24, 0, true); // opCount patched in finish()
    this.dv.setUint32(28, 0, true); // payloadBytes patched in finish()
    this.dv.setFloat64(32, elapsedSeconds, true);
    this.dv.setFloat64(40, deltaSeconds, true);
    this.dv.setFloat64(48, sampleTimeSeconds, true);
    this.dv.setUint32(56, sortConfigBits >>> 0, true);
    this.dv.setUint32(60, 0, true);
    this.byteCursor = SCENE_DELTA_HEADER_BYTES;
    this.opCount = 0;
    this.slabPoseChanged = false;
    this.clearedScene = (flags & DELTA_FLAG_CLEAR_SCENE) !== 0;
    this.rowOps.length = 0;
    return this;
  }

  private ensureCapacity(minBytes: number): void {
    if (minBytes <= this.u8.byteLength) return;
    if (this.externalResize !== undefined) {
      const next = this.externalResize(minBytes);
      this.buffer = next.buffer as ArrayBuffer;
      this.u8 = next;
      this.dv = new DataView(next.buffer, next.byteOffset, next.byteLength);
      return;
    }
    let nextLen = this.u8.byteLength || 4096;
    while (nextLen < minBytes) nextLen *= 2;
    const nextBuf = new ArrayBuffer(nextLen);
    const nextU8 = new Uint8Array(nextBuf);
    nextU8.set(this.u8.subarray(0, this.byteCursor));
    this.buffer = nextBuf;
    this.u8 = nextU8;
    this.dv = new DataView(nextBuf);
  }

  upsertObjects(objects: readonly UpsertObjectInput[]): this {
    const count = objects.length;
    if (count === 0) return this;
    const bytes = 8 + count * UPSERT_RECORD_WORDS * 4;
    this.ensureCapacity(this.byteCursor + bytes);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_UPSERT_OBJECTS, true);
    this.dv.setUint32(p + 4, count >>> 0, true);
    p += 8;
    for (let i = 0; i < count; i++) {
      const o = objects[i] as UpsertObjectInput;
      const objId = o.objectId >>> 0;
      this.rowOps.push(OP_UPSERT_OBJECTS, objId);
      this.dv.setUint32(p, objId, true);
      this.dv.setUint32(p + 4, o.meshId >>> 0, true);
      this.dv.setUint32(
        p + 8,
        ((((o.submeshStart ?? 0) & 0xffff) << 16) | ((o.submeshCount ?? 1) & 0xffff)) >>> 0,
        true,
      );
      this.dv.setUint32(p + 12, o.materialId >>> 0, true);
      this.dv.setUint32(p + 16, (o.layerMask ?? 0xffff_ffff) >>> 0, true);
      this.dv.setUint32(
        p + 20,
        (o.objFlags ?? OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED) >>> 0,
        true,
      );
      this.dv.setUint32(p + 24, (o.skinSlot ?? 0) >>> 0, true);
      this.dv.setUint32(
        p + 28,
        ((((o.queue ?? 1000) & 0xffff) << 16) | ((o.entityOrder ?? 0) & 0xffff)) >>> 0,
        true,
      );
      this.dv.setFloat32(p + 32, o.localBoundsMin[0], true);
      this.dv.setFloat32(p + 36, o.localBoundsMin[1], true);
      this.dv.setFloat32(p + 40, o.localBoundsMin[2], true);
      this.dv.setFloat32(p + 44, o.localBoundsMax[0], true);
      this.dv.setFloat32(p + 48, o.localBoundsMax[1], true);
      this.dv.setFloat32(p + 52, o.localBoundsMax[2], true);
      p += UPSERT_RECORD_WORDS * 4;
    }
    this.byteCursor = p;
    this.opCount += 1;
    return this;
  }

  removeObjects(objectIds: ArrayLike<number>): this {
    const count = objectIds.length;
    if (count === 0) return this;
    const bytes = 8 + count * 4;
    this.ensureCapacity(this.byteCursor + bytes);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_REMOVE_OBJECTS, true);
    this.dv.setUint32(p + 4, count >>> 0, true);
    p += 8;
    for (let i = 0; i < count; i++) {
      const objId = (objectIds[i] ?? 0) >>> 0;
      this.rowOps.push(OP_REMOVE_OBJECTS, objId);
      this.dv.setUint32(p, objId, true);
      p += 4;
    }
    this.byteCursor = p;
    this.opCount += 1;
    return this;
  }

  /** Writes disjoint matrix rows, borrowing any already packed span directly from its source. */
  setTransformRows(
    transforms: readonly SceneTransformRow[],
    packed?: Float32Array,
    packedStart = 0,
    packedCount = 0,
  ): void {
    if (transforms.length > 0) {
      const count = transforms.length;
      const ids = this.beginObjectRows(OP_SET_TRANSFORMS, count, 68);
      for (let i = 0; i < count; i++) {
        this.dv.setUint32(ids + i * 4, (transforms[i] as SceneTransformRow).objectId, true);
      }
      const matrices = ids + count * 4;
      this.writeTransformRows(transforms, 0, packedStart, matrices);
      if (packed !== undefined) {
        const bytes = packedCount * 64;
        this.u8.set(
          new Uint8Array(packed.buffer, packed.byteOffset, bytes),
          matrices + packedStart * 64,
        );
      }
      this.writeTransformRows(transforms, packedStart + packedCount, count, matrices);
    }
  }

  setDrawParamRows(
    params: readonly { readonly objectId: RenderObjectId; readonly params: Float32Array }[],
  ): void {
    if (params.length > 0) {
      let p = this.beginObjectRows(OP_SET_DRAW_PARAMS, params.length, 36);
      for (const row of params) {
        this.dv.setUint32(p, row.objectId, true);
        const rawU32 = new Uint32Array(row.params.buffer, row.params.byteOffset, 8);
        for (let i = 0; i < 8; i++) this.dv.setUint32(p + 4 + i * 4, rawU32[i] as number, true);
        p += 36;
      }
    }
  }

  setInstanceParams(groups: readonly SceneInstanceParams[]): void {
    let count = 0;
    for (const group of groups) {
      const start = group.startIndex ?? 0;
      if (group.rows.length > start) count += group.rows.length - start;
    }
    if (count === 0) return;
    let p = this.beginObjectRows(OP_SET_DRAW_PARAMS, count, 36);
    for (const {
      rows,
      colors,
      instanceIndices,
      objectParamY,
      objectParamZ,
      startIndex,
    } of groups) {
      const paramY = objectParamY ?? 0;
      const paramZ = objectParamZ ?? 0;
      const start = startIndex ?? 0;
      for (let i = start; i < rows.length; i++, p += 36) {
        const row = rows[i] as (typeof rows)[number];
        this.dv.setUint32(p, row.objectId, true);
        this.dv.setFloat32(p + 4, colors?.[i * 3] ?? 0, true);
        this.dv.setFloat32(p + 8, colors?.[i * 3 + 1] ?? 0, true);
        this.dv.setFloat32(p + 12, colors?.[i * 3 + 2] ?? 0, true);
        this.dv.setFloat32(p + 16, colors === undefined ? 0 : 1, true);
        if (instanceIndices === true) {
          this.dv.setFloat32(p + 20, i, true);
        } else {
          this.dv.setUint32(p + 20, 0, true);
        }
        if (paramY !== 0) {
          this.dv.setFloat32(p + 24, paramY, true);
        } else {
          this.dv.setUint32(p + 24, 0, true);
        }
        if (paramZ !== 0) {
          this.dv.setFloat32(p + 28, paramZ, true);
        } else {
          this.dv.setUint32(p + 28, 0, true);
        }
        this.dv.setFloat32(p + 32, row.skinSlot, true);
      }
    }
  }

  private writeTransformRows(
    rows: readonly SceneTransformRow[],
    start: number,
    end: number,
    target: number,
  ): void {
    for (let i = start; i < end; ) {
      const row = rows[i] as SceneTransformRow;
      let next = i + 1;
      while (next < end) {
        const following = rows[next] as SceneTransformRow;
        if (following.world !== row.world || following.offset !== row.offset + (next - i) * 16)
          break;
        next++;
      }
      const dst = target + i * 64;
      if (next === i + 1) {
        for (let k = 0; k < 16; k++)
          this.dv.setFloat32(dst + k * 4, row.world[row.offset + k] as number, true);
      } else {
        this.u8.set(
          new Uint8Array(row.world.buffer, row.world.byteOffset + row.offset * 4, (next - i) * 64),
          dst,
        );
      }
      i = next;
    }
  }

  private beginObjectRows(op: number, count: number, stride: number): number {
    const p = this.byteCursor;
    this.ensureCapacity(p + 8 + count * stride);
    this.dv.setUint32(p, op, true);
    this.dv.setUint32(p + 4, count, true);
    this.byteCursor += 8 + count * stride;
    this.opCount++;
    return p + 8;
  }

  /** Registers/updates `[slot, parentSlot, objectId]` triples inside Rust `SceneSlabs`. */
  slabUpsertNodes(nodes: Uint32Array, count = Math.floor(nodes.length / 3)): this {
    if (count <= 0) return this;
    this.slabPoseChanged = true;
    const p = this.beginObjectRows(OP_SLAB_UPSERT_NODES, count, 12);
    this.u8.set(new Uint8Array(nodes.buffer, nodes.byteOffset, count * 12), p);
    return this;
  }

  /** Frees transform slots inside Rust `SceneSlabs`. */
  slabFreeSlots(slots: Uint32Array, count = slots.length): this {
    if (count <= 0) return this;
    this.slabPoseChanged = true;
    const p = this.beginObjectRows(OP_SLAB_FREE_SLOTS, count, 4);
    this.u8.set(new Uint8Array(slots.buffer, slots.byteOffset, count * 4), p);
    return this;
  }

  /** Streams 12-float local TRS rows into Rust `SceneSlabs` and triggers `propagate_slabs_and_sync()`. */
  slabSetLocalTrs(slots: Uint32Array, rows: Float32Array, count = slots.length): this {
    if (count <= 0) return this;
    this.slabPoseChanged = true;
    let p = this.beginObjectRows(OP_SLAB_SET_LOCAL_TRS, count, 52);
    for (let i = 0; i < count; i += 1) {
      this.dv.setUint32(p, (slots[i] ?? 0) >>> 0, true);
      const srcOff = rows.byteOffset + i * 48;
      this.u8.set(new Uint8Array(rows.buffer, srcOff, 48), p + 4);
      p += 52;
    }
    return this;
  }

  /** Streams `SkinBoneBinding` records so Rust executes `compute_skinned_joints()` directly on `SceneSlabs`. */
  slabComputeSkinJoints(bindings: readonly SlabSkinJointBindingInput[]): this {
    const count = bindings.length;
    if (count <= 0) return this;
    this.slabPoseChanged = true;
    let p = this.beginObjectRows(OP_SLAB_COMPUTE_SKIN_JOINTS, count, 80);
    for (let i = 0; i < count; i += 1) {
      const b = bindings[i] as SlabSkinJointBindingInput;
      this.dv.setUint32(p, b.boneTransformSlot >>> 0, true);
      this.dv.setUint32(p + 4, b.rootInvSlot >>> 0, true);
      this.dv.setUint32(p + 8, b.dstJointIndex >>> 0, true);
      this.dv.setUint32(p + 12, 0, true);
      for (let k = 0; k < 16; k += 1) {
        this.dv.setFloat32(p + 16 + k * 4, b.invBindMatrix[k] ?? 0, true);
      }
      p += 80;
    }
    return this;
  }

  /** Bulk writes column-major 4x4 matrices (`matrices.length >= count * 16`). */
  setTransforms(
    objectIds: ArrayLike<number>,
    matrices: Float32Array,
    count = objectIds.length,
  ): this {
    if (count === 0) return this;
    let p = this.beginObjectRows(OP_SET_TRANSFORMS, count, 68);
    for (let i = 0; i < count; i++) {
      const objId = (objectIds[i] ?? 0) >>> 0;
      this.rowOps.push(OP_REMOVE_OBJECTS, objId);
      this.dv.setUint32(p, objId, true);
      p += 4;
    }
    const srcBytes = new Uint8Array(matrices.buffer, matrices.byteOffset, count * 64);
    this.u8.set(srcBytes, p);
    return this;
  }

  /**
   * Zero-loop bulk transfer of a contiguous chunked transform slab (`objectIds` + `matrices`)
   * directly into `OP_SET_TRANSFORMS`. Free slots (`objectId === 0`) and unchanged 64-byte
   * matrices are skipped on the Rust side.
   */
  setTransformSlab(objectIds: Uint32Array, matrices: Float32Array, count: number): this {
    if (count <= 0) return this;
    const p = this.beginObjectRows(OP_SET_TRANSFORMS, count, 68);
    const idBytes = count * 4;
    this.u8.set(new Uint8Array(objectIds.buffer, objectIds.byteOffset, idBytes), p);
    this.u8.set(new Uint8Array(matrices.buffer, matrices.byteOffset, count * 64), p + idBytes);
    return this;
  }

  /** Streams packed column-major mat4x4 joint matrices (`matrices.length >= jointCount * 16`). */
  setSkinJoints(
    jointOffset: number,
    matrices: Float32Array,
    jointCount = Math.floor(matrices.length / 16),
  ): this {
    if (jointCount <= 0) return this;
    this.slabPoseChanged = true;
    const payloadBytes = 8 + jointCount * 64;
    this.ensureCapacity(this.byteCursor + 8 + payloadBytes);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_SET_SKIN_JOINTS, true);
    this.dv.setUint32(p + 4, payloadBytes >>> 0, true);
    this.dv.setUint32(p + 8, jointOffset >>> 0, true);
    this.dv.setUint32(p + 12, jointCount >>> 0, true);
    p += 16;
    const srcBytes = new Uint8Array(matrices.buffer, matrices.byteOffset, jointCount * 64);
    this.u8.set(srcBytes, p);
    this.byteCursor = p + jointCount * 64;
    this.opCount += 1;
    return this;
  }

  /** Bulk writes 8-float per-object draw params (`params.length >= count * 8`). */
  setDrawParams(
    objectIds: ArrayLike<number>,
    params: Float32Array,
    count = objectIds.length,
  ): this {
    if (count === 0) return this;
    let p = this.beginObjectRows(OP_SET_DRAW_PARAMS, count, 36);
    for (let i = 0; i < count; i++) {
      this.dv.setUint32(p, (objectIds[i] ?? 0) >>> 0, true);
      const base = i * 8;
      for (let k = 0; k < 8; k++) {
        this.dv.setFloat32(p + 4 + k * 4, params[base + k] ?? 0, true);
      }
      p += 36;
    }
    return this;
  }

  updateMaterialParams(materialId: MaterialId, byteOffset: number, payload: Uint8Array): this {
    const byteLen = payload.byteLength;
    const aligned = (byteLen + 3) & ~3;
    const total = 16 + aligned;
    this.ensureCapacity(this.byteCursor + total);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_UPDATE_MATERIAL_PARAMS, true);
    this.dv.setUint32(p + 4, 1, true);
    this.dv.setUint32(p + 8, materialId >>> 0, true);
    this.dv.setUint32(p + 12, (((byteLen & 0xffff) << 16) | (byteOffset & 0xffff)) >>> 0, true);
    p += 16;
    this.u8.set(payload, p);
    for (let z = byteLen; z < aligned; z++) this.u8[p + z] = 0;
    this.byteCursor = p + aligned;
    this.opCount += 1;
    return this;
  }

  private writeLightDirectionOrPointBias(
    p: number,
    l: SceneLight,
    direction: readonly [number, number, number],
  ): void {
    if (l.kind === 'directional' || l.kind === LIGHT_KIND_DIRECTIONAL) {
      const len = Math.hypot(direction[0], direction[1], direction[2]);
      const valid = len > 1e-6 && Number.isFinite(len);
      this.dv.setFloat32(p + 32, valid ? direction[0] / len : 0, true);
      this.dv.setFloat32(p + 36, valid ? direction[1] / len : -1, true);
      this.dv.setFloat32(p + 40, valid ? direction[2] / len : 0, true);
      return;
    }
    const biasLight =
      l.kind === 'point'
        ? (l as SceneLight & {
            readonly shadowBias?: number | undefined;
            readonly shadowNormalBias?: number | undefined;
          })
        : undefined;
    const hasPointBias =
      biasLight !== undefined &&
      (biasLight.shadowBias !== undefined || biasLight.shadowNormalBias !== undefined);
    this.dv.setFloat32(
      p + 32,
      hasPointBias ? (biasLight.shadowBias ?? 0.0025) : direction[0],
      true,
    );
    this.dv.setFloat32(
      p + 36,
      hasPointBias ? Math.max(0, biasLight.shadowNormalBias ?? 0.04) : direction[1],
      true,
    );
    this.dv.setFloat32(p + 40, hasPointBias ? 1.0 : direction[2], true);
  }

  private writeSpotOrDirShadowExtra(p: number, std: KernelStandardLightInput | undefined): void {
    const shInt = Math.max(0, Math.min(1, std?.shadowIntensity ?? 1.0));
    const isSpotOrDir = std !== undefined && std.kind !== 'point';
    const hasBias = isSpotOrDir && std.shadowBias !== undefined && Number.isFinite(std.shadowBias);
    const hasNormalBias =
      isSpotOrDir && std.shadowNormalBias !== undefined && Number.isFinite(std.shadowNormalBias);
    if (hasBias || hasNormalBias) {
      const shQ = Math.round(shInt * 511);
      const nbias = hasNormalBias
        ? Math.max(0, Math.min(1.6383, std.shadowNormalBias as number))
        : 0;
      const nbQ = Math.round(nbias * 10000);
      this.dv.setFloat32(p + 72, -(1 + nbQ * 512 + shQ), true);
      this.dv.setFloat32(p + 76, hasBias ? (std.shadowBias as number) : 0, true);
    } else {
      this.dv.setFloat32(p + 72, shInt, true);
      this.dv.setFloat32(p + 76, 0, true);
    }
  }

  /** Words 16..23 of a light record: cone or rect shape, then the emitting source. */
  private writeLightShape(p: number, l: SceneLight): void {
    // Words 16..19: rect half-height axis and length, or [innerConeCos, decay, shadowIntensity/packedBias, shadowBias].
    const outerCos = l.outerConeCos ?? 0.5;
    const std = 'lightId' in l ? undefined : l;
    const rectHalfHeight = std?.kind === 'rect' ? std.rectHalfHeight : undefined;
    if (std?.kind === 'rect') {
      this.dv.setFloat32(p + 64, rectHalfHeight?.[0] ?? 0, true);
      this.dv.setFloat32(p + 68, rectHalfHeight?.[1] ?? 1, true);
      this.dv.setFloat32(p + 72, rectHalfHeight?.[2] ?? 0, true);
      this.dv.setFloat32(p + 76, rectHalfHeight?.[3] ?? 0.5, true);
    } else {
      const innerCos =
        std?.innerConeCos !== undefined
          ? Math.max(outerCos, Math.min(1.0, std.innerConeCos))
          : Math.min(1.0, outerCos + (1.0 - outerCos) * 0.35);
      this.dv.setFloat32(p + 64, innerCos, true);
      this.dv.setFloat32(p + 68, std?.decay ?? 2.0, true);
      this.writeSpotOrDirShadowExtra(p, std);
    }
    // Words 20..23: emitting source half axis and radius.
    const axis = std?.sourceHalfAxis;
    const radius = std?.sourceRadius;
    this.dv.setFloat32(p + 80, axis?.[0] ?? 0, true);
    this.dv.setFloat32(p + 84, axis?.[1] ?? 0, true);
    this.dv.setFloat32(p + 88, axis?.[2] ?? 0, true);
    this.dv.setFloat32(p + 92, radius !== undefined && radius > 0 ? radius : 0, true);
  }

  private resolveLightSlotMeta(
    l: SceneLight,
    isPrimaryDir: boolean,
    nonPointSlots: number,
    castShadow: boolean,
  ): { readonly slotMeta: number; readonly nextNonPointSlots: number } {
    const base = resolveLightSlotMeta(l);
    if (!castShadow || l.intensity <= 0) {
      return { slotMeta: base, nextNonPointSlots: nonPointSlots };
    }
    if (isPrimaryDir) {
      return {
        slotMeta: Math.max(1, Math.min(4, Math.round(base))),
        nextNonPointSlots: nonPointSlots,
      };
    }
    if (l.kind !== 'spot' && l.kind !== 'rect' && l.kind !== 'directional') {
      return { slotMeta: base, nextNonPointSlots: nonPointSlots };
    }
    const explicit =
      l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
        ? Math.round(l.cascadeCount) - 1
        : nonPointSlots;
    if (explicit >= 4) return { slotMeta: 0, nextNonPointSlots: nonPointSlots };
    const next = explicit + 1;
    return {
      slotMeta: next,
      nextNonPointSlots: next > nonPointSlots ? next : nonPointSlots,
    };
  }

  private writeSingleLightRecord(
    p: number,
    l: SceneLight,
    isPrimaryDir: boolean,
    nonPointSlots: number,
  ): number {
    const raw = 'lightId' in l;
    const position = l.position ?? ORIGIN;
    const direction = l.direction ?? DOWN;
    const castShadow =
      l.kind === 'directional' ? isDirectionalShadowCaster(l) : l.castShadow === true;
    const { slotMeta, nextNonPointSlots } = this.resolveLightSlotMeta(
      l,
      isPrimaryDir,
      nonPointSlots,
      castShadow,
    );
    const hasIndirectIntensity = l.indirectLightingIntensity !== undefined;
    const indirectIntensity = hasIndirectIntensity
      ? Math.max(0, Number.isFinite(l.indirectLightingIntensity) ? l.indirectLightingIntensity : 1)
      : 1;
    this.dv.setUint32(p, (raw ? l.lightId : l.id) >>> 0, true);
    this.dv.setUint32(
      p + 4,
      ((lightKind(l.kind) & 0xff) |
        ((castShadow ? 1 : 0) << 8) |
        ((slotMeta & 0xff) << 16) |
        (hasIndirectIntensity ? 1 << 24 : 0)) >>>
        0,
      true,
    );
    this.dv.setUint32(
      p + 8,
      (raw ? (l.layerMask ?? 0xffff_ffff) : (l.lightingChannels ?? 0xffff_ffff)) >>> 0,
      true,
    );
    this.dv.setFloat32(p + 12, l.range ?? (raw ? Number.POSITIVE_INFINITY : 1e9), true);
    this.dv.setFloat32(p + 16, position[0], true);
    this.dv.setFloat32(p + 20, position[1], true);
    this.dv.setFloat32(p + 24, position[2], true);
    this.dv.setFloat32(p + 28, l.intensity, true);
    this.writeLightDirectionOrPointBias(p, l, direction);
    this.dv.setFloat32(p + 44, l.outerConeCos ?? 0.5, true);
    this.dv.setFloat32(p + 48, l.color[0], true);
    this.dv.setFloat32(p + 52, l.color[1], true);
    this.dv.setFloat32(p + 56, l.color[2], true);
    this.dv.setFloat32(p + 60, hasIndirectIntensity ? indirectIntensity : 0, true);
    this.writeLightShape(p, l);
    return nextNonPointSlots;
  }

  setLights(lights: readonly SceneLight[]): this {
    const count = lights.length;
    const bytes = 8 + count * LIGHT_RECORD_WORDS * 4;
    this.ensureCapacity(this.byteCursor + bytes);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_SET_LIGHTS, true);
    this.dv.setUint32(p + 4, count >>> 0, true);
    p += 8;
    let primaryDirIdx = -1;
    let nonPointSlots = 0;
    for (let i = 0; i < count; i++) {
      const l = lights[i] as SceneLight;
      if (!('lightId' in l) && isDirectionalShadowCaster(l)) {
        primaryDirIdx = i;
        nonPointSlots = Math.max(1, Math.min(4, Math.round(l.cascadeCount ?? 1)));
        break;
      }
    }
    for (let i = 0; i < count; i++) {
      const l = lights[i] as SceneLight;
      nonPointSlots = this.writeSingleLightRecord(p, l, i === primaryDirIdx, nonPointSlots);
      p += LIGHT_RECORD_WORDS * 4;
    }
    this.byteCursor = p;
    this.opCount += 1;
    return this;
  }

  /** Streams packed clustered-lighting u32 buffer `[header(16) | dirIndices | grid | lightIndexList]`. */
  setClusterData(words: Uint32Array): this {
    const wordCount = words.length;
    const payloadBytes = wordCount * 4;
    this.ensureCapacity(this.byteCursor + 8 + payloadBytes);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_SET_CLUSTER_DATA, true);
    this.dv.setUint32(p + 4, wordCount >>> 0, true);
    p += 8;
    if (payloadBytes > 0) {
      const srcBytes = new Uint8Array(words.buffer, words.byteOffset, payloadBytes);
      this.u8.set(srcBytes, p);
      p += payloadBytes;
    }
    this.byteCursor = p;
    this.opCount += 1;
    return this;
  }

  /** Append a changed light table and borrow its encoded bytes until the writer is reused. */
  setChangedLights(
    lights: readonly SceneLight[],
    published: Uint8Array | undefined,
  ): Uint8Array | undefined {
    if (lights.length === 0 && published?.length === 8) return undefined;
    const start = this.byteCursor;
    this.setLights(lights);
    if (published?.length === this.byteCursor - start) {
      let i = 0;
      while (i < published.length && this.u8[start + i] === published[i]) i++;
      if (i === published.length) {
        this.byteCursor = start;
        this.opCount--;
        return undefined;
      }
    }
    return this.u8.subarray(start, this.byteCursor);
  }

  setEnvironment(env: EnvironmentInput): this {
    this.ensureCapacity(this.byteCursor + 72);
    let p = this.byteCursor;
    this.dv.setUint32(p, OP_SET_ENVIRONMENT, true);
    this.dv.setUint32(p + 4, 1, true);
    p += 8;
    this.dv.setFloat32(p, env.skylightColor[0], true);
    this.dv.setFloat32(p + 4, env.skylightColor[1], true);
    this.dv.setFloat32(p + 8, env.skylightColor[2], true);
    this.dv.setFloat32(p + 12, env.skylightIntensity, true);
    this.dv.setFloat32(p + 16, env.groundColor[0], true);
    this.dv.setFloat32(p + 20, env.groundColor[1], true);
    this.dv.setFloat32(p + 24, env.groundColor[2], true);
    this.dv.setUint32(p + 28, env.fogMode >>> 0, true);
    this.dv.setFloat32(p + 32, env.fogDensity, true);
    this.dv.setFloat32(p + 36, env.fogHeightFalloff, true);
    this.dv.setFloat32(p + 40, env.fogNear, true);
    this.dv.setFloat32(p + 44, env.fogFar, true);
    this.dv.setUint32(p + 48, env.iblTextureId >>> 0, true);
    this.dv.setUint32(p + 52, 0, true);
    this.dv.setUint32(p + 56, 0, true);
    this.dv.setUint32(p + 60, 0, true);
    this.byteCursor = p + 64;
    this.opCount += 1;
    return this;
  }

  private instanceMemberBounds(
    input: SceneInstancedBatchInput,
    count: number,
  ): ArrayLike<number> | undefined {
    return count > 0 && input.memberBounds?.length === 6 ? input.memberBounds : undefined;
  }

  private writeFloat32Slice(
    cursor: number,
    src: ArrayLike<number>,
    count: number,
    fallback: number,
  ): number {
    if (src instanceof Float32Array && src.length >= count) {
      this.u8.set(new Uint8Array(src.buffer, src.byteOffset, count * 4), cursor);
    } else {
      for (let i = 0; i < count; i++) {
        this.dv.setFloat32(cursor + i * 4, src[i] ?? fallback, true);
      }
    }
    return cursor + count * 4;
  }

  private resolveInstancesLayout(input: SceneInstancedBatchInput): {
    count: number;
    flags: number;
    hasColors: boolean;
    bounds: ArrayLike<number> | undefined;
    numCustomFloats: number;
    hasRandoms: boolean;
    payloadBytes: number;
  } {
    const count = Math.max(0, input.instanceCount | 0);
    const rawFlags = (input.flags ?? 0) & 0xffff;
    const hasColors =
      count > 0 && input.colors !== undefined && (rawFlags & INSTANCES_FLAG_HAS_COLORS) !== 0;
    const bounds = this.instanceMemberBounds(input, count);
    const numCustomFloats =
      count > 0 && input.customData !== undefined
        ? Math.max(0, Math.trunc(input.numCustomDataFloats ?? 0))
        : 0;
    const hasRandoms = count > 0 && input.randoms !== undefined && input.randoms.length >= count;
    const flags =
      (rawFlags &
        ~(
          INSTANCES_FLAG_HAS_COLORS |
          INSTANCES_FLAG_MEMBER_BOUNDS |
          INSTANCES_FLAG_HAS_CUSTOM_DATA |
          INSTANCES_FLAG_HAS_RANDOMS
        )) |
      (hasColors ? INSTANCES_FLAG_HAS_COLORS : 0) |
      (bounds ? INSTANCES_FLAG_MEMBER_BOUNDS : 0) |
      (numCustomFloats > 0 ? INSTANCES_FLAG_HAS_CUSTOM_DATA : 0) |
      (hasRandoms ? INSTANCES_FLAG_HAS_RANDOMS : 0);
    const customBytes = numCustomFloats > 0 ? 4 + count * numCustomFloats * 4 : 0;
    const randomBytes = hasRandoms ? count * 4 : 0;
    const payloadBytes =
      16 + count * (hasColors ? 76 : 64) + (bounds ? 24 : 0) + customBytes + randomBytes;
    return { count, flags, hasColors, bounds, numCustomFloats, hasRandoms, payloadBytes };
  }

  /**
   * Attaches (or clears when `instanceCount === 0`) a contiguous instance batch to an existing
   * `objectId` (`OP_SET_INSTANCES = 0x0A`), avoiding N individual `SceneObject` rows during
   * frustum culling and draw planning.
   */
  setInstances(input: SceneInstancedBatchInput): this {
    const { count, flags, hasColors, bounds, numCustomFloats, hasRandoms, payloadBytes } =
      this.resolveInstancesLayout(input);
    this.ensureCapacity(this.byteCursor + 8 + payloadBytes);
    const p = this.byteCursor;
    this.dv.setUint32(p, (OP_SET_INSTANCES | (flags << 16)) >>> 0, true);
    this.dv.setUint32(p + 4, payloadBytes >>> 0, true);
    this.dv.setUint32(p + 8, input.objectId >>> 0, true);
    this.dv.setUint32(p + 12, count >>> 0, true);
    this.dv.setFloat32(p + 16, input.paramY ?? 0, true);
    this.dv.setFloat32(p + 20, input.paramZ ?? 0, true);
    let cursor = p + 24;
    if (count > 0 && input.matrices !== undefined) {
      cursor = this.writeFloat32Slice(cursor, input.matrices, count * 16, 0);
    }
    if (hasColors && input.colors !== undefined) {
      cursor = this.writeFloat32Slice(cursor, input.colors, count * 3, 1);
    }
    if (bounds) {
      cursor = this.writeFloat32Slice(cursor, bounds, 6, 0);
    }
    if (numCustomFloats > 0 && input.customData !== undefined) {
      this.dv.setUint32(cursor, numCustomFloats >>> 0, true);
      cursor = this.writeFloat32Slice(cursor + 4, input.customData, count * numCustomFloats, 0);
    }
    if (hasRandoms && input.randoms !== undefined) {
      this.writeFloat32Slice(cursor, input.randoms, count, 0);
    }
    this.byteCursor = p + 8 + payloadBytes;
    this.opCount += 1;
    this.onInstanceBatch?.(input);
    return this;
  }

  /**
   * Sets UE 5.9-style per-object `RandomID` and `PerInstanceCustomData` payloads for individual
   * or CPU-expanded scene object rows (`OP_SET_INSTANCE_PAYLOAD = 0x10`).
   */
  setInstancePayloads(entries: readonly SceneObjectInstancePayloadInput[]): this {
    if (entries.length === 0) return this;
    let payloadBytes = 4;
    for (const entry of entries) {
      payloadBytes += 12 + (entry.customData?.length ?? 0) * 4;
    }
    this.ensureCapacity(this.byteCursor + 8 + payloadBytes);
    const p = this.byteCursor;
    this.dv.setUint32(p, OP_SET_INSTANCE_PAYLOAD >>> 0, true);
    this.dv.setUint32(p + 4, payloadBytes >>> 0, true);
    this.dv.setUint32(p + 8, entries.length >>> 0, true);
    let cursor = p + 12;
    for (const entry of entries) {
      const data = entry.customData;
      const dataLen = data?.length ?? 0;
      this.dv.setUint32(cursor, entry.objectId >>> 0, true);
      this.dv.setFloat32(cursor + 4, entry.randomId, true);
      this.dv.setUint32(cursor + 8, dataLen >>> 0, true);
      cursor += 12;
      if (dataLen > 0 && data !== undefined) {
        cursor = this.writeFloat32Slice(cursor, data, dataLen, 0);
      }
    }
    this.byteCursor = p + 8 + payloadBytes;
    this.opCount += 1;
    return this;
  }

  /** Own the exact rejected payload across another caller or WASM memory growth. */
  snapshot(): SceneDeltaWriter {
    this.ensureCapacity(this.byteCursor);
    const result = new SceneDeltaWriter(this.byteCursor);
    result.u8.set(this.u8.subarray(0, this.byteCursor));
    result.byteCursor = this.byteCursor;
    result.opCount = this.opCount;
    return result;
  }

  finish(): Uint8Array {
    this.ensureCapacity(this.byteCursor);
    const payloadBytes = this.byteCursor - SCENE_DELTA_HEADER_BYTES;
    this.dv.setUint32(24, this.opCount >>> 0, true);
    this.dv.setUint32(28, payloadBytes >>> 0, true);
    return this.u8.subarray(0, this.byteCursor);
  }

  get byteLength(): number {
    return this.byteCursor;
  }
}

/** Accepted scene state. Shadow changes travel with the exact rejected bytes through retry. */
export class KernelScenePublication {
  private acceptedRevision = 0;
  get revision(): number {
    return this.acceptedRevision;
  }
  private pending:
    | { readonly writer: SceneDeltaWriter; readonly shadowChanged: boolean }
    | undefined;
  private shadowCastersRevision = 0;
  get shadowRevision(): number {
    return this.shadowCastersRevision;
  }
  invalidateShadowCasters(): void {
    this.shadowCastersRevision++;
  }
  private previousLights: Uint8Array | undefined;
  private lightOffset = 0;
  private lightLength = 0;
  private previousClusters = new Uint32Array(0);
  private clusterOffset = 0;
  private clusterLength = 0;
  private previousClusterLength = 0;
  private lastCommittedSortConfigBits = 0;

  get sortConfigBits(): number {
    return this.lastCommittedSortConfigBits;
  }

  hasSortConfigChange(sortConfigBits: number | undefined): boolean {
    return (
      sortConfigBits !== undefined && sortConfigBits >>> 0 !== this.lastCommittedSortConfigBits
    );
  }

  begin(
    writer: SceneDeltaWriter,
    elapsedSeconds = 0,
    deltaSeconds = 1 / 60,
    sortConfigBits?: number,
  ): void {
    const effectiveSortBits =
      sortConfigBits === undefined ? this.lastCommittedSortConfigBits : sortConfigBits >>> 0;
    writer.reset(
      1,
      this.revision + 1,
      this.revision,
      this.revision === 0 ? DELTA_FLAG_BASELINE : 0,
      elapsedSeconds,
      deltaSeconds,
      elapsedSeconds,
      effectiveSortBits,
    );
    this.lightLength = this.clusterLength = 0;
  }

  get hasStagedLights(): boolean {
    return this.lightLength > 0;
  }

  lights(writer: SceneDeltaWriter, lights: readonly SceneLight[]): void {
    this.lightOffset = writer.byteLength;
    this.lightLength = writer.setChangedLights(lights, this.previousLights)?.byteLength ?? 0;
  }

  hasClusterChange(words: Uint32Array): boolean {
    if (this.previousClusterLength !== words.length) return true;
    for (let i = 0; i < words.length; i++) {
      if (this.previousClusters[i] !== words[i]) return true;
    }
    return false;
  }

  /** Keep the offset, since the builder reuses its scratch even after a rejected submission. */
  clusters(writer: SceneDeltaWriter, words: Uint32Array): void {
    writer.setClusterData(words);
    this.clusterOffset = writer.byteLength - words.byteLength;
    this.clusterLength = words.length;
  }

  reject(writer: SceneDeltaWriter, shadowChanged = false): void {
    if (this.pending?.writer !== writer)
      this.pending = { writer: writer.snapshot(), shadowChanged };
  }

  retry(receiver: Pick<RenderKernelExecutionTarget, 'commitSceneDelta'>) {
    const pending = this.pending;
    return pending && commitScenePublication(this, receiver, pending.writer, pending.shadowChanged);
  }

  accept(writer: SceneDeltaWriter, shadowChanged = false): void {
    if (shadowChanged) this.invalidateShadowCasters();
    const finished = writer.finish();
    if (finished.byteLength >= SCENE_DELTA_HEADER_BYTES) {
      const dv = new DataView(finished.buffer, finished.byteOffset, finished.byteLength);
      this.lastCommittedSortConfigBits = dv.getUint32(56, true);
    }
    if (this.lightLength > 0) {
      const bytes = finished.subarray(this.lightOffset, this.lightOffset + this.lightLength);
      if (this.previousLights?.length === bytes.length) this.previousLights.set(bytes);
      else this.previousLights = bytes.slice();
    }
    if (this.clusterLength > 0) {
      const words = new Uint32Array(
        finished.buffer,
        finished.byteOffset + this.clusterOffset,
        this.clusterLength,
      );
      if (this.previousClusters.length < words.length)
        this.previousClusters = new Uint32Array(words.length);
      this.previousClusters.set(words);
      this.previousClusterLength = words.length;
    }
    this.acceptedRevision++;
    this.pending = undefined;
  }

  clear(): void {
    this.previousLights = undefined;
    this.previousClusters = new Uint32Array(0);
    this.previousClusterLength = this.clusterLength = 0;
    this.pending = undefined;
    this.acceptedRevision = this.lightLength = this.shadowCastersRevision = 0;
    this.lastCommittedSortConfigBits = 0;
  }
}

export function commitScenePublication(
  publication: Pick<KernelScenePublication, 'accept' | 'reject'>,
  receiver: Pick<RenderKernelExecutionTarget, 'commitSceneDelta'>,
  writer: SceneDeltaWriter,
  shadowChanged = false,
) {
  if (!receiver.commitSceneDelta)
    return kernelErr<number>(
      'kernel-capability-unsupported',
      'commitScenePublication',
      'a scene delta receiver',
      'The kernel cannot commit a scene delta.',
    );
  const result = receiver.commitSceneDelta(writer);
  if (result.ok) publication.accept(writer, shadowChanged);
  else publication.reject(writer, shadowChanged);
  return result;
}

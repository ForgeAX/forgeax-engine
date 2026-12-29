// Zero-allocation 3D FXP1 World driving the Rust C-ABI / V8 Host Native Physics engine.

import { PhysicsError } from '@forgeax/engine-types';
import {
  align4,
  decodeUtf8,
  encodeUtf8,
  FXP1_FLAG,
  FXP1_MAGIC,
  FXP1_OP,
  FXP1_VERSION,
  FXPQ_MAGIC,
  FXPQ_VERSION,
  FXPR_EVENT_KIND,
  FXPR_SECTION,
  FXTS_MAGIC,
  Fxp1StreamEncoder,
  FxprResponseReader,
  FxqrResponseReader,
} from '../fxp1-binary.js';
import {
  createFfiCallCounters,
  type Fxp1FfiCallCounters,
  type Fxp1StepCounters,
  getNativePhysicsHost,
  type NativePhysicsCAbiHost,
  type NativePhysicsCapabilities,
  type NativePhysicsWorldConfig,
  type PhysicsBatchMode,
  type PhysicsNativeSimdMode,
  resetFfiCallCounters,
} from '../fxp1-host.js';
import {
  Fxp1CharacterController,
  Fxp1Collider,
  Fxp1ImpulseJoint,
  Fxp1RigidBody,
  Fxp1SoftBody,
} from './entities.js';
import { Fxp1ActiveHooks, Fxp1MotorModel, Fxp1RigidBodyType } from './enums.js';
import { readU32Le } from './little-endian.js';
import {
  reconstructColliderShapeFromRust,
  runShapeCastRay,
  runShapeCastShape,
  runShapeContactShape,
  runShapeContainsPoint,
  runShapeIntersectsRay,
  runShapeIntersectsShape,
  runShapeProjectPoint,
  type ShapeQueryHost,
} from './shape-queries.js';
import {
  type Fxp1AnyShape,
  Fxp1ColliderDesc,
  Fxp1Cuboid,
  type Fxp1EventQueue,
  type Fxp1JointData,
  type Fxp1Quat,
  type Fxp1Ray,
  Fxp1RigidBodyDesc,
  type Fxp1Vec3,
  Fxp1Voxels,
  normQuat,
  normVec3,
  registerStandaloneShapeQueryHooks,
} from './shapes-and-descs.js';
import type { Fxp1SoftBodyDesc, Fxp1SoftBodyMaterial } from './soft-body.js';
import {
  encodeApplyForceItem,
  encodeDeformableAirFlow,
  encodeDeformableAttachParticle,
  encodeDeformableClearKinematicTarget,
  encodeDeformableImpulse,
  encodeDeformableKinematicTarget,
  encodeDeformableParticleImpulse,
  encodeDeformableParticleImpulsesDense,
  encodeDeformableSetVelocity,
  encodeDeformableTeleport,
  encodeDeformableUpdateMaterial,
  encodeQueryReadBodyState,
  encodeReleaseSharedGeometry,
  encodeRemoveCollider,
  encodeRemoveDeformable,
  encodeRemoveJoint,
  encodeRemoveKcc,
  encodeRemoveRigidBody,
  encodeSetBodyPoseVelItem,
  encodeSetHookOverrides,
  encodeSetWorldConfig,
  encodeStep,
  encodeUpdateJointDrive,
  encodeUpdateVoxelRegionDelta,
  encodeUpsertCollider,
  encodeUpsertDeformable,
  encodeUpsertJoint,
  encodeUpsertKcc,
  encodeUpsertRigidBody,
  encodeUpsertSharedGeometry,
  encodeWriteSharedHeightfield,
  POSE_VEL_MASK,
} from './wire-codec.js';
import {
  type BatchCastShapeSpec,
  type BatchRaySpec,
  Fxp1NarrowPhase,
  type QueryWorldContext,
  runCastRay,
  runCastRayRaw,
  runCastRaysBatch,
  runCastRayWithExcluded,
  runCastShape,
  runCastShapesBatch,
  runDebugRenderQuery,
  runIntersectionsWithRay,
  runIntersectionsWithShape,
  runKccMoveQuery,
  runKccMoveQueryScalars,
  runKccMoveQueryXYZ,
  runProjectPoint,
  runReadBodyStateQuery,
  runSoftBodyMetricQuery,
  runSoftBodyReadTopologyQuery,
  runSoftBodyTearQuery,
  runStaticParticipationQuery,
  runSweepSphereAll,
} from './world-queries.js';
import {
  Fxp1BodySet,
  Fxp1ColliderSet,
  Fxp1ImpulseJointSet,
  Fxp1IntegrationParameters,
  Fxp1MultibodyJointSet,
  Fxp1SoftBodySet,
} from './world-sets.js';
import type { BodyDynamicsSyncSnapshot, Fxp1WorldHost, KccMoveResult } from './world-types.js';

const BODY_FLAG_ENABLED = 1 << 0;
const BODY_FLAG_CCD = 1 << 1;
const BODY_FLAG_CAN_SLEEP = 1 << 2;
const BODY_FLAG_SLEEPING = 1 << 3;
const BODY_FLAG_ALIVE = 1 << 4;

const SCALAR_GRAV = 0;
const SCALAR_LIN_DAMP = 1;
const SCALAR_ANG_DAMP = 2;
const SCALAR_ADD_MASS = 3;
const SCALAR_SOFT_CCD = 4;
const SCALAR_EXTRA_ITERS = 5;
const SCALAR_STRIDE = 6;

export interface Fxp1WorldInitOptions {
  batchMode?: PhysicsBatchMode | undefined;
  deterministic?: boolean | undefined;
  simdMode?: PhysicsNativeSimdMode | undefined;
  softSimdQuads?: boolean | undefined;
  parallelThreads?: number | undefined;
  parallelBodyThreshold?: number | undefined;
  solverIterations?: number | undefined;
  dt?: number | undefined;
  existingNativeHandle?: bigint | undefined;
}

export interface PhysicsHooksLike {
  filterContactPair?: (
    c1: number,
    c2: number,
    b1: number | undefined,
    b2: number | undefined,
  ) => number | null;
  filterIntersectionPair?: (
    c1: number,
    c2: number,
    b1: number | undefined,
    b2: number | undefined,
  ) => boolean;
}

const EMPTY_EXCLUDED_BODIES: readonly number[] = Object.freeze([]);

function collectExplicitExcludedBodies(
  first: number,
  second: number,
): { excludedBodies: number[]; postFilterByPredicate: boolean } {
  if (first === -1 && second === -1) return { excludedBodies: [], postFilterByPredicate: false };
  if (second === -1) return { excludedBodies: [first], postFilterByPredicate: false };
  if (first === -1) return { excludedBodies: [second], postFilterByPredicate: false };
  return { excludedBodies: [first, second], postFilterByPredicate: false };
}

export class Fxp1World implements Fxp1WorldHost, QueryWorldContext {
  readonly isFxp1World = true as const;
  readonly dim: 3 = 3;
  private readonly host: NativePhysicsCAbiHost;
  private nativeHandle: bigint;
  private disposed = false;

  batchMode: PhysicsBatchMode = 'fxp1';
  profilerEnabled = false;
  private deterministic = false;
  private simdMode: PhysicsNativeSimdMode = 'auto';
  private softSimdQuads = true;
  private parallelThreads = 0;
  private parallelBodyThreshold = 96;
  private gravityVec: Fxp1Vec3;
  private configDirty = false;
  private sceneQueriesDirty = false;
  private stepEpoch = 0;

  readonly integrationParameters: Fxp1IntegrationParameters;
  readonly bodies = new Fxp1BodySet();
  readonly colliders: Fxp1ColliderSet;
  readonly impulseJoints = new Fxp1ImpulseJointSet();
  readonly multibodyJoints = new Fxp1MultibodyJointSet();
  readonly softBodies = new Fxp1SoftBodySet();
  readonly characterControllers = new Set<Fxp1CharacterController>();
  private readonly softTearEvents: Array<{ softBodyHandle: number; edgeIndex: number }> = [];
  readonly narrowPhase: Fxp1NarrowPhase;
  readonly physicsPipeline = {
    raw: {
      stepWithEvents: (
        _gravity: unknown,
        _integrationParameters: unknown,
        _broadPhase: unknown,
        _narrowPhase: unknown,
        _narrowPhase2: unknown,
        _bodies: unknown,
        _colliders: unknown,
        _impulseJoints: unknown,
        _multibodyJoints: unknown,
        _softBodies: unknown,
        _ccdSolver: unknown,
        eventQueue?: Fxp1EventQueue,
        hookObj?: unknown,
        fContact?: PhysicsHooksLike['filterContactPair'],
        fInter?: PhysicsHooksLike['filterIntersectionPair'],
      ) => {
        this.execStepInternal(eventQueue, hookObj, fContact, fInter);
      },
    },
  };

  readonly ffiCallCounters: Fxp1FfiCallCounters = createFfiCallCounters();
  readonly lastStepCounters: Fxp1StepCounters = {
    stepTotalMs: 0,
    broadPhaseMs: 0,
    narrowPhaseMs: 0,
    islandMs: 0,
    solverMs: 0,
    ccdMs: 0,
    userSyncMs: 0,
    usedParallel: false,
  };

  readonly cmdEncoder = new Fxp1StreamEncoder(FXP1_MAGIC, FXP1_VERSION, 16384);
  private readonly fineEncoder = new Fxp1StreamEncoder(FXP1_MAGIC, FXP1_VERSION, 512);
  readonly queryEncoder = new Fxp1StreamEncoder(FXPQ_MAGIC, FXPQ_VERSION, 4096);
  private readonly fxprReader = new FxprResponseReader();
  readonly queryReader = new FxqrResponseReader();

  private nextHandleId = 0;
  private readonly handleToSlot = new Map<number, number>();
  private readonly freeSlots: number[] = [];
  private slotCount = 0;
  private slotCapacity = 64;

  // Flat SoA rigid-body storage (0 per-body JS object allocations during steady-state stepping)
  private bodyHandleCol = new Uint32Array(64);
  private bodyEntityCol = new Int32Array(64).fill(-1);
  private bodyTypeCol = new Uint8Array(64);
  private bodyFlagsCol = new Uint8Array(64);
  private bodyAxesCol = new Uint8Array(64);
  private bodyDomCol = new Int8Array(64);
  private bodyPosCol = new Float32Array(64 * 3);
  private bodyQuatCol = new Float32Array(64 * 4);
  private bodyNextPosCol = new Float32Array(64 * 3);
  private bodyNextQuatCol = new Float32Array(64 * 4);
  private bodyHasNextPosCol = new Uint8Array(64);
  private bodyHasNextQuatCol = new Uint8Array(64);
  private bodyExplicitMassProps = new Map<
    number,
    NonNullable<Fxp1RigidBodyDesc['additionalMassProps']>
  >();
  private bodyLinvelCol = new Float32Array(64 * 3);
  private bodyAngvelCol = new Float32Array(64 * 3);
  private bodyScalarsCol = new Float32Array(64 * SCALAR_STRIDE);

  // Dirty pose/velocity batch queue
  private dirtyMaskCol = new Uint32Array(64);
  private dirtySlotsBuf = new Uint32Array(64);
  private dirtyCount = 0;
  private velDirtyCol = new Uint8Array(64);
  private velDirtySlotsBuf = new Uint32Array(64);
  private velDirtyCount = 0;
  private queuedKinematicSlotsBuf = new Uint32Array(64);
  private queuedKinematicMarkCol = new Uint8Array(64);
  private queuedKinematicCount = 0;
  colliderPoseEpoch = 0;

  // Queued force/impulse flat ring
  private forceBodyBuf = new Uint32Array(64);
  private forceKindBuf = new Uint8Array(64);
  private forceWakeBuf = new Uint8Array(64);
  private forceVecBuf = new Float32Array(64 * 6);
  private forceCount = 0;

  // Zero-alloc packed ECS pose buffer ([u32 ecsEntityKey, f32 px..qw] * count)
  private packedArena = new ArrayBuffer(256 * 32);
  private packedU32 = new Uint32Array(this.packedArena);
  private packedF32 = new Float32Array(this.packedArena);
  private packedHandlesBuf = new Uint32Array(256);
  private readonly packedOutView = {
    count: 0,
    u32: this.packedU32,
    f32: this.packedF32,
    baseWord: 0,
  };
  private packedCount = 0;

  constructor(
    dim: 3,
    gravity: { x: number; y: number; z?: number },
    options?: Fxp1WorldInitOptions,
  ) {
    if ((dim as number) !== 3) {
      throw PhysicsError.fromDetail(
        '3D physics dimension (dim === 3)',
        { code: 'invalid-body-config', field: 'dim', value: dim },
        '2D physics (World2D / rapier2d) was retired in Engine v5; use 3D physics instead.',
      );
    }
    this.dim = 3;
    const resolved = getNativePhysicsHost();
    if (!resolved) {
      throw new Error('Native Physics C-ABI host is not available on globalThis');
    }
    this.host = resolved;
    this.gravityVec = { x: gravity.x, y: gravity.y, z: gravity.z ?? 0 };
    if (options?.batchMode) this.batchMode = options.batchMode;
    if (options?.deterministic !== undefined) this.deterministic = options.deterministic;
    if (options?.simdMode !== undefined) this.simdMode = options.simdMode;
    if (options?.softSimdQuads !== undefined) this.softSimdQuads = options.softSimdQuads;
    if (options?.parallelThreads !== undefined) this.parallelThreads = options.parallelThreads;
    if (options?.parallelBodyThreshold !== undefined)
      this.parallelBodyThreshold = options.parallelBodyThreshold;

    this.integrationParameters = new Fxp1IntegrationParameters(() => {
      this.configDirty = true;
    });
    if (options?.dt !== undefined || options?.solverIterations !== undefined) {
      this.integrationParameters.setImmediate(
        options?.dt ?? 1 / 60,
        options?.solverIterations ?? 4,
      );
    }

    this.colliders = new Fxp1ColliderSet({
      dim,
      allocHandle: () => this.allocHandle(),
      emitUpsertSharedGeometry: (geom, shape) => {
        encodeUpsertSharedGeometry(this.cmdEncoder, geom, shape, this.dim);
        this.sceneQueriesDirty = true;
      },
      emitWriteSharedHeightfield: (geom, indices, values) => {
        encodeWriteSharedHeightfield(this.cmdEncoder, geom, indices, values);
        this.sceneQueriesDirty = true;
      },
      emitReleaseSharedGeometry: (geom) => {
        encodeReleaseSharedGeometry(this.cmdEncoder, geom);
      },
      emitColliderUpdate: (col) => {
        this.syncColliderUpdate(col);
      },
    });
    ensureStandaloneShapeHooksRegistered();
    this.narrowPhase = new Fxp1NarrowPhase(this);

    if (options?.existingNativeHandle !== undefined) {
      this.nativeHandle = options.existingNativeHandle;
    } else {
      this.nativeHandle = this.host.physicsCreateWorld(
        dim,
        JSON.stringify(this.buildWorldConfig()),
      );
    }
  }

  get ffiCallCount(): number {
    return this.ffiCallCounters.totalCalls;
  }

  resetFfiCallCount(): void {
    resetFfiCallCounters(this.ffiCallCounters);
  }

  configureNativeOptions(options: Fxp1WorldInitOptions): void {
    if (options.batchMode !== undefined) this.batchMode = options.batchMode;
    let changed = false;
    if (options.deterministic !== undefined && options.deterministic !== this.deterministic) {
      this.deterministic = options.deterministic;
      changed = true;
    }
    if (options.simdMode !== undefined && options.simdMode !== this.simdMode) {
      this.simdMode = options.simdMode;
      changed = true;
    }
    if (options.softSimdQuads !== undefined && options.softSimdQuads !== this.softSimdQuads) {
      this.softSimdQuads = options.softSimdQuads;
      changed = true;
    }
    if (options.parallelThreads !== undefined && options.parallelThreads !== this.parallelThreads) {
      this.parallelThreads = options.parallelThreads;
      changed = true;
    }
    if (
      options.parallelBodyThreshold !== undefined &&
      options.parallelBodyThreshold !== this.parallelBodyThreshold
    ) {
      this.parallelBodyThreshold = options.parallelBodyThreshold;
      changed = true;
    }
    if (options.solverIterations !== undefined) {
      this.integrationParameters.numSolverIterations = options.solverIterations;
    }
    if (options.dt !== undefined) {
      this.integrationParameters.dt = options.dt;
    }
    if (changed) this.configDirty = true;
  }

  private pickCapNum(raw: Record<string, unknown>, k1: string, k2: string, def: number): number {
    const v = raw[k1] !== undefined ? raw[k1] : raw[k2];
    return v !== undefined ? Number(v) : def;
  }

  private pickCapBool(raw: Record<string, unknown>, k1: string, k2: string, def: boolean): boolean {
    const v = raw[k1] !== undefined ? raw[k1] : raw[k2];
    return v !== undefined ? Boolean(v) : def;
  }

  private pickCapOptionalStrings(
    raw: Record<string, unknown>,
  ): Pick<NativePhysicsCapabilities, 'arch' | 'os' | 'simdIsa' | 'avx2Supported'> {
    const out: {
      arch?: string;
      os?: string;
      simdIsa?: string;
      avx2Supported?: boolean;
    } = {};
    if (typeof raw.arch === 'string') out.arch = raw.arch;
    if (typeof raw.os === 'string') out.os = raw.os;
    if (typeof raw.simdIsa === 'string') out.simdIsa = raw.simdIsa;
    if (typeof raw.avx2Supported === 'boolean') out.avx2Supported = raw.avx2Supported;
    return out;
  }

  getNativeCapabilities(): NativePhysicsCapabilities {
    this.flushPendingMutations(false);
    const raw = JSON.parse(this.host.physicsCapabilitiesJson(this.nativeHandle)) as Record<
      string,
      unknown
    >;
    return {
      backend: raw.backend === 'wasm-rapier' ? 'wasm-rapier' : 'native-rust',
      dim: 3,
      ...this.pickCapOptionalStrings(raw),
      simdEnabled: this.pickCapBool(raw, 'simdEnabled', 'simd_enabled', true),
      simdWidth: this.pickCapNum(raw, 'simdWidth', 'simd_width', 4),
      softSimdQuads: this.pickCapBool(raw, 'softSimdQuads', 'soft_simd_quads', this.softSimdQuads),
      parallelCompiled: this.pickCapBool(raw, 'parallelCompiled', 'parallel_compiled', true),
      parallelEnabled: this.pickCapBool(raw, 'parallelEnabled', 'parallel_enabled', false),
      poolThreads: this.pickCapNum(raw, 'poolThreads', 'pool_threads', 1),
      parallelThreshold: this.pickCapNum(
        raw,
        'parallelThreshold',
        'parallel_threshold',
        this.parallelBodyThreshold,
      ),
      deterministic: this.pickCapBool(raw, 'deterministic', 'deterministic', this.deterministic),
      lastStepUsedParallel: this.pickCapBool(
        raw,
        'lastStepUsedParallel',
        'last_step_used_parallel',
        this.lastStepCounters.usedParallel,
      ),
      fxp1Version: this.pickCapNum(raw, 'fxp1Version', 'fxp1_version', 1),
      totalFfiExecCalls: this.pickCapNum(
        raw,
        'totalFfiExecCalls',
        'total_ffi_exec_calls',
        this.ffiCallCounters.execCalls,
      ),
      totalFfiQueryCalls: this.pickCapNum(
        raw,
        'totalFfiQueryCalls',
        'total_ffi_query_calls',
        this.ffiCallCounters.queryCalls,
      ),
    };
  }

  private buildWorldConfig(): NativePhysicsWorldConfig {
    return {
      gravity: [this.gravityVec.x, this.gravityVec.y, this.gravityVec.z],
      dt: this.integrationParameters.dt,
      solverIterations: this.integrationParameters.numSolverIterations,
      deterministic: this.deterministic,
      simdMode: this.simdMode,
      softSimdQuads: this.softSimdQuads,
      parallelThreads: this.parallelThreads,
      parallelBodyThreshold: this.parallelBodyThreshold,
    };
  }

  get gravity(): Fxp1Vec3 {
    return { ...this.gravityVec };
  }
  set gravity(g: { x: number; y: number; z?: number }) {
    const gz = g.z ?? 0;
    if (this.gravityVec.x !== g.x || this.gravityVec.y !== g.y || this.gravityVec.z !== gz) {
      this.gravityVec = { x: g.x, y: g.y, z: gz };
      this.configDirty = true;
    }
  }

  get timestep(): number {
    return this.integrationParameters.dt;
  }
  set timestep(dt: number) {
    this.integrationParameters.dt = dt;
  }

  get numSolverIterations(): number {
    return this.integrationParameters.numSolverIterations;
  }
  set numSolverIterations(n: number) {
    this.integrationParameters.numSolverIterations = n;
  }

  allocHandle(): number {
    const id = this.nextHandleId;
    this.nextHandleId = (this.nextHandleId + 1) >>> 0;
    if (this.nextHandleId === 0xffffffff) this.nextHandleId = 1;
    return id;
  }

  private allocBodySlot(): number {
    const reused = this.freeSlots.pop();
    if (reused !== undefined) return reused;
    const slot = this.slotCount;
    if (slot >= this.slotCapacity) this.growBodyColumns(this.slotCapacity * 2);
    this.slotCount = slot + 1;
    return slot;
  }

  private growBodyColumns(nextCap: number): void {
    const growU32 = (old: Uint32Array) => {
      const n = new Uint32Array(nextCap);
      n.set(old);
      return n;
    };
    const growI32 = (old: Int32Array, fill: number) => {
      const n = new Int32Array(nextCap).fill(fill);
      n.set(old);
      return n;
    };
    const growU8 = (old: Uint8Array) => {
      const n = new Uint8Array(nextCap);
      n.set(old);
      return n;
    };
    const growI8 = (old: Int8Array) => {
      const n = new Int8Array(nextCap);
      n.set(old);
      return n;
    };
    const growF32 = (old: Float32Array, stride: number) => {
      const n = new Float32Array(nextCap * stride);
      n.set(old);
      return n;
    };
    this.bodyHandleCol = growU32(this.bodyHandleCol);
    this.bodyEntityCol = growI32(this.bodyEntityCol, -1);
    this.bodyTypeCol = growU8(this.bodyTypeCol);
    this.bodyFlagsCol = growU8(this.bodyFlagsCol);
    this.bodyAxesCol = growU8(this.bodyAxesCol);
    this.bodyDomCol = growI8(this.bodyDomCol);
    this.bodyPosCol = growF32(this.bodyPosCol, 3);
    this.bodyQuatCol = growF32(this.bodyQuatCol, 4);
    this.bodyNextPosCol = growF32(this.bodyNextPosCol, 3);
    this.bodyNextQuatCol = growF32(this.bodyNextQuatCol, 4);
    this.bodyHasNextPosCol = growU8(this.bodyHasNextPosCol);
    this.bodyHasNextQuatCol = growU8(this.bodyHasNextQuatCol);
    this.bodyLinvelCol = growF32(this.bodyLinvelCol, 3);
    this.bodyAngvelCol = growF32(this.bodyAngvelCol, 3);
    this.bodyScalarsCol = growF32(this.bodyScalarsCol, SCALAR_STRIDE);
    this.dirtyMaskCol = growU32(this.dirtyMaskCol);
    this.dirtySlotsBuf = growU32(this.dirtySlotsBuf);
    this.velDirtyCol = growU8(this.velDirtyCol);
    this.velDirtySlotsBuf = growU32(this.velDirtySlotsBuf);
    this.queuedKinematicSlotsBuf = growU32(this.queuedKinematicSlotsBuf);
    this.queuedKinematicMarkCol = growU8(this.queuedKinematicMarkCol);
    this.slotCapacity = nextCap;
  }

  private markKinematicQueued(slot: number): void {
    if (this.queuedKinematicMarkCol[slot] === 0) {
      this.queuedKinematicMarkCol[slot] = 1;
      this.queuedKinematicSlotsBuf[this.queuedKinematicCount] = slot;
      this.queuedKinematicCount += 1;
    }
  }

  private markBodyPoseVelDirty(slot: number, bits: number): void {
    const prev = this.dirtyMaskCol[slot] as number;
    if (prev === 0) {
      this.dirtySlotsBuf[this.dirtyCount] = slot;
      this.dirtyCount += 1;
    }
    this.dirtyMaskCol[slot] = (prev | bits) >>> 0;
    if (bits & (POSE_VEL_MASK.SET_POSITION | POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION)) {
      this.sceneQueriesDirty = true;
    }
  }

  // ─── Rapier World Entity Lifecycle ──────────────────────────────────────

  createRigidBody(desc: Fxp1RigidBodyDesc): Fxp1RigidBody {
    const handle = this.allocHandle();
    const slot = this.allocBodySlot();
    this.handleToSlot.set(handle, slot);
    this.bodyHandleCol[slot] = handle;
    this.bodyEntityCol[slot] = -1;
    this.bodyTypeCol[slot] = desc.status;
    this.bodyFlagsCol[slot] =
      BODY_FLAG_ALIVE |
      (desc.enabled ? BODY_FLAG_ENABLED : 0) |
      (desc.ccdEnabled ? BODY_FLAG_CCD : 0) |
      (desc.canSleep ? BODY_FLAG_CAN_SLEEP : 0) |
      (desc.sleeping && desc.canSleep ? BODY_FLAG_SLEEPING : 0);
    this.bodyAxesCol[slot] =
      (desc.translationsEnabled[0] ? 1 : 0) |
      (desc.translationsEnabled[1] ? 2 : 0) |
      (desc.translationsEnabled[2] ? 4 : 0) |
      (desc.rotationsEnabled[0] ? 8 : 0) |
      (desc.rotationsEnabled[1] ? 16 : 0) |
      (desc.rotationsEnabled[2] ? 32 : 0);
    this.bodyDomCol[slot] = Math.max(-127, Math.min(127, desc.dominanceGroup | 0));
    const p3 = slot * 3;
    this.bodyPosCol[p3] = desc.translation.x;
    this.bodyPosCol[p3 + 1] = desc.translation.y;
    this.bodyPosCol[p3 + 2] = desc.translation.z;
    const q4 = slot * 4;
    const q = normQuat(desc.rotation);
    this.bodyQuatCol[q4] = q.x;
    this.bodyQuatCol[q4 + 1] = q.y;
    this.bodyQuatCol[q4 + 2] = q.z;
    this.bodyQuatCol[q4 + 3] = q.w;
    this.bodyLinvelCol[p3] = desc.linvel.x;
    this.bodyLinvelCol[p3 + 1] = desc.linvel.y;
    this.bodyLinvelCol[p3 + 2] = desc.linvel.z;
    this.bodyAngvelCol[p3] = desc.angvel.x;
    this.bodyAngvelCol[p3 + 1] = desc.angvel.y;
    this.bodyAngvelCol[p3 + 2] = desc.angvel.z;
    const s6 = slot * SCALAR_STRIDE;
    this.bodyScalarsCol[s6 + SCALAR_GRAV] = desc.gravityScale;
    this.bodyScalarsCol[s6 + SCALAR_LIN_DAMP] = desc.linearDamping;
    this.bodyScalarsCol[s6 + SCALAR_ANG_DAMP] = desc.angularDamping;
    this.bodyScalarsCol[s6 + SCALAR_ADD_MASS] =
      desc.additionalMassProps !== undefined ? desc.additionalMassProps.mass : desc.additionalMass;
    this.bodyScalarsCol[s6 + SCALAR_SOFT_CCD] = desc.softCcdPrediction;
    this.bodyScalarsCol[s6 + SCALAR_EXTRA_ITERS] = desc.additionalSolverIterations;
    this.bodyHasNextPosCol[slot] = 0;
    this.bodyHasNextQuatCol[slot] = 0;
    if (desc.additionalMassProps !== undefined) {
      this.bodyExplicitMassProps.set(slot, desc.additionalMassProps);
    } else {
      this.bodyExplicitMassProps.delete(slot);
    }
    this.dirtyMaskCol[slot] = 0;
    this.velDirtyCol[slot] = 0;

    const body = new Fxp1RigidBody(this, handle, slot, desc.userData);
    this.bodies.map.set(handle, body);
    encodeUpsertRigidBody(this.cmdEncoder, handle, desc, !desc.sleeping);
    this.sceneQueriesDirty = true;
    return body;
  }

  removeRigidBody(body: Fxp1RigidBody | { readonly handle: number }): void {
    const resolved = this.bodies.map.get(body.handle);
    if (!resolved) return;
    this.bodies.map.delete(resolved.handle);
    resolved.valid = false;
    for (const ch of resolved.colliderHandles) {
      const col = this.colliders.map.get(ch);
      if (col) {
        col.valid = false;
        this.colliders.map.delete(ch);
      }
    }
    resolved.colliderHandles.length = 0;
    for (const [jh, joint] of this.impulseJoints.map) {
      if (joint.body1Handle === resolved.handle || joint.body2Handle === resolved.handle) {
        joint.valid = false;
        this.impulseJoints.map.delete(jh);
      }
    }
    for (const [mh, mjoint] of this.multibodyJoints.map) {
      if (mjoint.body1Handle === resolved.handle || mjoint.body2Handle === resolved.handle) {
        mjoint.valid = false;
        this.multibodyJoints.map.delete(mh);
      }
    }
    this.dirtyMaskCol[resolved.slot] = 0;
    this.velDirtyCol[resolved.slot] = 0;
    this.bodyFlagsCol[resolved.slot] = 0;
    this.bodyEntityCol[resolved.slot] = -1;
    this.handleToSlot.delete(resolved.handle);
    this.freeSlots.push(resolved.slot);
    encodeRemoveRigidBody(this.cmdEncoder, resolved.handle);
    this.sceneQueriesDirty = true;
  }

  getRigidBody(handle: number): Fxp1RigidBody | undefined {
    return this.bodies.map.get(handle);
  }

  forEachRigidBody(cb: (body: Fxp1RigidBody) => void): void {
    this.bodies.forEach(cb);
  }

  forEachActiveRigidBody(cb: (body: Fxp1RigidBody) => void): void {
    for (const body of this.bodies.map.values()) {
      if (body.isEnabled() && !body.isSleeping() && (body.isDynamic() || body.isKinematic())) {
        cb(body);
      }
    }
  }

  createCollider(desc: Fxp1ColliderDesc, parent?: Fxp1RigidBody | null): Fxp1Collider {
    const parentBody = parent ?? null;
    if (parentBody && (!parentBody.valid || !this.bodies.map.has(parentBody.handle))) {
      throw new Error('Cannot attach collider to a removed or foreign RigidBody');
    }
    if (desc.shape.type === 'shared' && !this.colliders.sharedGeometries.has(desc.shape.geometry)) {
      throw new Error(`Shared geometry ${desc.shape.geometry} does not exist in this World`);
    }
    const handle = this.allocHandle();
    const clonedDesc = Object.assign(new Fxp1ColliderDesc(desc.shape), desc, {
      translation: { ...desc.translation },
      rotation: { ...desc.rotation },
    });
    const col = new Fxp1Collider(this, handle, parentBody, clonedDesc);
    this.colliders.map.set(handle, col);
    if (parentBody) parentBody.colliderHandles.push(handle);
    encodeUpsertCollider(this.cmdEncoder, handle, parentBody?.handle, clonedDesc, this.dim);
    this.sceneQueriesDirty = true;
    return col;
  }

  createColliderFromVoxelEdits(
    desc: Fxp1ColliderDesc,
    source: Fxp1Collider,
    removed: Int32Array,
    added: Int32Array,
    parent?: Fxp1RigidBody | null,
  ): Fxp1Collider {
    if (
      !source ||
      source.world !== this ||
      !source.valid ||
      !this.colliders.map.has(source.handle)
    ) {
      throw new Error('Invalid, retired, or foreign voxel copy source collider');
    }
    if (removed.length % 3 !== 0 || added.length % 3 !== 0) {
      throw new Error('Voxel edit arrays must contain [x,y,z] triplets');
    }
    const resolved = source.resolvedShape();
    if (!(resolved instanceof Fxp1Voxels)) {
      throw new Error('Source collider does not hold a Voxels shape');
    }
    const scale = source.desc.shape.type === 'shared' ? source.desc.shape.scale : undefined;
    const editedVoxels = resolved.cloneWithEdits(removed, added, scale);
    const mergedDesc = Object.assign(new Fxp1ColliderDesc(editedVoxels), desc, {
      shape: editedVoxels,
      translation: { ...desc.translation },
      rotation: { ...desc.rotation },
    });
    return this.createCollider(mergedDesc, parent);
  }

  removeCollider(collider: Fxp1Collider | { readonly handle: number }, wakeUpParent = true): void {
    const resolved = this.colliders.map.get(collider.handle);
    if (!resolved) return;
    this.colliders.map.delete(resolved.handle);
    resolved.valid = false;
    if (resolved.parentBody) {
      const list = resolved.parentBody.colliderHandles;
      const idx = list.indexOf(resolved.handle);
      if (idx >= 0) list.splice(idx, 1);
      if (wakeUpParent && resolved.parentBody.valid) resolved.parentBody.wakeUp();
    }
    encodeRemoveCollider(this.cmdEncoder, resolved.handle);
    this.sceneQueriesDirty = true;
  }

  getCollider(handle: number): Fxp1Collider | null {
    return this.colliders.map.get(handle) ?? null;
  }

  forEachCollider(cb: (collider: Fxp1Collider) => void): void {
    this.colliders.forEach(cb);
  }

  createImpulseJoint(
    data: Fxp1JointData,
    body1: Fxp1RigidBody,
    body2: Fxp1RigidBody,
    wakeUp = true,
  ): Fxp1ImpulseJoint {
    if (!body1.valid || !body2.valid || body1.handle === body2.handle) {
      throw new Error('Invalid joint rigid body endpoints');
    }
    const handle = this.allocHandle();
    const joint = new Fxp1ImpulseJoint(this, handle, body1.handle, body2.handle, data);
    this.impulseJoints.map.set(handle, joint);
    encodeUpsertJoint(
      this.cmdEncoder,
      handle,
      body1.handle,
      body2.handle,
      joint.contactsEnabled,
      data,
      false,
      wakeUp,
    );
    return joint;
  }

  removeImpulseJoint(joint: Fxp1ImpulseJoint | { readonly handle: number }, _wakeUp = true): void {
    const resolved = this.impulseJoints.map.get(joint.handle);
    if (!resolved) return;
    this.impulseJoints.map.delete(resolved.handle);
    resolved.valid = false;
    encodeRemoveJoint(this.cmdEncoder, resolved.handle);
  }

  getImpulseJoint(handle: number): Fxp1ImpulseJoint | undefined {
    return this.impulseJoints.map.get(handle);
  }

  createMultibodyJoint(
    data: Fxp1JointData,
    body1: Fxp1RigidBody,
    body2: Fxp1RigidBody,
    wakeUp = true,
  ): Fxp1ImpulseJoint {
    if (!body1.valid || !body2.valid || body1.handle === body2.handle) {
      throw new Error('Invalid multibody joint rigid body endpoints');
    }
    const handle = this.allocHandle();
    const joint = new Fxp1ImpulseJoint(this, handle, body1.handle, body2.handle, data);
    joint.isMultibody = true;
    this.multibodyJoints.map.set(handle, joint);
    encodeUpsertJoint(
      this.cmdEncoder,
      handle,
      body1.handle,
      body2.handle,
      joint.contactsEnabled,
      data,
      true,
      wakeUp,
    );
    return joint;
  }

  removeMultibodyJoint(
    joint: Fxp1ImpulseJoint | { readonly handle: number },
    _wakeUp = true,
  ): void {
    const resolved = this.multibodyJoints.map.get(joint.handle);
    if (!resolved) return;
    this.multibodyJoints.map.delete(resolved.handle);
    resolved.valid = false;
    encodeRemoveJoint(this.cmdEncoder, resolved.handle);
  }

  getMultibodyJoint(handle: number): Fxp1ImpulseJoint | undefined {
    return this.multibodyJoints.map.get(handle);
  }

  createSoftBody(desc: Fxp1SoftBodyDesc): Fxp1SoftBody {
    const handle = this.allocHandle();
    const proxySlot = this.allocBodySlot();
    this.handleToSlot.set(handle, proxySlot);
    this.bodyHandleCol[proxySlot] = handle;
    this.bodyEntityCol[proxySlot] = -1;
    this.bodyTypeCol[proxySlot] = Fxp1RigidBodyType.SoftFrame;
    this.bodyFlagsCol[proxySlot] = BODY_FLAG_ALIVE | BODY_FLAG_ENABLED;
    this.velDirtyCol[proxySlot] = 0;
    const q4 = proxySlot * 4;
    this.bodyQuatCol[q4 + 3] = 1;

    const rootProxy = new Fxp1RigidBody(this, handle, proxySlot);
    rootProxy.isSoftFrameProxy = true;
    this.bodies.map.set(handle, rootProxy);

    let surfCol: Fxp1Collider | undefined;
    let surfColHandle = 0xffffffff;
    if (desc.surfaceCollider) {
      surfColHandle = this.allocHandle();
      const surfDesc = Fxp1ColliderDesc.ball(desc.particleRadius)
        .setFriction(desc.friction)
        .setRestitution(desc.restitution)
        .setCollisionGroups(desc.collisionGroups)
        .setSolverGroups(desc.solverGroups);
      surfCol = new Fxp1Collider(this, surfColHandle, rootProxy, surfDesc);
      rootProxy.colliderHandles.push(surfColHandle);
      this.colliders.map.set(surfColHandle, surfCol);
    }

    const soft = new Fxp1SoftBody(this, handle, rootProxy, surfCol, desc);
    this.softBodies.map.set(handle, soft);
    encodeUpsertDeformable(this.cmdEncoder, handle, desc, surfColHandle);
    this.flushPendingMutations(false);
    this.refreshSoftBodyTopology(soft);
    this.sceneQueriesDirty = true;
    return soft;
  }

  private refreshSoftBodyTopology(soft: Fxp1SoftBody): void {
    const topo = runSoftBodyReadTopologyQuery(this, soft.handle);
    if (!topo) return;
    soft.edgesBuf = topo.edges;
    soft.cellsBuf = topo.cells;
    soft.boundaryBuf = topo.boundary;
    soft.positions = topo.positions;
    soft.velocities = topo.velocities;
    soft.velocitiesDirty = false;
  }

  syncSoftBodyVelocitiesNow(soft: Fxp1SoftBody): void {
    if (!soft.velocitiesDirty) return;
    this.flushPendingMutations(false);
    this.refreshSoftBodyTopology(soft);
  }

  removeSoftBody(softOrHandle: Fxp1SoftBody | number): void {
    const handle = typeof softOrHandle === 'number' ? softOrHandle : softOrHandle.handle;
    const soft = this.softBodies.map.get(handle);
    if (!soft) return;
    this.softBodies.map.delete(handle);
    soft.valid = false;
    soft.rootBodyRef.valid = false;
    this.bodies.map.delete(handle);
    if (soft.surfaceColliderRef) {
      soft.surfaceColliderRef.valid = false;
      this.colliders.map.delete(soft.surfaceColliderRef.handle);
    }
    this.handleToSlot.delete(handle);
    this.freeSlots.push(soft.rootBodyRef.slot);
    encodeRemoveDeformable(this.cmdEncoder, handle);
    this.sceneQueriesDirty = true;
  }

  drainSoftBodyTearEvents(
    cb: (ev: { softBodyHandle(): number; edgeIndex(): number }) => void,
  ): void {
    const list = this.softTearEvents.splice(0, this.softTearEvents.length);
    for (const item of list) {
      cb({
        softBodyHandle: () => item.softBodyHandle,
        edgeIndex: () => item.edgeIndex,
      });
    }
  }

  getSoftBody(handle: number): Fxp1SoftBody | undefined {
    return this.softBodies.map.get(handle);
  }

  mapNewSoftBodies(): void {}

  createCharacterController(offset: number): Fxp1CharacterController {
    const kcc = new Fxp1CharacterController(this, this.allocHandle(), offset);
    this.characterControllers.add(kcc);
    return kcc;
  }

  removeCharacterController(ctrl: Fxp1CharacterController): void {
    this.characterControllers.delete(ctrl);
    if (ctrl.boundBodyHandle !== undefined) {
      encodeRemoveKcc(this.cmdEncoder, ctrl.boundBodyHandle);
      ctrl.boundBodyHandle = undefined;
    }
  }

  // ─── Fxp1WorldHost Body / Collider / Joint / Soft / KCC Callbacks ───────

  getBody(handle: number): Fxp1RigidBody | null {
    return this.bodies.map.get(handle) ?? null;
  }

  setBodyEntityKey(slot: number, entityKey: number): void {
    this.bodyEntityCol[slot] = entityKey | 0;
  }

  getBodyType(slot: number): number {
    return this.bodyTypeCol[slot] as number;
  }

  setBodyType(slot: number, handle: number, type: number, wakeUp: boolean): void {
    if (this.bodyTypeCol[slot] === type) return;
    this.bodyTypeCol[slot] = type;
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    this.emitFullBodyUpsertFromSlot(slot, handle, wakeUp);
  }

  isBodySleeping(slot: number): boolean {
    return ((this.bodyFlagsCol[slot] as number) & BODY_FLAG_SLEEPING) !== 0;
  }

  setBodySleepState(slot: number, handle: number, sleeping: boolean): void {
    const soft = this.softBodies.map.get(handle);
    if (soft) {
      soft.sleeping = sleeping;
      if (sleeping) soft.velocities.fill(0);
    }
    if (sleeping) {
      this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) | BODY_FLAG_SLEEPING;
      const p3 = slot * 3;
      this.bodyLinvelCol[p3] = 0;
      this.bodyLinvelCol[p3 + 1] = 0;
      this.bodyLinvelCol[p3 + 2] = 0;
      this.bodyAngvelCol[p3] = 0;
      this.bodyAngvelCol[p3 + 1] = 0;
      this.bodyAngvelCol[p3 + 2] = 0;
      this.markBodyPoseVelDirty(slot, POSE_VEL_MASK.SLEEP);
    } else {
      this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
      this.markBodyPoseVelDirty(slot, POSE_VEL_MASK.WAKE);
    }
  }

  isBodyEnabled(slot: number): boolean {
    return ((this.bodyFlagsCol[slot] as number) & BODY_FLAG_ENABLED) !== 0;
  }

  setBodyEnabled(slot: number, handle: number, enabled: boolean): void {
    const cur = ((this.bodyFlagsCol[slot] as number) & BODY_FLAG_ENABLED) !== 0;
    if (cur === enabled) return;
    if (enabled) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) | BODY_FLAG_ENABLED;
    else this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_ENABLED;
    this.emitFullBodyUpsertFromSlot(slot, handle, enabled);
  }

  isBodyCcdEnabled(slot: number): boolean {
    return ((this.bodyFlagsCol[slot] as number) & BODY_FLAG_CCD) !== 0;
  }

  setBodyCcdEnabled(slot: number, handle: number, enabled: boolean): void {
    const cur = ((this.bodyFlagsCol[slot] as number) & BODY_FLAG_CCD) !== 0;
    if (cur === enabled) return;
    if (enabled) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) | BODY_FLAG_CCD;
    else this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_CCD;
    this.emitFullBodyUpsertFromSlot(slot, handle, false);
  }

  getBodyTranslationX(slot: number): number {
    return this.bodyPosCol[slot * 3] as number;
  }

  getBodyTranslationY(slot: number): number {
    return this.bodyPosCol[slot * 3 + 1] as number;
  }

  getBodyTranslationZ(slot: number): number {
    return this.bodyPosCol[slot * 3 + 2] as number;
  }

  getBodyTranslation(slot: number): Fxp1Vec3 {
    const p3 = slot * 3;
    return {
      x: this.bodyPosCol[p3] as number,
      y: this.bodyPosCol[p3 + 1] as number,
      z: this.bodyPosCol[p3 + 2] as number,
    };
  }

  getBodyNextTranslation(slot: number): Fxp1Vec3 {
    if (this.bodyHasNextPosCol[slot] === 0) return this.getBodyTranslation(slot);
    const p3 = slot * 3;
    return {
      x: this.bodyNextPosCol[p3] as number,
      y: this.bodyNextPosCol[p3 + 1] as number,
      z: this.bodyNextPosCol[p3 + 2] as number,
    };
  }

  writeColliderWorldPose(
    slot: number,
    localPos: Fxp1Vec3,
    localRot: Fxp1Quat,
    outPos: Fxp1Vec3,
    outRot: Fxp1Quat,
  ): void {
    const p3 = slot * 3;
    const q4 = slot * 4;
    const bpx = this.bodyPosCol[p3] as number;
    const bpy = this.bodyPosCol[p3 + 1] as number;
    const bpz = this.bodyPosCol[p3 + 2] as number;
    const pqx = this.bodyQuatCol[q4] as number;
    const pqy = this.bodyQuatCol[q4 + 1] as number;
    const pqz = this.bodyQuatCol[q4 + 2] as number;
    const pqw = this.bodyQuatCol[q4 + 3] as number;
    const lpx = localPos.x;
    const lpy = localPos.y;
    const lpz = localPos.z;
    const lqx = localRot.x;
    const lqy = localRot.y;
    const lqz = localRot.z;
    const lqw = localRot.w;
    if (lpx === 0 && lpy === 0 && lpz === 0 && lqx === 0 && lqy === 0 && lqz === 0 && lqw === 1) {
      outPos.x = bpx;
      outPos.y = bpy;
      outPos.z = bpz;
      outRot.x = pqx;
      outRot.y = pqy;
      outRot.z = pqz;
      outRot.w = pqw;
      return;
    }
    const tx = 2 * (pqy * lpz - pqz * lpy);
    const ty = 2 * (pqz * lpx - pqx * lpz);
    const tz = 2 * (pqx * lpy - pqy * lpx);
    outPos.x = bpx + lpx + pqw * tx + pqy * tz - pqz * ty;
    outPos.y = bpy + lpy + pqw * ty + pqz * tx - pqx * tz;
    outPos.z = bpz + lpz + pqw * tz + pqx * ty - pqy * tx;
    outRot.x = pqw * lqx + pqx * lqw + pqy * lqz - pqz * lqy;
    outRot.y = pqw * lqy - pqx * lqz + pqy * lqw + pqz * lqx;
    outRot.z = pqw * lqz + pqx * lqy - pqy * lqx + pqz * lqw;
    outRot.w = pqw * lqw - pqx * lqx - pqy * lqy - pqz * lqz;
  }

  private materializeAttachedColliderPoses(handle: number): void {
    const body = this.bodies.map.get(handle);
    if (!body || body.colliderHandles.length === 0) return;
    for (let i = 0; i < body.colliderHandles.length; i++) {
      const col = this.colliders.map.get(body.colliderHandles[i] as number);
      col?.ensureWorldPose();
    }
  }

  /** @internal Sets both immediate and next kinematic translation in one dirty entry without materializing stale colliders. */
  _setBodyTranslationImmediateAndNext(
    slot: number,
    _handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
  ): void {
    const bothMask = POSE_VEL_MASK.SET_POSITION | POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION;
    const dirty = this.dirtyMaskCol[slot] as number;
    if (
      (dirty & bothMask) === POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION &&
      this.bodyHasNextQuatCol[slot] !== 0
    ) {
      this.flushPoseVelBatchInto(this.cmdEncoder);
    }
    const p3 = slot * 3;
    this.bodyPosCol[p3] = x;
    this.bodyPosCol[p3 + 1] = y;
    this.bodyPosCol[p3 + 2] = z;
    this.bodyNextPosCol[p3] = x;
    this.bodyNextPosCol[p3 + 1] = y;
    this.bodyNextPosCol[p3 + 2] = z;
    this.bodyHasNextPosCol[slot] = 1;
    this.markKinematicQueued(slot);
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    this.markBodyPoseVelDirty(slot, bothMask | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  /** @internal Sets both immediate and next kinematic rotation in one dirty entry without materializing stale colliders. */
  _setBodyRotationImmediateAndNext(
    slot: number,
    _handle: number,
    x: number,
    y: number,
    z: number,
    w: number,
    wakeUp: boolean,
  ): void {
    const bothMask = POSE_VEL_MASK.SET_POSITION | POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION;
    const dirty = this.dirtyMaskCol[slot] as number;
    if (
      (dirty & bothMask) === POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION &&
      this.bodyHasNextPosCol[slot] !== 0
    ) {
      this.flushPoseVelBatchInto(this.cmdEncoder);
    }
    const q4 = slot * 4;
    this.bodyQuatCol[q4] = x;
    this.bodyQuatCol[q4 + 1] = y;
    this.bodyQuatCol[q4 + 2] = z;
    this.bodyQuatCol[q4 + 3] = w;
    this.bodyNextQuatCol[q4] = x;
    this.bodyNextQuatCol[q4 + 1] = y;
    this.bodyNextQuatCol[q4 + 2] = z;
    this.bodyNextQuatCol[q4 + 3] = w;
    this.bodyHasNextQuatCol[slot] = 1;
    this.markKinematicQueued(slot);
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    this.markBodyPoseVelDirty(slot, bothMask | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  setBodyTranslation(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
    isKinematicNext: boolean,
  ): void {
    const p3 = slot * 3;
    const zVal = z;
    if (isKinematicNext) {
      if (((this.dirtyMaskCol[slot] as number) & POSE_VEL_MASK.SET_POSITION) !== 0) {
        this.flushPoseVelBatchInto(this.cmdEncoder);
      }
      this.bodyNextPosCol[p3] = x;
      this.bodyNextPosCol[p3 + 1] = y;
      this.bodyNextPosCol[p3 + 2] = zVal;
      this.bodyHasNextPosCol[slot] = 1;
      this.markKinematicQueued(slot);
    } else {
      if (((this.dirtyMaskCol[slot] as number) & POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION) !== 0) {
        this.flushPoseVelBatchInto(this.cmdEncoder);
      }
      this.materializeAttachedColliderPoses(handle);
      this.bodyPosCol[p3] = x;
      this.bodyPosCol[p3 + 1] = y;
      this.bodyPosCol[p3 + 2] = zVal;
      this.bodyHasNextPosCol[slot] = 0;
    }
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    const bit = isKinematicNext
      ? POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION
      : POSE_VEL_MASK.SET_POSITION;
    this.markBodyPoseVelDirty(slot, bit | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  getBodyRotation3D(slot: number): Fxp1Quat {
    const q4 = slot * 4;
    return {
      x: this.bodyQuatCol[q4] as number,
      y: this.bodyQuatCol[q4 + 1] as number,
      z: this.bodyQuatCol[q4 + 2] as number,
      w: this.bodyQuatCol[q4 + 3] as number,
    };
  }

  getBodyNextRotation3D(slot: number): Fxp1Quat {
    if (this.bodyHasNextQuatCol[slot] === 0) return this.getBodyRotation3D(slot);
    const q4 = slot * 4;
    return {
      x: this.bodyNextQuatCol[q4] as number,
      y: this.bodyNextQuatCol[q4 + 1] as number,
      z: this.bodyNextQuatCol[q4 + 2] as number,
      w: this.bodyNextQuatCol[q4 + 3] as number,
    };
  }

  setBodyRotation(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    w: number,
    wakeUp: boolean,
    isKinematicNext: boolean,
  ): void {
    const q4 = slot * 4;
    if (isKinematicNext) {
      if (((this.dirtyMaskCol[slot] as number) & POSE_VEL_MASK.SET_POSITION) !== 0) {
        this.flushPoseVelBatchInto(this.cmdEncoder);
      }
      this.bodyNextQuatCol[q4] = x;
      this.bodyNextQuatCol[q4 + 1] = y;
      this.bodyNextQuatCol[q4 + 2] = z;
      this.bodyNextQuatCol[q4 + 3] = w;
      this.bodyHasNextQuatCol[slot] = 1;
      this.markKinematicQueued(slot);
    } else {
      if (((this.dirtyMaskCol[slot] as number) & POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION) !== 0) {
        this.flushPoseVelBatchInto(this.cmdEncoder);
      }
      this.materializeAttachedColliderPoses(handle);
      this.bodyQuatCol[q4] = x;
      this.bodyQuatCol[q4 + 1] = y;
      this.bodyQuatCol[q4 + 2] = z;
      this.bodyQuatCol[q4 + 3] = w;
      this.bodyHasNextQuatCol[slot] = 0;
    }
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    const bit = isKinematicNext
      ? POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION
      : POSE_VEL_MASK.SET_POSITION;
    this.markBodyPoseVelDirty(slot, bit | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  private syncDirtyBodyVelocity(slot: number): void {
    if (this.velDirtyCol[slot] === 0) return;
    this.velDirtyCol[slot] = 0;
    const handle = this.bodyHandleCol[slot] as number;
    this.flushPendingMutations(false);
    const snap = runReadBodyStateQuery(this, handle, this.getBodyTranslation(slot));
    const p3 = slot * 3;
    this.bodyLinvelCol[p3] = snap.linvel.x;
    this.bodyLinvelCol[p3 + 1] = snap.linvel.y;
    this.bodyLinvelCol[p3 + 2] = snap.linvel.z;
    this.bodyAngvelCol[p3] = snap.angvel.x;
    this.bodyAngvelCol[p3 + 1] = snap.angvel.y;
    this.bodyAngvelCol[p3 + 2] = snap.angvel.z;
  }

  applyPushedBodyVelocity(
    bodyHandle: number,
    lx: number,
    ly: number,
    lz: number,
    ax: number,
    ay: number,
    az: number,
  ): void {
    const slot = this.handleToSlot.get(bodyHandle);
    if (slot === undefined) return;
    const p3 = slot * 3;
    this.bodyLinvelCol[p3] = lx;
    this.bodyLinvelCol[p3 + 1] = ly;
    this.bodyLinvelCol[p3 + 2] = lz;
    this.bodyAngvelCol[p3] = ax;
    this.bodyAngvelCol[p3 + 1] = ay;
    this.bodyAngvelCol[p3 + 2] = az;
    this.velDirtyCol[slot] = 0;
    this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
  }

  getBodyLinvel(slot: number): Fxp1Vec3 {
    if (this.velDirtyCol[slot] !== 0) this.syncDirtyBodyVelocity(slot);
    const p3 = slot * 3;
    return {
      x: this.bodyLinvelCol[p3] as number,
      y: this.bodyLinvelCol[p3 + 1] as number,
      z: this.bodyLinvelCol[p3 + 2] as number,
    };
  }

  setBodyLinvel(
    slot: number,
    _handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
  ): void {
    const p3 = slot * 3;
    this.bodyLinvelCol[p3] = x;
    this.bodyLinvelCol[p3 + 1] = y;
    this.bodyLinvelCol[p3 + 2] = z;
    this.velDirtyCol[slot] = 0;
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    this.markBodyPoseVelDirty(slot, POSE_VEL_MASK.SET_LINVEL | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  getBodyAngvel(slot: number): Fxp1Vec3 {
    if (this.velDirtyCol[slot] !== 0) this.syncDirtyBodyVelocity(slot);
    const p3 = slot * 3;
    return {
      x: this.bodyAngvelCol[p3] as number,
      y: this.bodyAngvelCol[p3 + 1] as number,
      z: this.bodyAngvelCol[p3 + 2] as number,
    };
  }

  setBodyAngvel(
    slot: number,
    _handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
  ): void {
    const p3 = slot * 3;
    this.bodyAngvelCol[p3] = x;
    this.bodyAngvelCol[p3 + 1] = y;
    this.bodyAngvelCol[p3 + 2] = z;
    this.velDirtyCol[slot] = 0;
    if (wakeUp) this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
    this.markBodyPoseVelDirty(slot, POSE_VEL_MASK.SET_ANGVEL | (wakeUp ? POSE_VEL_MASK.WAKE : 0));
  }

  getBodyGravityScale(slot: number): number {
    return this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_GRAV] as number;
  }
  getBodyLinearDamping(slot: number): number {
    return this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_LIN_DAMP] as number;
  }
  getBodyAngularDamping(slot: number): number {
    return this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_ANG_DAMP] as number;
  }
  getBodyAdditionalSolverIterations(slot: number): number {
    return this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_EXTRA_ITERS] as number;
  }

  setBodyScalar(
    slot: number,
    handle: number,
    field:
      | 'gravityScale'
      | 'linearDamping'
      | 'angularDamping'
      | 'additionalSolverIterations'
      | 'dominanceGroup'
      | 'softCcdPrediction',
    value: number,
    wakeUp: boolean,
  ): void {
    const s6 = slot * SCALAR_STRIDE;
    if (field === 'dominanceGroup') {
      this.bodyDomCol[slot] = Math.max(-127, Math.min(127, value | 0));
    } else if (field === 'gravityScale') {
      this.bodyScalarsCol[s6 + SCALAR_GRAV] = value;
    } else if (field === 'linearDamping') {
      this.bodyScalarsCol[s6 + SCALAR_LIN_DAMP] = value;
    } else if (field === 'angularDamping') {
      this.bodyScalarsCol[s6 + SCALAR_ANG_DAMP] = value;
    } else if (field === 'softCcdPrediction') {
      this.bodyScalarsCol[s6 + SCALAR_SOFT_CCD] = value;
    } else {
      this.bodyScalarsCol[s6 + SCALAR_EXTRA_ITERS] = value;
    }
    this.emitFullBodyUpsertFromSlot(slot, handle, wakeUp);
  }

  setBodyAxesMask(
    slot: number,
    handle: number,
    domain: 'translation' | 'rotation',
    mask: number,
    wakeUp: boolean,
  ): void {
    const cur = this.bodyAxesCol[slot] as number;
    const next =
      domain === 'translation'
        ? (cur & ~0x07) | (mask & 0x07)
        : (cur & ~0x38) | ((mask & 0x07) << 3);
    if (next === cur) return;
    if (this.velDirtyCol[slot] !== 0) this.syncDirtyBodyVelocity(slot);
    const p3 = slot * 3;
    if (domain === 'translation') {
      if ((mask & 1) === 0) this.bodyLinvelCol[p3] = 0;
      if ((mask & 2) === 0) this.bodyLinvelCol[p3 + 1] = 0;
      if ((mask & 4) === 0) this.bodyLinvelCol[p3 + 2] = 0;
    } else {
      if ((mask & 1) === 0) this.bodyAngvelCol[p3] = 0;
      if ((mask & 2) === 0) this.bodyAngvelCol[p3 + 1] = 0;
      if ((mask & 4) === 0) this.bodyAngvelCol[p3 + 2] = 0;
    }
    this.bodyAxesCol[slot] = next;
    this.emitFullBodyUpsertFromSlot(slot, handle, wakeUp, undefined, 2);
  }

  setBodyAdditionalMass(slot: number, handle: number, mass: number, wakeUp: boolean): void {
    this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_ADD_MASS] = mass;
    this.bodyExplicitMassProps.delete(slot);
    this.emitFullBodyUpsertFromSlot(slot, handle, wakeUp, undefined, 2, true);
  }

  setBodyAdditionalMassProps(
    slot: number,
    handle: number,
    mass: number,
    com: Fxp1Vec3,
    inertia: Fxp1Vec3,
    frame: Fxp1Quat,
    wakeUp: boolean,
  ): void {
    this.bodyScalarsCol[slot * SCALAR_STRIDE + SCALAR_ADD_MASS] = mass;
    const props = {
      mass,
      centerOfMass: com,
      principalAngularInertia: inertia,
      angularInertiaLocalFrame: frame,
    };
    this.bodyExplicitMassProps.set(slot, props);
    this.emitFullBodyUpsertFromSlot(slot, handle, wakeUp, props, 2);
  }

  recomputeBodyMassFromColliders(slot: number, handle: number): void {
    this.emitFullBodyUpsertFromSlot(slot, handle, false, undefined, 2);
  }

  private emitFullBodyUpsertFromSlot(
    slot: number,
    handle: number,
    wakeUp: boolean,
    explicitMassProps?: Fxp1RigidBodyDesc['additionalMassProps'],
    massModeOverride = 0,
    forceUseMass = false,
  ): void {
    this.flushPoseVelBatchInto(this.cmdEncoder);
    this.flushForcesBatchInto(this.cmdEncoder);
    const desc = new Fxp1RigidBodyDesc(this.bodyTypeCol[slot] as number);
    const flags = this.bodyFlagsCol[slot] as number;
    desc.enabled = (flags & BODY_FLAG_ENABLED) !== 0;
    desc.ccdEnabled = (flags & BODY_FLAG_CCD) !== 0;
    desc.canSleep = (flags & BODY_FLAG_CAN_SLEEP) !== 0;
    desc.sleeping = !wakeUp && (flags & BODY_FLAG_SLEEPING) !== 0;
    const axes = this.bodyAxesCol[slot] as number;
    desc.translationsEnabled = [(axes & 1) !== 0, (axes & 2) !== 0, (axes & 4) !== 0];
    desc.rotationsEnabled = [(axes & 8) !== 0, (axes & 16) !== 0, (axes & 32) !== 0];
    desc.dominanceGroup = this.bodyDomCol[slot] as number;
    desc.translation = this.getBodyTranslation(slot);
    desc.rotation = this.getBodyRotation3D(slot);
    const p3 = slot * 3;
    desc.linvel = {
      x: this.bodyLinvelCol[p3] as number,
      y: this.bodyLinvelCol[p3 + 1] as number,
      z: this.bodyLinvelCol[p3 + 2] as number,
    };
    desc.angvel = {
      x: this.bodyAngvelCol[p3] as number,
      y: this.bodyAngvelCol[p3 + 1] as number,
      z: this.bodyAngvelCol[p3 + 2] as number,
    };
    const s6 = slot * SCALAR_STRIDE;
    desc.gravityScale = this.bodyScalarsCol[s6 + SCALAR_GRAV] as number;
    desc.linearDamping = this.bodyScalarsCol[s6 + SCALAR_LIN_DAMP] as number;
    desc.angularDamping = this.bodyScalarsCol[s6 + SCALAR_ANG_DAMP] as number;
    desc.additionalMass = this.bodyScalarsCol[s6 + SCALAR_ADD_MASS] as number;
    desc.softCcdPrediction = this.bodyScalarsCol[s6 + SCALAR_SOFT_CCD] as number;
    desc.additionalSolverIterations = this.bodyScalarsCol[s6 + SCALAR_EXTRA_ITERS] as number;
    const activeProps = explicitMassProps ?? this.bodyExplicitMassProps.get(slot);
    if (activeProps !== undefined) {
      desc.additionalMassProps = activeProps;
    }
    encodeUpsertRigidBody(
      this.cmdEncoder,
      handle,
      desc,
      wakeUp,
      true,
      massModeOverride,
      forceUseMass,
    );
    this.sceneQueriesDirty = true;
  }

  queueForceOrImpulse(
    handle: number,
    kind: number,
    vec: Fxp1Vec3,
    point: Fxp1Vec3,
    wakeUp: boolean,
  ): void {
    const idx = this.forceCount;
    if (idx >= this.forceBodyBuf.length) {
      const next = this.forceBodyBuf.length * 2;
      const nb = new Uint32Array(next);
      nb.set(this.forceBodyBuf);
      this.forceBodyBuf = nb;
      const nk = new Uint8Array(next);
      nk.set(this.forceKindBuf);
      this.forceKindBuf = nk;
      const nw = new Uint8Array(next);
      nw.set(this.forceWakeBuf);
      this.forceWakeBuf = nw;
      const nv = new Float32Array(next * 6);
      nv.set(this.forceVecBuf);
      this.forceVecBuf = nv;
    }
    this.forceBodyBuf[idx] = handle >>> 0;
    this.forceKindBuf[idx] = kind & 0xff;
    this.forceWakeBuf[idx] = wakeUp ? 1 : 0;
    const f6 = idx * 6;
    this.forceVecBuf[f6] = vec.x;
    this.forceVecBuf[f6 + 1] = vec.y;
    this.forceVecBuf[f6 + 2] = vec.z;
    this.forceVecBuf[f6 + 3] = point.x;
    this.forceVecBuf[f6 + 4] = point.y;
    this.forceVecBuf[f6 + 5] = point.z;
    this.forceCount = idx + 1;
    const slot = this.handleToSlot.get(handle);
    if (slot !== undefined) {
      if (wakeUp) {
        this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
      }
      if (kind === 2 || kind === 3 || kind === 5) {
        if (this.velDirtyCol[slot] === 0) {
          this.velDirtyCol[slot] = 1;
          this.velDirtySlotsBuf[this.velDirtyCount] = slot;
          this.velDirtyCount += 1;
        }
      }
    }
  }

  readBodyDynamicsSync(slot: number, handle: number): BodyDynamicsSyncSnapshot {
    this.flushPendingMutations(false);
    return runReadBodyStateQuery(this, handle, this.getBodyTranslation(slot));
  }

  resolveSharedGeometryShape(geometry: number, scale: Fxp1Vec3): Fxp1AnyShape | undefined {
    return this.colliders.resolveSharedShape(geometry, scale);
  }

  reconstructColliderShape(colliderHandle: number): Fxp1AnyShape | undefined {
    return reconstructColliderShapeFromRust(this, colliderHandle);
  }

  syncColliderUpdate(collider: Fxp1Collider): void {
    encodeUpsertCollider(
      this.cmdEncoder,
      collider.handle,
      collider.parentBody?.handle,
      collider.desc,
      this.dim,
    );
    this.sceneQueriesDirty = true;
  }

  syncColliderVoxelDelta(collider: Fxp1Collider, removed: Int32Array, added: Int32Array): void {
    encodeUpdateVoxelRegionDelta(this.cmdEncoder, collider.handle, 1, removed, added);
    this.sceneQueriesDirty = true;
  }

  syncJointUpsert(joint: Fxp1ImpulseJoint): void {
    encodeUpsertJoint(
      this.cmdEncoder,
      joint.handle,
      joint.body1Handle,
      joint.body2Handle,
      joint.contactsEnabled,
      joint.data,
      joint.isMultibody,
    );
  }

  syncJointMotor(joint: Fxp1ImpulseJoint, wakeUp: boolean): void {
    encodeUpdateJointDrive(
      this.cmdEncoder,
      joint.handle,
      joint.data.motorMode,
      joint.data.motorModel === Fxp1MotorModel.ForceBased,
      wakeUp,
      joint.data.motorTarget,
      joint.data.motorStiffness,
      joint.data.motorDamping,
      joint.data.motorMaxForce,
    );
  }

  markKccConfigDirty(kcc: Fxp1CharacterController): void {
    kcc.configDirty = true;
  }

  private applySoftImpulseOrVelocityOp(
    soft: Fxp1SoftBody,
    op: string,
    opObj: Record<string, unknown>,
    f32?: Float32Array,
  ): boolean {
    if (op === 'wakeUp') {
      encodeDeformableImpulse(this.cmdEncoder, soft.handle, 0, 0, 0, false, 0, 0, 0, 0);
      return true;
    }
    if (!f32) return false;
    switch (op) {
      case 'applyImpulse':
        encodeDeformableImpulse(
          this.cmdEncoder,
          soft.handle,
          f32[0] as number,
          f32[1] as number,
          f32[2] as number,
          false,
          0,
          0,
          0,
          0,
        );
        return true;
      case 'applyImpulseAtPoint':
        encodeDeformableImpulse(
          this.cmdEncoder,
          soft.handle,
          f32[0] as number,
          f32[1] as number,
          f32[2] as number,
          true,
          f32[3] as number,
          f32[4] as number,
          f32[5] as number,
          (opObj.falloff as number) ?? 0.5,
        );
        return true;
      case 'applyParticleImpulse':
        encodeDeformableParticleImpulse(
          this.cmdEncoder,
          soft.handle,
          (opObj.index as number) >>> 0,
          f32[0] as number,
          f32[1] as number,
          f32[2] as number,
        );
        return true;
      case 'applyParticleImpulsesDense':
        encodeDeformableParticleImpulsesDense(this.cmdEncoder, soft.handle, f32);
        return true;
      case 'setParticleVelocity':
        encodeDeformableSetVelocity(
          this.cmdEncoder,
          soft.handle,
          (opObj.index as number) >>> 0,
          f32[0] as number,
          f32[1] as number,
          f32[2] as number,
        );
        return true;
      default:
        return false;
    }
  }

  private applySoftTargetOrPinOp(
    soft: Fxp1SoftBody,
    op: string,
    opObj: Record<string, unknown>,
    f32?: Float32Array,
  ): boolean {
    if ((op === 'setParticleKinematicTarget' || op === 'setParticlePosition') && f32) {
      const immediate = op === 'setParticlePosition';
      encodeDeformableKinematicTarget(
        this.cmdEncoder,
        soft.handle,
        (opObj.index as number) >>> 0,
        immediate,
        f32[0] ?? 0,
        f32[1] ?? 0,
        f32[2] ?? 0,
        immediate ? 1 | 2 : 1,
      );
      return true;
    }
    if (op === 'setParticlePinned') {
      const idx = (opObj.index as number) >>> 0;
      if (opObj.pinned) {
        const pt = soft.particlePosition(idx);
        encodeDeformableKinematicTarget(
          this.cmdEncoder,
          soft.handle,
          idx,
          true,
          pt.x,
          pt.y,
          pt.z,
          2,
        );
      } else {
        encodeDeformableClearKinematicTarget(this.cmdEncoder, soft.handle, idx, true);
      }
      return true;
    }
    if (op === 'clearParticleKinematicTarget') {
      const idx = (opObj.index as number) >>> 0;
      encodeDeformableClearKinematicTarget(
        this.cmdEncoder,
        soft.handle,
        idx,
        !soft.isParticlePinned(idx),
      );
      return true;
    }
    if (op === 'attachParticle' || op === 'detachParticle') {
      const attach = op === 'attachParticle';
      encodeDeformableAttachParticle(
        this.cmdEncoder,
        soft.handle,
        (opObj.particle as number) >>> 0,
        attach,
        attach ? (opObj.bodyHandle as number) >>> 0 : 0,
      );
      return true;
    }
    return false;
  }

  updateSoftBodyOp(
    soft: Fxp1SoftBody,
    opObj: Record<string, unknown>,
    f32?: Float32Array,
    u32?: Uint32Array,
  ): void {
    const op = opObj.op as string;
    if (this.applySoftImpulseOrVelocityOp(soft, op, opObj, f32)) return;
    if (this.applySoftTargetOrPinOp(soft, op, opObj, f32)) return;
    if (op === 'applyAirImpulses' && f32 && f32.length === 20) {
      encodeDeformableAirFlow(this.cmdEncoder, soft.handle, f32, u32);
    } else if (op === 'enableVolumePreservation') {
      encodeDeformableUpdateMaterial(this.cmdEncoder, soft.handle, {
        kind: 'volumePreservation',
        enabled: Boolean(opObj.enabled),
      });
    } else if (op === 'setVolumeFactor') {
      encodeDeformableUpdateMaterial(this.cmdEncoder, soft.handle, {
        kind: 'volumeFactor',
        factor: (opObj.factor as number) ?? 1,
      });
    } else if (op === 'resetPlasticity') {
      encodeDeformableUpdateMaterial(this.cmdEncoder, soft.handle, { kind: 'resetPlasticity' });
    } else if (op === 'setMaterial' && opObj.material) {
      encodeDeformableUpdateMaterial(this.cmdEncoder, soft.handle, {
        kind: 'setMaterial',
        material: opObj.material as Fxp1SoftBodyMaterial,
      });
    } else if (op === 'teleport' && f32 && f32.length >= 16) {
      encodeDeformableTeleport(this.cmdEncoder, soft.handle, opObj.mode === 'reset', f32);
    }
  }
  tearSoftBodyEdgeSync(soft: Fxp1SoftBody, edgeIndex: number): boolean {
    if (edgeIndex < 0) return false;
    this.flushPendingMutations(false);
    const ok = runSoftBodyTearQuery(this, soft.handle, edgeIndex);
    if (ok) this.refreshSoftBodyTopology(soft);
    return ok;
  }

  readSoftBodyScalarMetric(soft: Fxp1SoftBody, metric: string, index: number): number {
    this.flushPendingMutations(false);
    const kind: 1 | 2 | 3 = metric === 'edgeRestLength' ? 1 : metric === 'edgeStress' ? 2 : 3;
    return runSoftBodyMetricQuery(this, soft.handle, kind, index);
  }

  // ─── Batch / Fine-Grained Flushing & Simulation Step ────────────────────

  private flushPoseVelBatchInto(enc: Fxp1StreamEncoder): void {
    if (this.dirtyCount === 0) return;
    const count = this.dirtyCount;
    const hdr = enc.beginRecord(FXP1_OP.SET_BODY_POSE_VEL_BATCH);
    enc.ensure(4 + count * 60);
    enc.putU32(count >>> 0);
    for (let i = 0; i < count; i++) {
      const slot = this.dirtySlotsBuf[i] as number;
      const mask = this.dirtyMaskCol[slot] as number;
      this.dirtyMaskCol[slot] = 0;
      const p3 = slot * 3;
      const q4 = slot * 4;
      const useNextPos =
        (mask & POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION) !== 0 &&
        this.bodyHasNextPosCol[slot] !== 0;
      const useNextQuat =
        (mask & POSE_VEL_MASK.SET_NEXT_KINEMATIC_POSITION) !== 0 &&
        this.bodyHasNextQuatCol[slot] !== 0;
      const posSrc = useNextPos ? this.bodyNextPosCol : this.bodyPosCol;
      const quatSrc = useNextQuat ? this.bodyNextQuatCol : this.bodyQuatCol;
      encodeSetBodyPoseVelItem(
        enc,
        this.bodyHandleCol[slot] as number,
        mask,
        posSrc[p3] as number,
        posSrc[p3 + 1] as number,
        posSrc[p3 + 2] as number,
        quatSrc[q4] as number,
        quatSrc[q4 + 1] as number,
        quatSrc[q4 + 2] as number,
        quatSrc[q4 + 3] as number,
        this.bodyLinvelCol[p3] as number,
        this.bodyLinvelCol[p3 + 1] as number,
        this.bodyLinvelCol[p3 + 2] as number,
        this.bodyAngvelCol[p3] as number,
        this.bodyAngvelCol[p3 + 1] as number,
        this.bodyAngvelCol[p3 + 2] as number,
      );
    }
    this.dirtyCount = 0;
    enc.endRecord(hdr);
  }

  private flushForcesBatchInto(enc: Fxp1StreamEncoder): void {
    if (this.forceCount === 0) return;
    const hdr = enc.beginRecord(FXP1_OP.APPLY_FORCES_IMPULSES_BATCH);
    enc.putU32(this.forceCount >>> 0);
    for (let i = 0; i < this.forceCount; i++) {
      const f6 = i * 6;
      encodeApplyForceItem(
        enc,
        this.forceBodyBuf[i] as number,
        this.forceKindBuf[i] as number,
        (this.forceWakeBuf[i] as number) !== 0,
        this.forceVecBuf[f6] as number,
        this.forceVecBuf[f6 + 1] as number,
        this.forceVecBuf[f6 + 2] as number,
        this.forceVecBuf[f6 + 3] as number,
        this.forceVecBuf[f6 + 4] as number,
        this.forceVecBuf[f6 + 5] as number,
      );
    }
    this.forceCount = 0;
    enc.endRecord(hdr);
  }

  private execRawCmdBytes(cmdBytes: Uint8Array): void {
    this.ffiCallCounters.execCalls += 1;
    const resp = this.host.physicsExecBatchFxp1(this.nativeHandle, cmdBytes);
    this.fxprReader._readInternal(resp, this.batchMode === 'fine-grained');
  }

  private flushPendingMutations(updateCollisionPipeline: boolean): void {
    if (this.configDirty) {
      encodeSetWorldConfig(this.cmdEncoder, this.buildWorldConfig());
      this.configDirty = false;
    }
    this.flushPoseVelBatchInto(this.cmdEncoder);
    this.flushForcesBatchInto(this.cmdEncoder);
    if (updateCollisionPipeline && this.sceneQueriesDirty) {
      encodeStep(this.cmdEncoder, 0, 0);
      this.sceneQueriesDirty = false;
    }
    if (this.cmdEncoder.recordCount === 0) return;
    this.execRawCmdBytes(this.cmdEncoder.finish());
    this.fxprReader._clearPacket();
    this.cmdEncoder.reset(0);
  }

  validateStaticBodyParticipation(handles: ArrayLike<number>, enabled: ArrayLike<number>): boolean {
    this.flushPendingMutations(false);
    return runStaticParticipationQuery(this, handles, enabled, false);
  }

  setStaticBodyParticipation(handles: ArrayLike<number>, enabled: ArrayLike<number>): boolean {
    this.flushPendingMutations(false);
    const ok = runStaticParticipationQuery(this, handles, enabled, true);
    if (ok) {
      for (let i = 0; i < handles.length; i++) {
        const h = handles[i] as number;
        const en = (enabled[i] as number) !== 0;
        const body = this.bodies.map.get(h);
        if (body) {
          if (en)
            this.bodyFlagsCol[body.slot] =
              (this.bodyFlagsCol[body.slot] as number) | BODY_FLAG_ENABLED;
          else
            this.bodyFlagsCol[body.slot] =
              (this.bodyFlagsCol[body.slot] as number) & ~BODY_FLAG_ENABLED;
          for (const ch of body.colliderHandles) {
            const col = this.colliders.map.get(ch);
            if (col) col.desc.enabled = en;
          }
        }
      }
      this.sceneQueriesDirty = false;
    }
    return ok;
  }

  timingStep(): number {
    return this.lastStepCounters.stepTotalMs;
  }
  timingUserChanges(): number {
    return this.lastStepCounters.userSyncMs;
  }
  timingIslandConstruction(): number {
    return this.lastStepCounters.islandMs;
  }
  timingBroadPhase(): number {
    return this.lastStepCounters.broadPhaseMs;
  }
  timingNarrowPhase(): number {
    return this.lastStepCounters.narrowPhaseMs;
  }
  timingCollisionDetection(): number {
    return this.lastStepCounters.broadPhaseMs + this.lastStepCounters.narrowPhaseMs;
  }
  timingSolver(): number {
    return this.lastStepCounters.solverMs;
  }
  timingCcdSolver(): number {
    return 0;
  }
  timingVelocityAssembly(): number {
    return 0;
  }
  timingVelocityResolution(): number {
    return this.lastStepCounters.solverMs;
  }
  timingVelocityUpdate(): number {
    return 0;
  }
  timingVelocityWriteback(): number {
    return 0;
  }
  timingCcd(): number {
    return this.lastStepCounters.ccdMs;
  }
  timingCcdToiComputation(): number {
    return this.lastStepCounters.ccdMs;
  }
  timingCcdBroadPhase(): number {
    return 0;
  }
  timingCcdNarrowPhase(): number {
    return 0;
  }

  propagateModifiedBodyPositionsToColliders(): void {
    this.colliderPoseEpoch += 1;
    this.flushPendingMutations(true);
  }

  updateSceneQueries(): void {
    this.propagateModifiedBodyPositionsToColliders();
  }

  step(eventQueue?: Fxp1EventQueue, hooks?: PhysicsHooksLike): void {
    let filterContact: PhysicsHooksLike['filterContactPair'];
    let filterInter: PhysicsHooksLike['filterIntersectionPair'];
    if (hooks !== undefined) {
      filterContact = hooks.filterContactPair;
      filterInter = hooks.filterIntersectionPair;
    }
    this.physicsPipeline.raw.stepWithEvents(
      this.gravityVec,
      this.integrationParameters,
      null,
      null,
      this.narrowPhase,
      this.bodies,
      this.colliders,
      this.impulseJoints,
      this.multibodyJoints,
      this.softBodies,
      null,
      eventQueue,
      hooks,
      filterContact,
      filterInter,
    );
  }

  private evaluateHookColliderPair(
    ca: Fxp1Collider,
    cb: Fxp1Collider,
    hookObj: unknown,
    fContact: PhysicsHooksLike['filterContactPair'],
    fInter: PhysicsHooksLike['filterIntersectionPair'],
  ): { k1: number; k2: number; kind: 0 | 1; val: number } | undefined {
    if (ca.parentBody && ca.parentBody === cb.parentBody) return undefined;
    const ta = ca.parentBody ? ca.parentBody.bodyType() : Fxp1RigidBodyType.Fixed;
    const tb = cb.parentBody ? cb.parentBody.bodyType() : Fxp1RigidBodyType.Fixed;
    if (ta === Fxp1RigidBodyType.Fixed && tb === Fxp1RigidBodyType.Fixed) return undefined;
    const combinedHooks = ca.desc.activeHooks | cb.desc.activeHooks;
    if (ca.isSensor() || cb.isSensor()) {
      if (!fInter || (combinedHooks & Fxp1ActiveHooks.FILTER_INTERSECTION_PAIRS) === 0) {
        return undefined;
      }
      const allow = Boolean(
        fInter.call(hookObj, ca.handle, cb.handle, ca.parentBody?.handle, cb.parentBody?.handle),
      );
      return { k1: ca.handle, k2: cb.handle, kind: 1, val: allow ? 1 : 0 };
    }
    if (!fContact || (combinedHooks & Fxp1ActiveHooks.FILTER_CONTACT_PAIRS) === 0) {
      return undefined;
    }
    const flags = fContact.call(
      hookObj,
      ca.handle,
      cb.handle,
      ca.parentBody?.handle,
      cb.parentBody?.handle,
    );
    return {
      k1: ca.handle,
      k2: cb.handle,
      kind: 0,
      val: flags == null ? -1 : Number(flags) | 0,
    };
  }

  private collectHookOverrides(
    hookObj: unknown,
    fContact: PhysicsHooksLike['filterContactPair'],
    fInter: PhysicsHooksLike['filterIntersectionPair'],
  ): ReadonlyArray<{ k1: number; k2: number; kind: 0 | 1; val: number }> | undefined {
    if (!fContact && !fInter) return undefined;
    const out: Array<{ k1: number; k2: number; kind: 0 | 1; val: number }> = [];
    const cols: Fxp1Collider[] = [];
    let anyHooked = false;
    const hookMask =
      Fxp1ActiveHooks.FILTER_CONTACT_PAIRS | Fxp1ActiveHooks.FILTER_INTERSECTION_PAIRS;
    for (const col of this.colliders.map.values()) {
      if (!col.valid || !col.isEnabled()) continue;
      if (col.parentBody && !col.parentBody.isEnabled()) continue;
      cols.push(col);
      if ((col.desc.activeHooks & hookMask) !== 0) anyHooked = true;
    }
    if (!anyHooked || cols.length < 2) return out;
    for (let i = 0; i < cols.length; i++) {
      const ca = cols[i];
      if (!ca) continue;
      for (let j = i + 1; j < cols.length; j++) {
        const cb = cols[j];
        if (!cb) continue;
        const ov = this.evaluateHookColliderPair(ca, cb, hookObj, fContact, fInter);
        if (ov) out.push(ov);
      }
    }
    return out;
  }
  private commitQueuedKinematicPoses(): void {
    for (let i = 0; i < this.queuedKinematicCount; i++) {
      const slot = this.queuedKinematicSlotsBuf[i] as number;
      this.queuedKinematicMarkCol[slot] = 0;
      if (this.bodyHasNextPosCol[slot] !== 0) {
        const p3 = slot * 3;
        this.bodyPosCol[p3] = this.bodyNextPosCol[p3] as number;
        this.bodyPosCol[p3 + 1] = this.bodyNextPosCol[p3 + 1] as number;
        this.bodyPosCol[p3 + 2] = this.bodyNextPosCol[p3 + 2] as number;
        this.bodyHasNextPosCol[slot] = 0;
      }
      if (this.bodyHasNextQuatCol[slot] !== 0) {
        const q4 = slot * 4;
        this.bodyQuatCol[q4] = this.bodyNextQuatCol[q4] as number;
        this.bodyQuatCol[q4 + 1] = this.bodyNextQuatCol[q4 + 1] as number;
        this.bodyQuatCol[q4 + 2] = this.bodyNextQuatCol[q4 + 2] as number;
        this.bodyQuatCol[q4 + 3] = this.bodyNextQuatCol[q4 + 3] as number;
        this.bodyHasNextQuatCol[slot] = 0;
      }
    }
    this.queuedKinematicCount = 0;
  }

  private execStepInternal(
    eventQueue?: Fxp1EventQueue,
    hookObj?: unknown,
    filterContact?: PhysicsHooksLike['filterContactPair'],
    filterInter?: PhysicsHooksLike['filterIntersectionPair'],
  ): void {
    if (eventQueue?.autoDrain) eventQueue.clear();
    const hookOverrides = this.collectHookOverrides(hookObj, filterContact, filterInter);

    const responseFlags =
      FXP1_FLAG.EMIT_COUNTERS |
      FXP1_FLAG.EMIT_ACTIVE_VELOCITIES |
      FXP1_FLAG.EMIT_SLEEP_TRANSITIONS |
      (this.softBodies.map.size > 0
        ? FXP1_FLAG.EMIT_SOFT_VERTICES |
          FXP1_FLAG.EMIT_SOFT_VELOCITIES |
          FXP1_FLAG.EMIT_CONTACT_EVENTS
        : 0) |
      (eventQueue !== undefined ? FXP1_FLAG.EMIT_CONTACT_EVENTS : 0);

    if (this.batchMode === 'fine-grained') {
      if (hookOverrides?.length) encodeSetHookOverrides(this.cmdEncoder, hookOverrides);
      this.stepFineGrained(responseFlags);
    } else {
      if (this.configDirty) {
        encodeSetWorldConfig(this.cmdEncoder, this.buildWorldConfig());
        this.configDirty = false;
      }
      this.flushPoseVelBatchInto(this.cmdEncoder);
      this.flushForcesBatchInto(this.cmdEncoder);
      if (hookOverrides?.length) encodeSetHookOverrides(this.cmdEncoder, hookOverrides);
      encodeStep(this.cmdEncoder, this.integrationParameters.dt, 1);
      this.cmdEncoder.addStreamFlags(responseFlags);
      this.execRawCmdBytes(this.cmdEncoder.finish());
      this.cmdEncoder.reset(0);
    }

    this.commitQueuedKinematicPoses();
    for (let i = 0; i < this.velDirtyCount; i++) {
      this.velDirtyCol[this.velDirtySlotsBuf[i] as number] = 0;
    }
    this.velDirtyCount = 0;
    this.sceneQueriesDirty = false;
    this.stepEpoch += 1;
    this.narrowPhase.invalidateCache(this.stepEpoch);
    this.applyFxprStateAndEvents(eventQueue);
  }

  private stepFineGrained(responseFlags: number): void {
    if (this.configDirty) {
      encodeSetWorldConfig(this.cmdEncoder, this.buildWorldConfig());
      this.configDirty = false;
    }
    if (this.cmdEncoder.recordCount > 0) {
      this.execRawCmdBytes(this.cmdEncoder.finish());
      this.cmdEncoder.reset(0);
    }
    for (let i = 0; i < this.dirtyCount; i++) {
      const slot = this.dirtySlotsBuf[i] as number;
      const mask = this.dirtyMaskCol[slot] as number;
      this.dirtyMaskCol[slot] = 0;
      const p3 = slot * 3;
      const q4 = slot * 4;
      this.fineEncoder.reset(0);
      const hdr = this.fineEncoder.beginRecord(FXP1_OP.SET_BODY_POSE_VEL_BATCH);
      this.fineEncoder.putU32(1);
      encodeSetBodyPoseVelItem(
        this.fineEncoder,
        this.bodyHandleCol[slot] as number,
        mask,
        this.bodyPosCol[p3] as number,
        this.bodyPosCol[p3 + 1] as number,
        this.bodyPosCol[p3 + 2] as number,
        this.bodyQuatCol[q4] as number,
        this.bodyQuatCol[q4 + 1] as number,
        this.bodyQuatCol[q4 + 2] as number,
        this.bodyQuatCol[q4 + 3] as number,
        this.bodyLinvelCol[p3] as number,
        this.bodyLinvelCol[p3 + 1] as number,
        this.bodyLinvelCol[p3 + 2] as number,
        this.bodyAngvelCol[p3] as number,
        this.bodyAngvelCol[p3 + 1] as number,
        this.bodyAngvelCol[p3 + 2] as number,
      );
      this.fineEncoder.endRecord(hdr);
      this.execRawCmdBytes(this.fineEncoder.finish());
    }
    this.dirtyCount = 0;

    for (let i = 0; i < this.forceCount; i++) {
      const f6 = i * 6;
      this.fineEncoder.reset(0);
      const hdr = this.fineEncoder.beginRecord(FXP1_OP.APPLY_FORCES_IMPULSES_BATCH);
      this.fineEncoder.putU32(1);
      encodeApplyForceItem(
        this.fineEncoder,
        this.forceBodyBuf[i] as number,
        this.forceKindBuf[i] as number,
        (this.forceWakeBuf[i] as number) !== 0,
        this.forceVecBuf[f6] as number,
        this.forceVecBuf[f6 + 1] as number,
        this.forceVecBuf[f6 + 2] as number,
        this.forceVecBuf[f6 + 3] as number,
        this.forceVecBuf[f6 + 4] as number,
        this.forceVecBuf[f6 + 5] as number,
      );
      this.fineEncoder.endRecord(hdr);
      this.execRawCmdBytes(this.fineEncoder.finish());
    }
    this.forceCount = 0;

    this.fineEncoder.reset(responseFlags);
    encodeStep(this.fineEncoder, this.integrationParameters.dt, 1);
    this.execRawCmdBytes(this.fineEncoder.finish());

    // L4 fine-grained readback: 1 FFI query per awake body
    const poseCount = this.fxprReader.activePoseCount;
    const u32 = this.fxprReader.u32;
    const posesBase = this.fxprReader.posesWordOffset;
    const singleKey = [0];
    for (let i = 0; i < poseCount; i++) {
      singleKey[0] = u32[posesBase + i * 8] as number;
      this.queryEncoder.reset(0);
      encodeQueryReadBodyState(this.queryEncoder, singleKey);
      this.execQueryStreamRaw(this.queryEncoder.finish());
    }
  }

  private applyFxprActivePoses(r: FxprResponseReader): void {
    const poseCount = r.activePoseCount;
    const hasVel = (r.sectionMask & FXPR_SECTION.VELOCITIES) !== 0;

    if (this.packedU32.length < poseCount * 8) {
      const nextCap = Math.max(256, poseCount * 2);
      this.packedArena = new ArrayBuffer(nextCap * 32);
      this.packedU32 = new Uint32Array(this.packedArena);
      this.packedF32 = new Float32Array(this.packedArena);
      this.packedHandlesBuf = new Uint32Array(nextCap);
      this.packedOutView.u32 = this.packedU32;
      this.packedOutView.f32 = this.packedF32;
    }

    let packedOut = 0;
    const poseBase = r.posesWordOffset;
    const velBase = r.velocitiesWordOffset;
    const raw = r.bytes;
    const u32 = r.u32;
    const f32 = r.f32;
    const hasU32 = r.hasU32View;
    for (let i = 0; i < poseCount; i++) {
      const pw = poseBase + i * 8;
      const bodyHandle = hasU32 ? (u32[pw] as number) : readU32Le(raw, pw << 2);
      const slot = this.handleToSlot.get(bodyHandle);
      if (slot === undefined) continue;
      const px = f32[pw + 1] as number;
      const py = f32[pw + 2] as number;
      const pz = f32[pw + 3] as number;
      const qx = f32[pw + 4] as number;
      const qy = f32[pw + 5] as number;
      const qz = f32[pw + 6] as number;
      const qw = f32[pw + 7] as number;
      const p3 = slot * 3;
      const q4 = slot * 4;
      this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
      this.bodyPosCol[p3] = px;
      this.bodyPosCol[p3 + 1] = py;
      this.bodyPosCol[p3 + 2] = pz;
      this.bodyQuatCol[q4] = qx;
      this.bodyQuatCol[q4 + 1] = qy;
      this.bodyQuatCol[q4 + 2] = qz;
      this.bodyQuatCol[q4 + 3] = qw;
      if (hasVel) {
        const vw = velBase + i * 6;
        this.bodyLinvelCol[p3] = f32[vw] as number;
        this.bodyLinvelCol[p3 + 1] = f32[vw + 1] as number;
        this.bodyLinvelCol[p3 + 2] = f32[vw + 2] as number;
        this.bodyAngvelCol[p3] = f32[vw + 3] as number;
        this.bodyAngvelCol[p3 + 1] = f32[vw + 4] as number;
        this.bodyAngvelCol[p3 + 2] = f32[vw + 5] as number;
      }
      const entityKey = this.bodyEntityCol[slot] as number;
      if (this.bodyTypeCol[slot] === Fxp1RigidBodyType.Dynamic && entityKey >= 0) {
        const dst = packedOut * 8;
        this.packedU32[dst] = entityKey >>> 0;
        this.packedF32[dst + 1] = px;
        this.packedF32[dst + 2] = py;
        this.packedF32[dst + 3] = pz;
        this.packedF32[dst + 4] = qx;
        this.packedF32[dst + 5] = qy;
        this.packedF32[dst + 6] = qz;
        this.packedF32[dst + 7] = qw;
        this.packedHandlesBuf[packedOut] = bodyHandle;
        packedOut += 1;
      }
    }
    this.packedCount = packedOut;
  }

  private applyFxprSleepTransitions(r: FxprResponseReader): void {
    if ((r.sectionMask & FXPR_SECTION.SLEEP_TRANSITIONS) === 0) return;
    const u32 = r.u32;
    const raw = r.bytes;
    const useRaw = !r.hasU32View;
    const sb = r.sleepTransitionsWordOffset;
    for (let i = 0; i < r.sleepTransitionCount; i++) {
      const idx = sb + i * 2;
      const key = useRaw ? readU32Le(raw, idx << 2) : (u32[idx] as number);
      const sleeping = useRaw
        ? readU32Le(raw, (idx + 1) << 2) !== 0
        : (u32[idx + 1] as number) !== 0;
      const slot = this.handleToSlot.get(key);
      if (slot !== undefined) {
        if (sleeping) {
          this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) | BODY_FLAG_SLEEPING;
          const p3 = slot * 3;
          this.bodyLinvelCol[p3] = 0;
          this.bodyLinvelCol[p3 + 1] = 0;
          this.bodyLinvelCol[p3 + 2] = 0;
          this.bodyAngvelCol[p3] = 0;
          this.bodyAngvelCol[p3 + 1] = 0;
          this.bodyAngvelCol[p3 + 2] = 0;
        } else {
          this.bodyFlagsCol[slot] = (this.bodyFlagsCol[slot] as number) & ~BODY_FLAG_SLEEPING;
        }
      }
      const soft = this.softBodies.map.get(key);
      if (soft) {
        soft.sleeping = sleeping;
        if (sleeping) soft.velocities.fill(0);
      }
    }
  }

  private applyFxprSoftVertices(r: FxprResponseReader): void {
    if ((r.sectionMask & FXPR_SECTION.SOFT_VERTICES) === 0) return;
    const hasSoftVel = (r.sectionMask & FXPR_SECTION.SOFT_VELOCITIES) !== 0;
    const dtInv = this.integrationParameters.dt > 1e-6 ? 1 / this.integrationParameters.dt : 60;
    let cur = r.softVerticesByteOffset;
    for (let b = 0; b < r.softBodyBlockCount; b++) {
      const softKey = r.view.getUint32(cur, true);
      const vCount = r.view.getUint32(cur + 4, true);
      cur += 8;
      const soft = this.softBodies.map.get(softKey);
      const nFloats = vCount * 3;
      if (soft) {
        if (soft.positions.length !== nFloats) {
          soft.positions = new Float32Array(nFloats);
          soft.velocities = new Float32Array(nFloats);
        }
        const posWordStart = cur >>> 2;
        if (hasSoftVel) {
          const velWordStart = posWordStart + nFloats;
          soft.positions.set(r.f32.subarray(posWordStart, posWordStart + nFloats));
          soft.velocities.set(r.f32.subarray(velWordStart, velWordStart + nFloats));
        } else {
          for (let k = 0; k < nFloats; k++) {
            const nextVal = r.f32[posWordStart + k] as number;
            soft.velocities[k] = (nextVal - (soft.positions[k] as number)) * dtInv;
            soft.positions[k] = nextVal;
          }
        }
      }
      cur += align4(vCount * (hasSoftVel ? 24 : 12));
    }
  }

  private recordSoftTearEvent(sk: number, edgeIdx: number, tornSoftKeys: Set<number>): void {
    if (sk === 0xffffffff) {
      for (const s of this.softBodies.map.values()) {
        this.softTearEvents.push({ softBodyHandle: s.handle, edgeIndex: edgeIdx });
        tornSoftKeys.add(s.handle);
      }
      return;
    }
    this.softTearEvents.push({ softBodyHandle: sk, edgeIndex: edgeIdx });
    tornSoftKeys.add(sk);
  }

  private applyFxprEvents(r: FxprResponseReader, eventQueue?: Fxp1EventQueue): void {
    if ((r.sectionMask & FXPR_SECTION.EVENTS) === 0) return;
    const useRaw = !r.hasU32View;
    const raw = r.bytes;
    const u32 = r.u32;
    const f32 = r.f32;
    const eb = r.eventsWordOffset;
    const dt = Math.max(1e-6, this.integrationParameters.dt);
    let tornSoftKeys: Set<number> | undefined;
    for (let i = 0; i < r.eventCount; i++) {
      const ew = eb + i * 8;
      const ebBytes = ew << 2;
      const kind = useRaw ? readU32Le(raw, ebBytes) : (u32[ew] as number);
      if (kind === FXPR_EVENT_KIND.SOFT_BODY_TEAR) {
        if (tornSoftKeys === undefined) tornSoftKeys = new Set<number>();
        const sk = useRaw ? readU32Le(raw, ebBytes + 12) : (u32[ew + 3] as number);
        const edgeIdx = useRaw ? readU32Le(raw, ebBytes + 16) : (u32[ew + 4] as number);
        this.recordSoftTearEvent(sk, edgeIdx, tornSoftKeys);
        continue;
      }
      const ca = useRaw ? readU32Le(raw, ebBytes + 4) : (u32[ew + 1] as number);
      const cb = useRaw ? readU32Le(raw, ebBytes + 8) : (u32[ew + 2] as number);
      if (!eventQueue || ca === 0xffffffff || cb === 0xffffffff) continue;
      if (kind === FXPR_EVENT_KIND.CONTACT_FORCE) {
        eventQueue.pushContactForce(ca, cb, f32[ew + 5] as number, (f32[ew + 6] as number) / dt);
      } else {
        const started =
          kind === FXPR_EVENT_KIND.COLLISION_STARTED || kind === FXPR_EVENT_KIND.SENSOR_ENTERED;
        eventQueue.pushCollision(ca, cb, started);
      }
    }
    if (tornSoftKeys === undefined) return;
    for (const sk of tornSoftKeys) {
      const soft = this.softBodies.map.get(sk);
      if (soft) {
        soft.topoVersion += 1;
        this.refreshSoftBodyTopology(soft);
      }
    }
  }

  private applyFxprStateAndEvents(eventQueue?: Fxp1EventQueue): void {
    const r = this.fxprReader;
    try {
      this.applyFxprActivePoses(r);
      this.applyFxprSleepTransitions(r);
      this.colliderPoseEpoch += 1;
      this.applyFxprSoftVertices(r);
      this.applyFxprEvents(r, eventQueue);
      r.readCountersInto(this.lastStepCounters);
    } finally {
      r._clearPacket();
    }
  }

  writebackPackedPoses<B>(
    pending: Set<number>,
    active: Set<number>,
    scratch: {
      push(
        entity: number,
        px: number,
        py: number,
        pz: number,
        qx: number,
        qy: number,
        qz: number,
        qw: number,
      ): void;
      view(): B;
    },
    entities: ReadonlyMap<number, { bodyHandle: number }>,
    types: { Dynamic: number },
  ): B {
    const count = this.packedCount;
    const u32 = this.packedU32;
    const f32 = this.packedF32;
    const handles = this.packedHandlesBuf;
    let allMatched = true;
    for (let i = 0; i < count; i++) {
      const entity = u32[i * 8] as number;
      const rec = entities.get(entity);
      if (rec === undefined || rec.bodyHandle !== handles[i]) {
        allMatched = false;
        continue;
      }
      active.add(entity);
      pending.delete(entity);
    }
    if (allMatched && pending.size === 0) {
      this.packedOutView.count = count;
      return this.packedOutView as unknown as B;
    }
    for (let i = 0; i < count; i++) {
      const base = i * 8;
      const entity = u32[base] as number;
      const rec = entities.get(entity);
      if (rec === undefined || rec.bodyHandle !== handles[i]) continue;
      scratch.push(
        entity,
        f32[base + 1] as number,
        f32[base + 2] as number,
        f32[base + 3] as number,
        f32[base + 4] as number,
        f32[base + 5] as number,
        f32[base + 6] as number,
        f32[base + 7] as number,
      );
    }
    for (const entity of pending) {
      const rec = entities.get(entity);
      if (rec === undefined) continue;
      const slot = this.handleToSlot.get(rec.bodyHandle);
      if (slot === undefined) continue;
      if (this.bodyTypeCol[slot] !== types.Dynamic) continue;
      const body = this.bodies.map.get(rec.bodyHandle);
      if (!body || body.isSoftFrameProxy) continue;
      const p3 = slot * 3;
      const q4 = slot * 4;
      scratch.push(
        entity,
        this.bodyPosCol[p3] as number,
        this.bodyPosCol[p3 + 1] as number,
        this.bodyPosCol[p3 + 2] as number,
        this.bodyQuatCol[q4] as number,
        this.bodyQuatCol[q4 + 1] as number,
        this.bodyQuatCol[q4 + 2] as number,
        this.bodyQuatCol[q4 + 3] as number,
      );
    }
    return scratch.view();
  }

  // ─── Spatial, Contact, KCC & Debug Queries ──────────────────────────────

  private execQueryStreamRaw(bytes: Uint8Array): FxqrResponseReader {
    this.ffiCallCounters.queryCalls += 1;
    const resp = this.host.physicsQueryFxp1(this.nativeHandle, bytes);
    this.queryReader.read(resp);
    return this.queryReader;
  }

  execQueryStream(bytes: Uint8Array): FxqrResponseReader {
    this.flushPendingMutations(true);
    return this.execQueryStreamRaw(bytes);
  }

  private classifyBodyPredicate(
    body: Fxp1RigidBody,
    filterPredicate: (col: Fxp1Collider) => boolean,
  ): 'empty' | 'all' | 'partial' | 'none' {
    const handles = body.colliderHandles;
    if (handles.length === 0) return 'empty';
    let allRejected = true;
    let anyRejected = false;
    for (let i = 0; i < handles.length; i++) {
      const col = this.colliders.map.get(handles[i] as number);
      if (!col) continue;
      if (filterPredicate(col)) allRejected = false;
      else anyRejected = true;
    }
    if (allRejected) return 'all';
    return anyRejected ? 'partial' : 'none';
  }

  private collectPredicateExcludedBodies(
    first: number,
    second: number,
    filterPredicate: (col: Fxp1Collider) => boolean,
  ): { excludedBodies: number[]; postFilterByPredicate: boolean } {
    let single = first !== -1 ? first : second;
    let excluded: Set<number> | undefined;
    if (first !== -1 && second !== -1) {
      excluded = new Set<number>();
      excluded.add(first);
      excluded.add(second);
    }
    const addExcluded = (handle: number) => {
      if (excluded !== undefined) {
        excluded.add(handle);
      } else if (single === -1 || single === handle) {
        single = handle;
      } else {
        excluded = new Set<number>();
        excluded.add(single);
        excluded.add(handle);
      }
    };
    let postFilterByPredicate = false;
    for (const body of this.bodies.map.values()) {
      const state = this.classifyBodyPredicate(body, filterPredicate);
      if (state === 'all') addExcluded(body.handle);
      else if (state === 'partial') postFilterByPredicate = true;
    }
    for (const col of this.colliders.map.values()) {
      if (!col.parent() && !filterPredicate(col)) addExcluded(col.handle);
    }
    if (excluded !== undefined) {
      return { excludedBodies: [...excluded], postFilterByPredicate };
    }
    if (single !== -1) {
      return { excludedBodies: [single], postFilterByPredicate };
    }
    return { excludedBodies: [], postFilterByPredicate };
  }

  collectExcludedBodies(
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (col: Fxp1Collider) => boolean,
  ): { excludedBodies: number[]; postFilterByPredicate: boolean } {
    const first = excludeRigidBody ? excludeRigidBody.handle : -1;
    const second =
      excludeCollider && !excludeCollider.parent() && excludeCollider.handle !== first
        ? excludeCollider.handle
        : -1;
    if (!filterPredicate) return collectExplicitExcludedBodies(first, second);
    return this.collectPredicateExcludedBodies(first, second, filterPredicate);
  }

  castRay(
    ray: Fxp1Ray,
    maxToi: number,
    solid: boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ) {
    return runCastRay(
      this,
      ray.origin,
      ray.dir,
      maxToi,
      solid,
      false,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  castRayAndGetNormal(
    ray: Fxp1Ray,
    maxToi: number,
    solid: boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ) {
    return runCastRay(
      this,
      ray.origin,
      ray.dir,
      maxToi,
      solid,
      true,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  intersectionsWithRay(
    ray: Fxp1Ray,
    maxToi: number,
    solid: boolean,
    callback: (hit: {
      collider: Fxp1Collider;
      timeOfImpact: number;
      toi: number;
      point: Fxp1Vec3;
      normal: Fxp1Vec3;
    }) => boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): void {
    runIntersectionsWithRay(
      this,
      ray.origin,
      ray.dir,
      maxToi,
      solid,
      callback,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  castShape(
    pos: { x: number; y: number; z?: number },
    rot: { x: number; y: number; z: number; w: number } | number,
    vel: { x: number; y: number; z?: number },
    shape: Fxp1AnyShape,
    targetDist: number,
    maxToi: number,
    stopAtPenetration: boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ) {
    return runCastShape(
      this,
      normVec3(pos),
      normQuat(rot),
      normVec3(vel),
      shape,
      targetDist,
      maxToi,
      stopAtPenetration,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  castRaysAndGetNormalBatch(rays: readonly BatchRaySpec[]) {
    if (this.batchMode === 'fine-grained') {
      return rays.map((r) =>
        runCastRay(this, r.origin, r.dir, r.maxToi, r.solid, true, r.filterFlags, r.filterGroups),
      );
    }
    return runCastRaysBatch(this, rays, true);
  }

  castShapesBatch(
    shape: Fxp1AnyShape,
    casts: readonly BatchCastShapeSpec[],
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ) {
    if (this.batchMode === 'fine-grained') {
      return casts.map((c) =>
        runCastShape(
          this,
          c.pos,
          c.rot,
          c.vel,
          shape,
          0,
          c.maxToi,
          c.stopAtPenetration,
          filterFlags,
          filterGroups,
          excludeCollider,
          excludeRigidBody,
          filterPredicate,
        ),
      );
    }
    const { excludedBodies, postFilterByPredicate } = this.collectExcludedBodies(
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
    if (postFilterByPredicate) {
      return casts.map((c) =>
        runCastShape(
          this,
          c.pos,
          c.rot,
          c.vel,
          shape,
          0,
          c.maxToi,
          c.stopAtPenetration,
          filterFlags,
          filterGroups,
          excludeCollider,
          excludeRigidBody,
          filterPredicate,
        ),
      );
    }
    return runCastShapesBatch(this, shape, casts, filterFlags, filterGroups, excludedBodies);
  }

  sweepSphereAll(
    origin: { x: number; y: number; z?: number },
    radius: number,
    dir: { x: number; y: number; z?: number },
    maxDist: number,
    filterFlags?: number,
    filterGroups?: number,
    excludedBodies?: readonly number[],
  ) {
    return runSweepSphereAll(
      this,
      normVec3(origin),
      radius,
      normVec3(dir),
      maxDist,
      filterFlags,
      filterGroups,
      excludedBodies,
    );
  }

  intersectionsWithShape(
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    shape: Fxp1AnyShape,
    callback: (collider: Fxp1Collider) => boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): void {
    runIntersectionsWithShape(
      this,
      normVec3(shapePos),
      normQuat(shapeRot),
      shape,
      callback,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  intersectionWithShape(
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    shape: Fxp1AnyShape,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): Fxp1Collider | null {
    let found: Fxp1Collider | null = null;
    this.intersectionsWithShape(
      shapePos,
      shapeRot,
      shape,
      (col) => {
        found = col;
        return false;
      },
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
    return found;
  }

  projectPoint(
    point: { x: number; y: number; z?: number },
    solid: boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
    maxDist?: number,
  ) {
    return runProjectPoint(
      this,
      normVec3(point),
      solid,
      maxDist,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  intersectionsWithPoint(
    point: { x: number; y: number; z?: number },
    callback: (collider: Fxp1Collider) => boolean,
    filterFlags?: number,
    filterGroups?: number,
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): void {
    const tiny = new Fxp1Cuboid(1e-4, 1e-4, 1e-4);
    this.intersectionsWithShape(
      point,
      { x: 0, y: 0, z: 0, w: 1 },
      tiny,
      callback,
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
  }

  collidersWithAabbIntersectingAabb(
    center: { x: number; y: number; z?: number },
    halfExtents: { x: number; y: number; z?: number },
    callback: (collider: Fxp1Collider) => boolean,
  ): void {
    const box = new Fxp1Cuboid(
      Math.max(1e-5, halfExtents.x),
      Math.max(1e-5, halfExtents.y),
      Math.max(1e-5, halfExtents.z ?? 0.5),
    );
    this.intersectionsWithShape(center, { x: 0, y: 0, z: 0, w: 1 }, box, callback);
  }

  colliderIntersectsShape(
    collider: Fxp1Collider,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
  ): boolean {
    return runShapeIntersectsShape(
      this,
      { kind: 'collider', handle: collider.handle },
      { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
    );
  }

  colliderContainsPoint(collider: Fxp1Collider, pt: Fxp1Vec3): boolean {
    return runShapeContainsPoint(this, { kind: 'collider', handle: collider.handle }, pt);
  }

  colliderProjectPoint(
    collider: Fxp1Collider,
    pt: Fxp1Vec3,
    solid: boolean,
  ): { point: Fxp1Vec3; isInside: boolean } {
    return runShapeProjectPoint(this, { kind: 'collider', handle: collider.handle }, pt, solid);
  }

  colliderIntersectsRay(collider: Fxp1Collider, ray: Fxp1Ray, maxToi: number): boolean {
    return runShapeIntersectsRay(
      this,
      { kind: 'collider', handle: collider.handle },
      ray.origin,
      ray.dir,
      maxToi,
    );
  }

  colliderCastRay(collider: Fxp1Collider, ray: Fxp1Ray, maxToi: number, solid: boolean) {
    return runShapeCastRay(
      this,
      { kind: 'collider', handle: collider.handle },
      ray.origin,
      ray.dir,
      maxToi,
      solid,
    );
  }

  colliderContactShape(
    collider: Fxp1Collider,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    prediction: number,
  ) {
    return runShapeContactShape(
      this,
      { kind: 'collider', handle: collider.handle },
      { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
      prediction,
    );
  }

  colliderContactCollider(collider1: Fxp1Collider, collider2: Fxp1Collider, prediction: number) {
    return runShapeContactShape(
      this,
      { kind: 'collider', handle: collider1.handle },
      { kind: 'collider', handle: collider2.handle },
      prediction,
    );
  }

  colliderCastShape(
    collider: Fxp1Collider,
    vel1: Fxp1Vec3,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    vel2: Fxp1Vec3,
    targetDist: number,
    maxToi: number,
    stopAtPenetration: boolean,
  ) {
    return runShapeCastShape(
      this,
      { kind: 'collider', handle: collider.handle },
      vel1,
      { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
      vel2,
      targetDist,
      maxToi,
      stopAtPenetration,
    );
  }

  contactPair(
    collider1: Fxp1Collider,
    collider2: Fxp1Collider,
    fn: (manifold: unknown, flipped: boolean) => void,
  ): void {
    this.flushPendingMutations(true);
    this.narrowPhase.contactPair(collider1.handle, collider2.handle, this.bodies, fn);
  }

  intersectionPair(collider1: Fxp1Collider, collider2: Fxp1Collider): boolean {
    this.flushPendingMutations(true);
    return this.narrowPhase.intersectionPair(collider1.handle, collider2.handle);
  }

  contactPairsWith(collider1: Fxp1Collider, callback: (other: Fxp1Collider) => void): void {
    this.flushPendingMutations(true);
    const parent = collider1.parent();
    if (!parent) return;
    const raw = this.narrowPhase.bodyContactPairs(this.bodies, this.colliders, parent.handle);
    let idx = 0;
    while (idx + 1 < raw.length) {
      const ownCk = raw[idx] as number;
      const count = raw[idx + 1] as number;
      idx += 2;
      for (let k = 0; k < count && idx + 3 < raw.length; k++) {
        const otherCk = raw[idx] as number;
        idx += 4;
        if (ownCk === collider1.handle) {
          const col = this.colliders.map.get(otherCk);
          if (col) callback(col);
        }
      }
    }
  }

  intersectionPairsWith(collider1: Fxp1Collider, callback: (other: Fxp1Collider) => void): void {
    this.flushPendingMutations(true);
    for (const ock of this.narrowPhase.intersectionPairsWith(collider1.handle)) {
      const col = this.colliders.map.get(ock);
      if (col) callback(col);
    }
  }

  private resolveExcludedBodiesForUserData(
    excludeRigidBody: Fxp1RigidBody | null,
    excludeUserData: number,
  ): number | readonly number[] {
    const first = excludeRigidBody !== null ? excludeRigidBody.handle : -1;
    let single = first;
    let extra: number[] | undefined;
    if ((excludeUserData | 0) === excludeUserData && excludeUserData !== -1) {
      const col = this.bodyEntityCol;
      const handles = this.bodyHandleCol;
      const count = this.slotCount;
      for (let slot = 0; slot < count; slot++) {
        if (col[slot] !== excludeUserData) continue;
        const h = handles[slot] as number;
        if (extra !== undefined) extra.push(h);
        else if (single === -1) single = h;
        else if (single !== h) extra = [single, h];
      }
    } else {
      for (const body of this.bodies.map.values()) {
        if (body.userData !== excludeUserData) continue;
        const h = body.handle;
        if (extra !== undefined) extra.push(h);
        else if (single === -1) single = h;
        else if (single !== h) extra = [single, h];
      }
    }
    return extra !== undefined ? extra : single;
  }

  private collectExcludedBodiesForUserData(
    excludeRigidBody: Fxp1RigidBody | null,
    excludeUserData: number,
  ): readonly number[] {
    const resolved = this.resolveExcludedBodiesForUserData(excludeRigidBody, excludeUserData);
    if (typeof resolved !== 'number') return resolved;
    return resolved === -1 ? EMPTY_EXCLUDED_BODIES : [resolved];
  }

  /** @internal Stateless zero-wrapper raycast path for 0- or 1-entity exclusions. Results are read from `queryReader.view`. */
  _queryRaycastRaw(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxToi: number,
    solid: boolean,
    filterFlags: number | undefined,
    filterGroups: number | undefined,
    excludeUserData: number | undefined,
  ): number | undefined {
    if (excludeUserData === undefined) {
      return runCastRayRaw(
        this,
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        maxToi,
        solid,
        filterFlags,
        filterGroups,
        EMPTY_EXCLUDED_BODIES,
        -1,
      );
    }
    const excluded = this.resolveExcludedBodiesForUserData(null, excludeUserData);
    return typeof excluded === 'number'
      ? runCastRayRaw(
          this,
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          maxToi,
          solid,
          filterFlags,
          filterGroups,
          undefined,
          excluded,
        )
      : runCastRayRaw(
          this,
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          maxToi,
          solid,
          filterFlags,
          filterGroups,
          excluded,
          -1,
        );
  }

  /** @internal Stateless fast path for single-entity excluded raycasts (no Set/closure/collider walk). */
  _castRayExcludingUserData(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxToi: number,
    solid: boolean,
    withNormal: boolean,
    filterFlags: number | undefined,
    filterGroups: number | undefined,
    excludeUserData: number,
  ) {
    const excluded = this.collectExcludedBodiesForUserData(null, excludeUserData);
    return runCastRayWithExcluded(
      this,
      ox,
      oy,
      oz,
      dx,
      dy,
      dz,
      maxToi,
      solid,
      withNormal,
      filterFlags,
      filterGroups,
      excluded,
    );
  }

  /** @internal Stateless scalar KCC fast path for moveAndSlide (avoids allocating per-contact collision objects). */
  _execKccMoveScalarsExcludingUserData(
    kcc: Fxp1CharacterController,
    collider: Fxp1Collider,
    dx: number,
    dy: number,
    dz: number,
    excludeUserData: number,
    filterFlags?: number,
    filterGroups?: number,
  ): void {
    const parentBody = collider.parent();
    if (!parentBody) {
      kcc._applyMoveScalars(dx, dy, dz, false);
      return;
    }
    if (kcc.configDirty || kcc.boundBodyHandle !== parentBody.handle) {
      encodeUpsertKcc(this.cmdEncoder, parentBody.handle, kcc.config);
      kcc.boundBodyHandle = parentBody.handle;
      kcc.configDirty = false;
    }
    const excluded = this.resolveExcludedBodiesForUserData(parentBody, excludeUserData);
    const dt = this.integrationParameters.dt;
    const applyImpulses = dt > 0 && kcc.config.applyImpulsesToDynamicBodies;
    runKccMoveQueryScalars(
      this,
      parentBody.handle,
      dt,
      dx,
      dy,
      dz,
      applyImpulses,
      filterFlags,
      filterGroups,
      typeof excluded === 'number' ? undefined : excluded,
      typeof excluded === 'number' ? excluded : -1,
      collider.handle,
      kcc,
    );
  }

  /** @internal Stateless fast path for character KCC sweeps excluding the owning entity's userData. */
  _execKccMoveExcludingUserData(
    kcc: Fxp1CharacterController,
    collider: Fxp1Collider,
    dx: number,
    dy: number,
    dz: number,
    excludeUserData: number,
    filterFlags?: number,
    filterGroups?: number,
  ): KccMoveResult {
    const parentBody = collider.parent();
    if (!parentBody) {
      const res: KccMoveResult = {
        movement: { x: dx, y: dy, z: dz },
        grounded: false,
        isSlidingDownSlope: false,
        collisions: [],
      };
      kcc._applyMoveResult(res);
      return res;
    }
    if (kcc.configDirty || kcc.boundBodyHandle !== parentBody.handle) {
      encodeUpsertKcc(this.cmdEncoder, parentBody.handle, kcc.config);
      kcc.boundBodyHandle = parentBody.handle;
      kcc.configDirty = false;
    }
    const excludedBodies = this.collectExcludedBodiesForUserData(parentBody, excludeUserData);
    const dt = this.integrationParameters.dt;
    const applyImpulses = dt > 0 && kcc.config.applyImpulsesToDynamicBodies;
    const res = runKccMoveQueryXYZ(
      this,
      parentBody.handle,
      dt,
      dx,
      dy,
      dz,
      applyImpulses,
      filterFlags,
      filterGroups,
      excludedBodies,
      collider.handle,
    );
    kcc._applyMoveResult(res);
    return res;
  }

  execKccMove(
    kcc: Fxp1CharacterController,
    collider: Fxp1Collider,
    desired: Fxp1Vec3,
    filterFlags?: number,
    filterGroups?: number,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): KccMoveResult {
    const parentBody = collider.parent();
    if (!parentBody) {
      return {
        movement: { ...desired },
        grounded: false,
        isSlidingDownSlope: false,
        collisions: [],
      };
    }
    if (kcc.configDirty || kcc.boundBodyHandle !== parentBody.handle) {
      encodeUpsertKcc(this.cmdEncoder, parentBody.handle, kcc.config);
      kcc.boundBodyHandle = parentBody.handle;
      kcc.configDirty = false;
    }
    const { excludedBodies } = this.collectExcludedBodies(collider, parentBody, filterPredicate);
    const dt = this.integrationParameters.dt;
    const applyImpulses = dt > 0 && kcc.config.applyImpulsesToDynamicBodies;
    return runKccMoveQuery(
      this,
      parentBody.handle,
      dt,
      desired,
      applyImpulses,
      filterFlags,
      filterGroups,
      excludedBodies,
      collider.handle,
    );
  }

  debugRender(filterFlags = 0): { vertices: Float32Array; colors: Float32Array } {
    return runDebugRenderQuery(this, filterFlags);
  }

  // ─── Snapshot & Restore (`FXTS` wrapping Rust `FXSN` + TS Handle Table) ──

  takeSnapshot(): Uint8Array {
    this.flushPendingMutations(false);
    this.ffiCallCounters.snapshotCalls += 1;
    const rustBytes = this.host.physicsSnapshot(this.nativeHandle);
    const bodiesMeta: Array<{
      h: number;
      t: number;
      f: number;
      ax: number;
      dom: number;
      ud: number | null;
      pos: [number, number, number];
      quat: [number, number, number, number];
      lv: [number, number, number];
      av: [number, number, number];
      sc: [number, number, number, number, number, number];
    }> = [];
    for (const b of this.bodies.map.values()) {
      const s = b.slot;
      const p3 = s * 3;
      const q4 = s * 4;
      const s6 = s * SCALAR_STRIDE;
      bodiesMeta.push({
        h: b.handle,
        t: this.bodyTypeCol[s] as number,
        f: this.bodyFlagsCol[s] as number,
        ax: this.bodyAxesCol[s] as number,
        dom: this.bodyDomCol[s] as number,
        ud: typeof b.userData === 'number' ? b.userData : null,
        pos: [
          this.bodyPosCol[p3] as number,
          this.bodyPosCol[p3 + 1] as number,
          this.bodyPosCol[p3 + 2] as number,
        ],
        quat: [
          this.bodyQuatCol[q4] as number,
          this.bodyQuatCol[q4 + 1] as number,
          this.bodyQuatCol[q4 + 2] as number,
          this.bodyQuatCol[q4 + 3] as number,
        ],
        lv: [
          this.bodyLinvelCol[p3] as number,
          this.bodyLinvelCol[p3 + 1] as number,
          this.bodyLinvelCol[p3 + 2] as number,
        ],
        av: [
          this.bodyAngvelCol[p3] as number,
          this.bodyAngvelCol[p3 + 1] as number,
          this.bodyAngvelCol[p3 + 2] as number,
        ],
        sc: [
          this.bodyScalarsCol[s6] as number,
          this.bodyScalarsCol[s6 + 1] as number,
          this.bodyScalarsCol[s6 + 2] as number,
          this.bodyScalarsCol[s6 + 3] as number,
          this.bodyScalarsCol[s6 + 4] as number,
          this.bodyScalarsCol[s6 + 5] as number,
        ],
      });
    }
    const collidersMeta: Array<{
      h: number;
      p: number | null;
      voxData?: number[] | undefined;
      voxSize?: [number, number, number] | undefined;
      en: boolean;
      sn: boolean;
      cg: number;
      sg: number;
    }> = [];
    for (const c of this.colliders.map.values()) {
      const sh = c.shape;
      collidersMeta.push({
        h: c.handle,
        p: c.parentBody?.handle ?? null,
        voxData: sh instanceof Fxp1Voxels ? Array.from(sh.data) : undefined,
        voxSize:
          sh instanceof Fxp1Voxels ? [sh.voxelSize.x, sh.voxelSize.y, sh.voxelSize.z] : undefined,
        en: c.desc.enabled,
        sn: c.desc.isSensor,
        cg: c.desc.collisionGroups,
        sg: c.desc.solverGroups,
      });
    }
    const metaBytes = encodeUtf8(
      JSON.stringify({
        dim: this.dim,
        nextHandleId: this.nextHandleId,
        gravity: [this.gravityVec.x, this.gravityVec.y, this.gravityVec.z],
        dt: this.integrationParameters.dt,
        iters: this.integrationParameters.numSolverIterations,
        bodies: bodiesMeta,
        colliders: collidersMeta,
      }),
    );
    const paddedRustLen = align4(rustBytes.byteLength);
    const out = new Uint8Array(12 + paddedRustLen + metaBytes.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, FXTS_MAGIC, true);
    view.setUint32(4, rustBytes.byteLength >>> 0, true);
    view.setUint32(8, metaBytes.byteLength >>> 0, true);
    out.set(rustBytes, 12);
    out.set(metaBytes, 12 + paddedRustLen);
    return out;
  }

  restoreFromSnapshotBytes(data: Uint8Array): boolean {
    if (data.byteLength < 12) return false;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getUint32(0, true) !== FXTS_MAGIC) {
      this.ffiCallCounters.restoreCalls += 1;
      return this.host.physicsRestore(this.nativeHandle, data);
    }
    const rustLen = view.getUint32(4, true);
    const metaLen = view.getUint32(8, true);
    const paddedRustLen = align4(rustLen);
    if (12 + paddedRustLen + metaLen > data.byteLength) return false;

    const meta = JSON.parse(
      decodeUtf8(data.subarray(12 + paddedRustLen, 12 + paddedRustLen + metaLen)),
    ) as {
      dim?: number;
      nextHandleId: number;
      gravity: [number, number, number];
      dt: number;
      iters: number;
      bodies: Array<{
        h: number;
        t: number;
        f: number;
        ax: number;
        dom: number;
        ud: number | null;
        pos: [number, number, number];
        quat: [number, number, number, number];
        lv: [number, number, number];
        av: [number, number, number];
        sc: [number, number, number, number, number, number];
      }>;
      colliders: Array<{
        h: number;
        p: number | null;
        voxData?: number[];
        voxSize?: [number, number, number];
        en: boolean;
        sn: boolean;
        cg: number;
        sg: number;
      }>;
    };
    if (meta.dim !== undefined && meta.dim !== 3) {
      throw PhysicsError.fromDetail(
        'a 3D physics snapshot (dim === 3)',
        { code: 'invalid-body-config', field: 'snapshot.dim', value: meta.dim },
        'Legacy 2D physics snapshots are not supported in 3D-only Engine v5 and cannot be restored as 3D.',
      );
    }

    const rustSlice = data.subarray(12, 12 + rustLen);
    this.cmdEncoder.reset(0);
    this.dirtyCount = 0;
    this.forceCount = 0;
    this.ffiCallCounters.restoreCalls += 1;
    if (!this.host.physicsRestore(this.nativeHandle, rustSlice)) return false;

    this.nextHandleId = meta.nextHandleId;
    this.gravityVec = { x: meta.gravity[0], y: meta.gravity[1], z: meta.gravity[2] };
    this.integrationParameters.setImmediate(meta.dt, meta.iters);
    this.bodies.map.clear();
    this.colliders.map.clear();
    this.handleToSlot.clear();
    this.freeSlots.length = 0;
    this.slotCount = 0;

    for (const bm of meta.bodies) {
      const slot = this.allocBodySlot();
      this.handleToSlot.set(bm.h, slot);
      this.bodyHandleCol[slot] = bm.h;
      this.bodyEntityCol[slot] = bm.ud ?? -1;
      this.bodyTypeCol[slot] = bm.t;
      this.bodyFlagsCol[slot] = bm.f;
      this.bodyAxesCol[slot] = bm.ax;
      this.bodyDomCol[slot] = bm.dom;
      this.bodyPosCol.set(bm.pos, slot * 3);
      this.bodyQuatCol.set(bm.quat, slot * 4);
      this.bodyLinvelCol.set(bm.lv, slot * 3);
      this.bodyAngvelCol.set(bm.av, slot * 3);
      this.bodyScalarsCol.set(bm.sc, slot * SCALAR_STRIDE);
      const rb = new Fxp1RigidBody(this, bm.h, slot, bm.ud ?? undefined);
      this.bodies.map.set(bm.h, rb);
    }

    for (const cm of meta.colliders) {
      const parent = cm.p !== null ? (this.bodies.map.get(cm.p) ?? null) : null;
      const desc =
        cm.voxData && cm.voxSize
          ? Fxp1ColliderDesc.voxels(Int32Array.from(cm.voxData), {
              x: cm.voxSize[0],
              y: cm.voxSize[1],
              z: cm.voxSize[2],
            })
          : Fxp1ColliderDesc.ball(0.5);
      desc.setEnabled(cm.en).setSensor(cm.sn).setCollisionGroups(cm.cg).setSolverGroups(cm.sg);
      const col = new Fxp1Collider(this, cm.h, parent, desc);
      col.clearShapeCache();
      this.colliders.map.set(cm.h, col);
      if (parent) parent.colliderHandles.push(cm.h);
    }

    this.stepEpoch += 1;
    this.narrowPhase.invalidateCache(this.stepEpoch);
    return true;
  }

  static restoreSnapshot(data: Uint8Array, fallbackDim: 3 = 3): Fxp1World {
    if ((fallbackDim as number) !== 3) {
      throw PhysicsError.fromDetail(
        '3D physics snapshot restoration (dim === 3)',
        { code: 'invalid-body-config', field: 'snapshot.dim', value: fallbackDim },
        'Legacy 2D physics snapshots are not supported in 3D-only Engine v5 and cannot be restored as 3D.',
      );
    }
    if (data.byteLength >= 12) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (view.getUint32(0, true) === FXTS_MAGIC) {
        const rustLen = view.getUint32(4, true);
        const metaLen = view.getUint32(8, true);
        const paddedRustLen = align4(rustLen);
        if (12 + paddedRustLen + metaLen <= data.byteLength) {
          const parsed = JSON.parse(
            decodeUtf8(data.subarray(12 + paddedRustLen, 12 + paddedRustLen + metaLen)),
          ) as { dim?: number };
          if (parsed.dim !== undefined && parsed.dim !== 3) {
            throw PhysicsError.fromDetail(
              'a 3D physics snapshot (dim === 3)',
              { code: 'invalid-body-config', field: 'snapshot.dim', value: parsed.dim },
              'Legacy 2D physics snapshots are not supported in 3D-only Engine v5 and cannot be restored as 3D.',
            );
          }
        }
      }
    }
    const world = new Fxp1World(3, { x: 0, y: -9.81, z: 0 });
    if (!world.restoreFromSnapshotBytes(data)) {
      world.free();
      throw new Error('Failed to restore FXP1 native physics snapshot');
    }
    return world;
  }

  free(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.host.physicsDisposeWorld(this.nativeHandle);
  }
}

export function isFxp1World(world: unknown): world is Fxp1World {
  return (
    typeof world === 'object' &&
    world !== null &&
    (world as { isFxp1World?: unknown }).isFxp1World === true
  );
}

export type { Fxp1SoftBodyMaterial };

let standaloneHooksRegistered = false;
let scratchShapeHost3D: ShapeQueryHost | undefined;

function getStandaloneShapeHost(): ShapeQueryHost {
  if (scratchShapeHost3D !== undefined) return scratchShapeHost3D;
  const host = getNativePhysicsHost();
  if (!host) throw new Error('Native Physics C-ABI host is not available');
  const nativeHandle = host.physicsCreateWorld(
    3,
    JSON.stringify({
      gravity: [0, 0, 0],
      dt: 1 / 60,
      solverIterations: 4,
      deterministic: true,
      simdMode: 'auto',
      softSimdQuads: true,
      parallelThreads: 1,
      parallelBodyThreshold: 96,
    }),
  );
  const queryEncoder = new Fxp1StreamEncoder(FXPQ_MAGIC, FXPQ_VERSION, 2048);
  const queryReader = new FxqrResponseReader();
  scratchShapeHost3D = {
    dim: 3,
    queryEncoder,
    execQueryStream(bytes) {
      queryReader.read(host.physicsQueryFxp1(nativeHandle, bytes));
      return queryReader;
    },
  };
  return scratchShapeHost3D;
}

function ensureStandaloneShapeHooksRegistered(): void {
  if (standaloneHooksRegistered) return;
  standaloneHooksRegistered = true;
  registerStandaloneShapeQueryHooks({
    castRay: (shape, pos, rot, orig, dir, maxToi, solid) =>
      runShapeCastRay(
        getStandaloneShapeHost(),
        { kind: 'inline', shape, pos, rot },
        orig,
        dir,
        maxToi,
        solid,
      ),
    projectPoint: (shape, pos, rot, pt, solid) =>
      runShapeProjectPoint(
        getStandaloneShapeHost(),
        { kind: 'inline', shape, pos, rot },
        pt,
        solid,
      ),
    containsPoint: (shape, pos, rot, pt) =>
      runShapeContainsPoint(getStandaloneShapeHost(), { kind: 'inline', shape, pos, rot }, pt),
    intersectsRay: (shape, pos, rot, orig, dir, maxToi) =>
      runShapeIntersectsRay(
        getStandaloneShapeHost(),
        { kind: 'inline', shape, pos, rot },
        orig,
        dir,
        maxToi,
      ),
    intersectsShape: (shape1, pos1, rot1, shape2, pos2, rot2) =>
      runShapeIntersectsShape(
        getStandaloneShapeHost(),
        { kind: 'inline', shape: shape1, pos: pos1, rot: rot1 },
        { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
      ),
    contactShape: (shape1, pos1, rot1, shape2, pos2, rot2, prediction) =>
      runShapeContactShape(
        getStandaloneShapeHost(),
        { kind: 'inline', shape: shape1, pos: pos1, rot: rot1 },
        { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
        prediction,
      ),
    castShape: (
      shape1,
      pos1,
      rot1,
      vel1,
      shape2,
      pos2,
      rot2,
      vel2,
      targetDist,
      maxToi,
      stopAtPen,
    ) =>
      runShapeCastShape(
        getStandaloneShapeHost(),
        { kind: 'inline', shape: shape1, pos: pos1, rot: rot1 },
        vel1,
        { kind: 'inline', shape: shape2, pos: pos2, rot: rot2 },
        vel2,
        targetDist,
        maxToi,
        stopAtPen,
      ),
  });
}

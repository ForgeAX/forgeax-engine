import {
  type Component,
  Disabled,
  deferFixedStep,
  Entity,
  type EntityHandle,
  FixedTime,
  Time,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { type Vec3, vec3 } from '@forgeax/engine-math';
import {
  applyJointDrive,
  assertNoLegacy2DPhysicsConfig,
  type BodyMotion,
  CharacterController,
  type CharacterSynchronization,
  Collider,
  ColliderShapeValue,
  type ColliderSnapshot,
  colliderShapeFromF32,
  createTerrainHeightfieldSync,
  DerivedPhysicsError,
  finitePhysicsVector,
  type JointBodyPose,
  JointManager,
  type ManagedJointBinding,
  type ManagedJointInput,
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  type MoveAndSlideOptions,
  type NativePhysicsStepTiming,
  type PhysicsBodyForceInput,
  type PhysicsBodyTorqueInput,
  type PhysicsContactNeighborsSnapshot,
  type PhysicsContactNormalFilter,
  type PhysicsContactObservation,
  type PhysicsContactSnapshot,
  PhysicsError,
  type PhysicsFixedError,
  type PhysicsOptions,
  type PhysicsSensorOverlap,
  type PhysicsVector,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  readCharacterController,
  rigidBodyTypeFromF32,
  type SoftBodyClearKinematicTargetsDesc,
  type SoftBodyClearKinematicTargetsInput,
  type SoftBodyClothDesc,
  type SoftBodyCreateResult,
  type SoftBodyCuboidDesc,
  type SoftBodyImpulseDesc,
  type SoftBodyImpulseInput,
  type SoftBodyKinematicTargetsDesc,
  type SoftBodyKinematicTargetsInput,
  type SoftBodyMaterialDesc,
  type SoftBodyParticleHit,
  type SoftBodyParticleImpulsesDesc,
  type SoftBodyParticleImpulsesInput,
  type SoftBodyParticlesResult,
  type SoftBodyPickQuery,
  type SoftBodyRef,
  type SoftBodyShiftDesc,
  type SoftBodyTearEventsResult,
  type SoftBodyTetrahedraDesc,
  type SoftBodyTopologyResult,
  type SoftBodyTrimeshDesc,
  type SoftBodyVoidResult,
  unitPhysicsQuaternion,
  validateAdditionalSolverIterations,
  validateAsyncResultsInterpolation,
  validateManagedJoints,
  validateProfileNativeStepTimings,
  validateSolverIterations,
  validJointDrive,
} from '@forgeax/engine-physics';
import {
  type CharacterUpVector,
  configureRapierRigidBodyDesc,
  type Fxp1FfiCallCounters,
  type Fxp1StepCounters,
  getFxp1Rapier3DModule,
  isFxp1World,
  type NativePhysicsCapabilities,
  type PhysicsBatchMode,
  type PhysicsRigidBodyConfig,
  RapierCharacterControllers,
  rapierBodyTypeFromString,
  requireCharacterBody,
} from '@forgeax/engine-physics/rapier';
import { err, ok, type Result, type RigidBodyType, unpackSlot } from '@forgeax/engine-types';
import type { ColliderDesc, Collider as RapierCollider } from '../pkg/rapier.mjs';
import {
  type BodyMotionWriteback,
  localPositionForWorld3D,
  type PackedPoseBuffer,
  rotateAttachedColliders3D,
  rotateAttachedColliders3DScalars,
  translateAttachedColliders3D,
  translateAttachedColliders3DScalars,
  validateBodyAxes,
  writeNativeBodyMotion,
} from './body-motion.js';
import { isRigidDynamic } from './body-type.js';
import {
  currentContactOwner,
  queryContactManifolds,
  readContactNeighborSnapshot,
  readContactNeighborsBatch,
  readContactObservation,
  readContactQuery,
} from './contact-query.js';
import { DeformableManager } from './deformable-manager.js';
import { createManagedJointData } from './derived-admission-preflight.js';
import type { DerivedBodyRecord } from './derived-candidate-records.js';
import type { SourceOwnedTypeRejection } from './derived-collider.js';
import { RapierDerivedWorld } from './derived-world.js';
import {
  restoreStaticContactObservations,
  StaticContactTransitions,
} from './grouped-contact-events.js';
import { EMPTY_OVERLAPS, fixedFailure, publishSensorExits } from './native-query-operations.js';
import {
  errorMessage,
  isMeshColliderShape,
  type PhysicsEntityRecord,
  type Rapier3DCollisionEvent,
  type Rapier3DKinematicControllerState,
  type RapierEventQueue,
  type RapierRigidBody,
  type RapierWorld,
  toRapierVec3,
} from './physics-entity-records.js';
import {
  authoredColliderChanged,
  authoredColliderDescription,
  characterMovementOptions,
  characterSynchronizationSource,
  createPhysicsSyncState,
  findSyncQueryRow,
  hasNonTransformProjectionChange,
  matchesUnchangedRootDynamic,
  PHYSICS_DT_MAX,
  type PhysicsSyncDescriptor,
  type PhysicsSyncState,
  type PhysicsTransform3D,
  physicsRowIsStatic,
  physicsSourcePoseKey,
  readPhysicsSyncDescriptor,
  sameColliderScale,
  samePhysicsQuat,
  samePhysicsTransform,
  samePhysicsVec3,
  sameRigidBodyConfig,
} from './physics-sync-descriptor.js';
import { SharedCollisionGeometry } from './shared-collision-geometry.js';
import {
  applyCommonSoftBodyBuilderOptions,
  runApplySoftBodyParticleImpulses,
  runAttachSoftBodyParticle,
  runDetachSoftBodyParticle,
  runGetSoftBodyTopology,
  runResetSoftBodyPlasticity,
  runSetSoftBodyMaterial,
  runSetSoftBodyVolumeFactor,
  runTearSoftBodyEdge,
  validateAnisotropicWeave,
} from './soft-body-operations.js';
import { SolverParticipants, SolverWorkerDriver } from './solver-participants.js';
import {
  StaticPhysicsResidency,
  StaticResidencyError,
  type StaticResidentMember,
} from './static-residency.js';
import type { Rapier3DModule } from './wasm-loader.js';

const TIMING_FIELDS = [
  'step',
  'userChanges',
  'islandConstruction',
  'broadPhase',
  'narrowPhase',
  'collisionDetection',
  'solver',
  'velocityAssembly',
  'velocityResolution',
  'velocityUpdate',
  'velocityWriteback',
  'ccd',
  'ccdToiComputation',
  'ccdBroadPhase',
  'ccdNarrowPhase',
  'ccdSolver',
] as const;

function contactParticipant<T extends object>(
  entity: number | undefined,
  shape: T | undefined,
): (T & { entity: number }) | { entity: number } | undefined {
  if (entity === undefined) return undefined;
  return shape === undefined ? { entity } : { ...shape, entity };
}

function buildContactObservation(
  phase: 'started' | 'stopped',
  fixedStep: number,
  entityA: number,
  entityB: number,
  shapeA: string | undefined,
  shapeB: string | undefined,
): PhysicsContactObservation {
  if (shapeA !== undefined && shapeB !== undefined) {
    return { phase, fixedStep, entityA, entityB, shapeA, shapeB };
  }
  if (shapeA !== undefined) return { phase, fixedStep, entityA, entityB, shapeA };
  if (shapeB !== undefined) return { phase, fixedStep, entityA, entityB, shapeB };
  return { phase, fixedStep, entityA, entityB };
}

function buildCollisionEvent(
  type: 'started' | 'stopped',
  fixedStep: number,
  entityA: number,
  entityB: number,
  shapeA: string | undefined,
  shapeB: string | undefined,
): Omit<Rapier3DCollisionEvent, 'sequence'> {
  if (shapeA !== undefined && shapeB !== undefined) {
    return { type, entityA, entityB, fixedStep, shapeA, shapeB };
  }
  if (shapeA !== undefined) return { type, entityA, entityB, fixedStep, shapeA };
  if (shapeB !== undefined) return { type, entityA, entityB, fixedStep, shapeB };
  return { type, entityA, entityB, fixedStep };
}

function pushSyncUpdate(
  indices: number[] | undefined,
  descriptors: (PhysicsSyncDescriptor | undefined)[] | undefined,
  index: number,
  descriptor: PhysicsSyncDescriptor | undefined,
): void {
  (indices as number[]).push(index);
  (descriptors as (PhysicsSyncDescriptor | undefined)[]).push(descriptor);
}

// biome-ignore lint/suspicious/noExplicitAny: Rapier SoftBody tip API spans dynamic WASM bindings
type NativeSoftBody = any;

export class RapierPhysicsWorld3D extends RapierDerivedWorld implements PhysicsWorld {
  /** Rapier 3D World instance owning all bodies, colliders, and pipeline. */
  raw: RapierWorld;

  protected readonly rapierModule: Rapier3DModule;
  private readonly nativeStepTimingEnabled: boolean;
  private readonly nativeStepTimingListeners = new Set<(timing: NativePhysicsStepTiming) => void>();
  private nativeStepTimingIndex = 0;

  private eventQueue: RapierEventQueue;

  /** Removed authored handles remain event-resolvable until the next native drain. */
  private readonly retiredColliderOwners = new Map<number, number>();
  private solverTimeSeconds = 0;
  private solverHostTimeAnchorSeconds = 0;
  private readonly asyncResultsInterpolation: boolean;
  private pendingSourceOwnedTypeRejections: SourceOwnedTypeRejection[] | undefined;

  private readonly solverParticipants = new SolverParticipants(
    () => !this.nativeExecuting && !this.disposed,
  );
  private solverWorker: SolverWorkerDriver | undefined;
  private solverWorkerUrl: string | undefined;
  private solverSequence = 0;
  private readonly solverRetiredJoints = new Set<number>();
  private readonly solverAuthoredPoseChanges = new Set<number>();
  private solverSourcePoses = new Map<number, string>();
  private bodyGeneration = 0;
  private colliderGeneration = 0;
  private readonly forceAccumulatorBodies = new Set<number>();

  private currentGravity: { x: number; y: number; z: number };

  readonly kccCache = new RapierCharacterControllers<
    import('../pkg/rapier.mjs').KinematicCharacterController
  >();

  /**
   * ECS World + components wired in by `registerPhysicsSystems`, so
   * `moveAndSlide` can read CharacterController tuning and write Transform +
   * grounded back. Undefined until systems are registered — the input-validation
   * error paths (body / collider) fire before these are read, so direct
   * `pw.moveAndSlide()` calls in error tests need no World.
   */
  private moveContext: { world: World; transform: Component } | undefined;

  private readonly staticContactTransitions = new StaticContactTransitions((entity) =>
    this.bodyForEntity(entity),
  );
  private readonly deformables: DeformableManager = new DeformableManager(this);
  private readonly joints: JointManager = new JointManager(this);
  protected readonly staticResidency = new StaticPhysicsResidency({
    check: () => this.assertActive('staticResidency'),
    exclusive: (run) => this.withNativeExecution(run),
    create: (entity, descriptor) => {
      this.ensureBody(
        entity,
        descriptor.transform,
        descriptor.rigidBody,
        descriptor.collider,
        false,
      );
      return this.bodyForEntity(entity).handle;
    },
    body: (entity) => this.bodyForEntity(entity),
    participate: (handles, enabled) => this.raw.setStaticBodyParticipation(handles, enabled),
    preflight: (handles, enabled) => this.raw.validateStaticBodyParticipation(handles, enabled),
    meshVersion: (handle) => this.sharedGeometry?.version(handle),
    prepareMeshService: () => {
      this.geometryOwner();
    },
    remove: (entity, handle) => {
      this.staticContactTransitions.forget(entity, handle);
      if (this.bodyForEntity(entity)?.handle === handle) this.removeEntity(entity);
    },
    stopContacts: (entity) => {
      this.contactDeltaTime = 0;
      this.stopCollisionPairs(entity, {
        onPair: (other) => this.staticContactTransitions.remember(entity, other),
      });
    },
  });

  /** Optional static-group staging capability for level residency. */
  beginStaticResidency(
    world: World,
    members: readonly StaticResidentMember[],
    guard: () => Result<void, unknown>,
    sourceParticipants?: number,
  ) {
    this.assertActive('beginStaticResidency');
    if (this.worldIdentity !== undefined && this.worldIdentity !== world)
      return err(
        new StaticResidencyError('static-residency-invalid', {
          reason: 'native owner is bound to another World',
        }),
      );
    this.bindWorldIdentity(world);
    return this.staticResidency.begin(world, members, guard, sourceParticipants);
  }

  /** Owner facts used to settle frame-independent retirement. */
  inspectStaticResidency() {
    return {
      ...this.staticResidency.inspect(),
      pendingContactPairs: this.staticContactTransitions.size,
    };
  }

  /** @internal Transitional alias for App level callers migrating to `beginStaticResidency`. */
  _beginStaticResidency(
    world: World,
    members: readonly StaticResidentMember[],
    guard: () => Result<void, unknown>,
    sourceParticipants?: number,
  ) {
    return this.beginStaticResidency(world, members, guard, sourceParticipants);
  }

  /** @internal Transitional alias for `inspectStaticResidency`. */
  _inspectStaticResidency() {
    return this.inspectStaticResidency();
  }

  private currentBatchMode: PhysicsBatchMode = 'fxp1';

  constructor(rapier: Rapier3DModule, options: PhysicsOptions = {}) {
    super();
    assertNoLegacy2DPhysicsConfig(options);
    const solverIterations = validateSolverIterations(options.solverIterations);
    this.nativeStepTimingEnabled = validateProfileNativeStepTimings(
      options.profileNativeStepTimings,
    );
    this.asyncResultsInterpolation = validateAsyncResultsInterpolation(
      options.asyncResultsInterpolation,
    );
    this.rapierModule = rapier;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World constructor is a class exported from a namespace module
    this.raw = new (rapier as any).World({ x: 0, y: -9.81, z: 0 }) as RapierWorld;
    this.raw.integrationParameters.numSolverIterations = solverIterations;
    this.raw.profilerEnabled = false;
    this.currentBatchMode = options.batchMode === 'fine-grained' ? 'fine-grained' : 'fxp1';
    if (isFxp1World(this.raw)) {
      this.raw.configureNativeOptions({
        batchMode: this.currentBatchMode,
        deterministic: options.deterministic,
        simdMode: options.simdMode,
        softSimdQuads: options.softSimdQuads,
        parallelThreads: options.parallelThreads,
        parallelBodyThreshold: options.parallelBodyThreshold,
        solverIterations,
      });
    }
    // biome-ignore lint/suspicious/noExplicitAny: Rapier EventQueue constructor comes from a namespace module
    this.eventQueue = new (rapier as any).EventQueue(true) as RapierEventQueue;
    this.currentGravity = { x: 0, y: -9.81, z: 0 };
  }

  get batchMode(): PhysicsBatchMode {
    return isFxp1World(this.raw) ? this.raw.batchMode : this.currentBatchMode;
  }

  set batchMode(mode: PhysicsBatchMode) {
    this.currentBatchMode = mode;
    if (isFxp1World(this.raw)) this.raw.batchMode = mode;
  }

  get ffiCallCount(): number {
    return isFxp1World(this.raw) ? this.raw.ffiCallCount : 0;
  }

  get ffiCallCounters(): Fxp1FfiCallCounters | undefined {
    return isFxp1World(this.raw) ? this.raw.ffiCallCounters : undefined;
  }

  resetFfiCallCount(): void {
    if (isFxp1World(this.raw)) this.raw.resetFfiCallCount();
  }

  get lastStepCounters(): Fxp1StepCounters | undefined {
    return isFxp1World(this.raw) ? this.raw.lastStepCounters : undefined;
  }

  getNativeCapabilities(): NativePhysicsCapabilities {
    if (isFxp1World(this.raw)) return this.raw.getNativeCapabilities();
    return {
      backend: 'wasm-rapier',
      dim: 3,
      simdEnabled: true,
      simdWidth: 4,
      softSimdQuads: true,
      parallelCompiled: false,
      parallelEnabled: false,
      poolThreads: 1,
      parallelThreshold: 0,
      deterministic: true,
      lastStepUsedParallel: false,
      fxp1Version: 1,
      totalFfiExecCalls: 0,
      totalFfiQueryCalls: 0,
    };
  }

  takeNativeSnapshot(): Uint8Array {
    this.assertActive('takeNativeSnapshot');
    return this.raw.takeSnapshot();
  }

  restoreNativeSnapshot(bytes: Uint8Array): boolean {
    this.assertActive('restoreNativeSnapshot');
    if (isFxp1World(this.raw)) {
      return this.raw.restoreFromSnapshotBytes(bytes);
    }
    const replacement = this.rapierModule.World.restoreSnapshot(bytes);
    if (!replacement) return false;
    const oldWorld = this.raw;
    this.raw = replacement;
    this.sharedGeometry?.rebindNative(replacement.colliders);
    oldWorld.free();
    return true;
  }

  observeNativeStepTiming(listener: (timing: NativePhysicsStepTiming) => void): () => void {
    if (this.disposed || !this.nativeStepTimingEnabled) return () => {};
    const wasEmpty = this.nativeStepTimingListeners.size === 0;
    this.nativeStepTimingListeners.add(listener);
    if (wasEmpty && this.nativeStepTimingListeners.size > 0) this.raw.profilerEnabled = true;
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.nativeStepTimingListeners.delete(listener);
      if (this.nativeStepTimingListeners.size === 0 && !this.disposed)
        this.raw.profilerEnabled = false;
    };
  }

  private publishNativeStepTiming(deltaSeconds: number, nativeStepIndex: number): void {
    if (!this.nativeStepTimingEnabled || this.nativeStepTimingListeners.size === 0) return;
    let timing: NativePhysicsStepTiming;
    try {
      const timingMs = Object.fromEntries(
        TIMING_FIELDS.map((key) => [
          key,
          (this.raw[`timing${key[0]?.toUpperCase()}${key.slice(1)}`] as () => number)(),
        ]),
      ) as NativePhysicsStepTiming['timingMs'];
      timing = Object.freeze({
        nativeStepIndex,
        fixedStep: this.nextFixedStep(),
        deltaSeconds,
        timingMs: Object.freeze(timingMs),
      });
    } catch {
      // A broken diagnostic getter cannot turn an already successful native step into failure.
      return;
    }
    for (const listener of [...this.nativeStepTimingListeners]) {
      try {
        listener(timing);
      } catch {
        // Diagnostics must never fail or poison an otherwise completed solve.
      }
    }
  }

  // ─── PhysicsWorld interface ────────────────────────────────────────────

  getSolverClock(): import('@forgeax/engine-physics').PhysicsSolverClock {
    const world = this.syncState?.world;
    const fixed = world?.getResource(FixedTime);
    const externalTimeSeconds =
      this.solverTimeSeconds +
      (world && fixed
        ? Math.max(
            0,
            Math.min(
              fixed.delta,
              world.getResource(Time).elapsed - this.solverHostTimeAnchorSeconds,
            ),
          )
        : 0);
    const interpolationDelaySteps =
      this.solverParticipants.hasWorker && this.asyncResultsInterpolation ? 2 : 0;
    return Object.freeze({
      completedStep: this.fixedStep,
      simulationTimeSeconds: this.solverTimeSeconds,
      externalTimeSeconds,
      resultsTimeSeconds:
        externalTimeSeconds - interpolationDelaySteps * (fixed?.delta ?? this.raw.timestep),
      interpolationDelaySteps,
    });
  }

  private finishCompletedStep(
    solveStep: number,
    timestampSeconds: number,
    deltaTime: number,
    workerEvents?: readonly (readonly [number, number, boolean])[],
  ): void {
    this.fixedStep = solveStep;
    this.collisions.beginStep();
    this.completeSolverTime(timestampSeconds, deltaTime);
    if (workerEvents === undefined && this.forceAccumulatorBodies.size > 0) {
      // Rapier user forces persist until explicitly reset. All admitted forces
      // share this native accumulator and must expire even on a dry next step.
      for (const entity of this.forceAccumulatorBodies) {
        const body = this.bodyForEntity(entity);
        body?.resetForces(false);
        body?.resetTorques(false);
      }
      this.forceAccumulatorBodies.clear();
    } else if (this.forceAccumulatorBodies.size > 0) {
      this.forceAccumulatorBodies.clear();
    }
    this.drainRapierCollisionEvents(workerEvents);
    this.derivedPublicationPending = true;
  }

  private completeSolverTime(timestampSeconds: number, deltaSeconds: number): void {
    this.solverTimeSeconds = timestampSeconds + deltaSeconds;
    const world = this.syncState?.world;
    if (world) {
      const fixed = world.getResource(FixedTime);
      // The end-of-step clock carries only fractional host time, never whole pending debt.
      this.solverHostTimeAnchorSeconds =
        world.getResource(Time).elapsed - Math.max(0, fixed.overstep % fixed.delta);
    }
  }

  createSolverParticipant(
    input: import('@forgeax/engine-physics').PhysicsSolverParticipantInput,
  ): Result<import('@forgeax/engine-physics').PhysicsSolverParticipant, PhysicsFixedError> {
    if (
      !this.fixedOperationAvailable() ||
      (input.workerUrl === undefined) === (input.preSimulate === undefined) ||
      (input.workerUrl !== undefined &&
        (typeof Worker === 'undefined' ||
          !this.syncState ||
          this.syncState.world.getResource(FixedTime).catchUp !== 'substeps')) ||
      (this.solverWorkerUrl !== undefined && this.solverWorkerUrl !== input.workerUrl)
    )
      return fixedFailure(
        0,
        'fixed-operation-unavailable',
        'choose one solver processor and a module Worker with an attached substep World',
      );
    const created = this.solverParticipants.create(input);
    if (created.ok && input.workerUrl !== undefined && this.solverWorker === undefined) {
      this.solverWorker = new SolverWorkerDriver(input.workerUrl);
      this.solverWorkerUrl = input.workerUrl;
    }
    return created;
  }

  private bindWorldIdentity(world: World): void {
    if (this.sharedGeometry !== undefined && this.sharedGeometry.owner !== world.assets)
      this.colliderFailure('a native shared geometry owner cannot move between asset realms');
    this.worldIdentity = world;
  }

  setGravity(gravity: Vec3): void {
    this.assertActive('setGravity');
    this.contactDeltaTime = 0;
    const next = toRapierVec3(gravity);
    this.raw.gravity = next;
    this.currentGravity = next;
  }

  getGravity(): Vec3 {
    const { x, y, z } = this.currentGravity;
    return vec3.create(x, y, z);
  }

  createClothSoftBody(desc: SoftBodyClothDesc): SoftBodyCreateResult {
    this.assertActive('createClothSoftBody');
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    if (!desc || typeof desc !== 'object') return invalid('cloth soft-body desc required');
    if (
      !finitePhysicsVector(desc.origin, 3) ||
      !finitePhysicsVector(desc.du, 3) ||
      !finitePhysicsVector(desc.dv, 3)
    )
      return invalid('finite origin/du/dv vectors required');
    if (
      !Number.isInteger(desc.nu) ||
      !Number.isInteger(desc.nv) ||
      desc.nu < 1 ||
      desc.nv < 1 ||
      desc.nu > 512 ||
      desc.nv > 512
    )
      return invalid('nu/nv must be integers in [1, 512]');
    if (!validateAnisotropicWeave(desc.anisotropic))
      return invalid('valid positive anisotropic warp/weft/shear coefficients required');
    try {
      const SoftBodyDesc = this.rapierModule.SoftBodyDesc;
      const origin = { x: desc.origin[0], y: desc.origin[1], z: desc.origin[2] };
      const du = { x: desc.du[0], y: desc.du[1], z: desc.du[2] };
      const dv = { x: desc.dv[0], y: desc.dv[1], z: desc.dv[2] };
      const builder =
        desc.anisotropic && typeof SoftBodyDesc.clothAnisotropic === 'function'
          ? SoftBodyDesc.clothAnisotropic(
              origin,
              du,
              dv,
              desc.nu,
              desc.nv,
              { ...desc.anisotropic.warp },
              { ...desc.anisotropic.weft },
              { ...desc.anisotropic.shear },
            )
          : SoftBodyDesc.cloth(origin, du, dv, desc.nu, desc.nv);
      return this.finishSoftBodyCreate(builder, desc, 'createClothSoftBody');
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'createClothSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  createTrimeshSoftBody(desc: SoftBodyTrimeshDesc): SoftBodyCreateResult {
    this.assertActive('createTrimeshSoftBody');
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    if (!desc || typeof desc !== 'object') return invalid('trimesh soft-body desc required');
    if (!(desc.vertices instanceof Float32Array) || desc.vertices.length < 9)
      return invalid('vertices Float32Array with ≥3 positions required');
    if (!(desc.indices instanceof Uint32Array) || desc.indices.length < 3)
      return invalid('indices Uint32Array with ≥1 triangle required');
    try {
      const SoftBodyDesc = this.rapierModule.SoftBodyDesc;
      const builder = SoftBodyDesc.trimesh(desc.vertices, desc.indices);
      if (!builder) return invalid('SoftBodyDesc.trimesh rejected mesh');
      if (desc.bendEdges && desc.bendEdges.length >= 2) builder.setBendEdges(desc.bendEdges);
      if (desc.edges && desc.edges.length >= 2) builder.setEdges(desc.edges);
      if (desc.volumePreservation === true) builder.setVolumePreservation(true);
      return this.finishSoftBodyCreate(builder, desc, 'createTrimeshSoftBody', () => {
        // Per-edge springs go on after the body-wide material, which would overwrite them.
        const total = (desc.edges?.length ?? 0) / 2;
        const soft = Math.min(Math.max(desc.softEdgeCount ?? 0, 0), total);
        if (soft === 0 || !desc.softEdgeSoftness) return;
        const softness = desc.softEdgeSoftness;
        builder.setEdgeSoftness(
          Uint32Array.from({ length: soft }, (_, i) => total - soft + i),
          Array.from({ length: soft }, () => ({ ...softness })),
        );
      });
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'createTrimeshSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  createTetrahedraSoftBody(desc: SoftBodyTetrahedraDesc): SoftBodyCreateResult {
    this.assertActive('createTetrahedraSoftBody');
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    if (!desc || typeof desc !== 'object') return invalid('tetrahedra soft-body desc required');
    if (
      !(desc.vertices instanceof Float32Array) ||
      desc.vertices.length < 12 ||
      desc.vertices.length % 3 !== 0
    )
      return invalid('vertices Float32Array with >= 4 positions required');
    if (
      !(desc.tetrahedra instanceof Uint32Array) ||
      desc.tetrahedra.length < 4 ||
      desc.tetrahedra.length % 4 !== 0
    )
      return invalid('tetrahedra Uint32Array with >= 1 tetrahedron required');
    try {
      const SoftBodyDesc = this.rapierModule.SoftBodyDesc;
      const builder = new SoftBodyDesc(desc.vertices).setCells(desc.tetrahedra);
      if (desc.volumePreservation === true) builder.setVolumePreservation(true);
      return this.finishSoftBodyCreate(builder, desc, 'createTetrahedraSoftBody');
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'createTetrahedraSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  createCuboidSoftBody(desc: SoftBodyCuboidDesc): SoftBodyCreateResult {
    this.assertActive('createCuboidSoftBody');
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    if (!desc || typeof desc !== 'object') return invalid('cuboid soft-body desc required');
    if (!finitePhysicsVector(desc.center, 3) || !finitePhysicsVector(desc.halfExtents, 3))
      return invalid('finite center/halfExtents required');
    if (
      !Number.isInteger(desc.nx) ||
      !Number.isInteger(desc.ny) ||
      !Number.isInteger(desc.nz) ||
      desc.nx < 2 ||
      desc.ny < 2 ||
      desc.nz < 2 ||
      desc.nx > 64 ||
      desc.ny > 64 ||
      desc.nz > 64
    )
      return invalid('nx/ny/nz must be integers in [2, 64]');
    try {
      const SoftBodyDesc = this.rapierModule.SoftBodyDesc;
      const builder = SoftBodyDesc.cuboid(
        { x: desc.center[0], y: desc.center[1], z: desc.center[2] },
        { x: desc.halfExtents[0], y: desc.halfExtents[1], z: desc.halfExtents[2] },
        desc.nx,
        desc.ny,
        desc.nz,
      );
      if (desc.volumePreservation === true) builder.setVolumePreservation(true);
      return this.finishSoftBodyCreate(builder, desc, 'createCuboidSoftBody');
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'createCuboidSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  applySoftBodyImpulse(desc: SoftBodyImpulseDesc): SoftBodyVoidResult {
    this.assertActive('applySoftBodyImpulse');
    if (!desc || typeof desc !== 'object' || typeof desc.body?.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body impulse desc with body handle required',
        }),
      );
    if (!finitePhysicsVector(desc.impulse, 3))
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'finite impulse vector required',
        }),
      );
    try {
      const soft =
        this.raw.getSoftBody?.(desc.body.handle) ?? this.raw.softBodies?.get?.(desc.body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: desc.body.handle }));
      const impulse = { x: desc.impulse[0], y: desc.impulse[1], z: desc.impulse[2] };
      if (desc.point !== undefined) {
        if (!finitePhysicsVector(desc.point, 3))
          return err(
            new ManagedPhysicsError('managed-joint-invalid', {
              index: -1,
              reason: 'finite impulse point required',
            }),
          );
        const falloff =
          desc.falloffRadius !== undefined && Number.isFinite(desc.falloffRadius)
            ? desc.falloffRadius
            : 1.2;
        soft.applyImpulseAtPoint(
          impulse,
          { x: desc.point[0], y: desc.point[1], z: desc.point[2] },
          falloff,
          true,
        );
      } else {
        soft.applyImpulse(impulse, true);
      }
      return ok(undefined);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'applySoftBodyImpulse failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  shiftSoftBody(desc: SoftBodyShiftDesc): SoftBodyVoidResult {
    this.assertActive('shiftSoftBody');
    if (!desc || typeof desc !== 'object' || typeof desc.body?.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body shift desc with body handle required',
        }),
      );
    if (!finitePhysicsVector(desc.delta, 3))
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'finite delta vector required',
        }),
      );
    try {
      const soft =
        this.raw.getSoftBody?.(desc.body.handle) ?? this.raw.softBodies?.get?.(desc.body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: desc.body.handle }));
      const count = soft.numParticles();
      const dx = desc.delta[0] ?? 0;
      const dy = desc.delta[1] ?? 0;
      const dz = desc.delta[2] ?? 0;
      for (let i = 0; i < count; i++) {
        const p = soft.particlePosition(i);
        soft.setParticlePosition(i, { x: p.x + dx, y: p.y + dy, z: p.z + dz });
        soft.setParticleVelocity?.(i, { x: 0, y: 0, z: 0 });
      }
      return ok(undefined);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'shiftSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  pickSoftBodyParticles(
    body: SoftBodyRef,
    point: PhysicsVector,
    radius: number,
  ): Result<readonly number[], ManagedPhysicsFailure> {
    this.assertActive('pickSoftBodyParticles');
    if (!body || typeof body.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body handle required',
        }),
      );
    if (!finitePhysicsVector(point, 3))
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'finite pick point required',
        }),
      );
    if (!(radius > 0) || !Number.isFinite(radius))
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'positive pick radius required',
        }),
      );
    try {
      const soft = this.raw.getSoftBody?.(body.handle) ?? this.raw.softBodies?.get?.(body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
      const count = soft.numParticles();
      const radius2 = radius * radius;
      const px = point[0] ?? 0;
      const py = point[1] ?? 0;
      const pz = point[2] ?? 0;
      const hits: { i: number; d2: number }[] = [];
      for (let i = 0; i < count; i++) {
        const p = soft.particlePosition(i);
        const d2 = (p.x - px) ** 2 + (p.y - py) ** 2 + (p.z - pz) ** 2;
        if (d2 <= radius2) hits.push({ i, d2 });
      }
      hits.sort((a, b) => a.d2 - b.d2);
      // Cap cluster size so a drag stretches a local patch, not the whole mesh.
      const maxCluster = Math.min(28, Math.max(4, hits.length));
      return ok(hits.slice(0, maxCluster).map((h) => h.i));
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'pickSoftBodyParticles failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  private nativeSoftBody(handle: number): NativeSoftBody | undefined {
    const soft = this.raw.getSoftBody?.(handle) ?? this.raw.softBodies?.get?.(handle);
    if (!soft || soft.isValid?.() === false) return undefined;
    return soft;
  }

  private debugLineScratch = new Float32Array(0);

  writeDebugLines(): { readonly vertices: Float32Array; readonly floatCount: number } {
    this.assertActive('writeDebugLines');
    const buffers = this.raw.debugRender() as { vertices: Float32Array; colors: Float32Array };
    const count = Math.min(buffers.vertices.length / 3, buffers.colors.length / 4) | 0;
    if (this.debugLineScratch.length < count * 7)
      this.debugLineScratch = new Float32Array(Math.max(count * 7 * 2, 1024));
    const out = this.debugLineScratch;
    for (let i = 0; i < count; i++) {
      const o = i * 7;
      out[o] = buffers.vertices[i * 3] as number;
      out[o + 1] = buffers.vertices[i * 3 + 1] as number;
      out[o + 2] = buffers.vertices[i * 3 + 2] as number;
      out[o + 3] = buffers.colors[i * 4] as number;
      out[o + 4] = buffers.colors[i * 4 + 1] as number;
      out[o + 5] = buffers.colors[i * 4 + 2] as number;
      out[o + 6] = buffers.colors[i * 4 + 3] as number;
    }
    return { vertices: out, floatCount: count * 7 };
  }

  getJointStatus(entity: number) {
    return this.joints.status(entity);
  }

  getJointErrors() {
    return this.joints.errors();
  }

  /** Pose and native identity of an entity's synchronized body, for joint creation. */
  jointBodyPose(entity: number): JointBodyPose | undefined {
    const body = this.bodyForEntity(entity);
    if (body === undefined) return undefined;
    return { handle: body.handle, position: body.translation(), rotation: body.rotation() };
  }

  teleportDeformable(entity: number, mode: 'keep' | 'reset'): SoftBodyVoidResult {
    this.assertActive('teleportDeformable');
    return this.deformables.teleport(entity, mode);
  }

  getDeformableStatus(entity: number) {
    return this.deformables.status(entity);
  }

  getDeformableErrors() {
    return this.deformables.errors();
  }

  hasDeformable(entity: number): boolean {
    if (this.disposed) return false;
    return this.deformables.has(entity);
  }

  getDeformableParticles(entity: number): SoftBodyParticlesResult {
    this.assertActive('getDeformableParticles');
    return this.deformables.getParticles(entity);
  }

  pickDeformableParticles(
    entity: number,
    query: SoftBodyPickQuery,
  ): Result<readonly SoftBodyParticleHit[], ManagedPhysicsFailure> {
    this.assertActive('pickDeformableParticles');
    return this.deformables.pickParticles(entity, query);
  }

  setDeformableMaterial(entity: number, material: SoftBodyMaterialDesc): SoftBodyVoidResult {
    this.assertActive('setDeformableMaterial');
    return this.deformables.setMaterial(entity, material);
  }

  setDeformableKinematicTargets(
    entity: number,
    desc: SoftBodyKinematicTargetsInput,
  ): SoftBodyVoidResult {
    this.assertActive('setDeformableKinematicTargets');
    return this.deformables.setKinematicTargets(entity, desc);
  }

  clearDeformableKinematicTargets(
    entity: number,
    desc?: SoftBodyClearKinematicTargetsInput,
  ): SoftBodyVoidResult {
    this.assertActive('clearDeformableKinematicTargets');
    return this.deformables.clearKinematicTargets(entity, desc);
  }

  applyDeformableImpulse(entity: number, desc: SoftBodyImpulseInput): SoftBodyVoidResult {
    this.assertActive('applyDeformableImpulse');
    return this.deformables.applyImpulse(entity, desc);
  }

  applyDeformableParticleImpulses(
    entity: number,
    desc: SoftBodyParticleImpulsesInput,
  ): SoftBodyVoidResult {
    this.assertActive('applyDeformableParticleImpulses');
    return this.deformables.applyParticleImpulses(entity, desc);
  }

  attachDeformableAnchor(
    entity: number,
    anchor: string | readonly number[],
    rigidBodyEntity: number,
  ): SoftBodyVoidResult {
    this.assertActive('attachDeformableAnchor');
    return this.deformables.attachAnchor(entity, anchor, rigidBodyEntity);
  }

  detachDeformableAnchor(entity: number, anchor?: string | readonly number[]): SoftBodyVoidResult {
    this.assertActive('detachDeformableAnchor');
    return this.deformables.detachAnchor(entity, anchor);
  }

  resetDeformableToRest(entity: number): SoftBodyVoidResult {
    this.assertActive('resetDeformableToRest');
    return this.deformables.resetToRest(entity);
  }

  resetDeformablePlasticity(entity: number): SoftBodyVoidResult {
    this.assertActive('resetDeformablePlasticity');
    return this.deformables.resetPlasticity(entity);
  }

  writebackDeformables(world: World, paused: boolean): void {
    if (this.disposed) return;
    this.deformables.writeback(world, paused);
  }

  setSoftBodyKinematicTargets(desc: SoftBodyKinematicTargetsDesc): SoftBodyVoidResult {
    this.assertActive('setSoftBodyKinematicTargets');
    const rejected = this.rejectKinematicTargets(desc);
    if (rejected) return rejected;
    try {
      const soft = this.nativeSoftBody(desc.body.handle);
      if (!soft)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: desc.body.handle }));
      this.holdKinematicTargets(soft, desc);
      return ok(undefined);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'setSoftBodyKinematicTargets failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  private rejectKinematicTargets(
    desc: SoftBodyKinematicTargetsDesc,
  ): SoftBodyVoidResult | undefined {
    if (!desc || typeof desc !== 'object' || typeof desc.body?.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body kinematic targets desc with body handle required',
        }),
      );
    if (!Array.isArray(desc.indices) || !Array.isArray(desc.positions))
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'indices and positions arrays required',
        }),
      );
    if (desc.indices.length !== desc.positions.length)
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'indices.length must equal positions.length',
        }),
      );
    return undefined;
  }

  private holdKinematicTargets(soft: NativeSoftBody, desc: SoftBodyKinematicTargetsDesc): void {
    const count = soft.numParticles();
    for (let k = 0; k < desc.indices.length; k++) {
      const i = (desc.indices[k] ?? 0) | 0;
      if (i < 0 || i >= count) continue;
      const pos = desc.positions[k];
      if (!pos || !finitePhysicsVector(pos, 3)) continue;
      this.pinKinematicParticle(soft, i, pos[0] ?? 0, pos[1] ?? 0, pos[2] ?? 0, desc.holdMode);
    }
  }

  private pinKinematicParticle(
    soft: NativeSoftBody,
    i: number,
    x: number,
    y: number,
    z: number,
    holdMode: SoftBodyKinematicTargetsDesc['holdMode'],
  ): void {
    // Rapier ignores kinematic targets on free particles. Pin, then hold.
    if (typeof soft.setParticlePinned === 'function') soft.setParticlePinned(i, true);
    if (typeof soft.setParticleKinematicTarget === 'function') {
      soft.setParticleKinematicTarget(i, { x, y, z });
    }
    if (holdMode === 'kinematic-only') return;
    soft.setParticlePosition(i, { x, y, z });
    soft.setParticleVelocity?.(i, { x: 0, y: 0, z: 0 });
  }

  clearSoftBodyKinematicTargets(desc: SoftBodyClearKinematicTargetsDesc): SoftBodyVoidResult {
    this.assertActive('clearSoftBodyKinematicTargets');
    if (!desc || typeof desc !== 'object' || typeof desc.body?.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body clear kinematic targets desc with body handle required',
        }),
      );
    try {
      const soft =
        this.raw.getSoftBody?.(desc.body.handle) ?? this.raw.softBodies?.get?.(desc.body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: desc.body.handle }));
      const count = soft.numParticles();
      const indices =
        desc.indices && desc.indices.length > 0
          ? desc.indices
          : Array.from({ length: count }, (_, i) => i);
      for (const rawIdx of indices) {
        const i = rawIdx | 0;
        if (i < 0 || i >= count) continue;
        if (desc.unpin === true && typeof soft.setParticlePinned === 'function') {
          soft.setParticlePinned(i, false);
        }
        if (typeof soft.clearParticleKinematicTarget === 'function') {
          soft.clearParticleKinematicTarget(i);
        } else if (typeof soft.setParticleKinematicTarget === 'function') {
          const p = soft.particlePosition(i);
          soft.setParticleKinematicTarget(i, { x: p.x, y: p.y, z: p.z });
        }
        soft.setParticleVelocity?.(i, { x: 0, y: 0, z: 0 });
      }
      return ok(undefined);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'clearSoftBodyKinematicTargets failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  private finishSoftBodyCreate(
    builder: import('../pkg/rapier.mjs').SoftBodyDesc,
    desc: Parameters<typeof applyCommonSoftBodyBuilderOptions>[2] & {
      pinnedParticles?: readonly number[];
    },
    op: string,
    afterCommonOptions?: () => void,
  ): SoftBodyCreateResult {
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    applyCommonSoftBodyBuilderOptions(this.rapierModule, builder, desc);
    afterCommonOptions?.();
    if (desc.pinnedParticles !== undefined) {
      if (
        !Array.isArray(desc.pinnedParticles) ||
        desc.pinnedParticles.some((i) => !Number.isInteger(i) || i < 0)
      )
        return invalid('pinnedParticles must be nonnegative integers');
      builder.setPinnedParticles(Uint32Array.from(desc.pinnedParticles));
    }
    try {
      const body = this.raw.createSoftBody(builder);
      if (!body || typeof body.handle !== 'number' || !Number.isFinite(body.handle))
        return err(
          new ManagedPhysicsError('managed-physics-failed', {
            reason: 'native createSoftBody returned no handle',
            recovery: 'old-state-retained',
          }),
        );
      // Keep the native handle bit-pattern as-is (tip WASM may NaN-box SoftBody handles).
      return ok({ handle: body.handle });
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : `${op} failed`,
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  applySoftBodyParticleImpulses(desc: SoftBodyParticleImpulsesDesc): SoftBodyVoidResult {
    this.assertActive('applySoftBodyParticleImpulses');
    return runApplySoftBodyParticleImpulses(this.raw, desc);
  }

  setSoftBodyVolumeFactor(body: SoftBodyRef, factor: number): SoftBodyVoidResult {
    this.assertActive('setSoftBodyVolumeFactor');
    return runSetSoftBodyVolumeFactor(this.raw, body, factor);
  }

  resetSoftBodyPlasticity(body: SoftBodyRef): SoftBodyVoidResult {
    this.assertActive('resetSoftBodyPlasticity');
    return runResetSoftBodyPlasticity(this.raw, body);
  }

  setSoftBodyMaterial(body: SoftBodyRef, material: SoftBodyMaterialDesc): SoftBodyVoidResult {
    this.assertActive('setSoftBodyMaterial');
    return runSetSoftBodyMaterial(this.rapierModule, this.raw, body, material);
  }

  attachSoftBodyParticle(
    body: SoftBodyRef,
    particleIndex: number,
    entity: number,
  ): SoftBodyVoidResult {
    this.assertActive('attachSoftBodyParticle');
    return runAttachSoftBodyParticle(
      this.raw,
      body,
      particleIndex,
      this.bodyForEntity(entity),
      entity,
    );
  }

  detachSoftBodyParticle(body: SoftBodyRef, particleIndex: number): SoftBodyVoidResult {
    this.assertActive('detachSoftBodyParticle');
    return runDetachSoftBodyParticle(this.raw, body, particleIndex);
  }

  tearSoftBodyEdge(body: SoftBodyRef, edgeIndex: number): SoftBodyVoidResult {
    this.assertActive('tearSoftBodyEdge');
    return runTearSoftBodyEdge(this.raw, body, edgeIndex);
  }

  getSoftBodyTopology(body: SoftBodyRef): SoftBodyTopologyResult {
    this.assertActive('getSoftBodyTopology');
    return runGetSoftBodyTopology(this.raw, body);
  }

  removeSoftBody(body: SoftBodyRef): SoftBodyVoidResult {
    this.assertActive('removeSoftBody');
    if (!body || typeof body.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body handle required',
        }),
      );
    try {
      const soft = this.raw.getSoftBody?.(body.handle) ?? this.raw.softBodies?.get?.(body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
      if (typeof this.raw.removeSoftBody === 'function') this.raw.removeSoftBody(soft);
      else soft.remove?.();
      return ok(undefined);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'removeSoftBody failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  getSoftBodyParticles(body: SoftBodyRef): SoftBodyParticlesResult {
    this.assertActive('getSoftBodyParticles');
    if (!body || typeof body.handle !== 'number')
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'soft-body handle required',
        }),
      );
    try {
      const soft = this.raw.getSoftBody?.(body.handle) ?? this.raw.softBodies?.get?.(body.handle);
      if (!soft || soft.isValid?.() === false)
        return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
      const positions = Float32Array.from(soft.particlePositions());
      const velocities = Float32Array.from(soft.particleVelocities());
      return ok({
        count: soft.numParticles(),
        positions,
        velocities,
      });
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'getSoftBodyParticles failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  drainSoftBodyTearEvents(): SoftBodyTearEventsResult {
    this.assertActive('drainSoftBodyTearEvents');
    try {
      const events: { softBody: number; topologyVersion: number }[] = [];
      const queue = this.eventQueue as {
        drainSoftBodyTearEvents?: (
          f: (event: { softBody(): number; free?(): void }) => void,
        ) => void;
      };
      queue.drainSoftBodyTearEvents?.((event) => {
        events.push({ softBody: event.softBody(), topologyVersion: 0 });
        event.free?.();
      });
      return ok(events);
    } catch (cause) {
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: cause instanceof Error ? cause.message : 'drainSoftBodyTearEvents failed',
          recovery: 'old-state-retained',
        }),
      );
    }
  }

  teleport(entity: number, position: Vec3): void {
    this.assertActive('teleport');
    const body = this.bodyForEntity(entity);
    const record = this.entityMap.get(entity);
    if (!body || record === undefined) {
      throw PhysicsError.fromDetail('a registered Rapier body for this entity', {
        code: 'body-not-found',
        entity,
      });
    }
    if (position.length !== 3 || !Array.from(position).every(Number.isFinite)) {
      throw PhysicsError.fromDetail('a finite 3D teleport position', {
        code: 'invalid-body-config',
        field: 'position',
        value: Array.from(position),
      });
    }
    if (this.derivedBodies.get(entity)?.sourceTransform !== undefined) {
      throw PhysicsError.fromDetail(
        'a source-owned body pose remains controlled by its accepted Scene matrix',
        {
          code: 'invalid-body-config',
          field: 'sourceTransform',
          value: { entity, operation: 'teleport' },
        },
        'retire or replace the accepted source-owned geometry before transferring pose ownership',
      );
    }
    const target = toRapierVec3(position);
    const before = body.translation();
    const delta = { x: target.x - before.x, y: target.y - before.y, z: target.z - before.z };
    const ctx = this.moveContext;
    const local = ctx
      ? localPositionForWorld3D(ctx.world, entity as EntityHandle, target.x, target.y, target.z)
      : undefined;

    this.contactDeltaTime = 0;
    record.motionDiscontinuity++;
    if (body.bodyType() === this.rapierModule.RigidBodyType.KinematicPositionBased) {
      body.setNextKinematicTranslation(target);
    }
    body.setTranslation(target, true);
    if (body.bodyType() !== this.rapierModule.RigidBodyType.Fixed) {
      body.setLinvel({ x: 0, y: 0, z: 0 }, false);
      body.setAngvel({ x: 0, y: 0, z: 0 }, false);
    }
    translateAttachedColliders3D(body, delta);
    if (ctx && local) ctx.world.set(entity as EntityHandle, ctx.transform, { pos: local }).unwrap();
    this.notifyMotion(entity, true);
  }

  /** Publish one corrected capsule for a same-tick movement query without advancing simulation. */
  synchronizeCharacter(entity: number, character: CharacterSynchronization): void {
    this.assertActive('synchronizeCharacter');
    const { state, handle, index, previous } = characterSynchronizationSource(
      entity,
      character,
      this.bodyForEntity(entity),
      this.syncState,
      this.rapierModule,
    );
    // Reuse the same single-entity owner as PhysicsSyncBackend. Do not accept
    // its global projection: other pending bodies still belong to normal sync.
    const sourceOwnedTypeRejections: SourceOwnedTypeRejection[] = [];
    const descriptor = this.reconcilePhysicsEntity(
      state,
      handle,
      previous,
      sourceOwnedTypeRejections,
    );
    this.normalizeSourceOwnedTypeRejections(state.world, sourceOwnedTypeRejections);
    if (descriptor) state.accepted.set(index, descriptor);
    this.teleport(entity, character.position);
    state.world.set(handle, CharacterController, { grounded: character.grounded }).unwrap();
  }

  step(deltaTime: number): void {
    this.assertActive('step');
    if (!Number.isFinite(deltaTime) || deltaTime <= 0 || deltaTime > PHYSICS_DT_MAX) return;
    if (this.recoveryBlocked()) return;
    this.contactDeltaTime = 0;
    try {
      // Native integration must consume the same fixed delta as force controllers.
      (this.raw as { timestep: number }).timestep = deltaTime;
      const geometryCommitted = this.processDerivedCandidates();
      // A failed native rollback is an explicit rebuild boundary. Physics does
      // not advance or publish a mixed state after this point.
      if (this.recoveryBlocked()) return;
      // Geometry commits may replace ordinary ECS terrain after the scheduled
      // sync. Consume those changes before collision detection can see both
      // the old source and its newly admitted fragment.
      if (geometryCommitted && this.syncState !== undefined) {
        const { world, transformComponent, globalTransformComponent } = this.syncState;
        this._syncFromEcs(world, transformComponent, globalTransformComponent);
      }
      if (this.solverWorker !== undefined && !this.solverParticipants.hasWorker) {
        this.solverWorker.dispose();
        this.solverWorker = undefined;
        this.solverWorkerUrl = undefined;
      }
      if (this.solverWorker !== undefined && this.syncState !== undefined) {
        const solveStep = this.syncState.world.getResource(FixedTime).tick;
        const timestampSeconds = this.solverTimeSeconds;
        const request: import('./solver-worker.js').RapierSolverWorkerRequest = {
          kind: 'step',
          sequence: ++this.solverSequence,
          snapshot: this.raw.takeSnapshot(),
          deltaSeconds: deltaTime,
          sourceStep: this.fixedStep,
          solveStep,
          timestampSeconds,
          bodies: [...this.entityMap].map(([entity, record]) => ({
            entity,
            generation: record.generation,
            handle: record.bodyHandle,
          })),
          tasks: this.solverParticipants.takeWorkerTasks(solveStep),
        };
        this.nativeExecuting = true;
        this.solverPending = true;
        this.solverSourcePoses = new Map(
          [...this.entityMap.keys()].map((entity) => [
            entity,
            physicsSourcePoseKey(this.syncState, entity),
          ]),
        );
        const oldWorld = this.raw;
        const completion = this.solverWorker
          .step(request)
          .then((response) => {
            if (this.disposed) return;
            const replacement = this.rapierModule.World.restoreSnapshot(response.snapshot);
            for (const [entity, record] of this.entityMap) {
              const body = replacement.getRigidBody(record.bodyHandle);
              if (!body) {
                replacement.free();
                throw new Error('Solver snapshot lost a registered body');
              }
              body.userData = entity;
              if (
                this.solverSourcePoses.get(entity) !== physicsSourcePoseKey(this.syncState, entity)
              )
                this.solverAuthoredPoseChanges.add(entity);
            }
            for (const controller of this.kccCache.values())
              oldWorld.removeCharacterController(controller);
            this.kccCache.clear();
            this.raw = replacement;
            this.sharedGeometry?.rebindNative(replacement.colliders);
            oldWorld.free();
            this.nativeExecuting = false;
            this.solverPending = false;
            for (const entity of this.entityMap.keys())
              if (!this.syncState?.world.get(entity as EntityHandle, Entity).ok)
                this.solverRetiredEntities.add(entity);
            for (const entity of this.solverRetiredEntities) this.removeEntity(entity);
            this.solverRetiredEntities.clear();
            for (const handle of this.solverRetiredJoints) this.removeNativeConstraint(handle);
            this.solverRetiredJoints.clear();
            this.finishCompletedStep(solveStep, timestampSeconds, deltaTime, response.collisions);
            this.solverParticipants.acknowledgeWorker(response.outputs);
          })
          .catch((cause: unknown) => {
            if (this.disposed) return;
            this.nativeExecuting = false;
            this.solverPending = false;
            for (const entity of this.entityMap.keys()) this.derivedPoisonedEntities.add(entity);
            throw cause;
          });
        this.solverCompletion = completion;
        deferFixedStep(this.syncState.world, completion);
        return;
      }
      if (this.solverParticipants.hasInline) {
        this.solverParticipants.preSimulate({
          solveStep: this.nextFixedStep(),
          deltaSeconds: deltaTime,
          timestampSeconds: this.solverTimeSeconds,
          getBodyDynamics: this.getCommittedBodyDynamics.bind(this),
          applyForceAtPoint: this.applyBodyForceAtPoint.bind(this),
          applyTorque: this.applyBodyTorque.bind(this),
          raycast: this.raycast.bind(this),
          traceTerrainDown: () => undefined,
        });
      }
      this.nativeExecuting = true;
      // biome-ignore lint/suspicious/noExplicitAny: Rapier World.step
      (this.raw as any).step(this.eventQueue);
      this.publishNativeStepTiming(deltaTime, ++this.nativeStepTimingIndex);
      this.nativeExecuting = false;
      this.finishCompletedStep(this.nextFixedStep(), this.solverTimeSeconds, deltaTime);
      // Direct PhysicsWorld consumers do not have ECS writeback systems. Keep
      // that public path useful while ECS-bound worlds finalize after writeback
      // and collision component synchronization below.
      if (this.syncState === undefined) this.finalizeDerivedFixedStep();
    } catch (cause) {
      // A native step or contact drain may have advanced before throwing.
      // Geometry may already be committed; neither domain can claim LKG.
      const error = DerivedPhysicsError.from(
        'derived-backend-failed',
        { reason: errorMessage(cause) },
        { cause },
      );
      for (const entity of this.entityMap.keys()) this.derivedPoisonedEntities.add(entity);
      this.derivedPublicationPending = false;
      this.derivedPublications.clear();
      for (const record of this.derivedCandidates.values()) {
        this.rememberDerivedFailure(record, error, 'rebuild-required');
      }
      throw error;
    } finally {
      if (!this.solverPending) this.nativeExecuting = false;
    }
  }

  /** Publish only after the fixed-step ECS writeback/contact boundary. */
  finalizeDerivedFixedStep(): void {
    if (this.activeDerivedPreflight) this.assertActive('finalizeDerivedFixedStep');
    if (!this.derivedPublicationPending) return;
    this.derivedPublicationPending = false;
    if (this.recoveryBlocked()) return;
    this.publishDerivedCandidates();
    this.retireDerivedBodies();
    this.contactDeltaTime = this.raw.timestep;
    this.publishSensorOverlaps();
    this.solverParticipants.complete(this.fixedStep);
  }

  protected awaitingNativeBodySynchronization(entity: number): boolean {
    const state = this.syncState;
    const authored = entity as EntityHandle;
    if (state === undefined) {
      const context = this.moveContext;
      return (
        context?.world.hasComponent(authored, RigidBody) === true &&
        context.world.hasComponent(authored, context.transform) &&
        !context.world.hasComponent(authored, Disabled)
      );
    }
    return (
      state.accepted.get(unpackSlot(authored))?.entity !== authored &&
      state.world.hasComponent(authored, RigidBody) &&
      state.world.hasComponent(authored, state.transformComponent) &&
      !state.world.hasComponent(authored, Disabled) &&
      state.projection.changed(authored, RigidBody)
    );
  }

  protected acceptedBodyColliders(entity: number, body: RapierRigidBody): RapierCollider[] {
    const shapes = this.derivedBodies.get(entity)?.shapes;
    return this.bodyColliders(body).filter(
      (collider) =>
        !this.derivedColliderToShape.has(collider.handle) ||
        shapes?.some((shape) => shape.colliderHandle === collider.handle),
    ) as RapierCollider[];
  }

  private applyFixedBodyAction(
    input: { readonly entity: number; readonly generation: number; readonly fixedStep: number },
    valid: boolean,
    invalidReason: string,
    apply: (body: RapierRigidBody) => void,
  ): Result<void, PhysicsFixedError> {
    if (!valid) return fixedFailure(input.entity, 'fixed-input-invalid', invalidReason);
    const admitted = this.admitFixedForce(input);
    if (!admitted.ok) return admitted;
    try {
      apply(admitted.value);
      this.forceAccumulatorBodies.add(input.entity);
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(input.entity);
      return fixedFailure(input.entity, 'fixed-backend-failed', String(cause), {
        recovery: 'rebuild-required',
      });
    }
  }

  applyBodyForceAtPoint(input: PhysicsBodyForceInput): Result<void, PhysicsFixedError> {
    return this.applyFixedBodyAction(
      input,
      finitePhysicsVector(input.forceN, 3) && finitePhysicsVector(input.pointM, 3),
      'force and application point must be finite three-component SI vectors',
      (body) =>
        body.addForceAtPoint(
          toRapierVec3(input.forceN),
          toRapierVec3(input.pointM),
          input.wakeUp ?? true,
        ),
    );
  }

  applyBodyTorque(input: PhysicsBodyTorqueInput): Result<void, PhysicsFixedError> {
    return this.applyFixedBodyAction(
      input,
      finitePhysicsVector(input.torqueNm, 3),
      'torque must be a finite SI vector',
      (body) => body.addTorque(toRapierVec3(input.torqueNm), input.wakeUp ?? true),
    );
  }

  protected sensorIdentity(collider: RapierWorld): PhysicsSensorOverlap | undefined {
    const entity = this.colliderHandleToEntity(collider.handle),
      record = entity === undefined ? undefined : this.entityMap.get(entity);
    if (entity === undefined || !record || !collider.isEnabled()) return undefined;
    let identity = this.sensorColliderIdentities.get(collider.handle);
    if (
      !identity ||
      identity.bodyGeneration !== record.generation ||
      identity.collisionGroups !== collider.collisionGroups() >>> 0
    ) {
      const generation = ++this.colliderGeneration;
      identity = Object.freeze({
        colliderId: `collider:${generation}`,
        entity,
        generation,
        bodyGeneration: record.generation,
        collisionGroups: collider.collisionGroups() >>> 0,
      });
      this.sensorColliderIdentities.set(collider.handle, identity);
    }
    return identity;
  }

  private publishSensorOverlaps(): void {
    this.collectCompletedSensorOverlaps();
    this.completedSensorStep = { step: this.fixedStep, throughGeneration: this.bodyGeneration };
  }

  private collectCompletedSensorOverlaps(): void {
    const step = this.fixedStep;
    const raw = this.raw;
    let hasSensors = false;
    raw.forEachCollider((collider: RapierWorld) => {
      hasSensors ||= collider.isSensor();
    });
    // Only identities already observed by a consumer need refreshing. A new
    // identity is captured when its actual overlap or primitive is requested.
    if (this.sensorColliderIdentities.size > 0) {
      for (const handle of this.sensorColliderIdentities.keys()) {
        const collider = raw.getCollider(handle);
        if (collider == null || this.sensorIdentity(collider) === undefined)
          this.sensorColliderIdentities.delete(handle);
      }
    }
    if (!hasSensors) {
      if (this.completedSensorRosters.size > 0) {
        publishSensorExits(this.entityMap, this.completedSensorRosters, step);
      }
      return;
    }
    for (const [entity, record] of this.entityMap) {
      const found = new Map<string, PhysicsSensorOverlap>();
      const body = this.bodyForEntity(entity);
      if (!body) continue;
      for (const root of this.bodyColliders(body))
        raw.intersectionPairsWith(root, (other: RapierWorld) => {
          if (!(root.isSensor() || other.isSensor()) || !raw.intersectionPair(root, other)) return;
          const identity = this.sensorIdentity(other);
          if (identity && identity.entity !== entity) found.set(identity.colliderId, identity);
        });
      const previous = this.completedSensorRosters.get(entity);
      const prior =
        previous?.rootGeneration === record.generation ? previous.current : EMPTY_OVERLAPS;
      if (prior.length === 0 && found.size === 0) {
        this.completedSensorRosters.delete(entity);
        continue;
      }
      const oldIds = new Set(prior.map((value) => value.colliderId));
      const entered = Object.freeze(
        [...found.values()].filter((value) => !oldIds.has(value.colliderId)),
      );
      const current = Object.freeze([
        ...prior.filter((value) => found.has(value.colliderId)),
        ...entered,
      ]);
      this.completedSensorRosters.set(
        entity,
        Object.freeze({
          rootEntity: entity,
          rootGeneration: record.generation,
          completedStep: step,
          current,
          entered,
          exited: Object.freeze(prior.filter((value) => !found.has(value.colliderId))),
          stale: EMPTY_OVERLAPS,
        }),
      );
    }
    if (this.completedSensorRosters.size > 0) {
      for (const entity of this.completedSensorRosters.keys())
        if (!this.entityMap.has(entity)) this.completedSensorRosters.delete(entity);
    }
  }

  /**
   * Drain the Rapier event queue into `collisionPairs`. Each event names two
   * collider handles + a `started` flag; we resolve each collider to its owning
   * entity (collider.parent() -> body.userData) and add/remove the symmetric
   * pair. This is what populates `CollidingEntities` for sensor pickup + contact
   * queries (the queue is otherwise drained-on-overflow and never observed).
   */
  private drainRapierCollisionEvents(
    workerEvents?: readonly (readonly [number, number, boolean])[],
  ): void {
    this.collectNativeCollisionEvents(workerEvents);
    if (this.staticContactTransitions.size > 0) {
      restoreStaticContactObservations(
        this.staticContactTransitions,
        this.raw,
        this.fixedStep,
        (a, b) => this.collisions.addPair(a, b),
        (handle) =>
          this.derivedColliderToShape.size > 0
            ? this.derivedColliderToShape.get(handle)?.id
            : undefined,
        (observation, first, second) => this.recordContactObservation(observation, first, second),
        (event) => this.pushCollisionEvent(event),
      );
    }
    if (this.retiredColliderOwners.size > 0) this.retiredColliderOwners.clear();
  }

  private readonly consumeNativeCollisionEvent = (
    handle1: number,
    handle2: number,
    started: boolean,
  ): void => {
    const a = this.colliderHandleToEntity(handle1);
    const b = this.colliderHandleToEntity(handle2);
    const hasDerived = this.derivedColliderToShape.size > 0;
    const shapeA = hasDerived ? this.derivedColliderToShape.get(handle1) : undefined;
    const shapeB = hasDerived ? this.derivedColliderToShape.get(handle2) : undefined;
    const grouped =
      this.groupedContactEvents.active || shapeA?.grouped || shapeB?.grouped
        ? this.groupedContactEvents.consume(
            handle1,
            handle2,
            started,
            contactParticipant(a, shapeA),
            contactParticipant(b, shapeB),
          )
        : false;
    if (a === undefined || b === undefined) return;
    const phase = started ? 'started' : 'stopped';
    if (!grouped) {
      this.recordContactObservation(
        buildContactObservation(phase, this.fixedStep, a, b, shapeA?.id, shapeB?.id),
        handle1,
        handle2,
      );
    }
    const changed = started
      ? this.collisions.addPair(a, b)
      : this.collisions.hasPair(a, b) &&
        !this.bodiesShareCollision(a, b, [handle1, handle2]) &&
        this.collisions.removePair(a, b);
    if (!changed) return;
    this.pushCollisionEvent(
      buildCollisionEvent(phase, this.fixedStep, a, b, shapeA?.id, shapeB?.id),
    );
  };

  private collectNativeCollisionEvents(
    workerEvents?: readonly (readonly [number, number, boolean])[],
  ): void {
    if (workerEvents === undefined)
      this.eventQueue.drainCollisionEvents(this.consumeNativeCollisionEvent);
    else {
      for (let i = 0; i < workerEvents.length; i++) {
        const pair = workerEvents[i] as readonly [number, number, boolean];
        this.consumeNativeCollisionEvent(pair[0], pair[1], pair[2]);
      }
    }
    this.groupedContactEvents.drain(this.fixedStep, (observation, a, b) =>
      this.recordContactObservation(observation, a, b),
    );
  }

  private recordContactObservation(
    observation: PhysicsContactObservation,
    handleA: number,
    handleB: number,
  ): void {
    this.derivedContacts.push(
      readContactObservation(this.raw, this.rapierModule, observation, handleA, handleB),
    );
    this.derivedContactPublication = undefined;
    if (this.derivedContacts.length > 256)
      this.derivedContacts.splice(0, this.derivedContacts.length - 256);
  }

  protected colliderHandleToEntity(colliderHandle: number): number | undefined {
    // getCollider(handle).parent() returns the owning RigidBody (compat build),
    // whose userData holds the ECS entity raw value (set in ensureBody).
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.getCollider from dynamic module
    const collider = (this.raw as any).getCollider(colliderHandle) as {
      readonly handle: number;
      parent(): { userData: number } | null;
    } | null;
    if (collider === null || collider === undefined || collider.handle !== colliderHandle) {
      const owner = this.retiredColliderOwners.get(colliderHandle);
      return owner !== undefined && this.entityMap.has(owner) ? owner : undefined;
    }
    const body = collider.parent();
    if (body === null || body === undefined) return undefined;
    return body.userData;
  }

  writebackCollidingEntities(world: World, collidingComponent: Component): void {
    this.collisions.writeback(world, collidingComponent);
  }

  drainCollisionEvents(): Rapier3DCollisionEvent[] {
    return this.collisions.drain();
  }

  getCollisionPairs(): Map<number, Set<number>> {
    return this.collisions.getPairs();
  }

  collisionEvents(after = 0): readonly Rapier3DCollisionEvent[] {
    return this.collisions.eventsAfter(after);
  }

  onBodyMotionChange(listener: (entity: number) => void): () => void {
    this.assertActive('onBodyMotionChange');
    return this.motionReadback.subscribe(listener);
  }

  getContactObservations(): readonly PhysicsContactObservation[] {
    if (this.recoveryBlocked()) return Object.freeze([]);
    this.derivedContactPublication ??= Object.freeze([...this.derivedContacts]);
    return this.derivedContactPublication;
  }

  hasManagedContactPair(entity: number, other: number): boolean | undefined {
    if (!this.currentContactStepAvailable()) return undefined;
    if (!this.entityMap.has(entity) || !this.entityMap.has(other)) return undefined;
    // Event membership can admit a pair cheaply. Its absence cannot reject raw
    // native colliders: those may not emit events, so consult native adjacency.
    return this.collisions.hasPair(entity, other) || this.bodiesShareCollision(entity, other);
  }
  getCurrentContactNeighborsBatch(
    requests: Parameters<NonNullable<PhysicsWorld['getCurrentContactNeighborsBatch']>>[0],
  ): Result<readonly PhysicsContactNeighborsSnapshot[], ManagedPhysicsFailure> {
    return readContactNeighborsBatch(this.contactQueryHost(), requests);
  }

  private currentContactStepAvailable(): boolean {
    return !(
      this.disposed ||
      this.recoveryBlocked() ||
      this.nativeExecuting ||
      this.activeDerivedAdmission !== undefined ||
      this.derivedPublicationPending ||
      this.contactDeltaTime <= 0 ||
      (this.syncState && this.fixedStep !== this.syncState.world.getResource(FixedTime).tick)
    );
  }

  private readonly currentContactOwner = (collider: number, parent: RapierRigidBody | null) =>
    currentContactOwner(
      collider,
      parent,
      this.entityMap,
      this.worldIdentity,
      this.derivedColliderToShape,
    );

  private contactQueryHost() {
    return {
      raw: this.raw,
      owner: this.currentContactOwner,
      body: (entity: number) => this.bodyForEntity(entity),
      available: () => this.currentContactStepAvailable(),
      fixedStep: this.fixedStep,
      deltaTime: this.contactDeltaTime,
    };
  }

  getCurrentContacts(
    entity: number,
    filterMask?: number,
  ): Result<PhysicsContactSnapshot, ManagedPhysicsFailure> {
    return readContactQuery(
      this.currentContactStepAvailable(),
      entity,
      () => this.bodyForEntity(entity),
      (body) => ({
        fixedStep: this.fixedStep,
        deltaTime: this.contactDeltaTime,
        manifolds: queryContactManifolds(
          this.raw,
          body,
          this.currentContactOwner,
          entity,
          filterMask,
        ),
      }),
    );
  }

  getCurrentContactNeighbors(
    entity: number,
    filterMask?: number,
    normalFilter?: PhysicsContactNormalFilter,
  ): Result<PhysicsContactNeighborsSnapshot, ManagedPhysicsFailure> {
    return readContactNeighborSnapshot(this.contactQueryHost(), entity, filterMask, normalFilter);
  }

  private withManagedBody<T>(
    entity: number,
    unavailableReason: string | undefined,
    fn: (body: RapierRigidBody) => Result<T, ManagedPhysicsFailure>,
  ): Result<T, ManagedPhysicsFailure> {
    if (unavailableReason !== undefined) {
      if (
        this.disposed ||
        this.recoveryBlocked() ||
        this.nativeExecuting ||
        this.activeDerivedAdmission !== undefined
      )
        return err(
          new ManagedPhysicsError('managed-physics-unavailable', { reason: unavailableReason }),
        );
      if (
        !Number.isSafeInteger(entity) ||
        entity < 0 ||
        (this.worldIdentity !== undefined &&
          !this.worldIdentity.hasComponent(entity as EntityHandle, Entity))
      )
        return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    }
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    try {
      return fn(body);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  wakeBody(entity: number): Result<void, ManagedPhysicsFailure> {
    return this.withManagedBody(
      entity,
      'body wake requires a healthy PhysicsWorld outside native execution and admission',
      (body) => {
        this.contactDeltaTime = 0;
        body.wakeUp();
        return ok(undefined);
      },
    );
  }

  sleepBody(entity: number): Result<void, ManagedPhysicsFailure> {
    return this.withManagedBody(
      entity,
      'body sleep requires a healthy PhysicsWorld outside native execution and admission',
      (body) => {
        this.contactDeltaTime = 0;
        body.sleep();
        return ok(undefined);
      },
    );
  }

  getBodyConstraintCount(entity: number): Result<number, ManagedPhysicsFailure> {
    return this.withManagedBody(
      entity,
      'body constraint read requires a healthy PhysicsWorld outside native execution and admission',
      (body) => {
        let count = 0;
        const inc = () => {
          count++;
        };
        this.raw.impulseJoints.forEachJointHandleAttachedToRigidBody(body.handle, inc);
        this.raw.multibodyJoints.forEachJointHandleAttachedToRigidBody(body.handle, inc);
        if (!Number.isSafeInteger(count))
          throw new Error('Native body constraint count exceeded safe integer range');
        return ok(count);
      },
    );
  }

  createManagedJoints(
    inputs: readonly ManagedJointInput[],
  ): Result<ManagedJointBinding, ManagedPhysicsFailure> {
    const pending = this.pendingManagedMutation('createManagedJoints');
    if (pending) return err(pending);
    this.assertActive('createManagedJoints');
    const valid = validateManagedJoints(inputs);
    if (!valid.ok) return valid;
    for (const input of inputs)
      for (const entity of [input.bodyA, input.bodyB]) {
        if (this.bodyForEntity(entity) === undefined)
          return err(new ManagedPhysicsError('managed-body-missing', { entity }));
      }
    const handles: number[] = [];
    const release = (): boolean => {
      for (const handle of handles) this.removeNativeConstraint(handle);
      return handles.every((handle) => this.raw.getImpulseJoint(handle) == null);
    };
    try {
      for (const input of inputs) {
        const data = createManagedJointData(this.rapierModule, input);
        const joint = this.raw.createImpulseJoint(
          data,
          this.bodyForEntity(input.bodyA),
          this.bodyForEntity(input.bodyB),
          true,
        );
        handles.push(joint.handle);
        joint.setContactsEnabled(input.contactsEnabled ?? false);
        if (input.kind === 'hinge') joint.setLimits(input.limits[0], input.limits[1]);
        if (input.kind === 'slider' && input.limits !== undefined)
          joint.setLimits(input.limits[0], input.limits[1]);
        if ((input.kind === 'hinge' || input.kind === 'slider') && input.drive !== undefined)
          applyJointDrive(joint, input.drive);
      }
      let active = true;
      return ok({
        setDrive: (index, drive) => {
          const input = inputs[index];
          const handle = handles[index];
          if (
            !active ||
            input === undefined ||
            handle === undefined ||
            (input.kind !== 'hinge' && input.kind !== 'slider') ||
            !validJointDrive(drive)
          )
            return err(
              new ManagedPhysicsError('managed-joint-invalid', {
                index,
                reason: 'a live hinge or slider and a valid drive are required',
              }),
            );
          const pendingDrive = this.pendingManagedMutation('setJointDrive');
          if (pendingDrive) return err(pendingDrive);
          const joint = this.raw.getImpulseJoint(handle);
          if (joint == null)
            return err(
              new ManagedPhysicsError('managed-joint-invalid', {
                index,
                reason: 'the joint no longer exists',
              }),
            );
          applyJointDrive(joint, drive);
          this.bodyForEntity(input.bodyA)?.wakeUp();
          this.bodyForEntity(input.bodyB)?.wakeUp();
          return ok(undefined);
        },
        dispose: () => {
          if (!active) return;
          if (this.disposed) {
            active = false;
            return;
          }
          if (this.solverPending) {
            active = false;
            for (const handle of handles) this.solverRetiredJoints.add(handle);
            return;
          }
          this.assertActive('disposeManagedJoints');
          active = false;
          if (!release())
            throw new ManagedPhysicsError('managed-physics-failed', {
              reason: 'native managed joint cleanup failed',
              recovery: 'rebuild-required',
            });
        },
      });
    } catch (cause) {
      const released = release();
      return err(
        new ManagedPhysicsError('managed-physics-failed', {
          reason: errorMessage(cause),
          recovery: released ? 'old-state-retained' : 'rebuild-required',
        }),
      );
    }
  }

  getJointCount(): number {
    this.assertCommittedReadable('getJointCount');
    return this.raw.impulseJoints.len();
  }

  getBodyMotion(entity: number): Result<BodyMotion, ManagedPhysicsFailure> {
    this.assertCommittedReadable('getBodyMotion');
    return this.motionReadback.read(entity, this.bodyForEntity(entity));
  }

  setBodyMotion(
    entity: number,
    motion: Omit<BodyMotion, 'sleeping'>,
  ): Result<void, ManagedPhysicsFailure> {
    const pending = this.pendingManagedMutation('setBodyMotion');
    if (pending) return err(pending);
    this.assertActive('setBodyMotion');
    const body = this.bodyForEntity(entity);
    const record = this.entityMap.get(entity);
    if (body === undefined || record === undefined)
      return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    if (this.derivedBodies.get(entity)?.sourceTransform !== undefined)
      return ManagedPhysicsError.invalidMotion(
        'source-owned body pose remains controlled by its accepted Scene matrix; retire or replace the source before setBodyMotion',
      );
    if (
      !finitePhysicsVector(motion.position, 3) ||
      !unitPhysicsQuaternion(motion.rotation) ||
      !finitePhysicsVector(motion.linearVelocity, 3) ||
      !finitePhysicsVector(motion.angularVelocity, 3)
    )
      return ManagedPhysicsError.invalidMotion('finite pose/velocities and unit rotation required');
    try {
      this.contactDeltaTime = 0;
      record.motionDiscontinuity++;
      writeNativeBodyMotion(
        body,
        motion,
        record.lockRotation,
        record.translationAxes,
        record.rotationAxes,
      );
      this.notifyMotion(entity, true);
      return ok(undefined);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  applyBodyImpulse(entity: number, impulse: PhysicsVector): Result<void, ManagedPhysicsFailure> {
    const pending = this.pendingManagedMutation('applyBodyImpulse');
    if (pending) return err(pending);
    this.assertActive('applyBodyImpulse');
    return this.withManagedBody(entity, undefined, (body) => {
      if (!isRigidDynamic(body) || !finitePhysicsVector(impulse, 3))
        return ManagedPhysicsError.invalidMotion('finite impulse and dynamic body required');
      this.contactDeltaTime = 0;
      body.applyImpulse(toRapierVec3(impulse), true);
      return ok(undefined);
    });
  }

  getKinematicControllerStates(): readonly Rapier3DKinematicControllerState[] {
    return this.kccCache.states();
  }

  dispose(): void {
    if (this.disposed) return;
    this.assertCommittedReadable('dispose');
    this.joints.dispose();
    this.deformables.dispose();
    this.solverWorker?.dispose();
    this.solverParticipants.dispose();
    this.solverPending = false;
    this.nativeExecuting = false;
    this.assertActive('dispose');
    this.invalidateDerivedShapeCandidates('physics-dispose');
    for (const collection of [
      this.derivedConstraints,
      this.groupedContactEvents,
      this.motionReadback,
      this.derivedCandidates,
      this.pendingDerivedCandidates,
      this.derivedBodies,
      this.derivedBodySources,
      this.derivedPublications,
      this.derivedFailures,
      this.derivedPoisonedEntities,
      this.derivedColliderToShape,
      this.terrainColliders,
      this.nativeStepTimingListeners,
      this.staticContactTransitions,
      this.entityMap,
      this.collisions,
      this.retiredColliderOwners,
      this.kccCache,
    ])
      collection.clear();
    this.derivedContacts.length = 0;
    this.derivedContactPublication = undefined;
    this.retiredDerivedBodies.length = 0;
    this.derivedPublicationPending = false;
    this.derivedCandidateBytes = 0;
    this.backendGeneration += 1;
    this.sharedGeometry?.dispose();
    this.sharedGeometry = undefined;
    this.syncState = undefined;
    this.terrainSync = undefined;
    this.moveContext = undefined;
    this.raw.profilerEnabled = false;
    if (typeof this.raw.free === 'function') this.raw.free();
    if (typeof this.eventQueue.free === 'function') this.eventQueue.free();
    this.staticResidency.close();
    this.disposed = true;
  }

  getBodyCount(): number {
    return this.entityMap.size;
  }

  hasBody(entity: number): boolean {
    return this.entityMap.has(entity);
  }

  /** Generation-bearing native identity, scoped to this instance's raw world. */
  getBodyHandle(entity: number): number | undefined {
    this.assertActive('getBodyHandle');
    return this.bodyForEntity(entity)?.handle;
  }

  /** Bind the ECS owner used by character motion and pose writeback. */
  setMoveContext(world: World, transform: Component): void {
    this.assertActive('setMoveContext');
    this.moveContext = { world, transform };
    this.collisions.retainSteps = world.getResource(FixedTime).maxStepsPerUpdate;
    this.bindWorldIdentity(world);
  }

  /** Release the persistent ECS readers owned by one system registration. */
  clearEcsContext(world: World): void {
    this.staticResidency.detach(world);
    this.assertActive('clearEcsContext');
    this.contactDeltaTime = 0;
    if (this.syncState?.world === world) this.syncState = undefined;
    if (this.terrainSync?.world === world) this.terrainSync = undefined;
    if (this.moveContext?.world === world) this.moveContext = undefined;
    if (this.worldIdentity === world) this.worldIdentity = undefined;
  }

  moveAndSlide(entity: number, desiredDelta: Vec3, options?: MoveAndSlideOptions): Vec3 {
    this.assertActive('moveAndSlide');
    const { deltaTime, up } = characterMovementOptions(options);
    this.contactDeltaTime = 0;
    if (this.recoveryBlocked())
      throw DerivedPhysicsError.from('derived-recovery-invalid', { entity });
    this.nativeExecuting = true;
    try {
      return this.computeMove(entity, desiredDelta, options, deltaTime, up);
    } finally {
      this.nativeExecuting = false;
    }
  }

  private pendingManagedMutation(
    operation: string,
  ): ManagedPhysicsError<'managed-physics-unavailable'> | undefined {
    if (!this.solverPending) return undefined;
    return new ManagedPhysicsError('managed-physics-unavailable', {
      reason: `${operation} requires a completed solver snapshot before native mutation`,
    });
  }

  /**
   * Shared moveAndSlide core (plan-strategy D-1/D-2/D-4/D-6/D-7).
   *
   * The three Fail-Fast entry checks (body / collider / kinematic) throw
   * structured PhysicsError before the World is read, so error-path tests can
   * call this without registered systems.
   */
  private computeMove(
    entity: number,
    desiredDelta: Vec3,
    options: MoveAndSlideOptions | undefined,
    deltaTime: number | undefined,
    up: CharacterUpVector,
  ): Vec3 {
    const RAPIER = this.rapierModule;
    const body = requireCharacterBody(entity, this.bodyForEntity(entity), RAPIER);
    const collider = body.collider(0); // D-4: zero-schema reverse lookup

    // ── Read CharacterController tuning + lazily build/configure the KCC ──
    const moveWorld = this.moveContext?.world;
    const reader = moveWorld?.[worldRead];
    let ccOffset = 0.01;
    let ccMaxSlopeClimbDeg = 45;
    let ccMinSlopeSlideDeg = 30;
    let ccAutoStepMaxHeight = 0.3;
    let ccAutoStepMinWidth = 0.2;
    let ccSnapToGroundDist = 0.2;
    let ccGrounded = false;
    if (reader !== undefined) {
      const handle = entity as EntityHandle;
      const offset = reader.getFieldValue(handle, CharacterController, 'offset');
      if (offset !== undefined) {
        ccOffset = offset;
        ccMaxSlopeClimbDeg = reader.getFieldValue(
          handle,
          CharacterController,
          'maxSlopeClimbDeg',
        ) as number;
        ccMinSlopeSlideDeg = reader.getFieldValue(
          handle,
          CharacterController,
          'minSlopeSlideDeg',
        ) as number;
        ccAutoStepMaxHeight = reader.getFieldValue(
          handle,
          CharacterController,
          'autoStepMaxHeight',
        ) as number;
        ccAutoStepMinWidth = reader.getFieldValue(
          handle,
          CharacterController,
          'autoStepMinWidth',
        ) as number;
        ccSnapToGroundDist = reader.getFieldValue(
          handle,
          CharacterController,
          'snapToGroundDist',
        ) as number;
        ccGrounded = reader.getFieldValue(handle, CharacterController, 'grounded') === 1;
      }
    } else if (moveWorld !== undefined) {
      const cc = readCharacterController(moveWorld, entity);
      ccOffset = cc.offset;
      ccMaxSlopeClimbDeg = cc.maxSlopeClimbDeg;
      ccMinSlopeSlideDeg = cc.minSlopeSlideDeg;
      ccAutoStepMaxHeight = cc.autoStepMaxHeight;
      ccAutoStepMinWidth = cc.autoStepMinWidth;
      ccSnapToGroundDist = cc.snapToGroundDist;
      ccGrounded = cc.grounded;
    }
    const applyImpulses = deltaTime !== 0 && options?.applyImpulsesToDynamicBodies !== false;
    const ctrl = this.kccCache.configureScalars(
      this.raw,
      entity,
      ccOffset,
      ccMaxSlopeClimbDeg,
      ccMinSlopeSlideDeg,
      ccAutoStepMaxHeight,
      ccAutoStepMinWidth,
      ccSnapToGroundDist,
      applyImpulses,
      up,
    );

    // The KCC consumes producer time synchronously under the native-execution
    // guard. Default live calls leave its World timestep untouched.
    const timestep = deltaTime === undefined ? 0 : this.raw.timestep;
    let mx: number;
    let my: number;
    let mz: number;
    let grounded: boolean;
    try {
      if (deltaTime !== undefined) this.raw.timestep = deltaTime;
      if (isFxp1World(this.raw)) {
        const fxp1 = getFxp1Rapier3DModule();
        const rawCtrl: unknown = ctrl;
        if (
          !(rawCtrl instanceof fxp1.KinematicCharacterController) ||
          !(collider instanceof fxp1.Collider)
        ) {
          throw new TypeError('FXP1 world requires Fxp1CharacterController and Fxp1Collider');
        }
        this.raw._execKccMoveScalarsExcludingUserData(
          rawCtrl,
          collider,
          desiredDelta[0] ?? 0,
          desiredDelta[1] ?? 0,
          desiredDelta[2] ?? 0,
          entity,
          RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
          collider.collisionGroups(),
        );
        const mv = rawCtrl._getLastComputedMovement();
        mx = mv.x;
        my = mv.y;
        mz = mv.z;
        grounded = rawCtrl.computedGrounded();
      } else {
        const delta = toRapierVec3(desiredDelta);
        ctrl.computeColliderMovement(
          collider,
          delta,
          RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
          collider.collisionGroups(),
          // biome-ignore lint/suspicious/noExplicitAny: Rapier Collider in filter predicate
          (other: any) => other.parent()?.userData !== entity,
        );
        // ── Step 2/3: read corrected movement + grounded ──
        const movement = ctrl.computedMovement() as { x: number; y: number; z: number };
        mx = movement.x;
        my = movement.y;
        mz = movement.z;
        grounded = ctrl.computedGrounded() as boolean;
      }
    } finally {
      if (deltaTime !== undefined) this.raw.timestep = timestep;
    }

    // ── Write back: push the kinematic body + ECS Transform + grounded ──
    let nx: number;
    let ny: number;
    let nz: number;
    // setNextKinematicTranslation feeds the physics step pipeline; setTranslation
    // advances the body + its collider immediately so consecutive moveAndSlide
    // calls (without an intervening world.step) see the updated pose for the next
    // collision solve + grounded check. The query structures are refreshed so the
    // next computeColliderMovement reads the new position.
    if (isFxp1World(this.raw)) {
      nx = this.raw.getBodyTranslationX(body.slot) + mx;
      ny = this.raw.getBodyTranslationY(body.slot) + my;
      nz = this.raw.getBodyTranslationZ(body.slot) + mz;
      this.raw._setBodyTranslationImmediateAndNext(body.slot, body.handle, nx, ny, nz, true);
    } else {
      const t = body.translation();
      nx = t.x + mx;
      ny = t.y + my;
      nz = t.z + mz;
      const next = { x: nx, y: ny, z: nz };
      body.setNextKinematicTranslation(next);
      body.setTranslation(next, true);
    }
    // Translation-only KCC motion preserves each collider's parent-local pose.
    // Update this body's colliders directly instead of repeatedly propagating
    // the accumulating modified-body roster for every character in the frame.
    translateAttachedColliders3DScalars(body, mx, my, mz);

    const ctx = this.moveContext;
    if (ctx) {
      // D-6: writeback Result ignored — entry checks already guard liveness.
      ctx.world
        .set(entity as EntityHandle, ctx.transform, {
          pos: localPositionForWorld3D(ctx.world, entity as EntityHandle, nx, ny, nz),
        })
        .unwrap();
      // An unchanged flag skips the checked write; the row already holds `grounded`.
      if (ccGrounded !== grounded)
        ctx.world.set(entity as EntityHandle, CharacterController, { grounded });
    }

    return vec3.create(mx, my, mz);
  }

  /** Remove backend rows whose Collider disappeared from the World query. */
  pruneMissingEntities(active: ReadonlySet<number>): void {
    for (const entity of this.entityMap.keys()) {
      if (!active.has(entity) && !this.staticResidency.owns(entity)) this.removeEntity(entity);
    }
  }
  private terrainSync: { readonly world: World; readonly sync: () => void } | undefined;

  private meshGeometry(collider: ColliderSnapshot) {
    if (this.worldIdentity === undefined || Number(collider.mesh) === 0)
      return this.colliderFailure('mesh collider requires a World and a bound mesh handle');
    return this.geometryOwner().prepare(
      Number(collider.mesh),
      collider.shape === ColliderShapeValue.trimesh ? 'trimesh' : 'convexHull',
    );
  }

  private attachSharedCollider(
    desc: ColliderDesc,
    body: RapierRigidBody,
    asset: number | undefined,
  ): RapierCollider {
    try {
      const native = this.raw.createCollider(desc, body);
      if (asset !== undefined) this.geometryOwner().attach(native.handle, asset);
      return native;
    } catch (cause) {
      if (asset !== undefined) this.geometryOwner().releaseUnused(asset);
      throw cause;
    }
  }

  private createAuthoredCollider(
    desc: ColliderDesc,
    body: RapierRigidBody,
    collider: ColliderSnapshot,
  ): RapierCollider {
    return this.attachSharedCollider(
      desc,
      body,
      isMeshColliderShape(collider.shape) ? Number(collider.mesh) : undefined,
    );
  }

  private canReuseCharacterPosition(
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor | undefined,
  ): boolean {
    return (
      previous !== undefined &&
      this.hasBody(entity) &&
      !isMeshColliderShape(previous.collider?.shape) &&
      !(this.derivedBodies.size > 0 && this.derivedBodies.has(entity))
    );
  }

  private reconcilePhysicsEntity(
    state: PhysicsSyncState,
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor | undefined,
    sourceOwnedTypeRejections?: SourceOwnedTypeRejection[],
  ): PhysicsSyncDescriptor | undefined {
    const fixedBodyType = this.rapierModule.RigidBodyType.Fixed;
    const row = findSyncQueryRow(state, entity);
    if (row === undefined) {
      this.removeEntity(entity);
      return;
    }
    if (!row.has(state.transformComponent)) {
      // A lifecycle mutation cannot be applied without a pose. Keep only the
      // narrow migration case where Transform alone disappeared from an already
      // committed fixed body; never create or reshape a Transform-less row.
      if (
        state.projection.changed(entity, Collider) ||
        state.projection.changed(entity, RigidBody)
      ) {
        this.removeEntity(entity);
        return;
      }
      if (!physicsRowIsStatic(row) || this.bodyForEntity(entity)?.bodyType() !== fixedBodyType) {
        this.removeEntity(entity);
      } else {
        // Keep the fixed collider receipt while retiring its character controller.
        this.removeKccController(entity);
      }
      return this.hasBody(entity) ? previous : undefined;
    }

    const reuseCharPos = this.canReuseCharacterPosition(entity, previous);
    let descriptor = readPhysicsSyncDescriptor(row, state, previous, reuseCharPos);
    if (descriptor === undefined) {
      this.removeEntity(entity);
      return;
    }

    // Keep the accepted native scale as the tolerance baseline. A sequence of
    // small authored edits must accumulate until it changes actual geometry.
    if (
      previous !== undefined &&
      isMeshColliderShape(descriptor.collider?.shape) &&
      sameColliderScale(previous.transform.scale, descriptor.transform.scale)
    ) {
      descriptor = {
        ...descriptor,
        transform: { ...descriptor.transform, scale: previous.transform.scale },
      };
    }

    if (
      this.hasBody(entity) &&
      (authoredColliderChanged(previous, descriptor, this.derivedBodies) ||
        !sameRigidBodyConfig(previous?.rigidBody, descriptor.rigidBody))
    ) {
      if (reuseCharPos) {
        // Never feed a reused character position into syncAuthoredEcsMutation/syncAuthoredPose.
        descriptor = readPhysicsSyncDescriptor(row, state, previous, false);
        if (descriptor === undefined) {
          this.removeEntity(entity);
          return;
        }
      }
      // Authored properties share one native-body mutation path with derived
      // shapes, preserving motion and joint identity through ordinary edits.
      descriptor = this.syncAuthoredEcsMutation(entity, descriptor, sourceOwnedTypeRejections);
    }
    if (!this.hasBody(entity)) {
      this.ensureBody(entity, descriptor.transform, descriptor.rigidBody, descriptor.collider);
      return descriptor;
    }

    return this.reconcileExistingBody(entity, previous, descriptor);
  }

  private reconcileExistingBody(
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor | undefined,
    descriptor: PhysicsSyncDescriptor,
  ): PhysicsSyncDescriptor {
    if (
      previous?.characterControllerOffset !== descriptor.characterControllerOffset ||
      previous?.hasCharacterController !== descriptor.hasCharacterController
    ) {
      this.kccCache.reconcile(this.raw, entity, descriptor.characterControllerOffset);
    }
    if (
      samePhysicsTransform(previous?.transform, descriptor.transform) &&
      !(previous?.hasCharacterController && !descriptor.hasCharacterController)
    ) {
      return descriptor;
    }

    // Translation and rotation do not change primitive geometry. Rewriting the
    // dimensions marks Rapier's shape dirty and discards retained contact work.
    const scaledCollider = samePhysicsVec3(previous?.transform.scale, descriptor.transform.scale)
      ? undefined
      : descriptor.collider;
    const bodyType =
      this.derivedBodies.get(entity)?.bodyType ?? rigidBodyTypeFromF32(descriptor.rigidBody.type);
    if (bodyType === 'static') {
      if (this.derivedBodies.get(entity)?.sourceTransform === undefined)
        this.syncAuthoredPose(entity, descriptor.transform, scaledCollider, 'static');
    } else if (bodyType === 'kinematic' && !descriptor.hasCharacterController) {
      this.syncAuthoredPose(entity, descriptor.transform, scaledCollider, 'kinematic');
    } else if (bodyType === 'kinematic' && descriptor.hasCharacterController) {
      // CharacterController owns translation via moveAndSlide; sync game-authored
      // rotation and collider scale immediately without overwriting body position.
      this.syncCharacterOrientationAndScale(
        entity,
        !samePhysicsQuat(previous?.transform.rotation, descriptor.transform.rotation)
          ? descriptor.transform.rotation
          : undefined,
        descriptor.transform.scale,
        scaledCollider,
      );
    } else if (bodyType === 'dynamic') {
      if (this.solverAuthoredPoseChanges.delete(entity)) {
        const body = this.bodyForEntity(entity);
        body?.setTranslation(descriptor.transform.position, true);
        body?.setRotation(descriptor.transform.rotation, true);
      }
      this.motionReadback.enroll(entity);
    }
    return descriptor;
  }

  private cleanupCreatedBody(
    entity: number,
    body: RapierRigidBody | undefined,
    collider: ColliderSnapshot | undefined,
  ): void {
    if (body !== undefined) {
      if (this.entityMap.get(entity)?.bodyHandle === body.handle) this.removeEntity(entity);
      else if (this.raw.getRigidBody(body.handle) != null) this.raw.removeRigidBody(body);
    }
    if (isMeshColliderShape(collider?.shape))
      this.sharedGeometry?.releaseUnused(Number(collider?.mesh));
  }

  private validateRigidBodyPolicy(
    rigidBody: {
      canSleep?: boolean;
      translationAxes?: number;
      rotationAxes?: number;
      additionalSolverIterations?: number;
    },
    existingCanSleep?: boolean,
  ): number {
    if (existingCanSleep !== undefined && existingCanSleep !== (rigidBody.canSleep ?? true))
      throw new TypeError(
        'RigidBody.canSleep is a creation policy; retire and respawn the body to change it.',
      );
    validateBodyAxes(rigidBody.translationAxes ?? 7, 'translationAxes');
    validateBodyAxes(rigidBody.rotationAxes ?? 7, 'rotationAxes');
    return validateAdditionalSolverIterations(rigidBody.additionalSolverIterations ?? 0);
  }

  private setEntityScale(
    record: PhysicsEntityRecord,
    scale: { readonly x: number; readonly y: number; readonly z: number },
  ): void {
    const ax = Math.abs(scale.x);
    const ay = Math.abs(scale.y);
    const az = Math.abs(scale.z);
    const prev = record.scale;
    if (prev[0] === ax && prev[1] === ay && prev[2] === az) return;
    record.scale = Object.freeze([ax, ay, az]);
  }

  private isAuthoredCollider(entity: number, handle: number): boolean {
    return (
      !this.derivedColliderToShape.has(handle) &&
      this.terrainColliders.get(entity)?.collider !== handle
    );
  }

  private normalizeSourceOwnedTypeRejections(
    world: World,
    rejections: readonly SourceOwnedTypeRejection[],
  ): void {
    for (const rejection of rejections) {
      const normalized = world.set(rejection.entity, RigidBody, {
        type: RigidBodyTypeValue.static,
      });
      if (!normalized.ok) {
        const committed = this.derivedBodies.get(rejection.entity);
        if (committed?.candidateId === rejection.candidateId)
          this.rememberSourceOwnedTypeRefusal(
            rejection.entity,
            committed,
            rejection.requestedType,
            normalized.error,
          );
      }
    }
  }

  private replaceAuthoredColliders(
    entity: number,
    body: RapierRigidBody,
    descriptor: PhysicsSyncDescriptor,
    committed: DerivedBodyRecord | undefined,
    bodyType: RigidBodyType,
    record: PhysicsEntityRecord | undefined,
  ): ColliderSnapshot | undefined {
    const prepared =
      descriptor.collider === undefined
        ? undefined
        : authoredColliderDescription(
            this.rapierModule,
            descriptor.transform,
            descriptor.collider,
            bodyType,
            (input) => this.meshGeometry(input).native,
            (reason) => this.colliderFailure(reason),
          );
    const activeCollider = prepared === undefined ? undefined : descriptor.collider;
    const oldColliders = this.bodyColliders(body);
    if (prepared !== undefined && activeCollider !== undefined) {
      this.createAuthoredCollider(
        prepared.setDensity(
          committed?.massProperties?.mode === 'explicit' ? 0 : activeCollider.density,
        ),
        body,
        activeCollider,
      );
    }
    let removedAuthoredCollider = false;
    for (const collider of oldColliders) {
      if (!this.isAuthoredCollider(entity, collider.handle)) continue;
      this.retiredColliderOwners.set(collider.handle, entity);
      this.raw.removeCollider(collider, true);
      this.sharedGeometry?.detach(collider.handle);
      removedAuthoredCollider = true;
    }
    if (record !== undefined) record.authoredDensity = activeCollider?.density;
    if (activeCollider === undefined && removedAuthoredCollider)
      this.stopCollisionPairs(entity, { checkShared: true });
    return activeCollider;
  }

  private syncAuthoredEcsMutation(
    entity: number,
    descriptor: PhysicsSyncDescriptor,
    sourceOwnedTypeRejections?: SourceOwnedTypeRejection[],
  ): PhysicsSyncDescriptor {
    const body = this.bodyForEntity(entity);
    if (body === undefined) return descriptor;
    const RAPIER = this.rapierModule as RapierWorld;
    const committed = this.derivedBodies.get(entity);
    const requestedBodyType = rigidBodyTypeFromF32(descriptor.rigidBody.type);
    const bodyType = committed?.bodyType ?? requestedBodyType;
    if (committed?.sourceTransform !== undefined && requestedBodyType !== 'static') {
      body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      let targetRejections = sourceOwnedTypeRejections;
      if (targetRejections === undefined) {
        if (this.pendingSourceOwnedTypeRejections === undefined) {
          this.pendingSourceOwnedTypeRejections = [];
        }
        targetRejections = this.pendingSourceOwnedTypeRejections;
      }
      targetRejections.push({
        entity: entity as EntityHandle,
        candidateId: committed.candidateId,
        revision: committed.revision,
        requestedType: descriptor.rigidBody.type,
      });
      this.rememberSourceOwnedTypeRefusal(entity, committed, descriptor.rigidBody.type);
      // The rest of this sync pass must use the accepted pose owner too.
      return {
        ...descriptor,
        rigidBody: { ...descriptor.rigidBody, type: RigidBodyTypeValue.static },
      };
    }
    const record = this.entityMap.get(entity);
    const solverIterations = this.validateRigidBodyPolicy(descriptor.rigidBody, record?.canSleep);
    const activeCollider = this.replaceAuthoredColliders(
      entity,
      body,
      descriptor,
      committed,
      bodyType,
      record,
    );
    body.setBodyType(rapierBodyTypeFromString(RAPIER, bodyType), true);
    if (bodyType === 'static') {
      if (committed?.sourceTransform === undefined)
        this.syncAuthoredPose(entity, descriptor.transform, activeCollider, 'static');
    } else if (bodyType === 'kinematic') {
      this.syncAuthoredPose(entity, descriptor.transform, activeCollider, 'kinematic');
    } else {
      if (record !== undefined) record.additionalMass = Math.max(0, descriptor.rigidBody.mass);
      if (committed?.massProperties?.mode !== 'explicit') {
        this.restoreAutomaticMass(body, record?.additionalMass ?? 0);
        if (record !== undefined) record.automaticAdditionalMass = record.additionalMass;
      }
    }
    body.setGravityScale(descriptor.rigidBody.gravityScale, true);
    body.setLinearDamping(descriptor.rigidBody.linearDamping);
    body.setAngularDamping(descriptor.rigidBody.angularDamping);
    body.setAdditionalSolverIterations(solverIterations);
    body.enableCcd(Boolean(descriptor.rigidBody.ccdEnabled));
    this.syncBodyAxes(
      entity,
      body,
      Boolean(descriptor.rigidBody.lockRotation),
      descriptor.rigidBody.translationAxes ?? 7,
      descriptor.rigidBody.rotationAxes ?? 7,
    );
    if (committed?.massProperties?.mode === 'explicit')
      this.restoreCommittedMass(body, committed, 0);
    if (record !== undefined && committed?.sourceTransform === undefined)
      this.setEntityScale(record, descriptor.transform.scale);
    return descriptor;
  }

  private rememberSourceOwnedTypeRefusal(
    entity: number,
    committed: DerivedBodyRecord,
    requestedType: number,
    normalizationFailure?: unknown,
  ): void {
    const error = DerivedPhysicsError.from(
      'derived-candidate-invalid',
      {
        entity,
        candidateId: committed.candidateId,
        actual: requestedType,
        ...(normalizationFailure === undefined
          ? {}
          : { reason: errorMessage(normalizationFailure) }),
      },
      normalizationFailure === undefined ? undefined : { cause: normalizationFailure },
    );
    this.recordDerivedFailure(
      entity,
      committed.candidateId,
      committed.revision,
      error,
      'old-state-retained',
    );
  }

  private geometryOwner(): SharedCollisionGeometry {
    const assets = this.worldIdentity?.assets;
    if (assets === undefined)
      return this.colliderFailure('shared geometry requires a World asset owner');
    this.sharedGeometry ??= new SharedCollisionGeometry(
      assets,
      this.raw.colliders,
      this.rapierModule,
    );
    return this.sharedGeometry;
  }

  private removeTerrainCollider(entity: number): void {
    const previous = this.terrainColliders.get(entity);
    if (previous === undefined) return;
    const collider = this.raw.getCollider(previous.collider);
    if (collider !== null && collider !== undefined) this.raw.removeCollider(collider, false);
    this.sharedGeometry?.detach(previous.collider);
    this.terrainColliders.delete(entity);
  }

  private syncTerrain(world: World): void {
    if (this.terrainSync?.world !== world) {
      this.terrainSync = {
        world,
        sync: createTerrainHeightfieldSync(world, {
          remove: (entity) => this.removeTerrainCollider(entity),
          replace: (entity, asset) => {
            const body = this.bodyForEntity(entity);
            if (body === undefined) return;
            const previous = this.terrainColliders.get(entity);
            if (previous?.asset === asset && previous.body === body.handle) return;
            const owner = this.geometryOwner();
            const geometry = owner.prepare(asset, 'heightfield');
            const RAPIER = this.rapierModule;
            const desc = new RAPIER.ColliderDesc({
              type: 'shared',
              geometry: geometry.native,
              scale: { x: 1, y: 1, z: 1 },
            })
              .setDensity(0)
              .setFriction(0.5)
              .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
              .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL);
            const native = this.attachSharedCollider(desc, body, asset);
            this.removeTerrainCollider(entity);
            this.terrainColliders.set(entity, {
              asset,
              collider: native.handle,
              body: body.handle,
            });
          },
        }),
      };
    }
    this.terrainSync.sync();
  }
  private ensureSyncState(
    world: World,
    transformComponent: Component,
    globalTransformComponent: Component,
  ): PhysicsSyncState | undefined {
    const existing = this.syncState;
    if (
      existing !== undefined &&
      existing.world === world &&
      existing.transformComponent === transformComponent &&
      existing.globalTransformComponent === globalTransformComponent
    ) {
      return existing;
    }
    const created = createPhysicsSyncState(world, transformComponent, globalTransformComponent);
    if (created !== undefined) this.syncState = created;
    return created;
  }

  private applySyncUpdates(
    state: PhysicsSyncState,
    indices: number[],
    descriptors: (PhysicsSyncDescriptor | undefined)[],
  ): void {
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i] as number;
      const desc = descriptors[i];
      if (desc === undefined) state.accepted.delete(idx);
      else state.accepted.set(idx, desc);
    }
  }

  private commitSyncUpdates(
    state: PhysicsSyncState,
    firstUpdateIndex: number,
    firstUpdateDescriptor: PhysicsSyncDescriptor | undefined,
    updateIndices: number[] | undefined,
    updateDescriptors: (PhysicsSyncDescriptor | undefined)[] | undefined,
  ): void {
    if (updateIndices !== undefined) {
      this.applySyncUpdates(
        state,
        updateIndices,
        updateDescriptors as (PhysicsSyncDescriptor | undefined)[],
      );
    } else if (firstUpdateIndex >= 0) {
      if (firstUpdateDescriptor === undefined) state.accepted.delete(firstUpdateIndex);
      else state.accepted.set(firstUpdateIndex, firstUpdateDescriptor);
    }
  }

  /** @internal ECS system bridge; consumers should register PhysicsSyncBackend. */
  _syncFromEcs(
    world: World,
    transformComponent: Component,
    globalTransformComponent = world.components.resolve('GlobalTransform'),
  ): void {
    this.assertActive('syncFromEcs');
    this.contactDeltaTime = 0;
    this.bindWorldIdentity(world);
    this.staticResidency.validateSources(world);
    this.sharedGeometry?.adopt();
    if (globalTransformComponent === undefined) {
      this.syncTerrain(world);
      return;
    }
    const state = this.ensureSyncState(world, transformComponent, globalTransformComponent);
    if (state === undefined) return;

    const batch = state.projection.read();
    const configChanged = hasNonTransformProjectionChange(
      batch,
      transformComponent,
      globalTransformComponent,
    );
    let firstUpdateIndex = -1;
    let firstUpdateDescriptor: PhysicsSyncDescriptor | undefined;
    let updateIndices: number[] | undefined;
    let updateDescriptors: (PhysicsSyncDescriptor | undefined)[] | undefined;
    this.pendingSourceOwnedTypeRejections = undefined;
    let sourceOwnedTypeRejections: SourceOwnedTypeRejection[] | undefined;
    const indices = batch.indices;
    try {
      for (let i = 0; i < indices.length; i++) {
        const index = indices[i] as number;
        const entity = state.projection.entity(index);
        const previous = state.accepted.get(index);
        if (previous !== undefined && previous.entity !== entity)
          this.removeEntity(previous.entity);
        let nextDescriptor: PhysicsSyncDescriptor | undefined;
        if (entity === undefined) {
          if (previous === undefined) continue;
        } else {
          if (
            previous !== undefined &&
            this.tryFastSyncDynamicBody(state, entity, previous, configChanged)
          ) {
            continue;
          }
          const resident = this.staticResidency.reconcile(state.world, entity);
          const descriptor =
            resident !== undefined
              ? resident
              : this.reconcilePhysicsEntity(
                  state,
                  entity,
                  previous?.entity === entity ? previous : undefined,
                );
          if (descriptor === previous) continue;
          nextDescriptor = descriptor;
        }
        if (firstUpdateIndex < 0) {
          firstUpdateIndex = index;
          firstUpdateDescriptor = nextDescriptor;
        } else {
          if (updateIndices === undefined) {
            updateIndices = [firstUpdateIndex];
            updateDescriptors = [firstUpdateDescriptor];
          }
          pushSyncUpdate(updateIndices, updateDescriptors, index, nextDescriptor);
        }
      }
      batch.accept();
      this.commitSyncUpdates(
        state,
        firstUpdateIndex,
        firstUpdateDescriptor,
        updateIndices,
        updateDescriptors,
      );
      sourceOwnedTypeRejections = this.pendingSourceOwnedTypeRejections as
        | SourceOwnedTypeRejection[]
        | undefined;
    } finally {
      this.pendingSourceOwnedTypeRejections = undefined;
    }
    if (sourceOwnedTypeRejections !== undefined && sourceOwnedTypeRejections.length > 0) {
      this.normalizeSourceOwnedTypeRejections(world, sourceOwnedTypeRejections);
    }
    this.syncTerrain(world);
    this.deformables.sync(world, globalTransformComponent);
    this.joints.sync(world);
  }

  /**
   * Zero-allocation fast path for root, non-disabled dynamic bodies whose only
   * dirty component is Transform/GlobalTransform (typically written by
   * PhysicsWriteback) with unchanged scale.
   */
  private tryFastSyncDynamicBody(
    state: PhysicsSyncState,
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor,
    configChanged: boolean,
  ): boolean {
    if (
      previous.entity !== entity ||
      previous.rigidBody.type !== RigidBodyTypeValue.dynamic ||
      !this.entityMap.has(entity)
    )
      return false;
    if (
      (this.derivedBodies.size > 0 && this.derivedBodies.has(entity)) ||
      (this.solverAuthoredPoseChanges.size > 0 && this.solverAuthoredPoseChanges.has(entity)) ||
      this.staticResidency.owns(entity)
    )
      return false;
    if (!matchesUnchangedRootDynamic(state, entity, previous, configChanged)) return false;
    this.motionReadback.enroll(entity);
    return true;
  }
  /**
   * Remove an entity's cached KCC and unregister it from the Rapier world
   * (plan-strategy D-3). Idempotent — safe for entities that never moved.
   */
  removeKccController(entity: number): void {
    this.kccCache.removeFrom(this.raw, entity);
  }
  // ─── ECS→Rapier bridge (D-2) ──────────────────────────────────────────

  /** Create the native body once; later author edits use the incremental sync owner. */
  ensureBody(
    entity: number,
    transform: PhysicsTransform3D,
    rigidBody: PhysicsRigidBodyConfig,
    collider: ColliderSnapshot | undefined,
    enabled = true,
  ): void {
    this.assertActive('ensureBody');
    const solverIterations = this.validateRigidBodyPolicy(rigidBody);
    if (this.entityMap.has(entity)) return; // M1 idempotent guard (D-2)
    const RAPIER = this.rapierModule;
    const rbType = rigidBodyTypeFromF32(rigidBody.type);
    const prepared =
      collider === undefined
        ? undefined
        : authoredColliderDescription(
            RAPIER,
            transform,
            collider,
            rbType,
            (input) => this.meshGeometry(input).native,
            (reason) => this.colliderFailure(reason),
          );
    prepared?.setEnabled(enabled);
    let createdBody: RapierRigidBody | undefined;
    try {
      const canSleep = rigidBody.canSleep ?? true;
      const { desc } = configureRapierRigidBodyDesc(RAPIER.RigidBodyDesc, rigidBody);
      if (rbType === 'static') desc.setEnabled(enabled);
      desc
        .setTranslation(transform.position.x, transform.position.y, transform.position.z)
        .setRotation(transform.rotation);
      const additionalMass = rbType === 'dynamic' ? Math.max(0, rigidBody.mass) : 0;
      const body = this.raw.createRigidBody(desc);
      createdBody = body;
      body.setAdditionalSolverIterations(solverIterations);
      body.userData = entity;
      this.registerBody(
        entity,
        body.handle,
        additionalMass,
        prepared === undefined ? undefined : collider?.density,
      );
      this.syncBodyAxes(
        entity,
        body,
        Boolean(rigidBody.lockRotation),
        rigidBody.translationAxes ?? 7,
        rigidBody.rotationAxes ?? 7,
      );
      if (prepared !== undefined && collider !== undefined)
        this.createAuthoredCollider(prepared, body, collider);
      // Rapier defers descriptor additional mass, including when a collider is
      // already attached. Same-step impulses and derived admission must both see
      // the complete authored mass as soon as synchronization publishes the body.
      this.restoreAutomaticMass(body, additionalMass);
      const record = this.entityMap.get(entity);
      if (record !== undefined) {
        record.canSleep = canSleep;
        record.automaticAdditionalMass = record.additionalMass;
        this.setEntityScale(record, transform.scale);
      }
    } catch (cause) {
      try {
        this.cleanupCreatedBody(entity, createdBody, collider);
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          'native body creation and cleanup require rebuild',
        );
      }
      throw cause;
    }
  }
  private syncCharacterOrientationAndScale(
    entity: number,
    rotation: PhysicsTransform3D['rotation'] | undefined,
    scale: PhysicsTransform3D['scale'],
    scaledCollider: ColliderSnapshot | undefined,
  ): void {
    if (rotation === undefined && scaledCollider === undefined) return;
    const record = this.entityMap.get(entity);
    const body = this.bodyForEntity(entity);
    if (!record || !body) return;
    if (rotation !== undefined) {
      if (isFxp1World(this.raw)) {
        const n2 =
          rotation.x * rotation.x +
          rotation.y * rotation.y +
          rotation.z * rotation.z +
          rotation.w * rotation.w;
        const valid = n2 > 1e-12 && Number.isFinite(n2);
        const inv = valid ? 1 / Math.sqrt(n2) : 0;
        const qx = valid ? rotation.x * inv : 0;
        const qy = valid ? rotation.y * inv : 0;
        const qz = valid ? rotation.z * inv : 0;
        const qw = valid ? rotation.w * inv : 1;
        this.raw._setBodyRotationImmediateAndNext(body.slot, body.handle, qx, qy, qz, qw, true);
        rotateAttachedColliders3DScalars(body, qx, qy, qz, qw);
      } else {
        body.setNextKinematicRotation(rotation);
        body.setRotation(rotation, true);
        rotateAttachedColliders3D(body, rotation);
      }
      this.notifyMotion(entity, true);
    }
    if (scaledCollider !== undefined) {
      this.syncAuthoredColliderScale(entity, record, body, scale, scaledCollider);
    }
  }

  private syncAuthoredColliderScale(
    entity: number,
    record: PhysicsEntityRecord,
    body: RapierRigidBody,
    scale: PhysicsTransform3D['scale'],
    collider: ColliderSnapshot | undefined,
  ): void {
    this.setEntityScale(record, scale);
    if (collider === undefined) return;
    const scaleX = record.scale[0];
    const scaleY = record.scale[1];
    const scaleZ = record.scale[2];
    let rapierCollider: RapierCollider | undefined;
    for (let i = 0, n = body.numColliders(); i < n; i++) {
      const shape = body.collider(i);
      if (shape !== null && shape !== undefined && this.isAuthoredCollider(entity, shape.handle)) {
        rapierCollider = shape;
        break;
      }
    }
    if (!rapierCollider) return;
    switch (colliderShapeFromF32(collider.shape)) {
      case 'cuboid': {
        const x = Math.fround(collider.halfExtents[0] * scaleX);
        const y = Math.fround(collider.halfExtents[1] * scaleY);
        const z = Math.fround(collider.halfExtents[2] * scaleZ);
        const current = rapierCollider.halfExtents();
        if (current?.x !== x || current.y !== y || current.z !== z)
          rapierCollider.setHalfExtents({ x, y, z });
        break;
      }
      case 'sphere': {
        const radius = Math.fround(collider.radius * Math.max(scaleX, scaleY, scaleZ));
        if (rapierCollider.radius() !== radius) rapierCollider.setRadius(radius);
        break;
      }
      case 'cone':
      case 'cylinder':
      case 'capsule': {
        const halfHeight = Math.fround(collider.halfHeight * scaleY);
        const radius = Math.fround(collider.radius * Math.max(scaleX, scaleZ));
        if (rapierCollider.halfHeight() !== halfHeight) rapierCollider.setHalfHeight(halfHeight);
        if (rapierCollider.radius() !== radius) rapierCollider.setRadius(radius);
        break;
      }
      case 'convexHull':
      case 'trimesh':
        // Source and scale changes use the same staged authored replacement above.
        break;
    }
  }

  /**
   * Synchronize a static or kinematic body's Rapier pose and collider shape from
   * the resolved Transform pose. Dynamic bodies own their pose after creation.
   */
  syncAuthoredPose(
    entity: number,
    transform: PhysicsTransform3D,
    collider: ColliderSnapshot | undefined,
    bodyType: 'static' | 'kinematic',
  ): void {
    this.assertActive('syncAuthoredPose');
    const record = this.entityMap.get(entity);
    const body = this.bodyForEntity(entity);
    if (!record || !body) return;
    if (bodyType === 'static') {
      body.setTranslation(transform.position, true);
      body.setRotation(transform.rotation, true);
    } else {
      body.setNextKinematicTranslation(transform.position);
      body.setNextKinematicRotation(transform.rotation);
    }
    this.notifyMotion(entity, true);
    this.syncAuthoredColliderScale(entity, record, body, transform.scale, collider);
  }
  // ─── ECS integration helpers ───────────────────────────────────────────
  /**
   * Register an ECS entity with its Rapier body handle.
   */
  registerBody(
    entity: number,
    bodyHandle: number,
    additionalMass = 0,
    authoredDensity?: number,
  ): void {
    this.contactDeltaTime = 0;
    this.entityMap.set(entity, {
      generation: ++this.bodyGeneration,
      motionDiscontinuity: 0,
      bodyHandle,
      lockRotation: false,
      translationAxes: 7,
      rotationAxes: 7,
      scale: Object.freeze([1, 1, 1]),
      worldIdentity: this.worldIdentity,
      additionalMass: Math.max(0, additionalMass),
      automaticAdditionalMass: 0,
      authoredDensity:
        authoredDensity !== undefined && Number.isFinite(authoredDensity) && authoredDensity >= 0
          ? authoredDensity
          : undefined,
    });
    if (!this.derivedBodySources.has(entity)) {
      this.derivedBodySources.set(entity, { sourceKey: `entity:${entity}`, revision: 0 });
    }
    this.motionReadback.enroll(entity, true);
  }

  setKinematicPosition(entity: number, pos: { x: number; y: number; z: number }): void {
    this.assertActive('setKinematicPosition');
    const body = this.bodyForEntity(entity);
    if (!body) return;
    this.contactDeltaTime = 0;
    body.setNextKinematicTranslation({ x: pos.x, y: pos.y, z: pos.z });
    this.notifyMotion(entity, true);
  }
  /** Detached dynamic poses; unchanged sleeping bodies need no native reads. */
  writebackDynamicBodies(): BodyMotionWriteback[] {
    return this.motionReadback.writeback(this.raw, this.entityMap, this.rapierModule.RigidBodyType);
  }

  /** Zero-allocation packed [u32 entityKey, f32 px..qw] view for direct ECS SoA writeback. */
  writebackPackedPoses(): PackedPoseBuffer {
    return this.motionReadback.writebackPacked(
      this.raw,
      this.entityMap,
      this.rapierModule.RigidBodyType,
    );
  }

  removeEntity(entity: number): void {
    this.staticContactTransitions.forget(entity);

    if (this.solverPending) {
      this.solverRetiredEntities.add(entity);
      return;
    }
    const record = this.entityMap.get(entity);
    if (!record) return;
    const removedBody = this.bodyForEntity(entity);
    const removedColliders = removedBody === undefined ? [] : this.bodyColliders(removedBody);
    for (const candidate of this.derivedCandidates.values()) {
      if (
        candidate.input.entity === entity &&
        candidate.batch !== undefined &&
        (candidate.state === 'ready' || candidate.state === 'queued')
      )
        this.rejectPreparedCandidate(
          candidate,
          DerivedPhysicsError.from('derived-body-not-found', { entity }),
        );
    }
    this.retireEntityDerivedState(entity);
    this.removeKccController(entity); // D-3: clear cached KCC before body removal
    this.raw.removeRigidBody({ handle: record.bodyHandle } as RapierRigidBody);
    for (const collider of removedColliders) this.sharedGeometry?.detach(collider.handle);
    this.terrainColliders.delete(entity);
    this.entityMap.delete(entity);
    this.derivedBodySources.delete(entity);
  }
}

export function createRapier3DPhysicsWorld(
  rapier: Rapier3DModule,
  options: PhysicsOptions = {},
): RapierPhysicsWorld3D {
  return new RapierPhysicsWorld3D(rapier, options);
}

export function getRapierPhysicsWorld3D(world: World): RapierPhysicsWorld3D | undefined {
  if (!world.hasResource(PhysicsWorldResource)) return undefined;
  const physics = world.getResource(PhysicsWorldResource);
  return physics instanceof RapierPhysicsWorld3D ? physics : undefined;
}

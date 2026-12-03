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
import { type Vec3, vec3 } from '@forgeax/engine-math';
import {
  addCollisionPair,
  type BodyMassProperties,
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
  type ManagedJointBinding,
  type ManagedJointInput,
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  type MoveAndSlideOptions,
  type NativePhysicsStepTiming,
  PairIsolationError,
  type PairIsolationInput,
  type PairIsolationLease,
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
  snapshotCollisionPairs,
  unitPhysicsQuaternion,
  validateAdditionalSolverIterations,
  validateAsyncResultsInterpolation,
  validateManagedJoints,
  validateProfileNativeStepTimings,
  validateSolverIterations,
  writebackCollisionPairs,
} from '@forgeax/engine-physics';
import {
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
  readBodyMassProperties,
  readBodyPointVelocity,
  translateAttachedColliders3D,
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
import { type DerivedBodyRecord, derivedShapeHandles } from './derived-candidate-records.js';
import type { SourceOwnedTypeRejection } from './derived-collider.js';
import { RapierDerivedWorld } from './derived-world.js';
import {
  restoreStaticContactObservations,
  StaticContactTransitions,
} from './grouped-contact-events.js';
import { EMPTY_OVERLAPS, fixedFailure, publishSensorExits } from './native-query-operations.js';
import {
  errorMessage,
  type IsolatedPair,
  isMeshColliderShape,
  isolationKey,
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
  characterMovementDeltaTime,
  characterSynchronizationSource,
  createPhysicsSyncState,
  findSyncQueryRow,
  PHYSICS_DT_MAX,
  type PhysicsSyncDescriptor,
  type PhysicsSyncState,
  type PhysicsTransform3D,
  physicsRowIsStatic,
  physicsSourcePoseKey,
  readPhysicsSyncDescriptor,
  sameColliderScale,
  samePhysicsValue,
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

const EMPTY_CONTACT_OBSERVATIONS: readonly PhysicsContactObservation[] = Object.freeze([]);

// biome-ignore lint/suspicious/noExplicitAny: Rapier SoftBody tip API spans dynamic WASM bindings
type NativeSoftBody = any;

export class RapierPhysicsWorld3D extends RapierDerivedWorld implements PhysicsWorld {
  /** Rapier 3D World instance owning all bodies, colliders, and pipeline. */
  raw: RapierWorld;

  protected readonly rapierModule: Rapier3DModule;
  private readonly nativeStepTimingEnabled: boolean;
  private readonly nativeStepTimingListeners = new Set<(timing: NativePhysicsStepTiming) => void>();
  private nativeStepTimingIndex = 0;
  private isolationLeaseCount = 0;
  private readonly pairHooks = {
    filterContactPair: (a: number, b: number) =>
      this.colliderPairIsolated(a, b) ? null : this.rapierModule.SolverFlags.COMPUTE_IMPULSE,
    filterIntersectionPair: (a: number, b: number) => !this.colliderPairIsolated(a, b),
  };

  onBodyMotionChange(listener: (entity: number) => void): () => void {
    this.assertActive('onBodyMotionChange');
    return this.motionReadback.subscribe(listener);
  }

  private eventQueue: RapierEventQueue;

  /** Removed authored handles remain event-resolvable until the next native drain. */
  private readonly retiredColliderOwners = new Map<number, number>();
  private solverTimeSeconds = 0;
  private solverHostTimeAnchorSeconds = 0;
  private readonly asyncResultsInterpolation: boolean;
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

  /** @internal The App caller owns fixed-boundary source acceptance and its exact content guard. */
  _beginStaticResidency(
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
    this.bindIsolationWorld(world);
    return this.staticResidency.begin(world, members, guard, sourceParticipants);
  }

  /** @internal Owner facts used to settle frame-independent retirement. */
  _inspectStaticResidency() {
    return {
      ...this.staticResidency.inspect(),
      pendingContactPairs: this.staticContactTransitions.size,
    };
  }

  constructor(rapier: Rapier3DModule, options: PhysicsOptions = {}) {
    super();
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
    // biome-ignore lint/suspicious/noExplicitAny: Rapier EventQueue constructor comes from a namespace module
    this.eventQueue = new (rapier as any).EventQueue(true) as RapierEventQueue;
    this.currentGravity = { x: 0, y: -9.81, z: 0 };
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
    this.completeSolverTime(timestampSeconds, deltaTime);
    if (workerEvents === undefined) {
      // Rapier user forces persist until explicitly reset. All admitted forces
      // share this native accumulator and must expire even on a dry next step.
      for (const entity of this.forceAccumulatorBodies) {
        const body = this.bodyForEntity(entity);
        body?.resetForces(false);
        body?.resetTorques(false);
      }
    }
    this.forceAccumulatorBodies.clear();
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

  private validateIsolationEntity(world: World, entity: number): boolean {
    return (
      Number.isSafeInteger(entity) &&
      entity >= 0 &&
      entity <= 0xffffffff &&
      world.hasComponent(entity as EntityHandle, Entity)
    );
  }

  private isolationBodyReady(world: World, entity: number): PhysicsEntityRecord | undefined {
    const record = this.entityMap.get(entity);
    if (record?.worldIdentity !== world || world.hasComponent(entity as EntityHandle, Disabled))
      return undefined;
    const body = this.raw.getRigidBody(record.bodyHandle);
    return body?.isEnabled() &&
      body.numColliders() > 0 &&
      this.bodyColliders(body).some((collider) => collider.isEnabled())
      ? record
      : undefined;
  }

  acquirePairIsolation(input: PairIsolationInput): Result<PairIsolationLease, PairIsolationError> {
    const refuse = (
      code: PairIsolationError['code'],
      detail: { reason?: string; used?: number; limit?: number } = {},
    ) =>
      PairIsolationError.fail(code, { entityA: input.entityA, entityB: input.entityB, ...detail });
    const world = this.worldIdentity;
    if (world === undefined || input.worldIdentity !== world)
      return refuse('pair-isolation-world-mismatch');
    if (
      input.entityA === input.entityB ||
      !this.validateIsolationEntity(world, input.entityA) ||
      !this.validateIsolationEntity(world, input.entityB)
    )
      return refuse('pair-isolation-entity-invalid');
    if (this.disposed || this.recoveryBlocked())
      return refuse('pair-isolation-backend-unavailable');
    if (this.nativeExecuting || this.activeDerivedAdmission !== undefined)
      return refuse('pair-isolation-busy');
    const bodyA = this.isolationBodyReady(world, input.entityA),
      bodyB = this.isolationBodyReady(world, input.entityB);
    if (bodyA === undefined || bodyB === undefined)
      return refuse('pair-isolation-body-unavailable');
    const key = isolationKey(input.entityA, input.entityB);
    const existing = this.isolatedPairs.get(key);
    // Preflight is read-only; retiring stale references belongs to lifecycle sync.
    if (
      this.isolationLeaseCount >= 512 ||
      (existing === undefined && this.isolatedPairs.size >= 128)
    )
      return refuse(
        'pair-isolation-budget-exceeded',
        this.isolationLeaseCount >= 512
          ? { reason: 'leases', used: this.isolationLeaseCount, limit: 512 }
          : { reason: 'pairs', used: this.isolatedPairs.size, limit: 128 },
      );
    const pair = existing ?? {
      input: Object.freeze({ ...input }),
      generation: this.backendGeneration,
      bodyA,
      bodyB,
      leases: new Set<object>(),
    };
    const identity = {};
    const lease: PairIsolationLease = {
      release: () => {
        if (!pair.leases.has(identity) || this.isolatedPairs.get(key) !== pair)
          return ok(undefined);
        if (this.nativeExecuting || this.activeDerivedAdmission !== undefined)
          return refuse('pair-isolation-busy');
        pair.leases.delete(identity);
        this.isolationLeaseCount -= 1;
        if (pair.leases.size === 0) this.retireIsolatedPair(key, pair);
        return ok(undefined);
      },
    };
    pair.leases.add(identity);
    this.isolationLeaseCount += 1;
    if (existing === undefined) {
      this.contactDeltaTime = 0;
      this.isolatedPairs.set(key, pair);
      this.markPairPolicyDirty(input.entityA, bodyA);
      this.markPairPolicyDirty(input.entityB, bodyB);
    }
    return ok(lease);
  }

  private retireIsolatedPair(key: string, pair: IsolatedPair): void {
    this.contactDeltaTime = 0;
    this.isolationLeaseCount -= pair.leases.size;
    pair.leases.clear();
    this.isolatedPairs.delete(key);
    this.markPairPolicyDirty(pair.input.entityA, pair.bodyA);
    this.markPairPolicyDirty(pair.input.entityB, pair.bodyB);
  }

  private retireIsolatedPairsForEntity(entity: number): void {
    for (const [key, pair] of this.isolatedPairs)
      if (pair.input.entityA === entity || pair.input.entityB === entity)
        this.retireIsolatedPair(key, pair);
  }

  private clearPairIsolation(): void {
    for (const [key, pair] of this.isolatedPairs) this.retireIsolatedPair(key, pair);
  }

  private bindIsolationWorld(world: World): void {
    if (this.sharedGeometry !== undefined && this.sharedGeometry.owner !== world.assets)
      this.colliderFailure('a native shared geometry owner cannot move between asset realms');
    if (this.worldIdentity !== world) this.clearPairIsolation();
    this.worldIdentity = world;
  }

  private preparePairIsolation(refreshContacts: boolean): void {
    const world = this.worldIdentity;
    for (const [key, pair] of this.isolatedPairs) {
      if (
        pair.input.worldIdentity !== world ||
        pair.generation !== this.backendGeneration ||
        this.entityMap.get(pair.input.entityA) !== pair.bodyA ||
        this.entityMap.get(pair.input.entityB) !== pair.bodyB ||
        world === undefined ||
        !world.hasComponent(pair.input.entityA as EntityHandle, Entity) ||
        !world.hasComponent(pair.input.entityB as EntityHandle, Entity)
      )
        this.retireIsolatedPair(key, pair);
    }
    if (!refreshContacts) return;
    for (const [entity, record] of this.dirtyPairPolicies) {
      if (this.entityMap.get(entity) !== record) {
        this.dirtyPairPolicies.delete(entity);
        continue;
      }
      const body = this.raw.getRigidBody(record.bodyHandle);
      if (body === undefined || body === null) continue;
      for (const collider of this.bodyColliders(body)) {
        this.syncIsolationCollider(collider, entity);
        if (collider.isEnabled()) {
          // Mark position dirty without changing geometry or authored groups.
          // Rapier reruns narrow-phase filters for this collider on the next step.
          collider.setTranslation(collider.translation());
        }
      }
      body.wakeUp();
      if (this.dirtyPairPolicies.get(entity) === record) this.dirtyPairPolicies.delete(entity);
    }
  }

  private colliderPairIsolated(a: number, b: number): boolean {
    if (this.isolatedPairs.size === 0) return false;
    const entityA = this.isolationColliderOwners.get(a),
      entityB = this.isolationColliderOwners.get(b);
    return (
      entityA !== undefined &&
      entityB !== undefined &&
      this.isolatedPairs.has(isolationKey(entityA, entityB))
    );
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
      if (desc.bendEdges && desc.bendEdges.length >= 2) builder.setBendEdges?.(desc.bendEdges);
      if (desc.volumePreservation === true) builder.setVolumePreservation?.(true);
      return this.finishSoftBodyCreate(builder, desc, 'createTrimeshSoftBody');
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
      if (desc.volumePreservation === true) builder.setVolumePreservation?.(true);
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
    // biome-ignore lint/suspicious/noExplicitAny: SoftBodyDesc builder spans tip WASM bindings
    builder: any,
    desc: Parameters<typeof applyCommonSoftBodyBuilderOptions>[2] & {
      pinnedParticles?: readonly number[];
    },
    op: string,
  ): SoftBodyCreateResult {
    const invalid = (reason: string) =>
      err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
    applyCommonSoftBodyBuilderOptions(this.rapierModule, builder, desc);
    if (desc.pinnedParticles !== undefined) {
      if (
        !Array.isArray(desc.pinnedParticles) ||
        desc.pinnedParticles.some((i) => !Number.isInteger(i) || i < 0)
      )
        return invalid('pinnedParticles must be nonnegative integers');
      builder.setPinnedParticles?.(Uint32Array.from(desc.pinnedParticles));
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
      ? localPositionForWorld3D(ctx.world, entity as EntityHandle, target)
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
        this.preparePairIsolation(true);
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
          isolatedBodyPairs: [...this.isolatedPairs.values()].map(
            (pair) => [pair.bodyA.bodyHandle, pair.bodyB.bodyHandle] as const,
          ),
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
      this.nativeExecuting = true;
      this.preparePairIsolation(true);
      // biome-ignore lint/suspicious/noExplicitAny: Rapier World.step
      (this.raw as any).step(
        this.eventQueue,
        this.isolatedPairs.size === 0 ? undefined : this.pairHooks,
      );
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
        shapes?.some((shape) => derivedShapeHandles(shape).includes(collider.handle)),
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
      (body) => body.addForceAtPoint(toRapierVec3(input.forceN), toRapierVec3(input.pointM), true),
    );
  }

  applyBodyTorque(input: PhysicsBodyTorqueInput): Result<void, PhysicsFixedError> {
    return this.applyFixedBodyAction(
      input,
      finitePhysicsVector(input.torqueNm, 3),
      'torque must be a finite SI vector',
      (body) => body.addTorque(toRapierVec3(input.torqueNm), true),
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
    for (const handle of this.sensorColliderIdentities.keys()) {
      const collider = raw.getCollider(handle);
      if (collider == null || this.sensorIdentity(collider) === undefined)
        this.sensorColliderIdentities.delete(handle);
    }
    if (!hasSensors) {
      publishSensorExits(this.entityMap, this.completedSensorRosters, step);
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
    for (const entity of this.completedSensorRosters.keys())
      if (!this.entityMap.has(entity)) this.completedSensorRosters.delete(entity);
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
    restoreStaticContactObservations(
      this.staticContactTransitions,
      this.raw,
      this.fixedStep,
      (a, b) => addCollisionPair(this.collisionPairs, a, b),
      (handle) => this.derivedColliderToShape.get(handle)?.id,
      (observation, first, second) => this.recordContactObservation(observation, first, second),
      (event) => this.pushCollisionEvent(event),
    );
    this.retiredColliderOwners.clear();
  }

  private collectNativeCollisionEvents(
    workerEvents?: readonly (readonly [number, number, boolean])[],
  ): void {
    const addPair: (a: number, b: number) => boolean = (a, b) =>
      addCollisionPair(this.collisionPairs, a, b);
    const consume = (handle1: number, handle2: number, started: boolean) => {
      const a = this.colliderHandleToEntity(handle1);
      const b = this.colliderHandleToEntity(handle2);
      const shapeA = this.derivedColliderToShape.get(handle1);
      const shapeB = this.derivedColliderToShape.get(handle2);
      const grouped =
        this.groupedContactEvents.active || shapeA?.grouped || shapeB?.grouped
          ? this.groupedContactEvents.consume(
              handle1,
              handle2,
              started,
              a === undefined ? undefined : { entity: a, ...shapeA },
              b === undefined ? undefined : { entity: b, ...shapeB },
            )
          : false;
      if (a === undefined || b === undefined) return;
      const shapes = {
        ...(shapeA === undefined ? {} : { shapeA: shapeA.id }),
        ...(shapeB === undefined ? {} : { shapeB: shapeB.id }),
      };
      const phase = started ? ('started' as const) : ('stopped' as const);
      if (!grouped)
        this.recordContactObservation(
          { phase, fixedStep: this.fixedStep, entityA: a, entityB: b, ...shapes },
          handle1,
          handle2,
        );
      const changed = started
        ? addPair(a, b)
        : this.collisionPairs.get(a)?.has(b) === true &&
          !this.bodiesShareCollision(a, b) &&
          this.removePair(a, b);
      if (!changed) return;
      this.pushCollisionEvent({
        type: phase,
        entityA: a,
        entityB: b,
        fixedStep: this.fixedStep,
        ...shapes,
      });
    };
    if (workerEvents === undefined) this.eventQueue.drainCollisionEvents(consume);
    else for (const [a, b, started] of workerEvents) consume(a, b, started);
    this.groupedContactEvents.drain(this.fixedStep, (observation, a, b) =>
      this.recordContactObservation(observation, a, b),
    );
    this.retiredColliderOwners.clear();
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

  /**
   * Write the current overlap set into each entity's `CollidingEntities`
   * component (entities that carry it). Called by the PhysicsCollisionSync
   * system after writeback. Entities with no current overlaps get an empty set,
   * so a Core that the player has left clears correctly. Only entities that own
   * a CollidingEntities component are written (others are skipped).
   */
  writebackCollidingEntities(world: World, collidingComponent: Component): void {
    writebackCollisionPairs(this.collisionPairs, world, collidingComponent);
  }

  drainCollisionEvents(): Rapier3DCollisionEvent[] {
    return this.pendingCollisionEvents.splice(0);
  }

  getCollisionPairs(): Map<number, Set<number>> {
    return snapshotCollisionPairs(this.collisionPairs);
  }

  getCollisionEventHistory(): readonly Rapier3DCollisionEvent[] {
    return [...this.collisionEventHistory];
  }

  /** Immutable detached contact publication; no Rapier manifolds or handles escape. */
  getContactObservations(): readonly PhysicsContactObservation[] {
    if (this.recoveryBlocked()) return EMPTY_CONTACT_OBSERVATIONS;
    this.derivedContactPublication ??= Object.freeze([...this.derivedContacts]);
    return this.derivedContactPublication;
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

  /** Conservative completed-step contact prefilter without detached manifold publication. */
  hasManagedContactPair(entity: number, other: number): boolean | undefined {
    if (!this.currentContactStepAvailable()) return undefined;
    if (!this.entityMap.has(entity) || !this.entityMap.has(other)) return undefined;
    // Event membership can admit a pair cheaply. Its absence cannot reject raw
    // native colliders: those may not emit events, so consult native adjacency.
    return (
      this.collisionPairs.get(entity)?.has(other) === true ||
      this.bodiesShareCollision(entity, other)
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

  getCurrentContactNeighborsBatch(
    requests: Parameters<NonNullable<PhysicsWorld['getCurrentContactNeighborsBatch']>>[0],
  ): Result<readonly PhysicsContactNeighborsSnapshot[], ManagedPhysicsFailure> {
    return readContactNeighborsBatch(this.contactQueryHost(), requests);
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
    return this.bodyActivation(entity, 'wake');
  }

  sleepBody(entity: number): Result<void, ManagedPhysicsFailure> {
    return this.bodyActivation(entity, 'sleep');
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

  private bodyActivation(
    entity: number,
    command: 'wake' | 'sleep',
  ): Result<void, ManagedPhysicsFailure> {
    const result = this.withManagedBody(
      entity,
      `body ${command} requires a healthy PhysicsWorld outside native execution and admission`,
      (body) => {
        this.contactDeltaTime = 0;
        if (command === 'wake') body.wakeUp();
        else body.sleep();
        return ok(undefined);
      },
    );
    if (result.ok) this.motionReadback.notify(entity);
    return result;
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
      }
      let active = true;
      return ok({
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

  getBodyMassProperties(entity: number): Result<BodyMassProperties, ManagedPhysicsFailure> {
    this.assertActive('getBodyMassProperties');
    return this.withManagedBody(entity, undefined, readBodyMassProperties);
  }

  getBodyPointVelocity(
    entity: number,
    point: PhysicsVector,
  ): Result<PhysicsVector, ManagedPhysicsFailure> {
    this.assertActive('getBodyPointVelocity');
    return this.withManagedBody(entity, undefined, (body) => readBodyPointVelocity(body, point));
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

  private mutateDynamicBody(
    entity: number,
    operation: string,
    valid: boolean,
    invalidReason: string,
    apply: (body: RapierRigidBody) => void,
    checkPending = false,
  ): Result<void, ManagedPhysicsFailure> {
    if (checkPending) {
      const pending = this.pendingManagedMutation(operation);
      if (pending) return err(pending);
    }
    this.assertActive(operation);
    return this.withManagedBody(entity, undefined, (body) => {
      if (!isRigidDynamic(body) || !valid) return ManagedPhysicsError.invalidMotion(invalidReason);
      this.contactDeltaTime = 0;
      apply(body);
      this.motionReadback.notify(entity);
      return ok(undefined);
    });
  }

  applyBodyImpulse(entity: number, impulse: PhysicsVector): Result<void, ManagedPhysicsFailure> {
    return this.mutateDynamicBody(
      entity,
      'applyBodyImpulse',
      finitePhysicsVector(impulse, 3),
      'finite impulse and dynamic body required',
      (body) => body.applyImpulse(toRapierVec3(impulse), true),
      true,
    );
  }

  applyBodyImpulseAtPoint(
    entity: number,
    impulse: PhysicsVector,
    point: PhysicsVector,
  ): Result<void, ManagedPhysicsFailure> {
    return this.mutateDynamicBody(
      entity,
      'applyBodyImpulseAtPoint',
      finitePhysicsVector(impulse, 3) && finitePhysicsVector(point, 3),
      'finite impulse, finite world-space point and dynamic body required',
      (body) => body.applyImpulseAtPoint(toRapierVec3(impulse), toRapierVec3(point), true),
    );
  }

  applyBodyAngularImpulse(
    entity: number,
    impulse: PhysicsVector,
  ): Result<void, ManagedPhysicsFailure> {
    return this.mutateDynamicBody(
      entity,
      'applyBodyAngularImpulse',
      finitePhysicsVector(impulse, 3),
      'finite angular impulse and dynamic body required',
      (body) => body.applyTorqueImpulse(toRapierVec3(impulse), true),
    );
  }

  getKinematicControllerStates(): readonly Rapier3DKinematicControllerState[] {
    return this.kccCache.states();
  }

  dispose(): void {
    if (this.disposed) return;
    this.assertCommittedReadable('dispose');
    this.deformables.dispose();
    this.solverWorker?.dispose();
    this.solverParticipants.dispose();
    this.solverPending = false;
    this.nativeExecuting = false;
    this.assertActive('dispose');
    this.clearPairIsolation();
    this.invalidateDerivedShapeCandidates('physics-dispose');
    for (const collection of [
      this.motionReadback,
      this.isolationColliderOwners,
      this.derivedCandidates,
      this.pendingDerivedCandidates,
      this.derivedBodies,
      this.derivedBodySources,
      this.derivedPublications,
      this.derivedFailures,
      this.derivedConstraints,
      this.derivedPoisonedEntities,
      this.derivedColliderToShape,
      this.groupedContactEvents,
      this.terrainColliders,
      this.nativeStepTimingListeners,
      this.staticContactTransitions,
      this.entityMap,
      this.dirtyPairPolicies,
      this.collisionPairs,
      this.retiredColliderOwners,
      this.kccCache,
    ])
      collection.clear();
    this.derivedContacts.length = 0;
    this.retiredDerivedBodies.length = 0;
    this.pendingCollisionEvents.length = 0;
    this.collisionEventHistory.length = 0;
    this.derivedContactPublication = undefined;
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
    this.bindIsolationWorld(world);
  }

  /** Release the persistent ECS readers owned by one system registration. */
  clearEcsContext(world: World): void {
    this.staticResidency.detach(world);
    this.assertActive('clearEcsContext');
    this.contactDeltaTime = 0;
    if (this.worldIdentity === world) this.clearPairIsolation();
    if (this.syncState?.world === world) this.syncState = undefined;
    if (this.terrainSync?.world === world) this.terrainSync = undefined;
    if (this.moveContext?.world === world) this.moveContext = undefined;
    if (this.worldIdentity === world) this.worldIdentity = undefined;
  }

  moveAndSlide(entity: number, desiredDelta: Vec3, options?: MoveAndSlideOptions): Vec3 {
    this.assertActive('moveAndSlide');
    const deltaTime = characterMovementDeltaTime(options);
    this.contactDeltaTime = 0;
    if (this.recoveryBlocked())
      throw DerivedPhysicsError.from('derived-recovery-invalid', { entity });
    this.preparePairIsolation(false);
    return this.withNativeExecution(() =>
      this.computeMove(entity, desiredDelta, options, deltaTime),
    );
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
  ): Vec3 {
    const RAPIER = this.rapierModule;
    const body = requireCharacterBody(entity, this.bodyForEntity(entity), RAPIER);
    const collider = body.collider(0); // D-4: zero-schema reverse lookup

    // ── Read CharacterController tuning + lazily build/configure the KCC ──
    const cc = readCharacterController(this.moveContext?.world, entity);
    const ctrl = this.kccCache.configure(
      this.raw,
      entity,
      cc,
      deltaTime !== 0 && options?.applyImpulsesToDynamicBodies !== false,
    );

    const delta = toRapierVec3(desiredDelta);
    // The KCC consumes producer time synchronously under the native-execution
    // guard. Default live calls leave its World timestep untouched.
    const timestep = deltaTime === undefined ? 0 : this.raw.timestep;
    try {
      if (deltaTime !== undefined) this.raw.timestep = deltaTime;
      ctrl.computeColliderMovement(
        collider,
        delta,
        RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
        collider.collisionGroups(),
        // biome-ignore lint/suspicious/noExplicitAny: Rapier Collider in filter predicate
        (other: any) =>
          this.isolationColliderOwners.get(other.handle) !== entity &&
          !this.colliderPairIsolated(collider.handle, other.handle),
      );
    } finally {
      if (deltaTime !== undefined) this.raw.timestep = timestep;
    }

    // ── Step 2/3: read corrected movement + grounded ──
    const movement = ctrl.computedMovement() as { x: number; y: number; z: number };
    const grounded = ctrl.computedGrounded() as boolean;

    // ── Write back: push the kinematic body + ECS Transform + grounded ──
    const t = body.translation();
    const next = { x: t.x + movement.x, y: t.y + movement.y, z: t.z + movement.z };
    // setNextKinematicTranslation feeds the physics step pipeline; setTranslation
    // advances the body + its collider immediately so consecutive moveAndSlide
    // calls (without an intervening world.step) see the updated pose for the next
    // collision solve + grounded check. The query structures are refreshed so the
    // next computeColliderMovement reads the new position.
    body.setNextKinematicTranslation(next);
    body.setTranslation(next, true);
    // Translation-only KCC motion preserves each collider's parent-local pose.
    // Update this body's colliders directly instead of repeatedly propagating
    // the accumulating modified-body roster for every character in the frame.
    translateAttachedColliders3D(body, movement);

    const ctx = this.moveContext;
    if (ctx) {
      // D-6: writeback Result ignored — entry checks already guard liveness.
      ctx.world
        .set(entity as EntityHandle, ctx.transform, {
          pos: localPositionForWorld3D(ctx.world, entity as EntityHandle, next),
        })
        .unwrap();
      // An unchanged flag skips the checked write; the row already holds `grounded`.
      if (cc.grounded !== grounded)
        ctx.world.set(entity as EntityHandle, CharacterController, { grounded });
    }

    return vec3.create(movement.x, movement.y, movement.z);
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

  private reconcilePhysicsEntity(
    state: PhysicsSyncState,
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor | undefined,
    sourceOwnedTypeRejections: SourceOwnedTypeRejection[],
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

    let descriptor = readPhysicsSyncDescriptor(row, state, previous);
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
        !samePhysicsValue(previous?.rigidBody, descriptor.rigidBody))
    ) {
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
      samePhysicsValue(previous?.transform, descriptor.transform) &&
      !(previous?.hasCharacterController && !descriptor.hasCharacterController)
    ) {
      return descriptor;
    }

    // Translation and rotation do not change primitive geometry. Rewriting the
    // dimensions marks Rapier's shape dirty and discards retained contact work.
    const scaledCollider = samePhysicsValue(previous?.transform.scale, descriptor.transform.scale)
      ? undefined
      : descriptor.collider;
    const bodyType =
      this.derivedBodies.get(entity)?.bodyType ?? rigidBodyTypeFromF32(descriptor.rigidBody.type);
    if (bodyType === 'static') {
      if (this.derivedBodies.get(entity)?.sourceTransform === undefined)
        this.syncAuthoredPose(entity, descriptor.transform, scaledCollider, 'static');
    } else if (bodyType === 'kinematic' && !descriptor.hasCharacterController) {
      this.syncAuthoredPose(entity, descriptor.transform, scaledCollider, 'kinematic');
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
    record.scale = Object.freeze([Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)]);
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
      const collider = this.createAuthoredCollider(
        prepared.setDensity(
          committed?.massProperties?.mode === 'explicit' ? 0 : activeCollider.density,
        ),
        body,
        activeCollider,
      );
      this.syncIsolationCollider(collider, entity);
    }
    let removedAuthoredCollider = false;
    for (const collider of oldColliders) {
      if (!this.isAuthoredCollider(entity, collider.handle)) continue;
      this.retiredColliderOwners.set(collider.handle, entity);
      this.isolationColliderOwners.delete(collider.handle);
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
    sourceOwnedTypeRejections: SourceOwnedTypeRejection[],
  ): PhysicsSyncDescriptor {
    const body = this.bodyForEntity(entity);
    if (body === undefined) return descriptor;
    const RAPIER = this.rapierModule as RapierWorld;
    const committed = this.derivedBodies.get(entity);
    const requestedBodyType = rigidBodyTypeFromF32(descriptor.rigidBody.type);
    const bodyType = committed?.bodyType ?? requestedBodyType;
    if (committed?.sourceTransform !== undefined && requestedBodyType !== 'static') {
      body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      sourceOwnedTypeRejections.push({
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
    this.isolationColliderOwners.delete(previous.collider);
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
              .setActiveHooks(
                RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS |
                  RAPIER.ActiveHooks.FILTER_INTERSECTION_PAIRS,
              )
              .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL);
            const native = this.attachSharedCollider(desc, body, asset);
            this.removeTerrainCollider(entity);
            this.terrainColliders.set(entity, {
              asset,
              collider: native.handle,
              body: body.handle,
            });
            this.isolationColliderOwners.set(native.handle, entity);
          },
        }),
      };
    }
    this.terrainSync.sync();
  }
  /** @internal ECS system bridge; consumers should register PhysicsSyncBackend. */
  _syncFromEcs(
    world: World,
    transformComponent: Component,
    globalTransformComponent = world.components.resolve('GlobalTransform'),
  ): void {
    this.assertActive('syncFromEcs');
    this.contactDeltaTime = 0;
    this.bindIsolationWorld(world);
    this.staticResidency.validateSources(world);
    this.sharedGeometry?.adopt();
    if (globalTransformComponent === undefined) {
      this.syncTerrain(world);
      return;
    }
    let state = this.syncState;
    if (
      state === undefined ||
      state.world !== world ||
      state.transformComponent !== transformComponent ||
      state.globalTransformComponent !== globalTransformComponent
    ) {
      state = createPhysicsSyncState(world, transformComponent, globalTransformComponent);
      if (state === undefined) return;
      this.syncState = state;
    }

    const batch = state.projection.read();
    const updates: { index: number; descriptor: PhysicsSyncDescriptor | undefined }[] = [];
    const sourceOwnedTypeRejections: SourceOwnedTypeRejection[] = [];
    for (const index of batch.indices) {
      const entity = state.projection.entity(index);
      const previous = state.accepted.get(index);
      if (previous !== undefined && previous.entity !== entity) this.removeEntity(previous.entity);
      if (entity === undefined) {
        updates.push({ index, descriptor: undefined });
        continue;
      }
      const descriptor =
        this.staticResidency.reconcile(state.world, entity) ??
        this.reconcilePhysicsEntity(
          state,
          entity,
          previous?.entity === entity ? previous : undefined,
          sourceOwnedTypeRejections,
        );
      updates.push({ index, descriptor });
    }
    batch.accept();
    for (const { index, descriptor } of updates) {
      if (descriptor === undefined) state.accepted.delete(index);
      else state.accepted.set(index, descriptor);
    }
    this.normalizeSourceOwnedTypeRejections(world, sourceOwnedTypeRejections);
    this.syncTerrain(world);
    this.deformables.sync(world, globalTransformComponent);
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
      const desc = (
        rbType === 'dynamic'
          ? RAPIER.RigidBodyDesc.dynamic()
          : rbType === 'static'
            ? RAPIER.RigidBodyDesc.fixed().setEnabled(enabled)
            : RAPIER.RigidBodyDesc.kinematicPositionBased()
      )
        .setTranslation(transform.position.x, transform.position.y, transform.position.z)
        .setRotation(transform.rotation)
        .setLinearDamping(rigidBody.linearDamping)
        .setAngularDamping(rigidBody.angularDamping)
        .setGravityScale(rigidBody.gravityScale)
        .setCanSleep(canSleep);
      const additionalMass = rbType === 'dynamic' ? Math.max(0, rigidBody.mass) : 0;
      if (additionalMass > 0) desc.setAdditionalMass(additionalMass);
      if (rigidBody.ccdEnabled) desc.setCcdEnabled(true);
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
        this.syncIsolationCollider(this.createAuthoredCollider(prepared, body, collider), entity);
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
    this.setEntityScale(record, transform.scale);
    const [scaleX, scaleY, scaleZ] = record.scale;
    if (collider === undefined) return;
    const rapierCollider = this.bodyColliders(body).find((shape) =>
      this.isAuthoredCollider(entity, shape.handle),
    );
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
    this.retireIsolatedPairsForEntity(entity);
    const oldBody = this.bodyForEntity(entity);
    if (oldBody !== undefined)
      for (const collider of this.bodyColliders(oldBody))
        this.isolationColliderOwners.delete(collider.handle);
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
      // `ensureBody` registers before its authored collider is attached.
      // Rapier recomputes the body from that collider and clears the
      // descriptor-only additional mass, so the native baseline is zero.
      // A later automatic derived admission records the actual additional
      // contribution after it has been applied. Keeping this separate from
      // `additionalMass` lets rollback restore native state rather than an
      // authored value that Rapier has not applied yet.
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
    const body = this.raw.getRigidBody(bodyHandle);
    if (body !== undefined && body !== null)
      for (const collider of this.bodyColliders(body)) this.syncIsolationCollider(collider, entity);
    this.motionReadback.notify(entity);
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

  removeEntity(entity: number): void {
    this.staticContactTransitions.forget(entity);

    if (this.solverPending) {
      this.solverRetiredEntities.add(entity);
      return;
    }
    this.groupedContactEvents.removeEntity(entity);
    this.retireIsolatedPairsForEntity(entity);
    const record = this.entityMap.get(entity);
    if (!record) return;
    const removedBody = this.bodyForEntity(entity);
    const removedColliders = removedBody === undefined ? [] : this.bodyColliders(removedBody);
    for (const collider of removedColliders) this.isolationColliderOwners.delete(collider.handle);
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
    this.dirtyPairPolicies.delete(entity);
    this.derivedBodySources.delete(entity);
    this.motionReadback.notify(entity);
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

export function requireRapierPhysicsWorld3D(world: World): RapierPhysicsWorld3D {
  const physics = getRapierPhysicsWorld3D(world);
  if (physics === undefined) throw new TypeError('The World uses a different physics backend');
  return physics;
}

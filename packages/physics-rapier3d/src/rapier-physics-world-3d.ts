import {
  type Component,
  componentDefinition,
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
  type CharacterControllerData,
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
  type PhysicsQuaternion,
  PhysicsQueryError,
  type PhysicsQueryFailure,
  type PhysicsSensorOverlap,
  type PhysicsSensorOverlaps,
  type PhysicsSweepQuery,
  type PhysicsVector,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  rigidBodyTypeFromF32,
  type ShapeSweepQuery,
  type ShapeSweepResult,
  type SphereSweepQuery,
  type SphereSweepResult,
  type SweepShape,
  snapshotCollisionPairs,
  unitPhysicsQuaternion,
  validateAdditionalSolverIterations,
  validateAsyncResultsInterpolation,
  validateManagedJoints,
  validateProfileNativeStepTimings,
  validateShapeSweepQuery,
  validateSolverIterations,
  validateSphereSweepQuery,
  writebackCollisionPairs,
} from '@forgeax/engine-physics';
import { err, ok, type Result, type RigidBodyType, unpackSlot } from '@forgeax/engine-types';
import type { ColliderDesc, Collider as RapierCollider } from '../pkg/rapier.mjs';
import { authoredColliderDescription } from './authored-collider-description.js';
import { authoredColliderChanged } from './authored-entity-operations.js';
import {
  type BodyActivationCommand,
  changeBodyActivation,
  readBodyConstraintCount,
} from './body-activation.js';
import { validateBodyAxes } from './body-axis-locks.js';
import { getBodyMassProperties, getBodyPointVelocity } from './body-mass-query.js';
import { writeNativeBodyMotion } from './body-motion.js';
import type { BodyMotionWriteback } from './body-motion-readback.js';
import { localPositionForWorld3D, translateAttachedColliders3D } from './body-pose.js';
import { applyKccTuning } from './character-controller-tuning.js';
import {
  characterMovementDeltaTime,
  characterSynchronizationSource,
  requireCharacterBody,
} from './character-motion.js';
import { readContactObservation } from './contact-observation.js';
import {
  currentContactOwner,
  queryContactManifolds,
  readContactNeighborSnapshot,
  readContactNeighborsBatch,
  readContactQuery,
} from './contact-query.js';
import { type DerivedBodyRecord, derivedShapeHandles } from './derived-candidate-records.js';
import { RapierDerivedWorld } from './derived-world.js';
import { createManagedJointData } from './managed-joint-data.js';
import {
  restoreStaticContactObservations,
  StaticContactTransitions,
} from './native-body-contacts.js';
import {
  type CompletedSensorStep,
  EMPTY_OVERLAPS,
  fixedFailure,
  publishSensorExits,
  retireRemovedPhysicsEntity,
} from './native-query-operations.js';
import {
  type IsolatedPair,
  isolationKey,
  type Rapier3DCollisionEvent,
  type Rapier3DKinematicControllerState,
  type RapierEventQueue,
  type RapierRigidBody,
  type RapierWorld,
} from './physics-entity-records.js';
import {
  createPhysicsSyncState,
  PHYSICS_DT_MAX,
  type PhysicsSyncDescriptor,
  type PhysicsSyncQueryRow,
  type PhysicsSyncState,
  type PhysicsTransform3D,
  physicsRowIsStatic,
  physicsSourcePoseKey,
  readPhysicsSyncDescriptor,
  sameColliderScale,
  samePhysicsValue,
} from './physics-sync-descriptor.js';
import { sweepNativeShape } from './shape-sweep-query.js';
import { SharedCollisionGeometry } from './shared-collision-geometry.js';
import { SolverParticipants } from './solver-participants.js';
import { SolverWorkerDriver } from './solver-worker-driver.js';
import type { SourceOwnedTypeRejection } from './source-owned-shape.js';
import {
  StaticPhysicsResidency,
  StaticResidencyError,
  type StaticResidentMember,
} from './static-residency.js';
import type { Rapier3DModule } from './wasm-loader.js';

const EMPTY_CONTACT_OBSERVATIONS: readonly PhysicsContactObservation[] = Object.freeze([]);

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
  protected readonly solverRetiredEntities = new Set<number>();
  private readonly solverRetiredJoints = new Set<number>();
  private readonly solverAuthoredPoseChanges = new Set<number>();
  private solverSourcePoses = new Map<number, string>();
  private bodyGeneration = 0;
  private colliderGeneration = 0;
  protected readonly completedSensorRosters = new Map<number, PhysicsSensorOverlaps>();
  protected completedSensorStep: CompletedSensorStep | undefined;
  private readonly forceAccumulatorBodies = new Set<number>();

  private currentGravity: { x: number; y: number; z: number };

  /**
   * Lazily-built Rapier KinematicCharacterController per character entity
   * (plan-strategy D-1/D-3). `moveAndSlide` creates one on first call; the
   * `Collider.onRemove` hook (registerPhysicsSystems) clears it on despawn.
   * Public so AC-11 despawn tests can assert `kccCache.size === 0`.
   */
  // biome-ignore lint/suspicious/noExplicitAny: Rapier KinematicCharacterController from dynamic module
  readonly kccCache = new Map<number, any>();

  private readonly kccOffsets = new Map<number, number>();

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
  protected readonly staticResidency = new StaticPhysicsResidency({
    check: () => this.assertActive('staticResidency'),
    exclusive: (run) => {
      this.nativeExecuting = true;
      try {
        return run();
      } finally {
        this.nativeExecuting = false;
      }
    },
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
      for (const other of [...(this.collisionPairs.get(entity) ?? [])]) {
        this.staticContactTransitions.remember(entity, other);
        if (this.removePair(entity, other))
          this.pushCollisionEvent({ type: 'stopped', entityA: entity, entityB: other });
      }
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
    const raw = this.raw;
    let timing: NativePhysicsStepTiming;
    try {
      timing = Object.freeze({
        nativeStepIndex,
        fixedStep: this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1,
        deltaSeconds,
        timingMs: Object.freeze({
          step: raw.timingStep(),
          userChanges: raw.timingUserChanges(),
          islandConstruction: raw.timingIslandConstruction(),
          broadPhase: raw.timingBroadPhase(),
          narrowPhase: raw.timingNarrowPhase(),
          collisionDetection: raw.timingCollisionDetection(),
          solver: raw.timingSolver(),
          velocityAssembly: raw.timingVelocityAssembly(),
          velocityResolution: raw.timingVelocityResolution(),
          velocityUpdate: raw.timingVelocityUpdate(),
          velocityWriteback: raw.timingVelocityWriteback(),
          ccd: raw.timingCcd(),
          ccdToiComputation: raw.timingCcdToiComputation(),
          ccdBroadPhase: raw.timingCcdBroadPhase(),
          ccdNarrowPhase: raw.timingCcdNarrowPhase(),
          ccdSolver: raw.timingCcdSolver(),
        }),
      });
    } catch {
      // A broken diagnostic getter cannot turn an already successful native step into failure.
      return;
    }
    const listeners = [...this.nativeStepTimingListeners];
    for (const listener of listeners) {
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

  acquirePairIsolation(input: PairIsolationInput): Result<PairIsolationLease, PairIsolationError> {
    const refuse = (
      code: PairIsolationError['code'],
      expected: string,
      hint: string,
      detail: { reason?: string; used?: number; limit?: number } = {},
    ) =>
      err(
        new PairIsolationError(code, expected, hint, {
          entityA: input.entityA,
          entityB: input.entityB,
          ...detail,
        }),
      );
    if (this.worldIdentity === undefined || input.worldIdentity !== this.worldIdentity)
      return refuse(
        'pair-isolation-world-mismatch',
        'the currently attached ECS World',
        'use the PhysicsWorld attached to the supplied World',
      );
    const world = this.worldIdentity;
    if (
      !Number.isSafeInteger(input.entityA) ||
      !Number.isSafeInteger(input.entityB) ||
      input.entityA < 0 ||
      input.entityB < 0 ||
      input.entityA > 0xffffffff ||
      input.entityB > 0xffffffff ||
      input.entityA === input.entityB ||
      !world.hasComponent(input.entityA as EntityHandle, Entity) ||
      !world.hasComponent(input.entityB as EntityHandle, Entity)
    )
      return refuse(
        'pair-isolation-entity-invalid',
        'two distinct live complete entity handles',
        'resolve the current physics entities in the owning World',
      );
    if (this.disposed || this.recoveryBlocked())
      return refuse(
        'pair-isolation-backend-unavailable',
        'a healthy live physics backend',
        'rebuild and attach a healthy PhysicsWorld',
      );
    if (this.nativeExecuting || this.activeDerivedAdmission !== undefined)
      return refuse(
        'pair-isolation-busy',
        'physics outside native execution and paired admission',
        'acquire between completed physics operations',
      );
    const bodyA = this.entityMap.get(input.entityA),
      bodyB = this.entityMap.get(input.entityB);
    if (
      world.hasComponent(input.entityA as EntityHandle, Disabled) ||
      world.hasComponent(input.entityB as EntityHandle, Disabled)
    )
      return refuse(
        'pair-isolation-body-unavailable',
        'two enabled ECS bodies',
        'enable and sync both bodies before acquiring',
      );
    for (const record of [bodyA, bodyB]) {
      const body = record === undefined ? undefined : this.raw.getRigidBody(record.bodyHandle);
      if (
        record?.worldIdentity !== world ||
        body === undefined ||
        body === null ||
        !body.isEnabled() ||
        body.numColliders() === 0 ||
        !this.bodyColliders(body).some((collider) => collider.isEnabled())
      )
        return refuse(
          'pair-isolation-body-unavailable',
          'two enabled bodies with committed colliders',
          'sync both bodies and their colliders before acquiring',
        );
    }
    if (bodyA === undefined || bodyB === undefined)
      return refuse(
        'pair-isolation-body-unavailable',
        'two registered bodies',
        'sync physics before acquiring',
      );
    const key = isolationKey(input.entityA, input.entityB);
    const existing = this.isolatedPairs.get(key);
    // Preflight is read-only; retiring stale references belongs to lifecycle sync.
    if (
      this.isolationLeaseCount >= 512 ||
      (existing === undefined && this.isolatedPairs.size >= 128)
    )
      return refuse(
        'pair-isolation-budget-exceeded',
        'at most 128 pairs and 512 outstanding leases',
        'release outstanding leases before retrying',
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
          return refuse(
            'pair-isolation-busy',
            'release outside native execution and paired admission',
            'release between completed physics operations',
          );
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
    const x = gravity[0] ?? 0;
    const y = gravity[1] ?? 0;
    const z = gravity[2] ?? 0;
    this.raw.gravity = { x, y, z };
    this.currentGravity = { x, y, z };
  }

  getGravity(): Vec3 {
    const { x, y, z } = this.currentGravity;
    return vec3.create(x, y, z);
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
    const target = { x: position[0] ?? 0, y: position[1] ?? 0, z: position[2] ?? 0 };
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
    this.motionReadback.enroll(entity, true);
    this.motionReadback.notify(entity);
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
    for (const rejection of sourceOwnedTypeRejections) {
      const normalized = state.world.set(rejection.entity, RigidBody, {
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
      const disposeUnusedSolverWorker = () => {
        if (this.solverWorker !== undefined && !this.solverParticipants.hasWorker) {
          this.solverWorker.dispose();
          this.solverWorker = undefined;
          this.solverWorkerUrl = undefined;
        }
      };
      disposeUnusedSolverWorker();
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
            this.kccOffsets.clear();
            this.raw = replacement;
            this.sharedGeometry?.rebindNative(replacement.colliders);
            oldWorld.free();
            this.fixedStep = solveStep;
            this.completeSolverTime(timestampSeconds, deltaTime);
            this.forceAccumulatorBodies.clear();
            this.nativeExecuting = false;
            this.solverPending = false;
            for (const entity of this.entityMap.keys())
              if (!this.syncState?.world.get(entity as EntityHandle, Entity).ok)
                this.solverRetiredEntities.add(entity);
            for (const entity of this.solverRetiredEntities) this.removeEntity(entity);
            this.solverRetiredEntities.clear();
            for (const handle of this.solverRetiredJoints) this.removeNativeConstraint(handle);
            this.solverRetiredJoints.clear();
            this.drainRapierCollisionEvents(response.collisions);
            this.solverParticipants.acknowledgeWorker(response.outputs);
            this.derivedPublicationPending = true;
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
        solveStep: this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1,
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
      this.fixedStep = this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1;
      this.completeSolverTime(this.solverTimeSeconds, deltaTime);
      // Rapier user forces persist until explicitly reset. All admitted forces
      // share this native accumulator and must expire even on a dry next step.
      for (const entity of this.forceAccumulatorBodies) {
        const body = this.bodyForEntity(entity);
        body?.resetForces(false);
        body?.resetTorques(false);
      }
      this.forceAccumulatorBodies.clear();
      this.drainRapierCollisionEvents();
      this.derivedPublicationPending = true;
      // Direct PhysicsWorld consumers do not have ECS writeback systems. Keep
      // that public path useful while ECS-bound worlds finalize after writeback
      // and collision component synchronization below.
      if (this.syncState === undefined) this.finalizeDerivedFixedStep();
    } catch (cause) {
      // A native step or contact drain may have advanced before throwing.
      // Geometry may already be committed; neither domain can claim LKG.
      const error = new DerivedPhysicsError(
        'derived-backend-failed',
        'native fixed-step execution and publication complete together',
        'rebuild the World and PhysicsWorld from the last committed snapshot',
        { reason: cause instanceof Error ? cause.message : String(cause) },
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

  applyBodyForceAtPoint(input: PhysicsBodyForceInput): Result<void, PhysicsFixedError> {
    if (!finitePhysicsVector(input.forceN, 3) || !finitePhysicsVector(input.pointM, 3))
      return fixedFailure(
        input.entity,
        'fixed-input-invalid',
        'force and application point must be finite three-component SI vectors',
      );
    const admitted = this.admitFixedForce(input);
    if (!admitted.ok) return admitted;
    try {
      admitted.value.addForceAtPoint(
        { x: input.forceN[0], y: input.forceN[1], z: input.forceN[2] },
        { x: input.pointM[0], y: input.pointM[1], z: input.pointM[2] },
        true,
      );
      this.forceAccumulatorBodies.add(input.entity);
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(input.entity);
      return fixedFailure(input.entity, 'fixed-backend-failed', String(cause), {
        recovery: 'rebuild-required',
      });
    }
  }

  applyBodyTorque(input: PhysicsBodyTorqueInput): Result<void, PhysicsFixedError> {
    if (!finitePhysicsVector(input.torqueNm, 3))
      return fixedFailure(input.entity, 'fixed-input-invalid', 'torque must be a finite SI vector');
    const admitted = this.admitFixedForce(input);
    if (!admitted.ok) return admitted;
    try {
      admitted.value.addTorque(
        { x: input.torqueNm[0], y: input.torqueNm[1], z: input.torqueNm[2] },
        true,
      );
      this.forceAccumulatorBodies.add(input.entity);
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(input.entity);
      return fixedFailure(input.entity, 'fixed-backend-failed', String(cause), {
        recovery: 'rebuild-required',
      });
    }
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
      const current = Object.freeze([
        ...prior.filter((value) => found.has(value.colliderId)),
        ...[...found.values()].filter((value) => !oldIds.has(value.colliderId)),
      ]);
      this.completedSensorRosters.set(
        entity,
        Object.freeze({
          rootEntity: entity,
          rootGeneration: record.generation,
          completedStep: step,
          current,
          entered: Object.freeze(current.filter((value) => !oldIds.has(value.colliderId))),
          exited: Object.freeze(prior.filter((value) => !found.has(value.colliderId))),
          stale: Object.freeze([]),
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
      if (!grouped)
        this.recordContactObservation(
          {
            phase: started ? 'started' : 'stopped',
            fixedStep: this.fixedStep,
            entityA: a,
            entityB: b,
            ...(shapeA === undefined ? {} : { shapeA: shapeA.id }),
            ...(shapeB === undefined ? {} : { shapeB: shapeB.id }),
          },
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
        type: started ? 'started' : 'stopped',
        entityA: a,
        entityB: b,
        fixedStep: this.fixedStep,
        ...(shapeA === undefined ? {} : { shapeA: shapeA.id }),
        ...(shapeB === undefined ? {} : { shapeB: shapeB.id }),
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

  private shapeQueryUnavailable(): PhysicsQueryFailure | undefined {
    if (
      this.disposed ||
      this.nativeExecuting ||
      this.activeDerivedAdmission !== undefined ||
      this.activeDerivedPreflight ||
      this.recoveryBlocked()
    )
      return new PhysicsQueryError('physics-query-unavailable', {
        reason: 'queries require a live complete physics boundary',
      });
    return undefined;
  }

  sweepSphere(input: SphereSweepQuery): Result<SphereSweepResult, PhysicsQueryFailure> {
    const unavailable = this.shapeQueryUnavailable();
    if (unavailable) return err(unavailable);
    const valid = validateSphereSweepQuery(input);
    if (!valid.ok) return valid;
    return this.sweepNativeShape(input, { kind: 'sphere', radius: input.radius }, [0, 0, 0, 1]);
  }

  sweepShape(input: ShapeSweepQuery): Result<ShapeSweepResult, PhysicsQueryFailure> {
    const unavailable = this.shapeQueryUnavailable();
    if (unavailable) return err(unavailable);
    const valid = validateShapeSweepQuery(input);
    if (!valid.ok) return valid;
    return this.sweepNativeShape(input, input.shape, input.rotation ?? [0, 0, 0, 1]);
  }

  private sweepNativeShape(
    input: PhysicsSweepQuery,
    geometry: SweepShape,
    orientation: PhysicsQuaternion,
  ): Result<ShapeSweepResult, PhysicsQueryFailure> {
    const backend = this;
    return sweepNativeShape(
      {
        get raw() {
          return backend.raw;
        },
        rapierModule: this.rapierModule,
        entityMap: this.entityMap,
        get worldIdentity() {
          return backend.worldIdentity;
        },
      },
      input,
      geometry,
      orientation,
    );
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

  private retireRemovedColliderPairs(entity: number): void {
    for (const other of [...(this.collisionPairs.get(entity) ?? [])]) {
      if (this.bodiesShareCollision(entity, other)) continue;
      if (this.removePair(entity, other)) {
        this.pushCollisionEvent({ type: 'stopped', entityA: entity, entityB: other });
      }
    }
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
    return readContactNeighborSnapshot(
      this.currentContactStepAvailable(),
      entity,
      () => this.bodyForEntity(entity),
      this.raw,
      this.currentContactOwner,
      this.fixedStep,
      this.contactDeltaTime,
      filterMask,
      normalFilter,
    );
  }

  getCurrentContactNeighborsBatch(
    requests: Parameters<NonNullable<PhysicsWorld['getCurrentContactNeighborsBatch']>>[0],
  ): Result<readonly PhysicsContactNeighborsSnapshot[], ManagedPhysicsFailure> {
    return readContactNeighborsBatch(
      requests,
      this.raw,
      this.currentContactOwner,
      (entity) => this.bodyForEntity(entity),
      () => this.currentContactStepAvailable(),
      this.fixedStep,
      this.contactDeltaTime,
    );
  }

  wakeBody(entity: number): Result<void, ManagedPhysicsFailure> {
    return this.bodyActivation(entity, 'wake');
  }
  sleepBody(entity: number): Result<void, ManagedPhysicsFailure> {
    return this.bodyActivation(entity, 'sleep');
  }
  getBodyConstraintCount(entity: number): Result<number, ManagedPhysicsFailure> {
    return readBodyConstraintCount(
      entity,
      this.disposed ||
        this.recoveryBlocked() ||
        this.nativeExecuting ||
        this.activeDerivedAdmission !== undefined,
      () =>
        this.worldIdentity !== undefined &&
        !this.worldIdentity.hasComponent(entity as EntityHandle, Entity)
          ? undefined
          : this.bodyForEntity(entity),
      (handle, count) => {
        this.raw.impulseJoints.forEachJointHandleAttachedToRigidBody(handle, count);
        this.raw.multibodyJoints.forEachJointHandleAttachedToRigidBody(handle, count);
      },
    );
  }
  private bodyActivation(
    entity: number,
    command: BodyActivationCommand,
  ): Result<void, ManagedPhysicsFailure> {
    const result = changeBodyActivation(
      entity,
      command,
      this.disposed ||
        this.recoveryBlocked() ||
        this.nativeExecuting ||
        this.activeDerivedAdmission !== undefined,
      () =>
        this.worldIdentity !== undefined &&
        !this.worldIdentity.hasComponent(entity as EntityHandle, Entity)
          ? undefined
          : this.bodyForEntity(entity),
      () => {
        this.contactDeltaTime = 0;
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
          reason: cause instanceof Error ? cause.message : String(cause),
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
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    return getBodyMassProperties(body);
  }

  getBodyPointVelocity(
    entity: number,
    point: PhysicsVector,
  ): Result<PhysicsVector, ManagedPhysicsFailure> {
    this.assertActive('getBodyPointVelocity');
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    return getBodyPointVelocity(body, point);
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
      const policy = this.entityMap.get(entity);
      writeNativeBodyMotion(
        body,
        motion,
        policy?.lockRotation,
        policy?.translationAxes,
        policy?.rotationAxes,
      );
      this.motionReadback.enroll(entity, true);
      this.motionReadback.notify(entity);
      return ok(undefined);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  applyBodyImpulse(entity: number, impulse: PhysicsVector): Result<void, ManagedPhysicsFailure> {
    const pending = this.pendingManagedMutation('applyBodyImpulse');
    if (pending) return err(pending);
    this.assertActive('applyBodyImpulse');
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    if (!body.isDynamic() || !finitePhysicsVector(impulse, 3))
      return ManagedPhysicsError.invalidMotion('finite impulse and dynamic body required');
    try {
      this.contactDeltaTime = 0;
      body.applyImpulse({ x: impulse[0], y: impulse[1], z: impulse[2] }, true);
      this.motionReadback.notify(entity);
      return ok(undefined);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  applyBodyImpulseAtPoint(
    entity: number,
    impulse: PhysicsVector,
    point: PhysicsVector,
  ): Result<void, ManagedPhysicsFailure> {
    this.assertActive('applyBodyImpulseAtPoint');
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    if (!body.isDynamic() || !finitePhysicsVector(impulse, 3) || !finitePhysicsVector(point, 3))
      return ManagedPhysicsError.invalidMotion(
        'finite impulse, finite world-space point and dynamic body required',
      );
    try {
      this.contactDeltaTime = 0;
      body.applyImpulseAtPoint(
        { x: impulse[0], y: impulse[1], z: impulse[2] },
        { x: point[0], y: point[1], z: point[2] },
        true,
      );
      this.motionReadback.notify(entity);
      return ok(undefined);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  applyBodyAngularImpulse(
    entity: number,
    impulse: PhysicsVector,
  ): Result<void, ManagedPhysicsFailure> {
    this.assertActive('applyBodyAngularImpulse');
    const body = this.bodyForEntity(entity);
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    if (!body.isDynamic() || !finitePhysicsVector(impulse, 3))
      return ManagedPhysicsError.invalidMotion('finite angular impulse and dynamic body required');
    try {
      this.contactDeltaTime = 0;
      body.applyTorqueImpulse({ x: impulse[0], y: impulse[1], z: impulse[2] }, true);
      this.motionReadback.notify(entity);
      return ok(undefined);
    } catch (cause) {
      return ManagedPhysicsError.nativeFailure(cause);
    }
  }

  getKinematicControllerStates(): readonly Rapier3DKinematicControllerState[] {
    return [...this.kccOffsets]
      .sort(([first], [second]) => first - second)
      .map(([entity, offset]) => ({ entity, offset }));
  }

  dispose(): void {
    if (this.disposed) return;
    this.assertCommittedReadable('dispose');
    this.solverWorker?.dispose();
    this.solverParticipants.dispose();
    this.solverPending = false;
    this.nativeExecuting = false;
    this.assertActive('dispose');
    this.motionReadback.clear();
    this.clearPairIsolation();
    this.isolationColliderOwners.clear();
    this.invalidateDerivedShapeCandidates('physics-dispose');
    this.derivedCandidates.clear();
    this.pendingDerivedCandidates.clear();
    this.derivedBodies.clear();
    this.derivedBodySources.clear();
    this.derivedPublications.clear();
    this.derivedFailures.clear();
    this.derivedConstraints.clear();
    this.derivedContacts.length = 0;
    this.derivedContactPublication = undefined;
    this.derivedPublicationPending = false;
    this.derivedPoisonedEntities.clear();
    this.derivedColliderToShape.clear();
    this.groupedContactEvents.clear();
    this.retiredDerivedBodies.length = 0;
    this.derivedCandidateBytes = 0;
    this.backendGeneration += 1;
    this.sharedGeometry?.dispose();
    this.sharedGeometry = undefined;
    this.syncState = undefined;
    this.terrainSync = undefined;
    this.terrainColliders.clear();
    this.moveContext = undefined;
    this.nativeStepTimingListeners.clear();
    this.raw.profilerEnabled = false;
    if (typeof this.raw.free === 'function') this.raw.free();
    if (typeof this.eventQueue.free === 'function') this.eventQueue.free();
    this.staticResidency.close();
    this.staticContactTransitions.clear();
    this.entityMap.clear();
    this.dirtyPairPolicies.clear();
    this.collisionPairs.clear();
    this.retiredColliderOwners.clear();
    this.pendingCollisionEvents.length = 0;
    this.collisionEventHistory.length = 0;
    this.kccCache.clear();
    this.kccOffsets.clear();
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
      throw new DerivedPhysicsError(
        'derived-recovery-invalid',
        'KCC observes healthy physics',
        'rebuild the PhysicsWorld',
        { entity },
      );
    this.preparePairIsolation(false);
    this.nativeExecuting = true;
    try {
      return this.computeMove(entity, desiredDelta, options, deltaTime);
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
  ): Vec3 {
    const RAPIER = this.rapierModule;
    const body = requireCharacterBody(entity, this.bodyForEntity(entity), RAPIER);
    const collider = body.collider(0); // D-4: zero-schema reverse lookup

    // ── Read CharacterController tuning + lazily build/configure the KCC ──
    const cc = this.readCharacterController(entity);
    const ctrl = this.ensureKcc(entity, cc.offset);
    applyKccTuning(ctrl, cc);
    if (deltaTime === 0 || options?.applyImpulsesToDynamicBodies === false)
      ctrl.setApplyImpulsesToDynamicBodies(false);

    const delta = { x: desiredDelta[0] ?? 0, y: desiredDelta[1] ?? 0, z: desiredDelta[2] ?? 0 };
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

  /**
   * Read CharacterController tuning fields for an entity from the ECS World,
   * falling back to schema defaults when the World is not wired (defensive;
   * the kinematic check upstream means a valid character always has the World).
   */
  private readCharacterController(entity: number): CharacterControllerData {
    const r = this.moveContext?.world.get(entity as EntityHandle, CharacterController);
    if (r?.ok) return r.value;
    // The ECS token owns the defaults; keep the defensive no-context path on
    // that projection so 3D cannot drift from the shared CharacterController schema.
    return componentDefinition(CharacterController).defaults as unknown as CharacterControllerData;
  }

  // biome-ignore lint/suspicious/noExplicitAny: Rapier KinematicCharacterController from dynamic module
  private ensureKcc(entity: number, offset: number): any {
    const cached = this.kccCache.get(entity);
    if (cached) return cached;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.createCharacterController
    const ctrl = (this.raw as any).createCharacterController(offset);
    this.kccCache.set(entity, ctrl);
    this.kccOffsets.set(entity, offset);
    return ctrl;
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

  private createAuthoredCollider(
    desc: ColliderDesc,
    body: RapierRigidBody,
    collider: ColliderSnapshot,
  ): RapierCollider {
    const mesh =
      collider.shape === ColliderShapeValue.convexHull ||
      collider.shape === ColliderShapeValue.trimesh;
    try {
      const native = this.raw.createCollider(desc, body);
      if (mesh) this.geometryOwner().attach(native.handle, Number(collider.mesh));
      return native;
    } catch (cause) {
      if (mesh) this.geometryOwner().releaseUnused(Number(collider.mesh));
      throw cause;
    }
  }

  private authoredColliderDesc(
    transform: PhysicsTransform3D,
    collider: ColliderSnapshot,
    bodyType: RigidBodyType,
  ): ColliderDesc | undefined {
    return authoredColliderDescription(
      this.rapierModule,
      transform,
      collider,
      bodyType,
      (input) => this.meshGeometry(input).native,
      (reason) => this.colliderFailure(reason),
    );
  }

  private reconcilePhysicsEntity(
    state: PhysicsSyncState,
    entity: EntityHandle,
    previous: PhysicsSyncDescriptor | undefined,
    sourceOwnedTypeRejections: SourceOwnedTypeRejection[],
  ): PhysicsSyncDescriptor | undefined {
    const fixedBodyType = this.rapierModule.RigidBodyType.Fixed;
    let row: PhysicsSyncQueryRow | undefined;
    for (const query of state.queries) {
      row = query.at(entity);
      if (row !== undefined) break;
    }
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
      (descriptor.collider?.shape === ColliderShapeValue.convexHull ||
        descriptor.collider?.shape === ColliderShapeValue.trimesh) &&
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
      const cachedOffset = this.kccOffsets.get(entity);
      const hadCachedReceipt = this.kccCache.has(entity);
      const finalOffset = descriptor.characterControllerOffset;
      if (!descriptor.hasCharacterController) {
        this.removeKccController(entity);
      } else if (
        hadCachedReceipt &&
        (finalOffset === undefined || !Object.is(cachedOffset, finalOffset))
      ) {
        // Component removal is structural and reaches the full reconcile path.
        // A value change only rebuilds the receipt when its effective offset changed.
        this.removeKccController(entity);
        if (finalOffset !== undefined) this.ensureKcc(entity, finalOffset);
      }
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
    if (
      collider?.shape === ColliderShapeValue.trimesh ||
      collider?.shape === ColliderShapeValue.convexHull
    )
      this.sharedGeometry?.releaseUnused(Number(collider.mesh));
  }

  private syncAuthoredEcsMutation(
    entity: number,
    descriptor: PhysicsSyncDescriptor,
    sourceOwnedTypeRejections: SourceOwnedTypeRejection[],
  ): PhysicsSyncDescriptor {
    const syncRotationLock: (entity: number, body: RapierRigidBody, locked: boolean) => void = (
      entity,
      body,
      locked,
    ) =>
      this.syncBodyAxes(
        entity,
        body,
        locked,
        descriptor.rigidBody.translationAxes ?? 7,
        descriptor.rigidBody.rotationAxes ?? 7,
      );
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
      // The rest of this sync pass must use the accepted pose owner too. In
      // particular, a simultaneous Transform write cannot enqueue a kinematic
      // target or make the fixed source body eligible for dynamic writeback.
      return {
        ...descriptor,
        rigidBody: { ...descriptor.rigidBody, type: RigidBodyTypeValue.static },
      };
    }
    const validateAuthoredDynamics = () => {
      const sleepPolicy = this.entityMap.get(entity)?.canSleep;
      if (sleepPolicy !== undefined && sleepPolicy !== (descriptor.rigidBody.canSleep ?? true))
        throw new TypeError(
          'RigidBody.canSleep is a creation policy; retire and respawn the body to change it.',
        );
      validateBodyAxes(descriptor.rigidBody.translationAxes ?? 7, 'translationAxes');
      validateBodyAxes(descriptor.rigidBody.rotationAxes ?? 7, 'rotationAxes');
      return validateAdditionalSolverIterations(
        descriptor.rigidBody.additionalSolverIterations ?? 0,
      );
    };
    const solverIterations = validateAuthoredDynamics();
    const prepared =
      descriptor.collider === undefined
        ? undefined
        : this.authoredColliderDesc(descriptor.transform, descriptor.collider, bodyType);
    const activeCollider = prepared === undefined ? undefined : descriptor.collider;
    // The native body is shared, but authored and derived colliders have
    // distinct owners. Never address an authored collider by array position.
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
    const retireAuthoredColliders = () => {
      let removedAuthoredCollider = false;
      for (const collider of oldColliders) {
        if (
          !this.derivedColliderToShape.has(collider.handle) &&
          this.terrainColliders.get(entity)?.collider !== collider.handle
        ) {
          this.retiredColliderOwners.set(collider.handle, entity);
          this.isolationColliderOwners.delete(collider.handle);
          (this.raw as RapierWorld).removeCollider(collider, true);
          this.sharedGeometry?.detach(collider.handle);
          removedAuthoredCollider = true;
        }
      }
      return removedAuthoredCollider;
    };
    const removedAuthoredCollider = retireAuthoredColliders();
    const record = this.entityMap.get(entity);
    if (record !== undefined) record.authoredDensity = activeCollider?.density;
    if (activeCollider === undefined && removedAuthoredCollider) {
      this.retireRemovedColliderPairs(entity);
    }
    const synchronizeAuthoredBodyType = () => {
      if (bodyType === 'static') {
        body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
        if (committed?.sourceTransform === undefined)
          this.syncAuthoredPose(entity, descriptor.transform, activeCollider, 'static');
      } else if (bodyType === 'kinematic') {
        body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
        this.syncAuthoredPose(entity, descriptor.transform, activeCollider, 'kinematic');
      } else {
        body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        if (record !== undefined) record.additionalMass = Math.max(0, descriptor.rigidBody.mass);
        if (committed?.massProperties?.mode !== 'explicit') {
          this.restoreAutomaticMass(body, record?.additionalMass ?? 0);
          if (record !== undefined) record.automaticAdditionalMass = record.additionalMass;
        }
        body.setGravityScale(descriptor.rigidBody.gravityScale, true);
        body.setLinearDamping(descriptor.rigidBody.linearDamping);
        body.setAngularDamping(descriptor.rigidBody.angularDamping);
      }
    };
    synchronizeAuthoredBodyType();
    body.setGravityScale(descriptor.rigidBody.gravityScale, true);
    body.setLinearDamping(descriptor.rigidBody.linearDamping);
    body.setAngularDamping(descriptor.rigidBody.angularDamping);
    body.setAdditionalSolverIterations(solverIterations);
    body.enableCcd(Boolean(descriptor.rigidBody.ccdEnabled));
    syncRotationLock(entity, body, Boolean(descriptor.rigidBody.lockRotation));
    if (committed?.massProperties?.mode === 'explicit') {
      this.restoreCommittedMass(body, committed, 0);
    }
    if (record !== undefined && committed?.sourceTransform === undefined)
      record.scale = Object.freeze([
        Math.abs(descriptor.transform.scale.x),
        Math.abs(descriptor.transform.scale.y),
        Math.abs(descriptor.transform.scale.z),
      ]);
    return descriptor;
  }

  private rememberSourceOwnedTypeRefusal(
    entity: number,
    committed: DerivedBodyRecord,
    requestedType: number,
    normalizationFailure?: unknown,
  ): void {
    const error = new DerivedPhysicsError(
      'derived-candidate-invalid',
      'an accepted source-owned body stays static until a complete replacement transfers pose ownership',
      'keep its ECS RigidBody static, or first retire the source with an empty static candidate',
      {
        entity,
        candidateId: committed.candidateId,
        actual: requestedType,
        ...(normalizationFailure === undefined
          ? {}
          : {
              reason:
                normalizationFailure instanceof Error
                  ? normalizationFailure.message
                  : String(normalizationFailure),
            }),
      },
      normalizationFailure === undefined ? undefined : { cause: normalizationFailure },
    );
    this.derivedFailures.set(
      entity,
      Object.freeze({
        candidateId: committed.candidateId,
        entity,
        revision: committed.revision,
        fixedStep: this.fixedStep,
        error,
        recovery: 'old-state-retained',
      }),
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
            let native: { readonly handle: number };
            try {
              native = this.raw.createCollider(desc, body);
              owner.attach(native.handle, asset);
            } catch (cause) {
              owner.releaseUnused(asset);
              throw cause;
            }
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
    for (const rejection of sourceOwnedTypeRejections) {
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
    this.syncTerrain(world);
  }
  /**
   * Remove an entity's cached KCC and unregister it from the Rapier world
   * (plan-strategy D-3). Idempotent — safe for entities that never moved.
   */
  removeKccController(entity: number): void {
    const ctrl = this.kccCache.get(entity);
    this.kccOffsets.delete(entity);
    if (!ctrl) return;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.removeCharacterController
    (this.raw as any).removeCharacterController(ctrl);
    this.kccCache.delete(entity);
  }
  // ─── ECS→Rapier bridge (D-2) ──────────────────────────────────────────

  /** Create the native body once; later author edits use the incremental sync owner. */
  ensureBody(
    entity: number,
    transform: PhysicsTransform3D,
    rigidBody: {
      type: number;
      mass: number;
      linearDamping: number;
      angularDamping: number;
      gravityScale: number;
      ccdEnabled: number;
      canSleep?: boolean;
      lockRotation?: boolean;
      translationAxes?: number;
      rotationAxes?: number;
      additionalSolverIterations?: number;
    },
    collider: ColliderSnapshot | undefined,
    enabled = true,
  ): void {
    const syncRotationLock: (entity: number, body: RapierRigidBody, locked: boolean) => void = (
      entity,
      body,
      locked,
    ) =>
      this.syncBodyAxes(
        entity,
        body,
        locked,
        rigidBody.translationAxes ?? 7,
        rigidBody.rotationAxes ?? 7,
      );
    this.assertActive('ensureBody');
    validateBodyAxes(rigidBody.translationAxes ?? 7, 'translationAxes');
    validateBodyAxes(rigidBody.rotationAxes ?? 7, 'rotationAxes');
    const solverIterations = validateAdditionalSolverIterations(
      rigidBody.additionalSolverIterations ?? 0,
    );
    if (this.entityMap.has(entity)) return; // M1 idempotent guard (D-2)
    const RAPIER = this.rapierModule;
    // ── Create RigidBodyDesc ──
    const rbType = rigidBodyTypeFromF32(rigidBody.type);
    const prepared =
      collider === undefined ? undefined : this.authoredColliderDesc(transform, collider, rbType);
    prepared?.setEnabled(enabled);
    let createdBody: RapierRigidBody | undefined;
    try {
      const createNativeBody = () => {
        let body: RapierRigidBody;
        switch (rbType) {
          case 'dynamic': {
            // biome-ignore lint/suspicious/noExplicitAny: Rapier RigidBodyDesc
            const desc = (RAPIER as any).RigidBodyDesc.dynamic()
              .setTranslation(transform.position.x, transform.position.y, transform.position.z)
              .setRotation(transform.rotation)
              .setLinearDamping(rigidBody.linearDamping)
              .setAngularDamping(rigidBody.angularDamping)
              .setGravityScale(rigidBody.gravityScale)
              .setCanSleep(rigidBody.canSleep ?? true);
            if (rigidBody.mass > 0) {
              desc.setAdditionalMass(rigidBody.mass);
            }
            if (rigidBody.ccdEnabled) {
              desc.setCcdEnabled(true);
            }
            // biome-ignore lint/suspicious/noExplicitAny: Rapier World.createRigidBody
            body = (this.raw as any).createRigidBody(desc);
            break;
          }
          case 'static': {
            // biome-ignore lint/suspicious/noExplicitAny: Rapier RigidBodyDesc
            const desc = (RAPIER as any).RigidBodyDesc.fixed()
              .setEnabled(enabled)
              .setTranslation(transform.position.x, transform.position.y, transform.position.z)
              .setRotation(transform.rotation)
              .setCanSleep(rigidBody.canSleep ?? true);
            // biome-ignore lint/suspicious/noExplicitAny: Rapier World.createRigidBody
            body = (this.raw as any).createRigidBody(desc);
            break;
          }
          case 'kinematic': {
            // biome-ignore lint/suspicious/noExplicitAny: Rapier RigidBodyDesc
            const desc = (RAPIER as any).RigidBodyDesc.kinematicPositionBased()
              .setTranslation(transform.position.x, transform.position.y, transform.position.z)
              .setRotation(transform.rotation)
              .setCanSleep(rigidBody.canSleep ?? true);
            // CCD sweeps the collider along its per-step kinematic translation so a
            // fast mover (player, bullet) reliably contacts dynamics instead of
            // tunneling through them on discrete steps.
            if (rigidBody.ccdEnabled) {
              desc.setCcdEnabled(true);
            }
            // biome-ignore lint/suspicious/noExplicitAny: Rapier World.createRigidBody
            body = (this.raw as any).createRigidBody(desc);
            break;
          }
          // No default — rigidBodyTypeFromF32 ensures only 3 arms; TS guards completeness.
        }
        return body;
      };
      const body = createNativeBody();
      createdBody = body;
      body.setAdditionalSolverIterations(solverIterations);
      if (rbType !== 'dynamic') {
        body.setGravityScale(rigidBody.gravityScale, true);
        body.setLinearDamping(rigidBody.linearDamping);
        body.setAngularDamping(rigidBody.angularDamping);
      }
      body.enableCcd(Boolean(rigidBody.ccdEnabled));
      body.userData = entity;
      this.registerBody(
        entity,
        body.handle,
        rbType === 'dynamic' ? Math.max(0, rigidBody.mass) : 0,
        prepared === undefined ? undefined : collider?.density,
      );
      const createdRecord = this.entityMap.get(entity);
      if (createdRecord) createdRecord.canSleep = rigidBody.canSleep ?? true;
      syncRotationLock(entity, body, Boolean(rigidBody.lockRotation));
      if (prepared !== undefined && collider !== undefined) {
        try {
          const nativeCollider = this.createAuthoredCollider(prepared, body, collider);
          this.syncIsolationCollider(nativeCollider, entity);
        } catch (cause) {
          this.removeEntity(entity);
          throw cause;
        }
      }
      // Rapier defers descriptor additional mass, including when a collider is
      // already attached. Same-step impulses and derived admission must both see
      // the complete authored mass as soon as synchronization publishes the body.
      const record = this.entityMap.get(entity);
      this.restoreAutomaticMass(body, record?.additionalMass ?? 0);
      if (record !== undefined) {
        record.automaticAdditionalMass = record.additionalMass;
        record.scale = Object.freeze([
          Math.abs(transform.scale.x),
          Math.abs(transform.scale.y),
          Math.abs(transform.scale.z),
        ]);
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
    if (!record) return;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier bodies API needs any-cast
    const body = (this.raw as any).bodies.get(record.bodyHandle) as RapierRigidBody | null;
    if (!body) return;
    if (bodyType === 'static') {
      body.setTranslation(transform.position, true);
      body.setRotation(transform.rotation, true);
    } else {
      body.setNextKinematicTranslation(transform.position);
      body.setNextKinematicRotation(transform.rotation);
    }
    this.motionReadback.enroll(entity, true);
    this.motionReadback.notify(entity);
    const scaleX = Math.abs(transform.scale.x);
    const scaleY = Math.abs(transform.scale.y);
    const scaleZ = Math.abs(transform.scale.z);
    record.scale = Object.freeze([scaleX, scaleY, scaleZ]);
    if (collider === undefined) return;
    const rapierCollider = this.bodyColliders(body).find(
      (shape) =>
        !this.derivedColliderToShape.has(shape.handle) &&
        this.terrainColliders.get(entity)?.collider !== shape.handle,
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
    for (const [key, pair] of this.isolatedPairs) {
      if (pair.input.entityA === entity || pair.input.entityB === entity)
        this.retireIsolatedPair(key, pair);
    }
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
    const record = this.entityMap.get(entity);
    if (!record) return;
    this.contactDeltaTime = 0;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier bodies API needs any-cast
    const body = (this.raw as any).bodies.get(record.bodyHandle) as RapierRigidBody | null;
    if (!body) return;
    body.setNextKinematicTranslation({ x: pos.x, y: pos.y, z: pos.z });
    this.motionReadback.enroll(entity, true);
    this.motionReadback.notify(entity);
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
    for (const [key, pair] of this.isolatedPairs) {
      if (pair.input.entityA === entity || pair.input.entityB === entity)
        this.retireIsolatedPair(key, pair);
    }
    const record = this.entityMap.get(entity);
    if (!record) return;
    const removedBody = this.bodyForEntity(entity);
    const removedColliders = removedBody === undefined ? [] : this.bodyColliders(removedBody);
    if (removedBody !== undefined)
      for (const collider of removedColliders) this.isolationColliderOwners.delete(collider.handle);
    const rejectRemovedBodyCandidates = () => {
      for (const candidate of this.derivedCandidates.values()) {
        if (
          candidate.input.entity !== entity ||
          candidate.batch === undefined ||
          (candidate.state !== 'ready' && candidate.state !== 'queued')
        )
          continue;
        this.rejectPreparedCandidate(
          candidate,
          new DerivedPhysicsError(
            'derived-body-not-found',
            'all grouped bodies remain live until admission',
            'prepare a new complete group after entity reconciliation',
            { entity },
          ),
        );
      }
    };
    rejectRemovedBodyCandidates();
    retireRemovedPhysicsEntity(
      this.entityMap,
      this.derivedCandidates,
      this.derivedBodies,
      (handle) => this.removeNativeCollider(handle),
      this.derivedPublications,
      this.derivedFailures,
      this.derivedPoisonedEntities,
      this.derivedConstraints,
      (handle) => this.removeNativeConstraint(handle),
      this.pendingDerivedCandidates,
      (candidateId) => this.releaseDerivedCandidate(candidateId),
      this.collisionPairs,
      (a, b) => this.removePair(a, b),
      (event) => this.pushCollisionEvent(event),
      (entity) => this.removeKccController(entity),
      () => this.raw,
      () => this.sharedGeometry,
      this.terrainColliders,
      this.dirtyPairPolicies,
      this.derivedBodySources,
      this.motionReadback,
      entity,
      record,
      removedColliders,
    );
  }
}

export function createRapier3DPhysicsWorld(
  rapier: Rapier3DModule,
  options: PhysicsOptions = {},
): RapierPhysicsWorld3D {
  return new RapierPhysicsWorld3D(rapier, options);
}

export function requireRapierPhysicsWorld3D(world: World): RapierPhysicsWorld3D {
  const physics = world.getResource(PhysicsWorldResource);
  if (!(physics instanceof RapierPhysicsWorld3D))
    throw new TypeError('The World uses a different physics backend');
  return physics;
}

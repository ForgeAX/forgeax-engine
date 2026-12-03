import { defineResource } from '@forgeax/engine-ecs';
// @forgeax/engine-physics — PhysicsWorld Resource interface.
//
// The physics backend (RapierPhysicsWorld3D / RapierPhysicsWorld2D) implements
// this interface and inserts it under PhysicsWorldResource.
// AI users obtain it via `world.getResource(PhysicsWorldResource)`.

import type { Vec2, Vec3 } from '@forgeax/engine-math';
import type { Result, RigidBodyType } from '@forgeax/engine-types';
import type {
  PhysicsContactNeighborsSnapshot,
  PhysicsContactNormalFilter,
  PhysicsContactSnapshot,
} from './contact-query.js';
import type {
  DerivedBodyTypeCandidateInput,
  DerivedPhysicsAdmissionGuard,
  DerivedPhysicsCandidate,
  DerivedPhysicsCandidateInput,
  DerivedPhysicsCollisionReceipt,
  DerivedPhysicsError,
  DerivedPhysicsFailure,
  DerivedPhysicsMotion,
  DerivedPhysicsPublication,
  DerivedPhysicsSnapshot,
  DerivedShapeState,
  PhysicsConstraintInput,
  PhysicsContactObservation,
  PhysicsVector,
} from './derived-physics.js';
import type {
  PhysicsBodyDynamics,
  PhysicsBodyForceInput,
  PhysicsBodyObbQuery,
  PhysicsBodyTorqueInput,
  PhysicsColliderPrimitives,
  PhysicsFixedError,
  PhysicsSensorOverlaps,
} from './fixed-dynamics.js';
import type {
  BodyMassProperties,
  BodyMotion,
  ManagedJointBinding,
  ManagedJointInput,
  ManagedPhysicsFailure,
} from './managed-joints.js';
import type {
  PairIsolationError,
  PairIsolationInput,
  PairIsolationLease,
} from './pair-isolation.js';
import type {
  PhysicsQueryFailure,
  ShapeSweepQuery,
  ShapeSweepResult,
  SphereSweepQuery,
  SphereSweepResult,
} from './shape-query.js';
import type {
  SoftBodyClearKinematicTargetsDesc,
  SoftBodyClearKinematicTargetsInput,
  SoftBodyClothDesc,
  SoftBodyCreateResult,
  SoftBodyCuboidDesc,
  SoftBodyImpulseDesc,
  SoftBodyImpulseInput,
  SoftBodyKinematicTargetsDesc,
  SoftBodyKinematicTargetsInput,
  SoftBodyMaterialDesc,
  SoftBodyParticleHit,
  SoftBodyParticleImpulsesDesc,
  SoftBodyParticleImpulsesInput,
  SoftBodyParticlesResult,
  SoftBodyPickQuery,
  SoftBodyRef,
  SoftBodyShiftDesc,
  SoftBodyTearEventsResult,
  SoftBodyTetrahedraDesc,
  SoftBodyTopologyResult,
  SoftBodyTrimeshDesc,
  SoftBodyVoidResult,
} from './soft-body.js';

/**
 * Raycast hit result — returned by `PhysicsWorld.raycast()`.
 *
 * `entity`: the entity whose collider was hit.
 * `point`: world-space hit point.
 * `normal`: world-space surface normal at hit point.
 * `timeOfImpact`: ray parameter t (origin + direction * toi = hit point).
 */
export interface RaycastHit {
  entity: number;
  point: Vec3;
  normal: Vec3;
  timeOfImpact: number;
}

/** Native 3D ray filtering, applied before nearest-hit selection. */
export interface RaycastOptions {
  /** Exclude all colliders attached to these ECS bodies for this query only. */
  readonly excludeEntities?: readonly number[];
}

/** Per-call policy for 3D character movement; the character itself still moves. */
export type MoveAndSlideOptions =
  | {
      /** Include current support motion. This is the default live policy. */
      readonly bodyMotion?: 'live';
      /** Positive finite producer interval in seconds. Omit to use the World timestep. */
      readonly deltaTime?: number;
      /** Apply native contact impulses to dynamic bodies. Defaults to true. */
      readonly applyImpulsesToDynamicBodies?: boolean;
    }
  | {
      /** Resolve current geometry without integrating other bodies' motion. */
      readonly bodyMotion: 'frozen';
      /** Frozen movement consumes no time; custom intervals are invalid. */
      readonly deltaTime?: never;
      /** Frozen movement never applies impulses to other bodies. */
      readonly applyImpulsesToDynamicBodies?: false;
    };

/** Synchronous 3D character handoff; gravity and stance decisions remain game-owned. */
export interface CharacterSynchronization {
  readonly position: Vec3;
  readonly grounded: boolean;
}
/** Detached hit of a sphere moving from start to end; TOI is in [0, 1]. */
export interface SphereSweepHit {
  readonly entity: number;
  readonly colliderId: number;
  readonly timeOfImpact: number;
  readonly point: Vec3;
  readonly normal: Vec3;
  readonly initialOverlap: boolean;
}

export type PhysicsSweepError = Readonly<{
  code: 'sweep-input-invalid' | 'sweep-unavailable';
  expected: string;
  hint: string;
  detail: Readonly<{ field: string; actual?: unknown }>;
}>;

/** Fresh Rapier internal timings for one successfully completed native 3D step. */
export interface NativePhysicsStepTiming {
  readonly nativeStepIndex: number;
  /** World fixed-step tick associated with this native solve. */
  readonly fixedStep: number;
  readonly deltaSeconds: number;
  /** Rapier-reported durations in milliseconds. Sub-phases are included in their aggregate. */
  readonly timingMs: Readonly<{
    readonly step: number;
    readonly userChanges: number;
    readonly islandConstruction: number;
    readonly broadPhase: number;
    readonly narrowPhase: number;
    readonly collisionDetection: number;
    readonly solver: number;
    readonly velocityAssembly: number;
    readonly velocityResolution: number;
    readonly velocityUpdate: number;
    readonly velocityWriteback: number;
    readonly ccd: number;
    readonly ccdToiComputation: number;
    readonly ccdBroadPhase: number;
    readonly ccdNarrowPhase: number;
    readonly ccdSolver: number;
  }>;
}

/**
 * PhysicsWorld Resource interface — the engine-side API surface for physics
 * operations. Backend implementations (RapierPhysicsWorld3D/2D) satisfy this
 * contract.
 *
 * Inserted under `PhysicsWorldResource` by `createApp` when `opts.physics`
 * is set. AI users retrieve via `world.getResource(PhysicsWorldResource)`.
 *
 * All mutation methods are synchronous; physics step is driven by the tick
 * systems (syncBackend → stepSimulation → writeback), not by user calls.
 */
export interface PhysicsWorld {
  /** Read-only 3D volume sweep over native colliders; never a ray substitute. */
  sweepSphere?: (input: SphereSweepQuery) => Result<SphereSweepResult, PhysicsQueryFailure>;
  /** Native oriented primitive sweep, including stationary volume overlap. */
  sweepShape?: (input: ShapeSweepQuery) => Result<ShapeSweepResult, PhysicsQueryFailure>;
  /**
   * Observe fresh timing facts immediately after each successful native 3D
   * integration. Available only when `profileNativeStepTimings` was enabled
   * at backend construction. Worker steps and failed/skipped steps are omitted.
   */
  observeNativeStepTiming?: (listener: (timing: NativePhysicsStepTiming) => void) => () => void;
  /** Independent external results clock, already advanced by this World's host update.
   * Consumers must not add the current fixed delta a second time. */
  getSolverClock?: () => import('./solver-participant.js').PhysicsSolverClock;
  /** Bounded serialized input/output handoff. The backend invokes the callback inside step(),
   * after geometry admission and before native integration; results publish after writeback. */
  createSolverParticipant?: (
    input: import('./solver-participant.js').PhysicsSolverParticipantInput,
  ) => Result<import('./solver-participant.js').PhysicsSolverParticipant, PhysicsFixedError>;
  /** Last completed root-body sensor roster, including a valid empty publication.
   * Remains readable after sync and force admission; never queries a future step. */
  getSensorOverlaps?: (
    rootEntity: number,
    filterMask?: number,
  ) => Result<PhysicsSensorOverlaps, PhysicsFixedError>;
  getCommittedBodyDynamics?: (entity: number) => Result<PhysicsBodyDynamics, PhysicsFixedError>;
  /** Native primitive snapshots; packed groups use raycast's bilateral membership/filter rule. */
  getCommittedColliderPrimitives?: (
    entity: number,
    filterMask?: number,
  ) => Result<PhysicsColliderPrimitives, PhysicsFixedError>;
  /** Native OBB selects a whole accepted body, independently of snapshot element filters. */
  intersectsCommittedBodyObb?: (input: PhysicsBodyObbQuery) => Result<boolean, PhysicsFixedError>;
  /** Native additive force at a world point. Consumed and cleared by this exact step. */
  applyBodyForceAtPoint?: (input: PhysicsBodyForceInput) => Result<void, PhysicsFixedError>;
  /** Native additive world torque with the same accumulator lifetime as point forces. */
  applyBodyTorque?: (input: PhysicsBodyTorqueInput) => Result<void, PhysicsFixedError>;
  /** All enabled native collider hits, sorted by TOI then stable collider id.
   * Packed groups use the same bilateral membership/filter rule as raycast.
   * A backend without this capability cannot qualify a multi-hit consumer. */
  sweepSphereAll?: (
    startM: Vec3,
    endM: Vec3,
    radiusM: number,
    filterMask?: number,
  ) => Result<readonly SphereSweepHit[], PhysicsSweepError>;
  /** Transactionally create ordinary body joints; all endpoints must already be synchronized. */
  createManagedJoints?: (
    inputs: readonly ManagedJointInput[],
  ) => Result<ManagedJointBinding, ManagedPhysicsFailure>;
  /** Detached world-space body evidence; no Rapier object escapes. */
  getBodyMotion?: (entity: number) => Result<BodyMotion, ManagedPhysicsFailure>;
  /** Detached current native mass, world COM and effective inverse mass/inertia, without waking. */
  getBodyMassProperties?: (entity: number) => Result<BodyMassProperties, ManagedPhysicsFailure>;
  /** Detached world-space velocity at a finite world-space point, including angular motion about native COM. */
  getBodyPointVelocity?: (
    entity: number,
    point: PhysicsVector,
  ) => Result<PhysicsVector, ManagedPhysicsFailure>;
  /** Subscribe to motion invalidation, without allocating detached poses for unchanged bodies.
   * Covers explicit writes, lifecycle/policy changes and completed-step active/final-sleep
   * bodies. Notifications may repeat and do not certify a readable admission boundary:
   * enqueue the entity and read after physics writeback. Subscribe before the initial read.
   * Listeners must only enqueue work; disposal releases the subscription. Optional backends
   * without this capability require full polling. */
  onBodyMotionChange?: (listener: (entity: number) => void) => () => void;
  /** Bounded current solid contacts after writeback; optional packed groups match raycast filters. */
  getCurrentContacts?: (
    entity: number,
    filterMask?: number,
  ) => Result<PhysicsContactSnapshot, ManagedPhysicsFailure>;
  /** Current solid neighbors without decoding points or impulses; normals use a strict dot test. */
  getCurrentContactNeighbors?: (
    entity: number,
    filterMask?: number,
    normalFilter?: PhysicsContactNormalFilter,
  ) => Result<PhysicsContactNeighborsSnapshot, ManagedPhysicsFailure>;
  /** Atomic completed-step reads sharing native-owner validation within this
   * synchronous call. Each request retains its own mask, normal and visit limit. */
  getCurrentContactNeighborsBatch?: (
    requests: readonly {
      readonly entity: number;
      readonly filterMask?: number;
      readonly normalFilter?: PhysicsContactNormalFilter;
    }[],
  ) => Result<readonly PhysicsContactNeighborsSnapshot[], ManagedPhysicsFailure>;
  /** Read current Native impulse and multibody joints attached to this live entity.
   * No handles escape; unavailable during execution/admission or after retirement. */
  getBodyConstraintCount?: (entity: number) => Result<number, ManagedPhysicsFailure>;
  /** Request native wake without changing pose or velocity; contacts require the next step. */
  wakeBody?: (entity: number) => Result<void, ManagedPhysicsFailure>;
  /** Request native sleep, retaining body type, colliders and automatic collision/force wake.
   * Native sleep stops current motion; callers own eligibility. Refused during native execution/admission.
   * Does not publish derived geometry or replace the derived body's producer ownership. */
  sleepBody?: (entity: number) => Result<void, ManagedPhysicsFailure>;
  /** Explicit pose/velocity handoff. Call after synchronization and before step, never for visual blend. */
  setBodyMotion?: (
    entity: number,
    motion: Omit<BodyMotion, 'sleeping'>,
  ) => Result<void, ManagedPhysicsFailure>;
  /** Ordinary dynamic impulse, independent of derived geometry. */
  applyBodyImpulse?: (
    entity: number,
    impulse: PhysicsVector,
  ) => Result<void, ManagedPhysicsFailure>;
  /** World-space impulse at a finite world-space point, including native angular response about COM. */
  applyBodyImpulseAtPoint?: (
    entity: number,
    impulse: PhysicsVector,
    point: PhysicsVector,
  ) => Result<void, ManagedPhysicsFailure>;
  /** World-space angular impulse in N m s; wakes a dynamic body without moving its pose. */
  applyBodyAngularImpulse?: (
    entity: number,
    impulse: PhysicsVector,
  ) => Result<void, ManagedPhysicsFailure>;
  /** Current native solver joint count, including managed and derived joints. */
  getJointCount?: () => number;
  /**
   * Exclude exactly two live bodies from contacts, sensor intersections and KCC
   * obstacles, starting at the next step/query. All other pairs and authored
   * groups remain eligible. Missing capability must be refused by the caller.
   * Leases expire on body replacement, entity retirement or World detach.
   */
  acquirePairIsolation?: (
    input: PairIsolationInput,
  ) => Result<PairIsolationLease, PairIsolationError>;
  /**
   * Rapier 0.36 SoftBody cloth constructor. Optional — probe
   * `inspectPhysicsCapabilities(...).softBody` before calling.
   * Soft-body snapshots must not be used for deterministic rigid rollback
   * (upstream soft-contact snapshot divergence; see Rapier issue #1038).
   */
  createClothSoftBody?: (desc: SoftBodyClothDesc) => SoftBodyCreateResult;
  /** Triangle-mesh SoftBody whose particles match `vertices` 1:1. */
  createTrimeshSoftBody?: (desc: SoftBodyTrimeshDesc) => SoftBodyCreateResult;
  /** General tetrahedral SoftBody whose particles match `vertices` 1:1. */
  createTetrahedraSoftBody?: (desc: SoftBodyTetrahedraDesc) => SoftBodyCreateResult;
  /** Tetrahedral cuboid SoftBody lattice. */
  createCuboidSoftBody?: (desc: SoftBodyCuboidDesc) => SoftBodyCreateResult;
  /** Apply an impulse to a SoftBody (uniform or falloff around a point). */
  applySoftBodyImpulse?: (desc: SoftBodyImpulseDesc) => SoftBodyVoidResult;
  /** Apply per-particle impulses (wind or localized forces). */
  applySoftBodyParticleImpulses?: (desc: SoftBodyParticleImpulsesDesc) => SoftBodyVoidResult;
  /** Shift all SoftBody particles by a world-space delta. */
  shiftSoftBody?: (desc: SoftBodyShiftDesc) => SoftBodyVoidResult;
  /** Update target volume factor (>1 inflates, <1 deflates). */
  setSoftBodyVolumeFactor?: (body: SoftBodyRef, factor: number) => SoftBodyVoidResult;
  /** Reset accumulated plastic deformation back to initial rest shape. */
  resetSoftBodyPlasticity?: (body: SoftBodyRef) => SoftBodyVoidResult;
  /** Replace runtime soft-body material parameters (plasticity, tearing, softness). */
  setSoftBodyMaterial?: (body: SoftBodyRef, material: SoftBodyMaterialDesc) => SoftBodyVoidResult;
  /** Attach a soft-body particle to a synchronized rigid body entity (two-way coupled). */
  attachSoftBodyParticle?: (
    body: SoftBodyRef,
    particleIndex: number,
    entity: number,
  ) => SoftBodyVoidResult;
  /** Detach a soft-body particle from any attached rigid body. */
  detachSoftBodyParticle?: (body: SoftBodyRef, particleIndex: number) => SoftBodyVoidResult;
  /** Request an edge to tear on the next physics step (cutting tool). */
  tearSoftBodyEdge?: (body: SoftBodyRef, edgeIndex: number) => SoftBodyVoidResult;
  /** Read detached topology (boundary triangles, edges, stresses, cells, split pieces). */
  getSoftBodyTopology?: (body: SoftBodyRef) => SoftBodyTopologyResult;
  /** Primary SoftBody kinematic channel: set world targets for selected particles. */
  setSoftBodyKinematicTargets?: (desc: SoftBodyKinematicTargetsDesc) => SoftBodyVoidResult;
  /** Clear SoftBody kinematic targets so springs can settle. */
  clearSoftBodyKinematicTargets?: (desc: SoftBodyClearKinematicTargetsDesc) => SoftBodyVoidResult;
  /** Indices of particles currently within `radius` of a world-space point. */
  pickSoftBodyParticles?: (
    body: SoftBodyRef,
    point: PhysicsVector,
    radius: number,
  ) => Result<readonly number[], ManagedPhysicsFailure>;
  /** Remove a SoftBody created through this world. */
  removeSoftBody?: (body: SoftBodyRef) => SoftBodyVoidResult;
  /** Detached particle positions/velocities after the last completed step. */
  getSoftBodyParticles?: (body: SoftBodyRef) => SoftBodyParticlesResult;
  /** Drain SoftBody tear/cut events accumulated since the previous drain. */
  drainSoftBodyTearEvents?: () => SoftBodyTearEventsResult;

  // ── ECS-managed Deformable entity API (entity-keyed, no leaked native handles) ──
  /** True when the entity carries a live synchronized native deformable body. */
  hasDeformable?: (entity: number) => boolean;
  /** Read detached world-space particle positions and velocities for an ECS deformable entity. */
  getDeformableParticles?: (entity: number) => SoftBodyParticlesResult;
  /** Pick particles near a world point or along a ray on an ECS deformable entity. */
  pickDeformableParticles?: (
    entity: number,
    query: SoftBodyPickQuery,
  ) => Result<readonly SoftBodyParticleHit[], ManagedPhysicsFailure>;
  /** Set world-space kinematic particle targets on an ECS deformable entity. */
  setDeformableKinematicTargets?: (
    entity: number,
    desc: SoftBodyKinematicTargetsInput,
  ) => SoftBodyVoidResult;
  /** Clear kinematic particle targets on an ECS deformable entity so springs can settle. */
  clearDeformableKinematicTargets?: (
    entity: number,
    desc?: SoftBodyClearKinematicTargetsInput,
  ) => SoftBodyVoidResult;
  /** Apply a whole-body or point-falloff impulse to an ECS deformable entity. */
  applyDeformableImpulse?: (entity: number, desc: SoftBodyImpulseInput) => SoftBodyVoidResult;
  /** Apply per-particle impulses (such as aerodynamic wind) to an ECS deformable entity. */
  applyDeformableParticleImpulses?: (
    entity: number,
    desc: SoftBodyParticleImpulsesInput,
  ) => SoftBodyVoidResult;
  /** Attach an authored anchor group or explicit node list to a synchronized RigidBody entity. */
  attachDeformableAnchor?: (
    entity: number,
    anchor: string | readonly number[],
    rigidBodyEntity: number,
  ) => SoftBodyVoidResult;
  /** Detach an authored anchor group, explicit node list, or all anchors on an ECS deformable entity. */
  detachDeformableAnchor?: (
    entity: number,
    anchor?: string | readonly number[],
  ) => SoftBodyVoidResult;
  /** Reset an ECS deformable entity's particles to its rest pose under its current world transform. */
  resetDeformableToRest?: (entity: number) => SoftBodyVoidResult;
  /** Reset accumulated plastic deformation on an ECS deformable entity. */
  resetDeformablePlasticity?: (entity: number) => SoftBodyVoidResult;
  /** Release backend-native resources. Called by the owning physics plugin. */
  dispose(): void;
  /** Set world gravity vector. */
  setGravity(gravity: Vec3): void;

  /** Get current world gravity vector. */
  getGravity(): Vec3;

  /**
   * Cast a ray into the physics world and return the first hit.
   *
   * @param origin - world-space ray origin.
   * @param direction - normalized world-space ray direction.
   * @param maxDist - maximum ray distance (0 = infinite).
   * @param filterMask - 32-bit packed collision filter mask (optional).
   * @returns RaycastHit on hit, undefined on miss.
   */
  raycast(
    origin: Vec3,
    direction: Vec3,
    maxDist: number,
    filterMask?: number,
    options?: RaycastOptions,
  ): RaycastHit | undefined;

  /**
   * Place an existing body at a world-space position
   * before this call returns, zeroing velocity. The body, attached colliders,
   * and ECS Transform agree immediately, so a same-tick `moveAndSlide` starts
   * from the new position. Kinematic bodies also update their next step target.
   *
   * Call after `hasBody(entity)` reports readiness. Use for resetting after
   * out-of-bounds or reconciling a character to an authoritative position.
   * Does not accumulate velocity from the displacement
   * (unlike `world.set(entity, Transform, { translation: ... })` on
   * dynamic bodies, which would cause a velocity spike).
   *
   * @param entity - the entity with a registered native body.
   * @param position - new world-space position.
   * @throws PhysicsError `body-not-found` if the native body is not ready, or
   *   `invalid-body-config` for a non-finite position.
   */
  teleport(entity: number, position: Vec3): void;

  /**
   * Synchronize one existing kinematic CharacterController from its current
   * authored Collider/tuning, then place its world-space center and seed the
   * grounded output for an authoritative handoff. Resets native velocity like
   * teleport; does not step, scan/synchronize other entities or apply impulses.
   * Game-owned gravity velocity is not part of this state. The next
   * moveAndSlide computes contact again from the actual synchronized shape.
   * Requires registered physics systems and a ready body. Throws PhysicsError
   * for a missing body/collider, non-kinematic character or invalid state.
   */
  synchronizeCharacter(entity: number, state: CharacterSynchronization): void;

  /**
   * Move a kinematic character with collision response, slope handling,
   * auto-step, and ground-snap, then write the resolved position back to the
   * entity's `Transform` and `CharacterController.grounded`.
   *
   * This is the engine's unopinionated movement primitive (modeled on Unity
   * `CharacterController.Move`): the game layer computes `desiredDelta` from
   * input + gravity + jump, and `moveAndSlide` resolves it against the world
   * geometry. The entity must carry a `RigidBody({ type: 'kinematic' })`, a
   * `Collider`, and a `CharacterController` component.
   *
   * Tuning (offset / slope / auto-step / ground-snap) is read from the
   * `CharacterController` component each call. The optional call policy can
   * suppress impulses on other dynamic bodies. The explicit frozen policy also
   * ignores velocity-driven motion from other bodies and forces impulses off;
   * current geometric collision response remains active. Neither policy suppresses this
   * character's pose/collider/grounded writes and is not a non-mutating query.
   * Live `options.deltaTime` sets the producer interval for support motion and
   * impulses; desiredDelta already encodes active movement and is never scaled.
   * Omit it to use the World timestep. Split that interval across geometric
   * subdivisions; frozen correction legs consume no additional body-motion time.
   *
   * @param entity       the character entity (kinematic RigidBody + Collider + CharacterController).
   * @param desiredDelta the requested world-space displacement for this step.
   * @param options      optional 3D producer time, body-motion and dynamic-body impulse policy.
   * @returns the actual displacement applied after collision resolution.
   * @throws PhysicsError `body-not-found` if the entity has no Rapier body,
   *   `collider-not-found` if the body has no collider,
   *   `controller-requires-kinematic` if the body is not kinematic.
   */
  moveAndSlide(entity: number, desiredDelta: Vec3, options?: MoveAndSlideOptions): Vec3;

  /** Advance the physics simulation by one timestep. */
  step(deltaTime: number): void;

  /** Return the number of active rigid bodies in the physics world. */
  getBodyCount(): number;

  /**
   * Check whether a Rapier body exists for `entity`.
   *
   * Returns `true` after `ensureBody` has created a Rapier body for the entity
   * (which happens asynchronously via WASM fire-and-forget load + tick pipeline).
   * A RigidBody-only 3D entity is a native body even before derived shapes arrive.
   *
   * AI-user contract: before calling `moveAndSlide` inside a per-frame driver,
   * guard with `if (!pw.hasBody(entity)) return;` to avoid `body-not-found`
   * errors during the window between `app.start()` and the first
   * `physicsSyncBackend` tick that builds the body.
   */
  hasBody(entity: number): boolean;

  /**
   * Prepare a replacement set of local derived shapes without making it
   * queryable. The Rapier 3D implementation backs these shapes with one
   * native world and one ECS body; 2D backends may omit this optional seam.
   */
  prepareDerivedShapeCandidate?: (
    input: DerivedPhysicsCandidateInput,
  ) => Result<DerivedPhysicsCandidate, DerivedPhysicsError>;
  /**
   * Prepare one declared atomic group of distinct bodies. Every native shape
   * remains disabled until the complete returned roster is admitted together.
   * A failed member releases the whole preparation. The group consumes one
   * shared in-flight slot; its members share the ordinary candidate byte budget.
   */
  prepareDerivedShapeCandidates?: (
    inputs: readonly DerivedPhysicsCandidateInput[],
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /**
   * Prepare one type-only group against exact current owned publications.
   * Retains the accepted entities, shape revisions and native colliders. Admit
   * with admitDerivedShapeCandidates for the same paired callback/rollback.
   * Any replaced publication makes the preparation stale; receipt copies and
   * receipts from another PhysicsWorld are refused.
   */
  prepareDerivedBodyTypeCandidates?: (
    inputs: readonly DerivedBodyTypeCandidateInput[],
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /**
   * Queue a prepared candidate. The optional synchronous geometry commit runs
   * after fallible native preparation, before step/publication. It must either
   * commit its complete ECS binding or return failure without changing it.
   * Returned failure restores old physics; a thrown callback has uncertain ECS
   * writes and requires rebuild. Reentrant physics access is refused.
   */
  admitDerivedShapeCandidate?: (
    candidate: DerivedPhysicsCandidate,
    commitGeometry?: () => Result<void, Error>,
  ) => Result<DerivedPhysicsCandidate, DerivedPhysicsError>;
  /**
   * Queue one bounded replacement across distinct bodies. Native preparation
   * completes for every member before the single geometry callback; any member
   * failure rolls the group back. A thrown callback or failed rollback requires
   * rebuilding the PhysicsWorld. Preparation/candidate budgets remain shared.
   */
  admitDerivedShapeCandidates?: (
    candidates: readonly DerivedPhysicsCandidate[],
    commitGeometry?: () => Result<void, Error>,
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /**
   * Queue the union of complete declared preparation groups (each the full
   * roster returned by one prepareDerivedShapeCandidates call) as one bounded
   * replacement with the same single geometry callback and atomic rollback as
   * admitDerivedShapeCandidates. Lets a caller prepare disabled native shapes
   * over several ticks; every group keeps its in-flight preparation slot until
   * this admission. Individually prepared candidates and subsets are refused.
   */
  admitDerivedShapeCandidateGroups?: (
    groups: readonly (readonly DerivedPhysicsCandidate[])[],
    commitGeometry?: () => Result<void, Error>,
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /** Optional discoverable pre-Native veto. Preparation budgets, atomic rollback
   * and the later geometry commit are identical to admitDerivedShapeCandidates.
   * The guard observes a frozen detached complete roster before Native mutation;
   * false/throw/async rejects the whole group while retaining its old state. */
  admitDerivedShapeCandidatesGuarded?: (
    candidates: readonly DerivedPhysicsCandidate[],
    guard: DerivedPhysicsAdmissionGuard,
    commitGeometry?: () => Result<void, Error>,
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /** Borrowed ordering proof, present only inside the paired geometry commit. */
  getDerivedAdmission?: (
    entity?: number,
  ) =>
    | { readonly entity: number; readonly revision: number; readonly fixedStep: number }
    | undefined;
  /** Cancel a candidate that has not been published. */
  cancelDerivedShapeCandidate?: (
    candidate: DerivedPhysicsCandidate,
  ) => Result<void, DerivedPhysicsError>;
  /** Invalidate pending candidates without touching the last committed state. */
  invalidateDerivedShapeCandidates?: (reason?: string) => void;
  /** Actual Terrain collider asset and successfully adopted source version, after fixed-step sync. */
  getTerrainAssetVersion?: (
    entity: number,
  ) => { readonly asset: number; readonly version: number } | undefined;
  /** Read the most recent fixed-step publication for one body. */
  getDerivedPublication?: (entity: number) => DerivedPhysicsPublication | undefined;
  /** Retire one exact owned source without requiring another simulation tick.
   * A current candidate covers first-step shutdown before publication. The promise
   * settles after native readers release it; stale/foreign/replaced tokens fail.
   * Ordinary colliders, the ECS body and other source generations remain live. */
  retireDerivedSource?: (
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
  ) => Promise<Result<void, DerivedPhysicsError>>;
  /** Detached accepted collider shapes for one body, from the exact publication above. */
  getDerivedCollisionReceipt?: (entity: number) => DerivedPhysicsCollisionReceipt | undefined;
  /** Read the structured failure from the latest rejected admission, if any. */
  getDerivedFailure?: (entity: number) => DerivedPhysicsFailure | undefined;
  /** Read the committed body type without exposing a native Rapier body. */
  getDerivedBodyType?: (entity: number) => RigidBodyType | undefined;
  /** Read whether a native admission failure requires a full World rebuild. */
  getDerivedRecoveryState?: () => 'ready' | 'rebuild-required';
  /** Read detached mass evidence without exposing a native body handle. */
  getDerivedBodyMass?: (entity: number) => number | undefined;
  /** Read the committed world-space COM and velocities for one derived body. */
  getDerivedMotion?: (entity: number) => DerivedPhysicsMotion | undefined;
  /**
   * Apply a world-space impulse at a world-space point on the exact committed
   * dynamic body revision. Call after syncBackend and before stepSimulation.
   * Rejects queued admission, stale identity and invalid vectors; never moves
   * the pose directly. A partially failed native write requires World recovery.
   * The caller bounds impulse magnitude, normally maxForce * FixedTime.delta.
   */
  applyDerivedImpulse?: (input: {
    readonly entity: number;
    readonly sourceKey: string;
    readonly revision: number;
    readonly impulse: PhysicsVector;
    readonly point: PhysicsVector;
  }) => Result<void, DerivedPhysicsError>;
  /** Read the currently committed local shape identities for one body. */
  getDerivedShapes?: (entity: number) => readonly DerivedShapeState[];
  /** Conservative completed-step contact prefilter; undefined requires the full contact seam. */
  hasManagedContactPair?: (entity: number, other: number) => boolean | undefined;
  /** Read an immutable detached contact publication; held snapshots survive later drains. */
  getContactObservations?: () => readonly PhysicsContactObservation[];
  /** Complete the fixed-step publication after ECS writeback/contact sync. */
  finalizeDerivedFixedStep?: () => void;
  /** Capture portable, committed input for explicit rebuild/recovery. */
  captureDerivedPhysicsState?: () => DerivedPhysicsSnapshot;
  /** Read committed constraint identities and endpoints without capturing body geometry. */
  getDerivedConstraintStates?: () => readonly Pick<
    PhysicsConstraintInput,
    'id' | 'revision' | 'bodyA' | 'bodyB'
  >[];
  /** Restore a previously captured input through normal candidate admission. */
  restoreDerivedPhysicsState?: (
    snapshot: DerivedPhysicsSnapshot,
  ) => Result<readonly DerivedPhysicsCandidate[], DerivedPhysicsError>;
  /** Create/update/remove constraints in the same solver as ordinary bodies. */
  createDerivedConstraint?: (
    input: PhysicsConstraintInput,
  ) => Result<{ readonly id: string; readonly revision: number }, DerivedPhysicsError>;
  updateDerivedConstraint?: (
    input: PhysicsConstraintInput,
  ) => Result<{ readonly id: string; readonly revision: number }, DerivedPhysicsError>;
  removeDerivedConstraint?: (id: string) => Result<void, DerivedPhysicsError>;
  /** Controls the currently committed hinge without replacing it; revision fences stale owners. */
  setDerivedHingeMotor?: (
    id: string,
    revision: number,
    motor: {
      readonly targetVelocity: number;
      readonly damping: number;
      readonly maxForce: number;
    } | null,
  ) => Result<void, DerivedPhysicsError>;
}

/** 2D raycast hit result. */
export interface RaycastHit2D {
  entity: number;
  point: Vec2;
  normal: Vec2;
  timeOfImpact: number;
}

/** 2D PhysicsWorld Resource interface. */
export interface PhysicsWorld2D {
  /** Release backend-native resources. Called by the owning physics plugin. */
  dispose(): void;
  setGravity(gravity: Vec2): void;
  getGravity(): Vec2;
  raycast(
    origin: Vec2,
    direction: Vec2,
    maxDist: number,
    filterMask?: number,
  ): RaycastHit2D | undefined;
  /**
   * Immediately place an existing body at a world-space
   * 2D position and angle, synchronizing its colliders and ECS Transform.
   * Kinematic bodies update their next step target; velocity is cleared.
   * Call after `hasBody(entity)` reports readiness.
   * @throws PhysicsError `body-not-found` or `invalid-body-config` for
   *   non-finite inputs.
   */
  teleport(entity: number, position: Vec2, rotation: number): void;
  /**
   * Move a kinematic character with collision response, slope handling,
   * auto-step, and ground-snap (2D variant of {@link PhysicsWorld.moveAndSlide}).
   *
   * Resolves `desiredDelta` against the world geometry, writes the resolved
   * position back to the entity's `Transform` and `CharacterController.grounded`,
   * and returns the actual 2D displacement. The entity must carry a
   * `RigidBody({ type: 'kinematic' })`, a `Collider`, and a `CharacterController`.
   *
   * @param entity       the character entity (kinematic RigidBody + Collider + CharacterController).
   * @param desiredDelta the requested world-space 2D displacement for this step.
   * @returns the actual 2D displacement applied after collision resolution.
   * @throws PhysicsError `body-not-found`, `collider-not-found`, or
   *   `controller-requires-kinematic` (same contract as the 3D primitive).
   */
  moveAndSlide(entity: number, desiredDelta: Vec2): Vec2;
  step(deltaTime: number): void;
  getBodyCount(): number;

  /**
   * Check whether a Rapier 2D body exists for `entity`.
   *
   * See {@link PhysicsWorld.hasBody} for the full contract — the 2D variant
   * follows the same semantics.
   */
  hasBody(entity: number): boolean;
}

export const PhysicsWorldResource = defineResource<PhysicsWorld>('PhysicsWorld');

export const PhysicsWorld2DResource = defineResource<PhysicsWorld2D>('PhysicsWorld2D');

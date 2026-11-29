import { FixedTime, type World } from '@forgeax/engine-ecs';
import {
  cloneDerivedPhysicsInput,
  clonePhysicsConstraintInput,
  DERIVED_PHYSICS_LIMITS,
  type DerivedBodyTypeCandidateInput,
  type DerivedPhysicsAdmissionGuard,
  type DerivedPhysicsCandidate,
  type DerivedPhysicsCandidateInput,
  type DerivedPhysicsCollisionReceipt,
  DerivedPhysicsError,
  type DerivedPhysicsFailure,
  type DerivedPhysicsMotion,
  type DerivedPhysicsPublication,
  type DerivedPhysicsSnapshot,
  type DerivedPhysicsSourceTransform,
  type DerivedShapeInput,
  type DerivedShapeState,
  estimateDerivedPhysicsInputBytes,
  type PhysicsConstraintInput,
  type PhysicsContactObservation,
  PhysicsError,
  type PhysicsMassProperties,
  type PhysicsSensorOverlap,
  type PhysicsWorld,
  preserveCenterOfMassVelocity,
  validateMassProperties,
} from '@forgeax/engine-physics';
import {
  canonicalJson,
  err,
  ok,
  type Result,
  type RigidBodyType,
  sha256,
} from '@forgeax/engine-types';
import type { Collider as RapierCollider } from '../pkg/rapier.mjs';
import { allowedBodyVelocity } from './body-axis-locks.js';
import { BodyMotionReadback } from './body-motion-readback.js';
import { rapierBodyTypeFromString, rapierBodyTypeToString } from './body-type.js';
import { orderDerivedCandidateGroups } from './derived-admission-order.js';
import {
  copyDerivedShapeInputs,
  currentDerivedAdmission,
  describeDerivedConstraints,
  describeDerivedShapes,
  preflightDerivedBatch,
  projectPendingDerivedSources,
  queueGuardedDerivedAdmission,
  readNativeDerivedMotion,
  revalidatePendingDerivedCandidates,
} from './derived-admission-preflight.js';
import {
  applyDerivedMotion,
  captureDerivedBodyState,
  type DerivedAdmissionUndo,
  derivedBodyStateRestored,
} from './derived-admission-undo.js';
import {
  candidateNativeColliders,
  candidateShapeRecords,
  prepareDerivedBodyTypes,
  retainedDerivedGeometryCurrent,
} from './derived-body-type.js';
import { resolveAdmissionCredentials } from './derived-candidate-operations.js';
import {
  type DerivedAdmissionBatch,
  type DerivedAdmissionProjection,
  type DerivedBodyRecord,
  type DerivedBodySource,
  type DerivedCandidateRecord,
  type DerivedConstraintRecord,
  type DerivedShapeRecord,
  derivedRosterRefusal,
  derivedShapeHandles,
} from './derived-candidate-records.js';
import { createDerivedColliderGroup, stageDerivedColliders } from './derived-collider.js';
import { createDerivedJointData, validateConstraintInput } from './derived-constraint.js';
import { restoreDerivedDensities } from './derived-density.js';
import { GroupedContactEvents } from './grouped-contact-events.js';
import { RapierNativeQueries } from './native-query-operations.js';
import type {
  IsolatedPair,
  PhysicsEntityRecord,
  Rapier3DCollisionEvent,
  RapierRigidBody,
  RapierWorld,
} from './physics-entity-records.js';
import { type PhysicsSyncState, samePhysicsValue } from './physics-sync-descriptor.js';
import { primeGroupedContacts } from './prime-grouped-contacts.js';
import type { SharedCollisionGeometry } from './shared-collision-geometry.js';
import { projectSourceOwnedShape, sourceNativePose } from './source-owned-shape.js';
import type { StaticPhysicsResidency } from './static-residency.js';

/** Owns preparation, admission and retirement of derived native shapes and constraints. */
export abstract class RapierDerivedWorld extends RapierNativeQueries {
  protected abstract readonly staticResidency: StaticPhysicsResidency;

  protected readonly entityMap = new Map<number, PhysicsEntityRecord>();
  protected readonly dirtyPairPolicies = new Map<number, PhysicsEntityRecord>();
  protected readonly isolatedPairs = new Map<string, IsolatedPair>();
  /** Native collider identity prepared by its owner; callbacks never reenter native or ECS. */
  protected readonly isolationColliderOwners = new Map<number, number>();
  protected nativeExecuting = false;
  protected activeDerivedPreflight = false;
  private derivedCandidateInputReadDepth = 0;

  protected readonly motionReadback = new BodyMotionReadback();

  /**
   * Active overlap set per entity, maintained by draining the event queue each
   * step. `started` events add the pair both ways; `stopped` events remove it.
   * Read out into each entity's `CollidingEntities` component by
   * `writebackCollidingEntities`. Covers both solid contacts and sensor
   * intersections (Rapier emits CollisionEvent for both).
   */
  protected readonly collisionPairs = new Map<number, Set<number>>();

  protected readonly pendingCollisionEvents: Rapier3DCollisionEvent[] = [];

  protected readonly collisionEventHistory: Rapier3DCollisionEvent[] = [];

  /** One backend owns every derived shape; these maps are not a second world. */
  protected readonly derivedBodies = new Map<number, DerivedBodyRecord>();
  private readonly derivedCollisionReceipts = new WeakMap<
    DerivedBodyRecord,
    DerivedPhysicsCollisionReceipt
  >();
  protected readonly derivedCandidates = new Map<string, DerivedCandidateRecord>();
  protected readonly pendingDerivedCandidates = new Set<string>();
  protected readonly retiredDerivedBodies: DerivedBodyRecord[] = [];
  protected readonly derivedColliderToShape = new Map<
    number,
    { entity: number; id: string; grouped?: boolean; groupIndex?: number }
  >();
  protected readonly groupedContactEvents = new GroupedContactEvents();
  protected readonly derivedConstraints = new Map<string, DerivedConstraintRecord>();
  protected readonly derivedBodySources = new Map<number, DerivedBodySource>();
  protected readonly derivedPublications = new Map<number, DerivedPhysicsPublication>();
  protected readonly derivedFailures = new Map<number, DerivedPhysicsFailure>();
  protected readonly derivedContacts: PhysicsContactObservation[] = [];
  protected derivedContactPublication: readonly PhysicsContactObservation[] | undefined;
  protected readonly derivedPoisonedEntities = new Set<number>();
  private readonly physicsOwner = {};
  private candidateSequence = 0;
  protected derivedCandidateBytes = 0;
  protected backendGeneration = 1;
  protected fixedStep = 0;
  protected solverPending = false;
  protected solverCompletion: Promise<void> | undefined;
  protected readonly sensorColliderIdentities = new Map<number, PhysicsSensorOverlap>();
  protected contactDeltaTime = 0;
  protected derivedPublicationPending = false;
  protected worldIdentity: World | undefined;
  protected activeDerivedAdmission: DerivedCandidateRecord | undefined;

  /** Persistent ECS query + projection cursor for incremental backend sync. */
  protected syncState: PhysicsSyncState | undefined;

  protected disposed = false;

  protected markPairPolicyDirty(entity: number, record: PhysicsEntityRecord): void {
    // A released stale lease must not overwrite a replacement Body's work.
    if (this.entityMap.get(entity) === record) this.dirtyPairPolicies.set(entity, record);
  }

  protected syncIsolationCollider(collider: RapierCollider, entity: number): void {
    this.isolationColliderOwners.set(collider.handle, entity);
    const record = this.entityMap.get(entity);
    const mask =
      this.rapierModule.ActiveHooks.FILTER_CONTACT_PAIRS |
      this.rapierModule.ActiveHooks.FILTER_INTERSECTION_PAIRS;
    let hooks = collider.activeHooks() & ~mask;
    for (const pair of this.isolatedPairs.values()) {
      if (pair.bodyA === record || pair.bodyB === record) {
        hooks |= mask;
        break;
      }
    }
    // Rapier disables native contact recycling even when flagged hooks have no callback.
    if (collider.activeHooks() !== hooks) {
      collider.setActiveHooks(hooks);
      if (record !== undefined) this.markPairPolicyDirty(entity, record);
    }
  }

  protected fixedOperationAvailable(access: 'read' | 'write' = 'write'): boolean {
    return !(
      this.disposed ||
      this.recoveryBlocked() ||
      (this.nativeExecuting && (access === 'write' || !this.solverPending)) ||
      this.activeDerivedPreflight ||
      this.activeDerivedAdmission !== undefined ||
      this.derivedPublicationPending
    );
  }

  protected removePair(a: number, b: number): boolean {
    const removedA = this.collisionPairs.get(a)?.delete(b) ?? false;
    const removedB = this.collisionPairs.get(b)?.delete(a) ?? false;
    return removedA || removedB;
  }

  protected pushCollisionEvent(event: Rapier3DCollisionEvent): void {
    const ordered =
      event.entityA <= event.entityB
        ? event
        : {
            type: event.type,
            entityA: event.entityB,
            entityB: event.entityA,
            ...(event.fixedStep === undefined ? {} : { fixedStep: event.fixedStep }),
            ...(event.shapeB === undefined ? {} : { shapeA: event.shapeB }),
            ...(event.shapeA === undefined ? {} : { shapeB: event.shapeA }),
          };
    this.pendingCollisionEvents.push(ordered);
    this.collisionEventHistory.push(ordered);
  }
  /** Prepare disabled native shapes for one entity without changing queries. */
  prepareDerivedShapeCandidate(
    input: DerivedPhysicsCandidateInput,
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidate']>> {
    const pending = this.pendingDerivedMutation('prepareDerivedShapeCandidate');
    if (pending) return err(pending);
    this.assertActive('prepareDerivedShapeCandidate');
    return this.prepareDerivedShapeCandidateInternal(input);
  }

  /** Prepare one indivisible roster using the existing disabled-native owner. */
  prepareDerivedShapeCandidates(
    inputs: readonly DerivedPhysicsCandidateInput[],
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidates']>> {
    const pending = this.pendingDerivedMutation('prepareDerivedShapeCandidates');
    if (pending) return err(pending);
    this.assertActive('prepareDerivedShapeCandidates');
    const records: DerivedCandidateRecord[] = [];
    const batch: DerivedAdmissionBatch = Object.freeze({ records });
    let complete = false;
    // Reuse the native execution fence while caller inputs are copied and
    // disabled colliders are allocated; no partial roster can be observed.
    this.nativeExecuting = true;
    try {
      const count = Array.isArray(inputs) ? inputs.length : 0;
      if (
        !Number.isSafeInteger(count) ||
        count <= 0 ||
        count > DERIVED_PHYSICS_LIMITS.maxBatchCandidates
      )
        return DerivedPhysicsError.failure(
          'derived-candidate-invalid',
          `one preparation declares 1 to ${DERIVED_PHYSICS_LIMITS.maxBatchCandidates} bodies`,
          'submit one bounded complete replacement roster',
        );
      const entities = new Set<number>();
      const constraints = new Set<string>();
      for (let index = 0; index < count; index++) {
        const input = inputs[index];
        if (input === undefined)
          return DerivedPhysicsError.failure(
            'derived-candidate-invalid',
            'every declared batch member is present',
            'submit a complete dense input roster',
          );
        if (entities.has(input.entity))
          return DerivedPhysicsError.failure(
            'derived-candidate-invalid',
            'one preparation names each body once',
            'combine each body replacement before preparation',
            { entity: input.entity },
          );
        const prepared = this.prepareDerivedShapeCandidateInternal(input, batch);
        if (!prepared.ok) return prepared;
        const record = this.derivedCandidates.get(prepared.value.candidateId);
        if (record === undefined)
          return DerivedPhysicsError.failure(
            'derived-candidate-not-found',
            'the prepared member remains owned by this PhysicsWorld',
            'prepare the complete group after native ownership is restored',
          );
        records.push(record);
        entities.add(record.input.entity);
        for (const constraint of record.input.constraints ?? []) {
          if (constraints.has(constraint.id))
            return DerivedPhysicsError.failure(
              'derived-candidate-invalid',
              'one preparation names each constraint update once',
              'combine constraint updates in the complete roster',
              { constraintId: constraint.id },
            );
          constraints.add(constraint.id);
        }
      }
      Object.freeze(records);
      complete = true;
      return ok(Object.freeze(records.map((record) => record.token)));
    } finally {
      try {
        if (!complete)
          for (const record of records) {
            for (const collider of record.nativeColliders)
              this.removeNativeCollider(collider.handle);
            record.state = 'cancelled';
            this.releaseDerivedCandidate(record.token.candidateId);
          }
      } finally {
        this.nativeExecuting = false;
      }
    }
  }

  prepareDerivedBodyTypeCandidates(
    inputs: readonly DerivedBodyTypeCandidateInput[],
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedBodyTypeCandidates']>> {
    const pending = this.pendingDerivedMutation('prepareDerivedBodyTypeCandidates');
    if (pending) return err(pending);
    this.assertActive('prepareDerivedBodyTypeCandidates');
    this.nativeExecuting = true;
    try {
      return prepareDerivedBodyTypes(
        {
          identity: this.physicsOwner,
          generation: this.backendGeneration,
          healthy: !this.recoveryBlocked(),
          bodies: this.derivedBodies,
          publications: this.derivedPublications,
          candidates: this.derivedCandidates,
          pending: this.pendingDerivedCandidates,
          hasBody: (entity) => this.bodyForEntity(entity) !== undefined,
          nextId: (entity, revision) =>
            `derived:${this.backendGeneration}:${entity}:${++this.candidateSequence}:${revision}`,
          retain: (record) => {
            if (
              this.derivedCandidateBytes + record.bytes >
              DERIVED_PHYSICS_LIMITS.maxCandidateBytes
            )
              return DerivedPhysicsError.failure(
                'derived-candidate-budget-exceeded',
                'type-only tokens share the existing candidate byte budget',
                'publish or cancel another preparation',
                { reason: 'in-flight' },
              );
            this.derivedCandidates.set(record.token.candidateId, record);
            this.derivedCandidateBytes += record.bytes;
            return ok(undefined);
          },
          release: (id) => this.releaseDerivedCandidate(id),
        },
        inputs,
      );
    } finally {
      this.nativeExecuting = false;
    }
  }
  private copyInput(
    input: DerivedPhysicsCandidateInput,
  ): ReturnType<typeof cloneDerivedPhysicsInput> {
    this.derivedCandidateInputReadDepth++;
    try {
      return cloneDerivedPhysicsInput(input);
    } finally {
      this.derivedCandidateInputReadDepth--;
    }
  }

  private prepareDerivedShapeCandidateInternal(
    input: DerivedPhysicsCandidateInput,
    batch?: DerivedAdmissionBatch,
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidate']>> {
    if (input.worldIdentity !== undefined && input.worldIdentity !== this.worldIdentity) {
      return DerivedPhysicsError.failure(
        'derived-world-mismatch',
        'candidate belongs to the ECS World bound to this PhysicsWorld',
        'submit the candidate to the PhysicsWorld that owns its entity',
        { entity: input.entity },
      );
    }
    const hasEntityBody = this.entityMap.has(input.entity);
    const refuseExistingBodyCandidate = () => {
      if (hasEntityBody) {
        if (this.derivedPoisonedEntities.has(input.entity)) {
          return DerivedPhysicsError.failure(
            'derived-recovery-invalid',
            'the entity has a recoverable committed native PhysicsWorld state',
            'rebuild the PhysicsWorld from the last portable snapshot before retrying',
            { entity: input.entity },
          );
        }
        const active = this.derivedBodies.get(input.entity);
        if (active !== undefined && input.revision <= active.revision) {
          return DerivedPhysicsError.failure(
            'derived-candidate-stale',
            'candidate revision is newer than the committed derived shape revision',
            'read the latest publication and advance the consumer revision',
            { entity: input.entity, actual: input.revision, expected: `>${active.revision}` },
          );
        }
        const refusePendingBodyCandidate = () => {
          for (const pendingId of this.pendingDerivedCandidates) {
            const pending = this.derivedCandidates.get(pendingId);
            if (pending?.input.entity === input.entity) {
              return DerivedPhysicsError.failure(
                'derived-candidate-pending',
                'one body has at most one queued derived-shape candidate',
                'cancel or let the current candidate publish before preparing another',
                { entity: input.entity, candidateId: pendingId },
              );
            }
          }
          return undefined;
        };
        const pendingCandidateFailure = refusePendingBodyCandidate();
        if (pendingCandidateFailure !== undefined) return pendingCandidateFailure;
      }
      return undefined;
    };
    const existingBodyFailure = refuseExistingBodyCandidate();
    if (existingBodyFailure !== undefined) return existingBodyFailure;
    const copied = this.copyInput(input);
    if (!copied.ok) return copied;
    const validateSourceOwnership = () => {
      const activeSource = this.derivedBodies.get(copied.value.entity);
      if (
        activeSource?.sourceTransform !== undefined &&
        copied.value.sourceTransform === undefined &&
        (copied.value.shapes.length > 0 ||
          (copied.value.bodyType !== undefined && copied.value.bodyType !== 'static'))
      )
        return DerivedPhysicsError.failure(
          'derived-candidate-invalid',
          'a source-owned body remains source-owned or is explicitly retired before pose transfer',
          'publish a complete replacement with a valid source transform, or retire the accepted source',
          {
            entity: copied.value.entity,
            actual: { sourceKey: activeSource.sourceKey, revision: copied.value.revision },
          },
        );
      return undefined;
    };
    const ownershipFailure = validateSourceOwnership();
    if (ownershipFailure !== undefined) return ownershipFailure;
    const mass = validateMassProperties(copied.value.massProperties);
    if (!mass.ok) return mass;
    if (!hasEntityBody) {
      return DerivedPhysicsError.failure(
        'derived-body-not-found',
        'candidate entity has a committed body in this PhysicsWorld',
        'wait for physics reconciliation before preparing derived shapes',
        { entity: input.entity },
      );
    }
    const candidateBytes = estimateDerivedPhysicsInputBytes(copied.value);
    if (this.derivedCandidateBytes + candidateBytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes) {
      return DerivedPhysicsError.failure(
        'derived-candidate-budget-exceeded',
        `candidate source and native geometry POD fit ${DERIVED_PHYSICS_LIMITS.maxCandidateBytes} bytes`,
        'publish or cancel another candidate, or reduce the candidate geometry',
        {
          entity: input.entity,
          actual: this.derivedCandidateBytes + candidateBytes,
          reason:
            candidateBytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes ? 'oversized' : 'in-flight',
        },
      );
    }
    const body = this.bodyForEntity(input.entity);
    if (body === undefined) {
      return DerivedPhysicsError.failure(
        'derived-body-not-found',
        'candidate entity resolves to a live native body',
        'wait for the next ECS physics sync',
        { entity: input.entity },
      );
    }
    // Recheck the group's preparation credit after potentially reentrant getters.
    const first = batch?.records[0];
    const refusePreparationCapacity = () => {
      if (
        first === undefined ||
        this.derivedCandidates.get(first.token.candidateId) !== first ||
        first.batch !== batch
      ) {
        const preparations = new Set(
          [...this.derivedCandidates.values()].map((record) => record.batch ?? record),
        );
        if (
          (batch === undefined || !preparations.has(batch)) &&
          preparations.size >= DERIVED_PHYSICS_LIMITS.maxCandidates
        ) {
          return DerivedPhysicsError.failure(
            'derived-candidate-budget-exceeded',
            `this PhysicsWorld keeps at most ${DERIVED_PHYSICS_LIMITS.maxCandidates} in-flight preparations`,
            'cancel or publish an existing candidate before preparing another',
            { entity: input.entity, actual: preparations.size, reason: 'in-flight' },
          );
        }
      }
      return undefined;
    };
    const capacityFailure = refusePreparationCapacity();
    if (capacityFailure !== undefined) return capacityFailure;
    const candidateInput = Object.freeze({
      ...copied.value,
      ...(mass.value === undefined ? {} : { massProperties: mass.value }),
    });
    const privateInput = candidateInput; // Admission retains the detached first copy.
    // Publication checks read entity/revision, not geometry. Keep their public
    // metadata detached, but copy the already isolated Shape buffers only if
    // a caller actually inspects them. Admission always owns privateInput.
    const publicInput = cloneDerivedPhysicsInput({ ...privateInput, shapes: [] });
    if (!publicInput.ok) return publicInput;
    let inspectedShapes: DerivedPhysicsCandidateInput['shapes'] | undefined;
    const tokenInput = Object.freeze({
      ...publicInput.value,
      get shapes() {
        inspectedShapes ??= cloneDerivedPhysicsInput({
          entity: privateInput.entity,
          revision: privateInput.revision,
          sourceKey: privateInput.sourceKey,
          shapes: privateInput.shapes,
        }).unwrap().shapes;
        return inspectedShapes;
      },
    });
    let staged: ReturnType<typeof stageDerivedColliders>;
    try {
      const oldBody = this.derivedBodies.get(input.entity);
      const geometryOwner =
        oldBody !== undefined &&
        samePhysicsValue(oldBody.sourceTransform, privateInput.sourceTransform)
          ? oldBody
          : undefined;
      staged = stageDerivedColliders(
        privateInput.shapes,
        geometryOwner,
        (shape, previous) =>
          this.createDerivedCollider(
            body,
            shape,
            previous,
            privateInput.bodyType === 'dynamic' && privateInput.massProperties?.mode === 'explicit',
            privateInput.sourceTransform,
          ),
        (handle) =>
          (!this.derivedColliderToShape.get(handle)?.grouped ||
            (privateInput.bodyType === 'dynamic' &&
              privateInput.massProperties?.mode === 'explicit')) &&
          this.raw.colliders.contains(handle) &&
          this.raw.getCollider(handle)?.handle === handle &&
          this.raw.getCollider(handle)?.parent()?.handle === body.handle,
        (handle) => this.removeNativeCollider(handle),
      );
    } catch (cause) {
      return DerivedPhysicsError.failure(
        'derived-backend-failed',
        'Rapier can create every candidate collider while it remains disabled',
        'reduce the candidate or rebuild the PhysicsWorld after a native failure',
        { entity: input.entity, reason: cause instanceof Error ? cause.message : String(cause) },
      );
    }
    const candidateId = `derived:${this.backendGeneration}:${input.entity}:${++this.candidateSequence}:${input.revision}`;
    let record: DerivedCandidateRecord;
    const token: DerivedPhysicsCandidate = Object.freeze({
      candidateId,
      generation: this.backendGeneration,
      owner: this.physicsOwner,
      input: tokenInput,
      get state() {
        return record.state;
      },
    });
    record = {
      token,
      ...staged,
      input: privateInput,
      bytes: candidateBytes,
      state: 'ready',
      ...(batch === undefined ? {} : { batch }),
    };
    this.derivedCandidates.set(candidateId, record);
    this.derivedCandidateBytes += candidateBytes;
    return ok(token);
  }

  /** Queue a prepared candidate for the next call to `step()`. */
  admitDerivedShapeCandidate(
    candidate: DerivedPhysicsCandidate,
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidate']>> {
    const pending = this.pendingDerivedMutation('admitDerivedShapeCandidate');
    if (pending) return err(pending);
    this.assertActive('admitDerivedShapeCandidate');
    const prepared = this.derivedCandidates.get(candidate.candidateId);
    if (prepared?.batch !== undefined && candidate.owner === this.physicsOwner)
      return DerivedPhysicsError.failure(
        'derived-candidate-invalid',
        'a declared preparation is admitted as one complete group',
        'pass every returned member to admitDerivedShapeCandidates',
      );
    const admitted = this.admitDerivedShapeCandidateInternal(candidate);
    if (admitted.ok && commitGeometry !== undefined) {
      const record = this.derivedCandidates.get(candidate.candidateId);
      if (record !== undefined) record.commitGeometry = commitGeometry;
    }
    return admitted;
  }

  /**
   * Queue the union of complete declared preparation groups as one bounded
   * replacement. Each group is exactly the roster of one
   * prepareDerivedShapeCandidates call, so a caller can spread native shape
   * preparation over several ticks and still admit, commit and roll back the
   * whole replacement atomically.
   */
  admitDerivedShapeCandidateGroups(
    groups: readonly (readonly DerivedPhysicsCandidate[])[],
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidateGroups']>> {
    const pending = this.pendingDerivedMutation('admitDerivedShapeCandidateGroups');
    if (pending) return err(pending);
    this.assertActive('admitDerivedShapeCandidateGroups');
    const candidates: DerivedPhysicsCandidate[] = [];
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!Array.isArray(group) || group.length === 0)
        return DerivedPhysicsError.failure(
          'derived-candidate-invalid',
          'every admitted preparation group is one nonempty returned roster',
          'pass each prepareDerivedShapeCandidates result as one group',
        );
      candidates.push(...group);
    }
    return this.admitDerivedShapeCandidates(candidates, commitGeometry, true);
  }

  /**
   * Queue one complete declared preparation group (or up to maxCandidates
   * individually prepared candidates). `unionOfGroups` is the internal mode
   * of admitDerivedShapeCandidateGroups.
   */
  admitDerivedShapeCandidates(
    candidates: readonly DerivedPhysicsCandidate[],
    commitGeometry?: () => Result<void, Error>,
    unionOfGroups = false,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidates']>> {
    const pending = this.pendingDerivedMutation('admitDerivedShapeCandidates');
    if (pending) return err(pending);
    if (!unionOfGroups) this.assertActive('admitDerivedShapeCandidates');
    const records: DerivedCandidateRecord[] = [];
    const sources = new Map<number, DerivedBodySource>();
    const constraints = new Set<string>();
    const invalid = (reason: string) =>
      new DerivedPhysicsError(
        'derived-candidate-invalid',
        'one bounded admission contains distinct prepared bodies and constraint updates',
        'prepare one candidate per body and submit the complete replacement together',
        { reason },
      );
    if (candidates.length === 0 || candidates.length > DERIVED_PHYSICS_LIMITS.maxBatchCandidates)
      return err(invalid('invalid batch size'));
    // Resolve credentials before mutating the queue. Never use caller input as
    // the source projection or invalidate another owner's matching token ID.
    const credentialFailure = resolveAdmissionCredentials(
      this.derivedCandidates,
      this.physicsOwner,
      () => this.backendGeneration,
      candidates,
      records,
      sources,
      constraints,
      invalid,
    );
    if (credentialFailure !== undefined) return credentialFailure;
    const first = records[0];
    if (first === undefined) return err(invalid('empty preparation group'));
    const refusal = derivedRosterRefusal(records, unionOfGroups);
    if (refusal !== undefined) return err(invalid(refusal));
    // All caller credentials have been resolved. Frozen owned tokens keep
    // the following synchronous validation and enqueue free of caller getters.
    const queuedSources = this.pendingDerivedSources();
    for (const [entity, source] of queuedSources)
      if (!sources.has(entity)) sources.set(entity, source);
    const projection = { sources, queuedSources };
    const validateAdmissionRecords = () => {
      for (const record of records) {
        const checked = this.admitDerivedShapeCandidateInternal(record.token, projection, true);
        if (!checked.ok) {
          for (const record of records) {
            if (this.derivedCandidates.has(record.token.candidateId))
              this.rejectPreparedCandidate(record, checked.error);
          }
          return checked;
        }
      }
      return undefined;
    };
    const recordFailure = validateAdmissionRecords();
    if (recordFailure !== undefined) return recordFailure;
    const batch: DerivedAdmissionBatch = Object.freeze({
      records: Object.freeze(records),
      ...(commitGeometry === undefined ? {} : { commitGeometry }),
    });
    for (const record of records) record.batch = batch;
    const queued: DerivedPhysicsCandidate[] = [];
    for (const record of records) {
      const admitted = this.admitDerivedShapeCandidateInternal(record.token, projection);
      if (!admitted.ok) {
        this.rejectPreparedCandidate(first, admitted.error);
        return admitted;
      }
      queued.push(admitted.value);
    }
    const queueError = this.revalidatePendingDerivedCandidates(first);
    if (queueError !== undefined) return err(queueError);
    return ok(Object.freeze(queued));
  }

  admitDerivedShapeCandidatesGuarded(
    candidates: readonly DerivedPhysicsCandidate[],
    guard: DerivedPhysicsAdmissionGuard,
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidatesGuarded']>> {
    const pending = this.pendingDerivedMutation('admitDerivedShapeCandidatesGuarded');
    if (pending) return err(pending);
    this.assertActive('admitDerivedShapeCandidatesGuarded');
    return queueGuardedDerivedAdmission(
      guard,
      () => this.admitDerivedShapeCandidates(candidates, commitGeometry),
      this.derivedCandidates,
    );
  }
  private preflightDerivedBatch(
    group: readonly DerivedCandidateRecord[],
  ): DerivedPhysicsError | undefined {
    const guard = group[0]?.batch?.preflight;
    if (guard === undefined) return;
    return preflightDerivedBatch(group, {
      generation: this.backendGeneration,
      bodies: this.derivedBodies,
      records: this.derivedCandidates,
      pending: this.pendingDerivedCandidates,
      body: (entity) => this.bodyForEntity(entity),
      execute: (states) => {
        this.activeDerivedPreflight = true;
        this.nativeExecuting = true;
        try {
          return guard(states);
        } finally {
          this.activeDerivedPreflight = false;
          this.nativeExecuting = false;
        }
      },
      validate: (record) =>
        this.validateDerivedAdmission(record.input, this.pendingDerivedSources()),
    });
  }
  getDerivedAdmission(
    entity?: number,
  ):
    | { readonly entity: number; readonly revision: number; readonly fixedStep: number }
    | undefined {
    return currentDerivedAdmission(
      this.activeDerivedAdmission,
      entity,
      () => this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1,
    );
  }

  private admitDerivedShapeCandidateInternal(
    candidate: DerivedPhysicsCandidate,
    projection?: DerivedAdmissionProjection,
    validateOnly = false,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidate']>> {
    this.assertActive('admitDerivedShapeCandidate');
    const record = this.derivedCandidates.get(candidate.candidateId);
    if (
      record === undefined ||
      candidate.owner !== this.physicsOwner ||
      record.token.owner !== candidate.owner ||
      candidate.generation !== this.backendGeneration
    ) {
      return DerivedPhysicsError.failure(
        'derived-candidate-not-found',
        'candidate belongs to the current PhysicsWorld generation',
        'discard stale candidate credentials and prepare from committed input again',
        { candidateId: candidate.candidateId },
      );
    }
    if (this.derivedPoisonedEntities.has(record?.input.entity ?? -1)) {
      return DerivedPhysicsError.failure(
        'derived-recovery-invalid',
        'the candidate entity is stopped after an unrecoverable native admission failure',
        'rebuild the PhysicsWorld from its portable snapshot before retrying',
        { entity: record?.input.entity, candidateId: candidate.candidateId },
      );
    }
    if (record.state === 'cancelled' || record.state === 'invalidated') {
      return DerivedPhysicsError.failure(
        'derived-candidate-cancelled',
        'candidate has not been cancelled or invalidated',
        'prepare a new candidate from the latest committed revision',
        { candidateId: candidate.candidateId },
      );
    }
    if (record.state !== 'ready') {
      return DerivedPhysicsError.failure(
        'derived-candidate-pending',
        'a prepared candidate is admitted at most once',
        'retain the returned queued receipt and wait for fixed-step publication',
        { candidateId: candidate.candidateId },
      );
    }
    return this.enqueueDerivedCandidate(record, candidate, validateOnly, projection);
  }

  private enqueueDerivedCandidate(
    record: DerivedCandidateRecord,
    candidate: DerivedPhysicsCandidate,
    validateOnly: boolean,
    projection?: DerivedAdmissionProjection,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidate']>> {
    const queuedSources = projection?.queuedSources ?? this.pendingDerivedSources();
    const newestPendingRevision = queuedSources.get(record.input.entity)?.revision;
    const pendingSources =
      projection?.sources ??
      new Map(queuedSources).set(record.input.entity, {
        sourceKey: record.input.sourceKey,
        revision: record.input.revision,
      });
    const admissionError = this.validateDerivedAdmission(record.input, pendingSources);
    if (admissionError !== undefined) {
      this.rejectPreparedCandidate(record, admissionError);
      return err(admissionError);
    }
    const active = this.derivedBodies.get(record.input.entity);
    if (
      (record.sharedGeometry !== undefined && active !== record.sharedGeometry.owner) ||
      (record.retainedGeometry !== undefined
        ? active !== record.retainedGeometry
        : active !== undefined && record.input.revision <= active.revision)
    ) {
      const stale = new DerivedPhysicsError(
        'derived-candidate-stale',
        'candidate revision is newer than the committed shape revision',
        'advance the consumer revision before admission',
        { entity: record.input.entity, candidateId: candidate.candidateId },
      );
      this.rejectPreparedCandidate(record, stale);
      return err(stale);
    }
    if (newestPendingRevision !== undefined && record.input.revision <= newestPendingRevision) {
      const stale = new DerivedPhysicsError(
        'derived-candidate-stale',
        'candidate revision advances every already queued revision for the body',
        'admit only the newest body revision at a fixed-step boundary',
        {
          entity: record.input.entity,
          candidateId: candidate.candidateId,
          expected: `>${newestPendingRevision}`,
          actual: record.input.revision,
        },
      );
      this.rejectPreparedCandidate(record, stale);
      return err(stale);
    }
    if (validateOnly) return ok(record.token);
    record.state = 'queued';
    this.pendingDerivedCandidates.add(candidate.candidateId);
    // A batch already projects its complete source roster. Revalidate after
    // the whole synchronous enqueue, rather than after each partial prefix.
    if (projection === undefined) {
      const queueError = this.revalidatePendingDerivedCandidates(record);
      if (queueError !== undefined) return err(queueError);
    }
    return ok(record.token);
  }

  private revalidatePendingDerivedCandidates(
    admitted: DerivedCandidateRecord,
  ): DerivedPhysicsError | undefined {
    return revalidatePendingDerivedCandidates(
      this.pendingDerivedCandidates,
      this.derivedCandidates,
      admitted,
      (record, sources) => this.validateDerivedAdmission(record.input, sources),
      (record, error) => this.rejectPreparedCandidate(record, error),
    );
  }

  /** Cancel candidate-native resources; the committed state remains untouched. */
  cancelDerivedShapeCandidate(
    candidate: DerivedPhysicsCandidate,
  ): ReturnType<NonNullable<PhysicsWorld['cancelDerivedShapeCandidate']>> {
    const pending = this.pendingDerivedMutation('cancelDerivedShapeCandidate');
    if (pending) return err(pending);
    this.assertActive('cancelDerivedShapeCandidate');
    const record = this.derivedCandidates.get(candidate.candidateId);
    if (
      record === undefined ||
      candidate.owner !== this.physicsOwner ||
      this.derivedBodies.get(record.input.entity)?.candidateId === candidate.candidateId
    ) {
      if (
        candidate.owner === this.physicsOwner &&
        [...this.derivedBodies.values()].some((body) => body.candidateId === candidate.candidateId)
      ) {
        return DerivedPhysicsError.failure(
          'derived-candidate-cancelled',
          'a published candidate remains the committed result until replaced',
          'submit a newer candidate instead of cancelling committed state',
          { candidateId: candidate.candidateId },
        );
      }
      return DerivedPhysicsError.failure(
        'derived-candidate-not-found',
        'candidate belongs to the current PhysicsWorld',
        'ignore already-retired credentials and prepare again when needed',
        { candidateId: candidate.candidateId },
      );
    }
    for (const member of record.batch?.records ?? [record]) {
      this.pendingDerivedCandidates.delete(member.token.candidateId);
      for (const collider of member.nativeColliders) this.removeNativeCollider(collider.handle);
      member.state = 'cancelled';
      this.releaseDerivedCandidate(member.token.candidateId);
    }
    return ok(undefined);
  }

  /** Reject all in-flight derived work while preserving the last publication. */
  invalidateDerivedShapeCandidates(reason = 'consumer-invalidated'): void {
    if (this.derivedCandidateInputReadDepth > 0 && this.nativeExecuting) {
      if (this.solverPending || this.activeDerivedAdmission !== undefined || this.disposed)
        this.assertActive('invalidateDerivedShapeCandidates');
    } else this.assertActive('invalidateDerivedShapeCandidates');
    const committedCandidateIds = new Set(
      [...this.derivedBodies.values()].map((body) => body.candidateId),
    );
    for (const [id, record] of this.derivedCandidates) {
      if (record.state === 'published' || committedCandidateIds.has(id)) continue;
      record.state = 'invalidated';
      for (const collider of record.nativeColliders) this.removeNativeCollider(collider.handle);
      this.releaseDerivedCandidate(id);
    }
    this.pendingDerivedCandidates.clear();
    void reason;
  }

  getTerrainAssetVersion(
    entity: number,
  ): { readonly asset: number; readonly version: number } | undefined {
    this.assertCommittedReadable('getTerrainAssetVersion');
    if (this.recoveryBlocked()) return undefined;
    const binding = this.terrainColliders.get(entity);
    const version = binding === undefined ? undefined : this.sharedGeometry?.version(binding.asset);
    return binding === undefined || version === undefined
      ? undefined
      : { asset: binding.asset, version };
  }

  getDerivedPublication(entity: number): DerivedPhysicsPublication | undefined {
    this.assertCommittedReadable('getDerivedPublication');
    if (this.recoveryBlocked()) return undefined;
    return this.derivedPublications.get(entity);
  }

  async retireDerivedSource(
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
  ): Promise<Result<void, DerivedPhysicsError>> {
    const readRetiringSourceCredential = () => {
      const candidate =
        'owner' in credential ? this.derivedCandidates.get(credential.candidateId) : undefined;
      const entity = 'owner' in credential ? credential.input.entity : credential.entity;
      const publication = this.derivedPublications.get(entity);
      const body = this.derivedBodies.get(entity);
      const record = this.entityMap.get(entity);
      return { candidate, entity, publication, body, record };
    };
    const { candidate, entity, publication, body, record } = readRetiringSourceCredential();
    const stale = () =>
      DerivedPhysicsError.failure(
        'derived-candidate-stale',
        'an exact current backend-owned source credential',
        'read the current publication or retain its admitted candidate before retirement',
        { entity, candidateId: credential.candidateId },
      );
    if (
      this.disposed ||
      !record ||
      credential.generation !== this.backendGeneration ||
      ('owner' in credential
        ? credential.owner !== this.physicsOwner ||
          candidate?.token !== credential ||
          (candidate.state !== 'ready' && candidate.state !== 'queued')
        : publication !== credential || body?.candidateId !== credential.candidateId)
    )
      return stale();

    if (candidate === undefined && body === undefined) return stale();
    const sourceKey = candidate?.input.sourceKey ?? body?.sourceKey;
    if (sourceKey === undefined) return stale();
    const expectedBody = body?.candidateId === credential.candidateId ? body : undefined;
    try {
      while (this.solverPending) await this.solverCompletion;
    } catch (cause) {
      if (this.disposed) return ok(undefined);
      return DerivedPhysicsError.failure(
        'derived-backend-failed',
        'the source native reader acknowledges retirement',
        'dispose or rebuild the failed PhysicsWorld before releasing its native lifetime',
        { entity, reason: String(cause) },
        { cause },
      );
    }
    if (this.disposed) return ok(undefined);
    const current = this.derivedBodies.get(entity);
    const validateRetiringSourceCredential = () => {
      if (
        this.entityMap.get(entity) !== record ||
        (expectedBody === undefined
          ? this.derivedCandidates.get(credential.candidateId) !== candidate ||
            (current !== body && current?.candidateId !== credential.candidateId)
          : current !== expectedBody || current.sourceKey !== sourceKey) ||
        (!('owner' in credential) && this.derivedPublications.get(entity) !== credential)
      )
        return stale();
      return undefined;
    };
    const credentialFailure = validateRetiringSourceCredential();
    if (credentialFailure !== undefined) return credentialFailure;
    const completeRetiringSource = () => {
      const busy = this.pendingDerivedMutation('retireDerivedSource');
      if (busy) return err(busy);
      try {
        this.assertActive('retireDerivedSource');
        const cancelRetiringSourceCandidates = () => {
          for (const pending of [...this.derivedCandidates.values()]) {
            if (
              pending.input.entity !== entity ||
              pending.input.sourceKey !== sourceKey ||
              pending.token.candidateId === current?.candidateId
            )
              continue;
            const cancelled = this.cancelDerivedShapeCandidate(pending.token);
            if (!cancelled.ok) return cancelled;
          }
          return undefined;
        };
        const cancellation = cancelRetiringSourceCandidates();
        if (cancellation !== undefined) return cancellation;
        if (current?.candidateId !== credential.candidateId) {
          if (candidate && this.derivedCandidates.get(candidate.token.candidateId) === candidate)
            return this.cancelDerivedShapeCandidate(candidate.token);
          return ok(undefined);
        }
        const retired = this.retiredDerivedBodies.filter(
          (previous) => previous.entity === entity && previous.sourceKey === sourceKey,
        );
        const shapeIds = new Set(
          [current, ...retired].flatMap((owned) => owned.shapes.map((shape) => shape.input.id)),
        );
        const retireOwnedSourceShapes = () => {
          for (const owned of [current, ...retired]) {
            for (const handle of owned.shapes.flatMap(derivedShapeHandles)) {
              this.removeNativeCollider(handle);
              if (this.raw.colliders.contains(handle))
                throw new Error('Native collider retirement failed');
            }
            this.pendingDerivedCandidates.delete(owned.candidateId);
            this.releaseDerivedCandidate(owned.candidateId);
            const index = this.retiredDerivedBodies.indexOf(owned);
            if (index >= 0) this.retiredDerivedBodies.splice(index, 1);
          }
        };
        retireOwnedSourceShapes();
        const retireOwnedSourceConstraints = () => {
          for (const [id, constraint] of this.derivedConstraints) {
            const input = constraint.input;
            if (
              (input.bodyA === entity && input.bodyASource.sourceKey === sourceKey) ||
              (input.bodyB === entity && input.bodyBSource.sourceKey === sourceKey)
            ) {
              this.removeNativeConstraint(constraint.handle);
              if (this.raw.getImpulseJoint(constraint.handle))
                throw new Error('Native constraint retirement failed');
              this.derivedConstraints.delete(id);
            }
          }
        };
        retireOwnedSourceConstraints();
        const retireOwnedSourceContacts = () => {
          for (let index = this.derivedContacts.length - 1; index >= 0; index--) {
            const contact = this.derivedContacts[index];
            if (contact === undefined) throw new Error('Derived contact roster invariant failed');
            if (
              (contact.entityA === entity &&
                contact.shapeA !== undefined &&
                shapeIds.has(contact.shapeA)) ||
              (contact.entityB === entity &&
                contact.shapeB !== undefined &&
                shapeIds.has(contact.shapeB))
            )
              this.derivedContacts.splice(index, 1);
          }
        };
        retireOwnedSourceContacts();
        this.derivedContactPublication = undefined;
        this.groupedContactEvents.removeShapes(entity, shapeIds);
        const retireOwnedSourceEvents = () => {
          for (const events of [this.pendingCollisionEvents, this.collisionEventHistory]) {
            for (let index = events.length - 1; index >= 0; index--) {
              const event = events[index];
              if (event === undefined) throw new Error('Collision event roster invariant failed');
              if (
                (event.entityA === entity &&
                  event.shapeA !== undefined &&
                  shapeIds.has(event.shapeA)) ||
                (event.entityB === entity &&
                  event.shapeB !== undefined &&
                  shapeIds.has(event.shapeB))
              )
                events.splice(index, 1);
            }
          }
        };
        retireOwnedSourceEvents();
        this.derivedCollisionReceipts.delete(current);
        this.derivedBodies.delete(entity);
        this.derivedPublications.delete(entity);
        this.derivedBodySources.delete(entity);
        this.derivedFailures.delete(entity);
        const restoreRetiredSourceBody = () => {
          const nativeBody = this.bodyForEntity(entity);
          if (nativeBody) {
            restoreDerivedDensities(
              this.bodyColliders(nativeBody),
              undefined,
              record.authoredDensity ?? 1,
              [],
              [],
              this.derivedColliderToShape,
            );
            this.restoreAutomaticMass(nativeBody, record.additionalMass);
            record.automaticAdditionalMass = record.additionalMass;
          }
          for (const other of [...(this.collisionPairs.get(entity) ?? [])]) {
            if (!this.bodiesShareCollision(entity, other) && this.removePair(entity, other))
              this.pushCollisionEvent({
                type: 'stopped',
                entityA: entity,
                entityB: other,
                fixedStep: this.fixedStep,
              });
          }
        };
        restoreRetiredSourceBody();
        return ok(undefined);
      } catch (cause) {
        this.derivedPoisonedEntities.add(entity);
        return DerivedPhysicsError.failure(
          'derived-backend-failed',
          'all exact-source native resources retire together',
          'dispose or rebuild the PhysicsWorld after failed native retirement',
          { entity, reason: String(cause) },
          { cause },
        );
      }
    };
    return completeRetiringSource();
  }

  getDerivedCollisionReceipt(entity: number): DerivedPhysicsCollisionReceipt | undefined {
    this.assertCommittedReadable('getDerivedCollisionReceipt');
    if (this.recoveryBlocked()) return undefined;
    const body = this.derivedBodies.get(entity);
    const publication = this.derivedPublications.get(entity);
    if (
      !body ||
      !publication ||
      body.revision !== publication.revision ||
      body.candidateId !== publication.candidateId
    )
      return undefined;
    const cached = this.derivedCollisionReceipts.get(body);
    if (cached?.publication === publication) return cached;
    const shapes: DerivedPhysicsCollisionReceipt['shapes'] = Object.freeze(
      body.shapes.flatMap(({ input }): DerivedPhysicsCollisionReceipt['shapes'][number][] => {
        if (input.kind === 'convex-compound')
          return [
            Object.freeze({
              kind: 'convex-compound',
              id: input.id,
              revision: input.revision,
              origin: Object.freeze([...input.origin]) as typeof input.origin,
              rotation: Object.freeze([...input.rotation]) as typeof input.rotation,
              pieces: Object.freeze(input.pieces.map((piece) => Object.freeze(Array.from(piece)))),
            }),
          ];
        if (input.kind === 'trimesh')
          return [
            Object.freeze({
              kind: 'trimesh',
              id: input.id,
              revision: input.revision,
              origin: Object.freeze([...input.origin]) as typeof input.origin,
              rotation: Object.freeze([...input.rotation]) as typeof input.rotation,
              vertices: Object.freeze(Array.from(input.vertices)),
              indices: Object.freeze(Array.from(input.indices)),
            }),
          ];
        return [];
      }),
    );
    const receipt = Object.freeze({
      publication,
      sourceKey: body.sourceKey,
      ...(body.sourceTransform === undefined ? {} : { sourceTransform: body.sourceTransform }),
      shapes,
    });
    this.derivedCollisionReceipts.set(body, receipt);
    return receipt;
  }

  getDerivedFailure(entity: number): DerivedPhysicsFailure | undefined {
    const failure = this.derivedFailures.get(entity);
    return failure === undefined ? undefined : { ...failure };
  }

  getDerivedBodyType(entity: number): RigidBodyType | undefined {
    this.assertCommittedReadable('getDerivedBodyType');
    if (this.recoveryBlocked()) return undefined;
    const body = this.bodyForEntity(entity);
    if (body === undefined) return undefined;
    return rapierBodyTypeToString(this.rapierModule, body.bodyType());
  }

  getDerivedBodyMass(entity: number): number | undefined {
    this.assertCommittedReadable('getDerivedBodyMass');
    if (this.recoveryBlocked()) return undefined;
    const body = this.bodyForEntity(entity);
    return body === undefined ? undefined : body.mass();
  }

  getDerivedMotion(entity: number): DerivedPhysicsMotion | undefined {
    this.assertCommittedReadable('getDerivedMotion');
    if (this.recoveryBlocked() || !this.derivedBodies.has(entity)) return undefined;
    const body = this.bodyForEntity(entity);
    if (body === undefined) return undefined;
    return readNativeDerivedMotion(body);
  }

  applyDerivedImpulse(
    input: Parameters<NonNullable<PhysicsWorld['applyDerivedImpulse']>>[0],
  ): Result<void, DerivedPhysicsError> {
    const pending = this.pendingDerivedMutation('applyDerivedImpulse');
    if (pending) return err(pending);
    this.assertActive('applyDerivedImpulse');
    const refuse = (code: DerivedPhysicsError['code'], expected: string) =>
      DerivedPhysicsError.failure(
        code,
        expected,
        'read the committed dynamic body and submit a finite impulse outside pending admission',
        { entity: input.entity },
      );
    if (this.recoveryBlocked())
      return refuse('derived-recovery-invalid', 'PhysicsWorld is healthy');
    const record = this.derivedBodies.get(input.entity);
    const body = this.bodyForEntity(input.entity);
    if (record === undefined || body === undefined)
      return refuse('derived-body-not-found', 'a committed derived body exists');
    if (record.sourceKey !== input.sourceKey || record.revision !== input.revision)
      return refuse(
        'derived-candidate-stale',
        'impulse identity matches the committed body revision',
      );
    if (
      this.derivedPublicationPending ||
      [...this.pendingDerivedCandidates].some(
        (id) => this.derivedCandidates.get(id)?.input.entity === input.entity,
      )
    )
      return refuse('derived-candidate-pending', 'the body has no unpublished native mutation');
    if (
      rapierBodyTypeToString(this.rapierModule, body.bodyType()) !== 'dynamic' ||
      ![input.impulse, input.point].every(
        (vector) =>
          Array.isArray(vector) &&
          vector.length === 3 &&
          vector.every((value) => Number.isFinite(value) && Number.isFinite(Math.fround(value))),
      )
    )
      return refuse(
        'derived-candidate-invalid',
        'a dynamic body receives finite Float32 world vectors',
      );
    try {
      this.contactDeltaTime = 0;
      body.applyImpulseAtPoint(
        { x: input.impulse[0], y: input.impulse[1], z: input.impulse[2] },
        { x: input.point[0], y: input.point[1], z: input.point[2] },
        true,
      );
      const linear = body.linvel(),
        angular = body.angvel();
      if (![linear.x, linear.y, linear.z, angular.x, angular.y, angular.z].every(Number.isFinite))
        throw new Error('native impulse produced non-finite motion');
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(input.entity);
      return DerivedPhysicsError.failure(
        'derived-backend-failed',
        'native impulse completes with finite motion',
        'rebuild the World from a previously committed snapshot',
        { entity: input.entity, reason: cause instanceof Error ? cause.message : String(cause) },
      );
    }
  }

  getDerivedRecoveryState(): 'ready' | 'rebuild-required' {
    return this.recoveryBlocked() ? 'rebuild-required' : 'ready';
  }

  getDerivedShapes(entity: number): readonly DerivedShapeState[] {
    this.assertCommittedReadable('getDerivedShapes');
    if (this.recoveryBlocked()) return [];
    const body = this.derivedBodies.get(entity);
    if (body === undefined) return [];
    return describeDerivedShapes(body, entity);
  }

  getDerivedConstraintStates(): readonly Pick<
    PhysicsConstraintInput,
    'id' | 'revision' | 'bodyA' | 'bodyB'
  >[] {
    this.assertCommittedReadable('getDerivedConstraintStates');
    return describeDerivedConstraints(this.derivedConstraints);
  }

  captureDerivedPhysicsState(): DerivedPhysicsSnapshot {
    this.assertCommittedReadable('captureDerivedPhysicsState');
    return Object.freeze({
      generation: this.backendGeneration,
      fixedStep: this.fixedStep,
      bodies: Object.freeze(
        [...this.derivedBodies.values()].map((body) => ({
          entity: body.entity,
          revision: body.revision,
          sourceKey: body.sourceKey,
          ...(body.bodyType === undefined ? {} : { bodyType: body.bodyType }),
          ...(body.velocityPolicy === undefined ? {} : { velocityPolicy: body.velocityPolicy }),
          ...(body.sourceTransform === undefined ? {} : { sourceTransform: body.sourceTransform }),
          shapes: copyDerivedShapeInputs(body),
          ...(body.massProperties === undefined ? {} : { massProperties: body.massProperties }),
          ...(body.sourceTransform !== undefined
            ? {}
            : (() => {
                const motion = this.getDerivedMotion(body.entity);
                return motion === undefined ? {} : { motion };
              })()),
          constraints: Object.freeze(this.constraintsForBody(body.entity)),
        })),
      ),
    });
  }

  restoreDerivedPhysicsState(
    snapshot: DerivedPhysicsSnapshot,
  ): ReturnType<NonNullable<PhysicsWorld['restoreDerivedPhysicsState']>> {
    const pending = this.pendingDerivedMutation('restoreDerivedPhysicsState');
    if (pending) return err(pending);
    this.assertActive('restoreDerivedPhysicsState');
    const snapshotSources = new Map<number, DerivedBodySource>();
    for (const body of snapshot.bodies) {
      if (snapshotSources.has(body.entity)) {
        return DerivedPhysicsError.failure(
          'derived-candidate-invalid',
          'a portable snapshot contains one committed body row per entity',
          'capture the snapshot from one PhysicsWorld without duplicate entities',
          { entity: body.entity },
        );
      }
      snapshotSources.set(body.entity, {
        sourceKey: body.sourceKey,
        revision: body.revision,
      });
    }
    const preparedCandidates: DerivedPhysicsCandidate[] = [];
    const restoredConstraintIds = new Set<string>();
    for (const body of snapshot.bodies) {
      const prepared = this.prepareDerivedShapeCandidate({
        entity: body.entity,
        revision: body.revision,
        sourceKey: body.sourceKey,
        shapes: body.shapes,
        ...(body.bodyType === undefined ? {} : { bodyType: body.bodyType }),
        ...(body.velocityPolicy === undefined ? {} : { velocityPolicy: body.velocityPolicy }),
        ...(body.motion === undefined ? {} : { motion: body.motion }),
        ...(body.sourceTransform === undefined ? {} : { sourceTransform: body.sourceTransform }),
        ...(body.massProperties === undefined ? {} : { massProperties: body.massProperties }),
        constraints: body.constraints.filter((constraint) => {
          if (restoredConstraintIds.has(constraint.id)) return false;
          restoredConstraintIds.add(constraint.id);
          return true;
        }),
      });
      if (!prepared.ok) {
        for (const candidate of preparedCandidates) this.cancelDerivedShapeCandidate(candidate);
        return prepared;
      }
      preparedCandidates.push(prepared.value);
    }
    if (preparedCandidates.length === 0) return ok([]);
    return this.admitDerivedShapeCandidates(preparedCandidates);
  }

  createDerivedConstraint(
    input: PhysicsConstraintInput,
  ): ReturnType<NonNullable<PhysicsWorld['createDerivedConstraint']>> {
    return this.installDerivedConstraint(input, false);
  }

  updateDerivedConstraint(
    input: PhysicsConstraintInput,
  ): ReturnType<NonNullable<PhysicsWorld['updateDerivedConstraint']>> {
    return this.installDerivedConstraint(input, true);
  }

  removeDerivedConstraint(
    id: string,
  ): ReturnType<NonNullable<PhysicsWorld['removeDerivedConstraint']>> {
    const pending = this.pendingDerivedMutation('removeDerivedConstraint');
    if (pending) return err(pending);
    this.assertActive('removeDerivedConstraint');
    const existing = this.derivedConstraints.get(id);
    if (existing === undefined) {
      return DerivedPhysicsError.failure(
        'derived-constraint-not-found',
        'constraint identity is currently committed',
        'ignore repeated cleanup or reconcile the owning constraint set',
        { constraintId: id },
      );
    }
    this.removeNativeConstraint(existing.handle);
    this.derivedConstraints.delete(id);
    return ok(undefined);
  }

  setDerivedHingeMotor(
    id: string,
    revision: number,
    motor: {
      readonly targetVelocity: number;
      readonly damping: number;
      readonly maxForce: number;
    } | null,
  ): ReturnType<NonNullable<PhysicsWorld['setDerivedHingeMotor']>> {
    this.assertActive('setDerivedHingeMotor');
    const record = this.derivedConstraints.get(id);
    if (!record || record.input.kind !== 'hinge')
      return DerivedPhysicsError.failure(
        'derived-constraint-not-found',
        'a live owned hinge',
        'create the hinge before controlling its motor',
        { constraintId: id },
      );
    if (record.input.revision !== revision)
      return DerivedPhysicsError.failure(
        'derived-constraint-stale',
        'the committed constraint revision',
        'refresh the owning hinge binding',
        { constraintId: id, actual: revision, expected: String(record.input.revision) },
      );
    const pendingReplacement = () => {
      for (const candidate of this.derivedCandidates.values()) {
        if (candidate.state !== 'ready' && candidate.state !== 'queued') continue;
        if (
          candidate.input.entity === record.input.bodyA ||
          candidate.input.entity === record.input.bodyB ||
          candidate.input.constraints?.some((constraint) => constraint.id === id)
        )
          return DerivedPhysicsError.failure(
            'derived-candidate-pending',
            'hinge endpoints have no prepared or queued replacement',
            'publish or cancel the owning candidate before changing its motor',
            { constraintId: id },
          );
      }
      return undefined;
    };
    const pendingFailure = pendingReplacement();
    if (pendingFailure !== undefined) return pendingFailure;
    const { motor: previous, ...base } = record.input;
    const input = { ...base, ...(motor === null ? {} : { motor: { ...motor } }) };
    const checked = validateConstraintInput(input);
    if (!checked.ok) return checked;
    try {
      const joint = this.raw.getImpulseJoint(record.handle);
      if (!joint) throw Error('Native hinge is unavailable');
      joint.configureMotorVelocity(motor?.targetVelocity ?? 0, motor?.damping ?? 0);
      joint.setMotorMaxForce(motor?.maxForce ?? 0);
      this.derivedConstraints.set(id, {
        input: clonePhysicsConstraintInput(input),
        handle: record.handle,
      });
      this.bodyForEntity(input.bodyA)?.wakeUp();
      this.bodyForEntity(input.bodyB)?.wakeUp();
      return ok(undefined);
    } catch (cause) {
      let reason = cause instanceof Error ? cause.message : String(cause);
      try {
        const joint = this.raw.getImpulseJoint(record.handle);
        if (joint) {
          joint.configureMotorVelocity(previous?.targetVelocity ?? 0, previous?.damping ?? 0);
          joint.setMotorMaxForce(previous?.maxForce ?? 0);
        }
      } catch (rollback) {
        reason += `; motor rollback failed: ${String(rollback)}`;
      }
      return DerivedPhysicsError.failure(
        'derived-backend-failed',
        'native hinge velocity motor control',
        'inspect the active hinge and backend state',
        { constraintId: id, reason },
      );
    }
  }

  private createDerivedCollider(
    body: RapierRigidBody,
    shape: DerivedShapeInput,
    previous?: DerivedShapeRecord,
    allowGroups = false,
    sourceTransform?: DerivedPhysicsSourceTransform,
  ): { readonly handle: number; readonly colliderHandles?: readonly number[] } {
    const { colliders } = createDerivedColliderGroup(
      this.rapierModule,
      this.raw,
      body,
      sourceTransform === undefined ? shape : projectSourceOwnedShape(shape, sourceTransform),
      previous,
      allowGroups,
    );
    try {
      for (const [groupIndex, collider] of colliders.entries()) {
        this.syncIsolationCollider(collider, body.userData);
        this.derivedColliderToShape.set(collider.handle, {
          entity: body.userData,
          id: shape.id,
          ...(colliders.length > 1 ? { grouped: true, groupIndex } : {}),
        });
      }
      const first = colliders[0];
      if (first === undefined) return this.colliderFailure('derived shape produced no collider');
      return {
        handle: first.handle,
        ...(colliders.length > 1
          ? {
              colliderHandles: Object.freeze(colliders.map((collider) => collider.handle)),
            }
          : {}),
      };
    } catch (error) {
      for (const collider of colliders) this.removeNativeCollider(collider.handle);
      throw error;
    }
  }

  protected removeNativeCollider(handle: number): void {
    this.sensorColliderIdentities.delete(handle);
    this.isolationColliderOwners.delete(handle);
    this.derivedColliderToShape.delete(handle);
    if (!this.raw.colliders.contains(handle)) return;
    try {
      const collider = (this.raw as RapierWorld).getCollider(handle);
      if (collider !== null && collider !== undefined && collider.handle === handle) {
        (this.raw as RapierWorld).removeCollider(collider, false);
      }
    } catch {
      // Native removal is idempotent from the Engine lifecycle perspective.
    }
  }

  private createNativeConstraint(
    input: PhysicsConstraintInput,
  ): Result<{ readonly handle: number }, DerivedPhysicsError> {
    let native: RapierWorld | undefined;
    try {
      const bodyA = this.bodyForEntity(input.bodyA);
      const bodyB = this.bodyForEntity(input.bodyB);
      if (bodyA === undefined || bodyB === undefined) {
        return DerivedPhysicsError.failure(
          'derived-body-not-found',
          'both constraint endpoints have committed bodies in this PhysicsWorld',
          'reconcile both entities before creating the constraint',
          { constraintId: input.id },
        );
      }
      const jointData = createDerivedJointData(this.rapierModule, input);
      native = this.raw.createImpulseJoint(jointData, bodyA, bodyB, true);
      if (input.kind === 'hinge' && input.limits !== undefined)
        native.setLimits(input.limits[0], input.limits[1]);
      if (input.kind === 'hinge' && input.motor) {
        native.configureMotorVelocity(input.motor.targetVelocity, input.motor.damping);
        native.setMotorMaxForce(input.motor.maxForce);
      }
      return ok({ handle: native.handle });
    } catch (cause) {
      if (native !== undefined) this.removeNativeConstraint(native.handle);
      return DerivedPhysicsError.failure(
        'derived-backend-failed',
        'the selected Rapier joint can be created for both endpoint bodies',
        'repair endpoint state or use a supported spring/hinge input',
        {
          constraintId: input.id,
          reason: cause instanceof Error ? cause.message : String(cause),
        },
      );
    }
  }

  protected rememberDerivedFailure(
    record: DerivedCandidateRecord,
    error: DerivedPhysicsError,
    recovery: DerivedPhysicsFailure['recovery'],
  ): void {
    record.state = 'failed';
    this.pendingDerivedCandidates.delete(record.token.candidateId);
    this.derivedFailures.set(
      record.input.entity,
      Object.freeze({
        candidateId: record.token.candidateId,
        entity: record.input.entity,
        revision: record.input.revision,
        fixedStep: this.fixedStep,
        error,
        recovery,
      }),
    );
    this.releaseDerivedCandidate(record.token.candidateId);
  }

  protected rejectPreparedCandidate(
    record: DerivedCandidateRecord,
    error: DerivedPhysicsError,
  ): void {
    for (const member of record.batch?.records ?? [record]) {
      if (!this.derivedCandidates.has(member.token.candidateId)) continue;
      for (const collider of member.nativeColliders) this.removeNativeCollider(collider.handle);
      this.rememberDerivedFailure(member, error, 'old-state-retained');
    }
  }

  protected processDerivedCandidates(): boolean {
    if (this.pendingDerivedCandidates.size === 0) return false;
    const pendingRecords = [...this.pendingDerivedCandidates]
      .map((id) => this.derivedCandidates.get(id))
      .filter((record): record is DerivedCandidateRecord => record?.state === 'queued');
    const { ordered, cyclic } = orderDerivedCandidateGroups(pendingRecords);
    for (const { record, key } of cyclic)
      this.rejectPreparedCandidate(
        record,
        new DerivedPhysicsError(
          'derived-constraint-invalid',
          'cyclic endpoint updates share one batch',
          'submit mutually dependent body replacements together',
          { candidateId: key },
        ),
      );
    let geometryCommitted = false;
    for (const group of ordered) {
      if (this.derivedPoisonedEntities.size > 0) break;
      const first = group[0];
      if (first === undefined) continue;
      if (
        group.some(
          (record) =>
            record.state !== 'queued' ||
            !this.pendingDerivedCandidates.has(record.token.candidateId),
        )
      )
        continue;
      // Validate the whole final projection before any native body changes.
      const rejected = this.derivedGroupRejection(group) ?? this.preflightDerivedBatch(group);
      if (rejected !== undefined) {
        this.rejectPreparedCandidate(first, rejected);
        continue;
      }
      if (this.admitDerivedGroup(group)) geometryCommitted = true;
    }
    return geometryCommitted;
  }

  private derivedGroupRejection(
    group: readonly DerivedCandidateRecord[],
  ): DerivedPhysicsError | undefined {
    const sources = this.pendingDerivedSources();
    for (const record of group) {
      const rejected = this.derivedRecordRejection(record, sources);
      if (rejected !== undefined) return rejected;
    }
    return undefined;
  }

  private derivedRecordRejection(
    record: DerivedCandidateRecord,
    sources: ReadonlyMap<number, DerivedBodySource>,
  ): DerivedPhysicsError | undefined {
    const entity = record.input.entity;
    const projected = sources.get(entity);
    if (projected !== undefined && record.input.revision < projected.revision)
      return new DerivedPhysicsError(
        'derived-candidate-stale',
        'fixed-step admission publishes the final queued body revisions',
        'discard the older group and prepare a complete replacement',
        { entity },
      );
    if (
      (record.retainedGeometry !== undefined || record.sharedGeometry !== undefined) &&
      !retainedDerivedGeometryCurrent(
        record,
        this.derivedBodies.get(entity),
        this.raw,
        this.bodyForEntity(entity)?.handle,
      )
    )
      return new DerivedPhysicsError(
        'derived-candidate-stale',
        'admission retains the exact accepted geometry owner',
        'read its new publication and prepare again',
        { entity },
      );
    if (this.derivedPoisonedEntities.has(entity))
      return new DerivedPhysicsError(
        'derived-recovery-invalid',
        'every batch body has recoverable native state',
        'rebuild the PhysicsWorld before retrying',
        { entity },
      );
    if (this.bodyForEntity(entity) === undefined)
      return new DerivedPhysicsError(
        'derived-body-not-found',
        'every batch body remains live through admission',
        'reconcile entities and prepare again',
        { entity },
      );
    return this.validateDerivedAdmission(record.input, sources);
  }

  /** Commits every member or rolls back the whole group; returns whether geometry was accepted. */
  private admitDerivedGroup(group: readonly DerivedCandidateRecord[]): boolean {
    let geometryCommitted = false;
    const undos: DerivedAdmissionUndo[] = [];
    for (const record of group) {
      const undo = this.captureDerivedAdmissionUndo(record);
      try {
        const committed = this.stageDerivedRecord(undo);
        if (this.acceptDerivedGeometry(undo, group)) geometryCommitted = true;
        this.adoptDerivedRecord(record, committed);
        undos.push(undo);
      } catch (cause) {
        this.failDerivedGroup(group, undo, undos, cause);
        break;
      }
    }
    return geometryCommitted;
  }

  private captureDerivedAdmissionUndo(record: DerivedCandidateRecord): DerivedAdmissionUndo {
    const entity = record.input.entity;
    const old = this.derivedBodies.get(entity);
    const body = this.bodyForEntity(entity);
    return {
      record,
      body,
      bodyState: captureDerivedBodyState(body),
      old,
      automaticAdditionalMass: this.entityMap.get(entity)?.automaticAdditionalMass ?? 0,
      automaticRecordMass: this.entityMap.get(entity)?.automaticAdditionalMass,
      entityScale: this.entityMap.get(entity)?.scale,
      source: this.derivedBodySources.get(entity),
      publication: this.derivedPublications.get(entity),
      colliders: this.bodyColliders(body).map((collider) => ({
        collider,
        density: typeof collider.density === 'function' ? collider.density() : undefined,
        enabled: typeof collider.isEnabled === 'function' ? collider.isEnabled() : true,
      })),
      constraints: new Map(this.derivedConstraints),
      stagedConstraints: new Map<string, DerivedConstraintRecord>(),
      geometryCommitUncertain: false,
    };
  }

  /** Applies the candidate natively and returns the body record it will own once accepted. */
  private stageDerivedRecord(undo: DerivedAdmissionUndo): DerivedBodyRecord {
    const committed = this.applyStagedBody(undo);
    const policy = this.entityMap.get(undo.record.input.entity);
    const body = undo.body;
    if (policy && body)
      this.syncBodyAxes(
        undo.record.input.entity,
        body,
        policy.lockRotation,
        policy.translationAxes,
        policy.rotationAxes,
      );
    return committed;
  }

  private applyStagedBody(undo: DerivedAdmissionUndo): DerivedBodyRecord {
    const { record, body, old } = undo;
    // Invalidation carries no native values and remains valid if admission rolls back.
    this.motionReadback.enroll(record.input.entity, true);
    this.motionReadback.notify(record.input.entity);
    primeGroupedContacts(
      this.raw,
      old,
      candidateShapeRecords(record),
      this.derivedColliderToShape,
      this.groupedContactEvents,
    );
    this.stageDerivedConstraints(record, undo.stagedConstraints);
    if (record.input.bodyType !== undefined)
      body.setBodyType(rapierBodyTypeFromString(this.rapierModule, record.input.bodyType), true);
    this.enableCandidateColliders(record);
    // Disable superseded shapes before the mass refresh. They carry no mass
    // after admission, but Rapier still integrates every enabled collider's
    // mass properties, which dominates retiring many voxel bodies at once.
    if (old !== undefined && record.retainedGeometry === undefined)
      this.retireReplacedDerivedShapes(record, old);
    if (record.input.sourceTransform !== undefined) {
      const transform = sourceNativePose(record.input.sourceTransform);
      body.setTranslation(
        { x: transform.position[0], y: transform.position[1], z: transform.position[2] },
        true,
      );
      body.setRotation(
        {
          x: transform.rotation[0],
          y: transform.rotation[1],
          z: transform.rotation[2],
          w: transform.rotation[3],
        },
        true,
      );
      const entityRecord = this.entityMap.get(record.input.entity);
      if (entityRecord !== undefined)
        entityRecord.scale = Object.freeze(
          transform.scale.map(Math.abs),
        ) as typeof entityRecord.scale;
    }
    if (record.input.motion?.rotation !== undefined) {
      const [x, y, z, w] = record.input.motion.rotation;
      body.setRotation({ x, y, z, w }, true);
    }
    this.applyDerivedMass(
      body,
      record.input.massProperties,
      undo.bodyState.worldCom,
      record.input.velocityPolicy ?? 'preserve',
      this.entityMap.get(record.input.entity)?.additionalMass ?? 0,
      record.input.entity,
      record.input.shapes,
      candidateNativeColliders(record),
    );
    if (record.input.motion !== undefined)
      applyDerivedMotion(
        body,
        record.input.motion,
        this.entityMap.get(record.input.entity)?.lockRotation === true,
        this.entityMap.get(record.input.entity)?.translationAxes ?? 7,
        this.entityMap.get(record.input.entity)?.rotationAxes ?? 7,
      );
    // Retire joints against this committed revision only. Other queued
    // endpoints may still fail and retain their previous joints.
    if (this.derivedConstraints.size > 0) this.retireSupersededConstraints(record);
    this.adoptStagedConstraints(record, undo.stagedConstraints);
    return {
      entity: record.input.entity,
      sourceKey: record.input.sourceKey,
      generation: this.backendGeneration,
      revision: record.input.revision,
      bodyType: record.input.bodyType,
      velocityPolicy: record.input.velocityPolicy,
      candidateId: record.token.candidateId,
      inputDigest:
        record.input.inputDigest ??
        sha256(
          canonicalJson({
            sourceKey: record.input.sourceKey,
            revision: record.input.revision,
            shapes: record.input.shapes.map(({ id, revision, kind }) => ({ id, revision, kind })),
          }),
        ),
      shapes: candidateShapeRecords(record),
      massProperties: record.input.massProperties,
      sourceTransform: record.input.sourceTransform,
      constraints: record.retainedGeometry?.constraints ?? [...(record.input.constraints ?? [])],
    };
  }

  private stageDerivedConstraints(
    record: DerivedCandidateRecord,
    staged: Map<string, DerivedConstraintRecord>,
  ): void {
    for (const constraint of record.input.constraints ?? []) {
      const created = this.createNativeConstraint(constraint);
      if (!created.ok) throw created.error;
      staged.set(constraint.id, {
        input: clonePhysicsConstraintInput(constraint),
        handle: created.value.handle,
      });
    }
  }

  private enableCandidateColliders(record: DerivedCandidateRecord): void {
    for (const native of record.nativeColliders) {
      const collider = (this.raw as RapierWorld).getCollider(native.handle);
      if (collider === null || collider === undefined)
        throw new Error('candidate collider disappeared');
      collider.setEnabled(true);
    }
  }

  private retireSupersededConstraints(record: DerivedCandidateRecord): void {
    // Project this endpoint only; sourceForEntity reads other committed sources.
    const committedSources = new Map([
      [record.input.entity, { sourceKey: record.input.sourceKey, revision: record.input.revision }],
    ]);
    const replacementConstraintIds = new Set(
      (record.input.constraints ?? []).map((constraint) => constraint.id),
    );
    for (const [constraintId, current] of [...this.derivedConstraints]) {
      if (
        replacementConstraintIds.has(constraintId) ||
        this.constraintDependenciesMatch(current.input, committedSources)
      )
        continue;
      this.removeNativeConstraint(current.handle);
      this.derivedConstraints.delete(constraintId);
    }
  }

  private retireReplacedDerivedShapes(
    record: DerivedCandidateRecord,
    old: DerivedBodyRecord,
  ): void {
    const retained = new Set(record.sharedGeometry?.shapes.flatMap(derivedShapeHandles));
    for (const handle of old.shapes.flatMap(derivedShapeHandles)) {
      if (retained.has(handle)) continue;
      const collider = (this.raw as RapierWorld).getCollider(handle);
      if (collider !== null && collider !== undefined) collider.setEnabled(false);
    }
    this.retiredDerivedBodies.push(old);
  }

  private adoptStagedConstraints(
    record: DerivedCandidateRecord,
    staged: ReadonlyMap<string, DerivedConstraintRecord>,
  ): void {
    for (const constraint of record.input.constraints ?? []) {
      const previous = this.derivedConstraints.get(constraint.id);
      if (previous !== undefined) this.removeNativeConstraint(previous.handle);
      const adopted = staged.get(constraint.id);
      if (adopted !== undefined) this.derivedConstraints.set(constraint.id, adopted);
    }
  }

  /** The last group member runs the consumer geometry commit; returns whether it ran. */
  private acceptDerivedGeometry(
    undo: DerivedAdmissionUndo,
    group: readonly DerivedCandidateRecord[],
  ): boolean {
    const record = undo.record;
    // No native mutation may follow geometry acceptance before recording ownership.
    const commitGeometry =
      record === group[group.length - 1]
        ? (record.batch?.commitGeometry ?? record.commitGeometry)
        : undefined;
    if (commitGeometry === undefined) return false;
    this.activeDerivedAdmission = record;
    try {
      undo.geometryCommitUncertain = true;
      const geometry = commitGeometry();
      undo.geometryCommitUncertain = false;
      if (!geometry.ok) throw geometry.error;
    } finally {
      this.activeDerivedAdmission = undefined;
    }
    delete record.commitGeometry;
    return true;
  }

  private adoptDerivedRecord(record: DerivedCandidateRecord, committed: DerivedBodyRecord): void {
    this.derivedBodies.set(record.input.entity, committed);
    const entityRecord = this.entityMap.get(record.input.entity);
    if (entityRecord !== undefined) {
      entityRecord.automaticAdditionalMass =
        record.input.massProperties?.mode === 'explicit' ? 0 : entityRecord.additionalMass;
    }
    this.derivedBodySources.set(record.input.entity, {
      sourceKey: record.input.sourceKey,
      revision: record.input.revision,
    });
    this.derivedFailures.delete(record.input.entity);
    record.state = 'queued';
    this.pendingDerivedCandidates.delete(record.token.candidateId);
  }

  private failDerivedGroup(
    group: readonly DerivedCandidateRecord[],
    failed: DerivedAdmissionUndo,
    committed: DerivedAdmissionUndo[],
    cause: unknown,
  ): void {
    let restored = this.tryRollbackDerivedAdmission(failed);
    for (const undo of committed.reverse()) {
      if (!this.tryRollbackDerivedAdmission(undo)) restored = false;
    }
    const error =
      cause instanceof DerivedPhysicsError
        ? cause
        : new DerivedPhysicsError(
            'derived-backend-failed',
            'derived admission either commits completely or preserves the prior body state',
            'inspect the failure receipt and rebuild the PhysicsWorld if recovery is required',
            {
              entity: failed.record.input.entity,
              candidateId: failed.record.token.candidateId,
              reason: cause instanceof Error ? cause.message : String(cause),
            },
          );
    // A thrown consumer callback can have changed ECS state. Native
    // rollback alone cannot certify any member of that combined group.
    if (failed.geometryCommitUncertain) restored = false;
    for (const member of group) {
      if (!restored) {
        this.derivedPoisonedEntities.add(member.input.entity);
        this.derivedBodies.delete(member.input.entity);
        this.derivedPublications.delete(member.input.entity);
      }
      this.rememberDerivedFailure(
        member,
        error,
        restored ? 'old-state-retained' : 'rebuild-required',
      );
    }
  }

  private tryRollbackDerivedAdmission(undo: DerivedAdmissionUndo): boolean {
    try {
      return this.rollbackDerivedAdmission(undo);
    } catch {
      return false;
    }
  }

  private rollbackDerivedAdmission(undo: DerivedAdmissionUndo): boolean {
    for (const staged of undo.stagedConstraints.values())
      this.removeNativeConstraint(staged.handle);
    // A partial commit may have replaced joints. Recreate old native joints
    // after restoring bodies instead of retaining stale JS handles.
    for (const current of this.derivedConstraints.values())
      this.removeNativeConstraint(current.handle);
    this.derivedConstraints.clear();
    if (undo.old !== undefined) this.reinstateDerivedBody(undo.record.input.entity, undo.old);
    this.discardCandidateColliders(undo);
    const restored = this.restoreDerivedNativeBody(undo);
    this.restoreDerivedOwnership(undo);
    return restored;
  }

  private reinstateDerivedBody(entity: number, old: DerivedBodyRecord): void {
    for (const handle of old.shapes.flatMap(derivedShapeHandles)) {
      const collider = (this.raw as RapierWorld).getCollider(handle);
      if (collider !== null && collider !== undefined) collider.setEnabled(true);
    }
    const retiredIndex = this.retiredDerivedBodies.indexOf(old);
    if (retiredIndex >= 0) this.retiredDerivedBodies.splice(retiredIndex, 1);
    this.derivedBodies.set(entity, old);
    this.derivedBodySources.set(entity, { sourceKey: old.sourceKey, revision: old.revision });
  }

  /** Removes staged colliders and restores the prior colliders' density and enablement. */
  private discardCandidateColliders(undo: DerivedAdmissionUndo): void {
    for (const native of undo.record.nativeColliders) {
      const collider = (this.raw as RapierWorld).getCollider(native.handle);
      if (collider !== null && collider !== undefined) collider.setEnabled(false);
    }
    // Remove staged colliders before Rapier's deferred mass recomputation.
    for (const native of undo.record.nativeColliders) this.removeNativeCollider(native.handle);
    for (const { collider, density, enabled } of undo.colliders) {
      if (this.raw.getCollider(collider.handle) === null) continue;
      if (density !== undefined && typeof collider.setDensity === 'function')
        collider.setDensity(density);
      if (typeof collider.setEnabled === 'function') collider.setEnabled(enabled);
    }
  }

  private restoreDerivedNativeBody(undo: DerivedAdmissionUndo): boolean {
    const { body, bodyState: state } = undo;
    try {
      body.setBodyType(state.bodyType, true);
      this.restoreCommittedMass(body, undo.old, undo.automaticAdditionalMass);
      body.setTranslation(state.translation, true);
      body.setRotation(state.rotation, true);
      body.setLinvel(state.linearVelocity, true);
      body.setAngvel(state.angularVelocity, true);
      body.setEnabled(state.enabled);
    } catch {
      return false;
    }
    if (!this.restoreNativeConstraints(undo.constraints)) return false;
    return derivedBodyStateRestored(body, state);
  }

  private restoreDerivedOwnership(undo: DerivedAdmissionUndo): void {
    const entity = undo.record.input.entity;
    if (undo.old === undefined) this.derivedBodies.delete(entity);
    else this.derivedBodies.set(entity, undo.old);
    if (undo.source === undefined) this.derivedBodySources.delete(entity);
    else this.derivedBodySources.set(entity, undo.source);
    if (undo.publication === undefined) this.derivedPublications.delete(entity);
    else this.derivedPublications.set(entity, undo.publication);
    const entityRecord = this.entityMap.get(entity);
    if (entityRecord !== undefined) {
      if (undo.automaticRecordMass !== undefined)
        entityRecord.automaticAdditionalMass = undo.automaticRecordMass;
      if (undo.entityScale !== undefined) entityRecord.scale = undo.entityScale;
    }
  }

  protected publishDerivedCandidates(): void {
    // Publish queued preparation slots that still own their Body.
    for (const candidate of this.derivedCandidates.values()) {
      if (candidate.state !== 'queued') continue;
      const body = this.derivedBodies.get(candidate.input.entity);
      if (body?.candidateId !== candidate.token.candidateId) continue;
      this.derivedPublications.set(
        body.entity,
        Object.freeze({
          candidateId: body.candidateId,
          entity: body.entity,
          revision: body.revision,
          fixedStep: this.fixedStep,
          shapeIds: Object.freeze(body.shapes.map((shape) => shape.input.id)),
          generation: body.generation,
          inputDigest: body.inputDigest,
        }),
      );
      // The committed body/publication now own native colliders and identity.
      // Release the private preparation copy and its transient slot.
      this.releaseDerivedCandidate(body.candidateId);
    }
  }

  protected retireDerivedBodies(): void {
    for (const body of this.retiredDerivedBodies.splice(0)) {
      const retained = new Set(
        this.derivedBodies.get(body.entity)?.shapes.flatMap(derivedShapeHandles),
      );
      for (const handle of body.shapes.flatMap(derivedShapeHandles))
        if (!retained.has(handle)) this.removeNativeCollider(handle);
      this.releaseDerivedCandidate(body.candidateId);
    }
  }

  private applyDerivedMass(
    body: RapierRigidBody,
    properties: PhysicsMassProperties | undefined,
    previousWorldCom: { x: number; y: number; z: number },
    velocityPolicy: 'preserve' | 'reset',
    authoredAdditionalMass: number,
    entity: number,
    candidateShapes: readonly DerivedShapeInput[],
    candidateColliders: readonly { readonly handle: number }[],
  ): void {
    const oldVelocity = body.linvel();
    const oldAngularVelocity = this.entityMap.get(entity)?.lockRotation
      ? { x: 0, y: 0, z: 0 }
      : body.angvel();
    if (properties?.mode === 'explicit') {
      // Explicit mass is the sole source for this body. Zero every ordinary
      // and derived collider density first so Rapier does not add a hidden
      // density contribution to the authored value.
      this.rememberAuthoredDensity(entity, body);
      for (const collider of this.bodyColliders(body)) {
        if (typeof collider.setDensity === 'function') collider.setDensity(0);
      }
      const frame = properties.principalInertiaLocalFrame ?? [0, 0, 0, 1];
      body.setAdditionalMassProperties(
        properties.mass,
        {
          x: properties.centerOfMass[0],
          y: properties.centerOfMass[1],
          z: properties.centerOfMass[2],
        },
        {
          x: properties.principalInertia[0],
          y: properties.principalInertia[1],
          z: properties.principalInertia[2],
        },
        { x: frame[0], y: frame[1], z: frame[2], w: frame[3] },
        true,
      );
      // Rapier defers additional mass updates. Admission reads worldCom below
      // before stepping, so refresh now or COM restoration shifts the body twice.
      body.recomputeMassPropertiesFromColliders();
    } else {
      restoreDerivedDensities(
        this.bodyColliders(body),
        properties?.mode === 'automatic' ? properties.density : undefined,
        this.entityMap.get(entity)?.authoredDensity ?? 1,
        candidateShapes,
        candidateColliders,
        this.derivedColliderToShape,
      );
      this.restoreAutomaticMass(body, authoredAdditionalMass);
    }
    if (velocityPolicy === 'reset') {
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      return;
    }
    const nextWorldCom = body.worldCom();
    const next = preserveCenterOfMassVelocity(
      [oldVelocity.x, oldVelocity.y, oldVelocity.z],
      [oldAngularVelocity.x, oldAngularVelocity.y, oldAngularVelocity.z],
      [previousWorldCom.x, previousWorldCom.y, previousWorldCom.z],
      [nextWorldCom.x, nextWorldCom.y, nextWorldCom.z],
    );
    body.setLinvel({ x: next[0], y: next[1], z: next[2] }, true);
    body.setAngvel(oldAngularVelocity, true);
  }

  /** Restore the complete committed mass policy after a failed admission. */
  protected restoreCommittedMass(
    body: RapierRigidBody,
    previous: DerivedBodyRecord | undefined,
    automaticAdditionalMass: number,
  ): void {
    if (previous?.massProperties?.mode === 'explicit') {
      const frame = previous.massProperties.principalInertiaLocalFrame ?? [0, 0, 0, 1];
      body.setAdditionalMassProperties(
        previous.massProperties.mass,
        {
          x: previous.massProperties.centerOfMass[0],
          y: previous.massProperties.centerOfMass[1],
          z: previous.massProperties.centerOfMass[2],
        },
        {
          x: previous.massProperties.principalInertia[0],
          y: previous.massProperties.principalInertia[1],
          z: previous.massProperties.principalInertia[2],
        },
        { x: frame[0], y: frame[1], z: frame[2], w: frame[3] },
        true,
      );
      body.recomputeMassPropertiesFromColliders();
      return;
    }
    this.restoreAutomaticMass(body, automaticAdditionalMass);
  }

  /**
   * Rapier keeps `setAdditionalMassProperties` as native state even after a
   * collider recompute. Clear that override explicitly before recomputing so
   * automatic candidates and rollback really return to the authored policy.
   */
  protected restoreAutomaticMass(body: RapierRigidBody, additionalMass: number): void {
    body.setAdditionalMass(Math.max(0, additionalMass), true);
    body.recomputeMassPropertiesFromColliders();
  }

  private rememberAuthoredDensity(entity: number, body: RapierRigidBody): void {
    const record = this.entityMap.get(entity);
    if (record === undefined || record.authoredDensity !== undefined) return;
    const authored = this.bodyColliders(body).find(
      (collider) =>
        !this.derivedColliderToShape.has(collider.handle) &&
        this.terrainColliders.get(entity)?.collider !== collider.handle,
    );
    const density =
      authored !== undefined && typeof authored.density === 'function'
        ? authored.density()
        : undefined;
    if (density !== undefined && Number.isFinite(density) && density >= 0)
      record.authoredDensity = density;
  }

  private restoreNativeConstraints(
    previous: ReadonlyMap<string, DerivedConstraintRecord>,
  ): boolean {
    for (const [constraintId, record] of previous) {
      const recreated = this.createNativeConstraint(record.input);
      if (!recreated.ok) {
        for (const current of this.derivedConstraints.values())
          this.removeNativeConstraint(current.handle);
        this.derivedConstraints.clear();
        return false;
      }
      this.derivedConstraints.set(constraintId, {
        input: { ...record.input },
        handle: recreated.value.handle,
      });
    }
    return true;
  }

  protected bodyColliders(body: RapierRigidBody): RapierWorld[] {
    const result: RapierWorld[] = [];
    for (let index = 0; index < body.numColliders(); index += 1) {
      const collider = body.collider(index);
      if (collider !== null && collider !== undefined) result.push(collider);
    }
    return result;
  }

  protected releaseDerivedCandidate(candidateId: string): void {
    const record = this.derivedCandidates.get(candidateId);
    if (record === undefined) return;
    this.derivedCandidateBytes = Math.max(0, this.derivedCandidateBytes - record.bytes);
    this.derivedCandidates.delete(candidateId);
  }

  private sourceForEntity(entity: number): DerivedBodySource {
    return (
      this.derivedBodySources.get(entity) ?? {
        sourceKey: `entity:${entity}`,
        revision: 0,
      }
    );
  }

  /**
   * Project the final source revision of every queued body. Constraint
   * dependencies are checked against this projection, not against whichever
   * queued candidate happens to be processed first.
   */
  private pendingDerivedSources(): Map<number, DerivedBodySource> {
    return projectPendingDerivedSources(this.pendingDerivedCandidates, this.derivedCandidates);
  }

  protected recoveryBlocked(): boolean {
    return (
      this.staticResidency.faulted ||
      this.derivedPoisonedEntities.size > 0 ||
      this.syncState?.world.execution.health === 'poisoned'
    );
  }

  private validateConstraintDependencies(
    input: PhysicsConstraintInput,
    candidate?: DerivedPhysicsCandidateInput,
    sourceOverrides?: ReadonlyMap<number, DerivedBodySource>,
  ): DerivedPhysicsError | undefined {
    const endpoints = [
      [input.bodyA, input.bodyASource],
      [input.bodyB, input.bodyBSource],
    ] as const;
    for (const [entity, dependency] of endpoints) {
      if (this.derivedPoisonedEntities.has(entity)) {
        return new DerivedPhysicsError(
          'derived-recovery-invalid',
          'constraint endpoints belong to a healthy PhysicsWorld state',
          'rebuild the PhysicsWorld before recreating constraints',
          { constraintId: input.id, entity },
        );
      }
      if (!this.entityMap.has(entity)) {
        return new DerivedPhysicsError(
          'derived-body-not-found',
          'both constraint endpoint entities have committed bodies',
          'reconcile both endpoint entities before creating or migrating a constraint',
          { constraintId: input.id, entity },
        );
      }
      const expected =
        candidate !== undefined && entity === candidate.entity
          ? { sourceKey: candidate.sourceKey, revision: candidate.revision }
          : (sourceOverrides?.get(entity) ?? this.sourceForEntity(entity));
      if (
        dependency.sourceKey !== expected.sourceKey ||
        dependency.revision !== expected.revision
      ) {
        return new DerivedPhysicsError(
          'derived-constraint-stale',
          'constraint endpoint sourceKey and revision match the committed endpoint',
          'refresh both endpoint dependencies and retry the complete candidate',
          {
            constraintId: input.id,
            entity,
            expected: `${expected.sourceKey}@${expected.revision}`,
            actual: `${dependency.sourceKey}@${dependency.revision}`,
          },
        );
      }
    }
    return undefined;
  }

  private constraintDependenciesMatch(
    input: PhysicsConstraintInput,
    sourceOverrides: ReadonlyMap<number, DerivedBodySource>,
  ): boolean {
    for (const [entity, dependency] of [
      [input.bodyA, input.bodyASource],
      [input.bodyB, input.bodyBSource],
    ] as const) {
      if (!this.entityMap.has(entity)) return false;
      const expected = sourceOverrides.get(entity) ?? this.sourceForEntity(entity);
      if (dependency.sourceKey !== expected.sourceKey || dependency.revision !== expected.revision)
        return false;
    }
    return true;
  }

  private validateDerivedAdmission(
    input: DerivedPhysicsCandidateInput,
    sourceOverrides?: ReadonlyMap<number, DerivedBodySource>,
  ): DerivedPhysicsError | undefined {
    if (
      input.bodyType !== undefined &&
      input.bodyType !== 'static' &&
      input.bodyType !== 'dynamic' &&
      input.bodyType !== 'kinematic'
    ) {
      return new DerivedPhysicsError(
        'derived-candidate-invalid',
        'candidate bodyType is one of static, dynamic, or kinematic',
        'repair the motion type before admission',
        { entity: input.entity, actual: input.bodyType },
      );
    }
    const seen = new Set<string>();
    for (const constraint of input.constraints ?? []) {
      const validation = validateConstraintInput(constraint);
      if (!validation.ok) return validation.error;
      if (seen.has(constraint.id)) {
        return new DerivedPhysicsError(
          'derived-constraint-invalid',
          'candidate contains one constraint update per identity',
          'merge duplicate updates before admission',
          { entity: input.entity, constraintId: constraint.id },
        );
      }
      seen.add(constraint.id);
      const dependencyError = this.validateConstraintDependencies(
        constraint,
        input,
        sourceOverrides,
      );
      if (dependencyError !== undefined) return dependencyError;
      const existing = this.derivedConstraints.get(constraint.id);
      if (existing !== undefined && constraint.revision <= existing.input.revision) {
        return new DerivedPhysicsError(
          'derived-constraint-stale',
          'migrated constraint revision advances the committed revision',
          'submit both endpoint dependencies and a newer constraint revision',
          {
            entity: input.entity,
            constraintId: constraint.id,
            expected: `>${existing.input.revision}`,
            actual: constraint.revision,
          },
        );
      }
    }
    return undefined;
  }

  private constraintsForBody(entity: number): readonly PhysicsConstraintInput[] {
    return [...this.derivedConstraints.values()]
      .filter(
        (constraint) => constraint.input.bodyA === entity || constraint.input.bodyB === entity,
      )
      .map((constraint) => clonePhysicsConstraintInput(constraint.input));
  }

  private installDerivedConstraint(
    input: PhysicsConstraintInput,
    updating: boolean,
  ): ReturnType<NonNullable<PhysicsWorld['createDerivedConstraint']>> {
    const pending = this.pendingDerivedMutation(
      updating ? 'updateDerivedConstraint' : 'createDerivedConstraint',
    );
    if (pending) return err(pending);
    this.assertActive(updating ? 'updateDerivedConstraint' : 'createDerivedConstraint');
    const validation = validateConstraintInput(input);
    if (!validation.ok) return validation;
    const dependencyError = this.validateConstraintDependencies(
      input,
      undefined,
      this.pendingDerivedSources(),
    );
    if (dependencyError !== undefined) return err(dependencyError);
    const existing = this.derivedConstraints.get(input.id);
    if (existing !== undefined && !updating) {
      return DerivedPhysicsError.failure(
        'derived-constraint-stale',
        'constraint identity is not already committed when creating it',
        'call updateDerivedConstraint with a newer revision',
        { constraintId: input.id },
      );
    }
    if (existing !== undefined && input.revision <= existing.input.revision) {
      return DerivedPhysicsError.failure(
        'derived-constraint-stale',
        'constraint revision advances monotonically',
        'submit a newer constraint revision',
        {
          constraintId: input.id,
          actual: input.revision,
          expected: `>${existing.input.revision}`,
        },
      );
    }
    input = clonePhysicsConstraintInput(input);
    const native = this.createNativeConstraint(input);
    if (!native.ok) return native;
    if (existing !== undefined) this.removeNativeConstraint(existing.handle);
    this.derivedConstraints.set(input.id, { input, handle: native.value.handle });
    return ok({ id: input.id, revision: input.revision });
  }

  protected removeNativeConstraint(handle: number): void {
    try {
      const joint = (this.raw as RapierWorld).getImpulseJoint(handle);
      if (joint !== null && joint !== undefined)
        (this.raw as RapierWorld).removeImpulseJoint(joint, true);
    } catch {
      // Cleanup is idempotent across backend teardown and entity removal.
    }
  }

  private pendingDerivedMutation(operation: string): DerivedPhysicsError | undefined {
    if (!this.solverPending) return undefined;
    return new DerivedPhysicsError(
      'derived-candidate-pending',
      'derived native mutation starts between completed solver snapshots',
      'retry at the next fixed-step admission boundary; retain the accepted generation',
      { reason: operation },
    );
  }

  protected assertCommittedReadable(operation: string): void {
    // A Worker owns detached bytes; the main realm retains the last completed world.
    if (this.nativeExecuting && !this.solverPending)
      throw new Error(`RapierPhysicsWorld3D.${operation} cannot reenter native execution`);
    if (this.activeDerivedAdmission !== undefined) {
      throw new DerivedPhysicsError(
        'derived-candidate-pending',
        'physics queries and mutations observe only complete fixed-step states',
        'finish the paired geometry commit before querying or mutating physics',
        { entity: this.activeDerivedAdmission.input.entity, reason: operation },
      );
    }
    if (this.disposed) {
      throw new Error(`RapierPhysicsWorld3D.${operation} cannot run on a disposed instance`);
    }
  }

  protected assertActive(operation: string): void {
    if (this.solverPending)
      throw new Error(
        `RapierPhysicsWorld3D.${operation} cannot mutate an in-flight solver snapshot`,
      );
    this.assertCommittedReadable(operation);
  }

  protected sharedGeometry: SharedCollisionGeometry | undefined;
  protected readonly terrainColliders = new Map<
    number,
    { asset: number; collider: number; body: number }
  >();

  protected colliderFailure(reason: string): never {
    throw PhysicsError.fromDetail(
      'a supported finite collider and a cooked static mesh collision product',
      { code: 'invalid-body-config', field: 'Collider', value: reason },
      'Repair Collider or cook meshCollision through the source producer; retry the same entity.',
    );
  }

  protected bodyForEntity(entity: number): RapierRigidBody | undefined {
    const record = this.entityMap.get(entity);
    if (!record) return undefined;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier bodies API needs any-cast
    return ((this.raw as any).bodies.get(record.bodyHandle) as RapierRigidBody | null) ?? undefined;
  }

  protected syncBodyAxes(
    entity: number,
    body: RapierRigidBody,
    locked: boolean,
    translationAxes: number,
    authoredRotationAxes: number,
  ): void {
    const record = this.entityMap.get(entity);
    if (record === undefined) return;
    const rotationAxes = locked ? 0 : authoredRotationAxes;
    if (record.translationAxes !== translationAxes)
      body.setEnabledTranslations(
        Boolean(translationAxes & 1),
        Boolean(translationAxes & 2),
        Boolean(translationAxes & 4),
        true,
      );
    if (record.rotationAxes !== rotationAxes)
      body.setEnabledRotations(
        Boolean(rotationAxes & 1),
        Boolean(rotationAxes & 2),
        Boolean(rotationAxes & 4),
        true,
      );
    if (translationAxes !== 7)
      body.setLinvel(allowedBodyVelocity(body.linvel(), translationAxes), true);
    if (rotationAxes !== 7) body.setAngvel(allowedBodyVelocity(body.angvel(), rotationAxes), true);
    record.lockRotation = locked;
    record.translationAxes = translationAxes;
    record.rotationAxes = rotationAxes;
  }
}

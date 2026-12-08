import {
  cloneDerivedPhysicsInput,
  clonePhysicsConstraintInput,
  DERIVED_PHYSICS_LIMITS,
  type DerivedBodyTypeCandidateInput,
  type DerivedPhysicsAdmissionGuard,
  type DerivedPhysicsAdmissionState,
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
  type PhysicsQuaternion,
  type PhysicsVector,
  type PhysicsWorld,
  preserveCenterOfMassVelocity,
  removeCollisionPair,
  validateMassProperties,
} from '@forgeax/engine-physics';
import { rapierBodyTypeFromString, rapierBodyTypeToString } from '@forgeax/engine-physics/rapier';
import {
  canonicalJson,
  err,
  ok,
  type Result,
  type RigidBodyType,
  sha256,
} from '@forgeax/engine-types';
import type { Collider as RapierCollider } from '../pkg/rapier.mjs';
import { allowedBodyVelocity, BodyMotionReadback, readNativeBodyMotion } from './body-motion.js';
import {
  applyDerivedMotion,
  candidateNativeColliders,
  candidateShapeRecords,
  captureDerivedBodyState,
  colliderOwnedByBody,
  constraintEndpoints,
  copyDerivedShapeInputs,
  createDerivedJointData,
  type DerivedAdmissionUndo,
  derivedBodyStateRestored,
  endpointMatches,
  findPendingCandidate,
  inFlightPreparationCount,
  orderDerivedCandidateGroups,
  readNativeDerivedMotion,
  restoreDerivedDensities,
  retainedDerivedGeometryCurrent,
  validateConstraintInput,
} from './derived-admission-preflight.js';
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
import {
  createDerivedColliderGroup,
  projectSourceOwnedShape,
  sourceNativePose,
  stageDerivedColliders,
} from './derived-collider.js';
import { GroupedContactEvents, primeGroupedContacts } from './grouped-contact-events.js';
import { RapierNativeQueries } from './native-query-operations.js';
import {
  applyExplicitMass,
  errorMessage,
  type IsolatedPair,
  type PhysicsEntityRecord,
  type Rapier3DCollisionEvent,
  type RapierRigidBody,
  type RapierWorld,
  toRapierQuat,
  toRapierVec3,
} from './physics-entity-records.js';
import { samePhysicsValue } from './physics-sync-descriptor.js';
import type { SharedCollisionGeometry } from './shared-collision-geometry.js';
import type { StaticPhysicsResidency } from './static-residency.js';

const VALID_BODY_TYPES = new Set<string>(['static', 'dynamic', 'kinematic']);

/** Owns preparation, admission and retirement of derived native shapes and constraints. */
export abstract class RapierDerivedWorld extends RapierNativeQueries {
  private resolveAdmissionCredentials(
    candidates: readonly DerivedPhysicsCandidate[],
    records: DerivedCandidateRecord[],
    sources: Map<number, DerivedBodySource>,
    constraints: Set<string>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidates']>> | undefined {
    const invalid = (reason: string) =>
      DerivedPhysicsError.fail('derived-candidate-invalid', { reason });
    for (const candidate of candidates) {
      const record = this.derivedCandidates.get(candidate.candidateId);
      if (
        !record ||
        candidate.owner !== this.physicsOwner ||
        candidate.generation !== this.backendGeneration ||
        record.state !== 'ready'
      )
        return invalid('batch member is not a current prepared candidate');
      if (sources.has(record.input.entity)) return invalid('duplicate body');
      for (const constraint of record.input.constraints ?? []) {
        if (constraints.has(constraint.id)) return invalid('duplicate constraint update');
        constraints.add(constraint.id);
      }
      records.push(record);
      sources.set(record.input.entity, {
        sourceKey: record.input.sourceKey,
        revision: record.input.revision,
      });
    }
    return undefined;
  }

  protected abstract readonly staticResidency: StaticPhysicsResidency;

  protected readonly dirtyPairPolicies = new Map<number, PhysicsEntityRecord>();
  protected readonly isolatedPairs = new Map<string, IsolatedPair>();
  /** Native collider identity prepared by its owner; callbacks never reenter native or ECS. */
  protected readonly isolationColliderOwners = new Map<number, number>();
  private derivedCandidateInputReadDepth = 0;

  protected readonly motionReadback = new BodyMotionReadback();

  /** Active overlap set per entity, maintained by draining the event queue each step. */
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
  protected solverCompletion: Promise<void> | undefined;
  protected contactDeltaTime = 0;
  protected derivedPublicationPending = false;

  protected notifyMotion(entity: number, enroll = false): void {
    if (enroll) this.motionReadback.enroll(entity, true);
    this.motionReadback.notify(entity);
  }

  protected withNativeExecution<T>(fn: () => T): T {
    this.nativeExecuting = true;
    try {
      return fn();
    } finally {
      this.nativeExecuting = false;
    }
  }

  protected stopCollisionPairs(
    entity: number,
    opts?: {
      readonly checkShared?: boolean;
      readonly fixedStep?: number;
      readonly onPair?: (other: number) => void;
    },
  ): void {
    for (const other of [...(this.collisionPairs.get(entity) ?? [])]) {
      opts?.onPair?.(other);
      if (opts?.checkShared && this.bodiesShareCollision(entity, other)) continue;
      if (this.removePair(entity, other))
        this.pushCollisionEvent({
          type: 'stopped',
          entityA: entity,
          entityB: other,
          ...(opts?.fixedStep === undefined ? {} : { fixedStep: opts.fixedStep }),
        });
    }
  }

  protected readable(operation: string): boolean {
    this.assertCommittedReadable(operation);
    return !this.recoveryBlocked();
  }

  private setColliderEnabled(handle: number, enabled: boolean): void {
    const collider = (this.raw as RapierWorld).getCollider(handle);
    if (collider !== null && collider !== undefined) collider.setEnabled(enabled);
  }

  private removeConstraintsMatching(
    predicate: (constraint: DerivedConstraintRecord, id: string) => boolean,
    verify = false,
  ): void {
    for (const [id, constraint] of [...this.derivedConstraints]) {
      if (!predicate(constraint, id)) continue;
      this.removeNativeConstraint(constraint.handle);
      if (verify && this.raw.getImpulseJoint(constraint.handle))
        throw new Error('Native constraint retirement failed');
      this.derivedConstraints.delete(id);
    }
  }

  private configureHingeMotor(
    joint: RapierWorld,
    motor?: {
      readonly targetVelocity: number;
      readonly damping: number;
      readonly maxForce: number;
    } | null,
  ): void {
    joint.configureMotorVelocity(motor?.targetVelocity ?? 0, motor?.damping ?? 0);
    joint.setMotorMaxForce(motor?.maxForce ?? 0);
  }

  protected recordDerivedFailure(
    entity: number,
    candidateId: string,
    revision: number,
    error: DerivedPhysicsError,
    recovery: DerivedPhysicsFailure['recovery'],
  ): void {
    this.derivedFailures.set(
      entity,
      Object.freeze({
        candidateId,
        entity,
        revision,
        fixedStep: this.fixedStep,
        error,
        recovery,
      }),
    );
  }

  private buildCandidateToken(
    candidateId: string,
    input: Readonly<DerivedPhysicsCandidateInput>,
    getState: () => DerivedCandidateRecord['state'],
  ): DerivedPhysicsCandidate {
    return Object.freeze({
      candidateId,
      generation: this.backendGeneration,
      owner: this.physicsOwner,
      input,
      get state() {
        return getState();
      },
    });
  }

  private clearEntityDerivedMaps(entity: number): void {
    this.derivedBodies.delete(entity);
    this.derivedPublications.delete(entity);
    this.derivedFailures.delete(entity);
  }

  protected retireEntityDerivedState(entity: number): void {
    const derived = this.derivedBodies.get(entity);
    if (derived !== undefined) {
      for (const handle of derived.shapes.flatMap(derivedShapeHandles))
        this.removeNativeCollider(handle);
    }
    this.clearEntityDerivedMaps(entity);
    this.derivedPoisonedEntities.delete(entity);
    this.removeConstraintsMatching(
      (constraint) => constraint.input.bodyA === entity || constraint.input.bodyB === entity,
    );
    for (const [id, candidate] of this.derivedCandidates) {
      if (candidate.input.entity !== entity) continue;
      for (const collider of candidate.nativeColliders) this.removeNativeCollider(collider.handle);
      this.pendingDerivedCandidates.delete(id);
      this.releaseDerivedCandidate(id);
    }
    this.stopCollisionPairs(entity);
    // Clear the despawned entity from every overlap set so a removed entity does not linger.
    const own = this.collisionPairs.get(entity);
    if (own) {
      for (const other of own) this.collisionPairs.get(other)?.delete(entity);
      this.collisionPairs.delete(entity);
    }
  }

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
    return removeCollisionPair(this.collisionPairs, a, b);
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

  private guardDerivedMutation(
    operation: string,
    skipActive = false,
  ): Result<never, DerivedPhysicsError> | undefined {
    if (this.solverPending)
      return DerivedPhysicsError.fail('derived-candidate-pending', { reason: operation });
    if (!skipActive) this.assertActive(operation);
    return undefined;
  }

  private nextCandidateId(entity: number, revision: number): string {
    return `derived:${this.backendGeneration}:${entity}:${++this.candidateSequence}:${revision}`;
  }

  private retainCandidate(
    record: DerivedCandidateRecord,
    entity?: number,
  ): Result<void, DerivedPhysicsError> {
    if (this.derivedCandidateBytes + record.bytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes)
      return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', {
        ...(entity === undefined
          ? {}
          : { entity, actual: this.derivedCandidateBytes + record.bytes }),
        reason: record.bytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes ? 'oversized' : 'in-flight',
      });
    this.derivedCandidates.set(record.token.candidateId, record);
    this.derivedCandidateBytes += record.bytes;
    return ok(undefined);
  }

  private retireCandidateRecord(
    record: DerivedCandidateRecord,
    state: 'cancelled' | 'invalidated',
  ): void {
    this.pendingDerivedCandidates.delete(record.token.candidateId);
    for (const collider of record.nativeColliders) this.removeNativeCollider(collider.handle);
    record.state = state;
    this.releaseDerivedCandidate(record.token.candidateId);
  }

  /** Prepare disabled native shapes for one entity without changing queries. */
  prepareDerivedShapeCandidate(
    input: DerivedPhysicsCandidateInput,
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidate']>> {
    return (
      this.guardDerivedMutation('prepareDerivedShapeCandidate') ??
      this.prepareDerivedShapeCandidateInternal(input)
    );
  }

  /** Prepare one indivisible roster using the existing disabled-native owner. */
  prepareDerivedShapeCandidates(
    inputs: readonly DerivedPhysicsCandidateInput[],
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidates']>> {
    const blocked = this.guardDerivedMutation('prepareDerivedShapeCandidates');
    if (blocked) return blocked;
    const records: DerivedCandidateRecord[] = [];
    const batch: DerivedAdmissionBatch = Object.freeze({ records });
    let complete = false;
    return this.withNativeExecution(() => {
      try {
        const count = Array.isArray(inputs) ? inputs.length : 0;
        if (
          !Number.isSafeInteger(count) ||
          count <= 0 ||
          count > DERIVED_PHYSICS_LIMITS.maxBatchCandidates
        )
          return DerivedPhysicsError.fail('derived-candidate-invalid');
        const entities = new Set<number>();
        const constraints = new Set<string>();
        for (let index = 0; index < count; index++) {
          const input = inputs[index];
          if (input === undefined) return DerivedPhysicsError.fail('derived-candidate-invalid');
          if (entities.has(input.entity))
            return DerivedPhysicsError.fail('derived-candidate-invalid', { entity: input.entity });
          const prepared = this.prepareDerivedShapeCandidateInternal(input, batch);
          if (!prepared.ok) return prepared;
          const record = this.derivedCandidates.get(prepared.value.candidateId);
          if (record === undefined) return DerivedPhysicsError.fail('derived-candidate-not-found');
          records.push(record);
          entities.add(record.input.entity);
          for (const constraint of record.input.constraints ?? []) {
            if (constraints.has(constraint.id))
              return DerivedPhysicsError.fail('derived-candidate-invalid', {
                constraintId: constraint.id,
              });
            constraints.add(constraint.id);
          }
        }
        Object.freeze(records);
        complete = true;
        return ok(Object.freeze(records.map((record) => record.token)));
      } finally {
        if (!complete)
          for (const record of records) this.retireCandidateRecord(record, 'cancelled');
      }
    });
  }

  private validateBodyTypeMember(
    active: DerivedBodyRecord,
    bodyType: DerivedBodyTypeCandidateInput['bodyType'],
  ): Result<never, DerivedPhysicsError> | undefined {
    if (active.sourceTransform !== undefined && bodyType !== 'static')
      return DerivedPhysicsError.fail('derived-candidate-invalid', {
        entity: active.entity,
        actual: bodyType,
      });
    if (this.recoveryBlocked()) return DerivedPhysicsError.fail('derived-recovery-invalid');
    if (this.bodyForEntity(active.entity) === undefined)
      return DerivedPhysicsError.fail('derived-body-not-found');
    if (
      findPendingCandidate(this.pendingDerivedCandidates, this.derivedCandidates, active.entity) !==
      undefined
    )
      return DerivedPhysicsError.fail('derived-candidate-pending');
    return undefined;
  }

  private retainBodyTypeCandidate(
    active: DerivedBodyRecord,
    bodyType: DerivedBodyTypeCandidateInput['bodyType'],
    batch: DerivedAdmissionBatch,
  ): Result<DerivedCandidateRecord, DerivedPhysicsError> {
    const privateInput: DerivedPhysicsCandidateInput = Object.freeze({
      entity: active.entity,
      revision: active.revision,
      sourceKey: active.sourceKey,
      shapes: Object.freeze(active.shapes.map((shape) => shape.input)),
      bodyType,
      ...(active.sourceTransform === undefined ? {} : { sourceTransform: active.sourceTransform }),
      ...(active.massProperties === undefined ? {} : { massProperties: active.massProperties }),
      velocityPolicy: 'preserve',
    });
    const publicInput = cloneDerivedPhysicsInput(privateInput);
    if (!publicInput.ok) return publicInput;
    const candidateId = this.nextCandidateId(active.entity, active.revision);
    let record!: DerivedCandidateRecord;
    record = {
      token: this.buildCandidateToken(candidateId, publicInput.value, () => record.state),
      nativeColliders: [],
      input: privateInput,
      retainedGeometry: active,
      bytes: estimateDerivedPhysicsInputBytes(privateInput),
      state: 'ready',
      batch,
    };
    const retained = this.retainCandidate(record);
    return retained.ok ? ok(record) : retained;
  }

  private readBodyTypeInput(inputs: readonly DerivedBodyTypeCandidateInput[], index: number) {
    const input = inputs[index];
    const publication = input?.publication;
    return {
      input,
      publication,
      bodyType: input?.bodyType,
      entity: publication?.entity,
      generation: publication?.generation,
      candidateId: publication?.candidateId,
      revision: publication?.revision,
    };
  }

  private resolveBodyTypeRow(
    inputs: readonly DerivedBodyTypeCandidateInput[],
    index: number,
    records: readonly DerivedCandidateRecord[],
    entities: ReadonlySet<number>,
  ): Result<
    { active: DerivedBodyRecord; bodyType: DerivedBodyTypeCandidateInput['bodyType'] },
    DerivedPhysicsError
  > {
    const invalid = (reason: string) =>
      DerivedPhysicsError.fail('derived-candidate-invalid', { reason });
    let row: ReturnType<RapierDerivedWorld['readBodyTypeInput']>;
    try {
      row = this.readBodyTypeInput(inputs, index);
    } catch (cause) {
      return DerivedPhysicsError.fail(
        'derived-candidate-invalid',
        { reason: errorMessage(cause) },
        { cause },
      );
    }
    if (row.input == null) return invalid('missing member');
    if (
      row.publication == null ||
      row.entity === undefined ||
      this.derivedPublications.get(row.entity) !== row.publication ||
      row.generation !== this.backendGeneration
    )
      return DerivedPhysicsError.fail('derived-candidate-stale');
    if (records.some((record) => this.derivedCandidates.get(record.token.candidateId) !== record))
      return invalid('the preparation was invalidated while reading caller inputs');
    const active = this.derivedBodies.get(row.entity);
    if (
      active === undefined ||
      active.candidateId !== row.candidateId ||
      active.revision !== row.revision ||
      entities.has(row.entity)
    )
      return invalid('missing, replaced or duplicate committed body');
    if (row.bodyType === undefined || !VALID_BODY_TYPES.has(row.bodyType))
      return invalid('invalid body type');
    const admissionFailure = this.validateBodyTypeMember(active, row.bodyType);
    return admissionFailure ?? ok({ active, bodyType: row.bodyType });
  }

  prepareDerivedBodyTypeCandidates(
    inputs: readonly DerivedBodyTypeCandidateInput[],
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedBodyTypeCandidates']>> {
    const blocked = this.guardDerivedMutation('prepareDerivedBodyTypeCandidates');
    if (blocked) return blocked;
    return this.withNativeExecution(() => {
      const records: DerivedCandidateRecord[] = [];
      const batch: DerivedAdmissionBatch = Object.freeze({ records });
      let complete = false;
      try {
        let count: number;
        try {
          count = Array.isArray(inputs) ? inputs.length : 0;
        } catch (cause) {
          return DerivedPhysicsError.fail(
            'derived-candidate-invalid',
            { reason: errorMessage(cause) },
            { cause },
          );
        }
        if (
          !Number.isSafeInteger(count) ||
          count <= 0 ||
          count > DERIVED_PHYSICS_LIMITS.maxBatchCandidates
        )
          return DerivedPhysicsError.fail('derived-candidate-invalid', {
            reason: 'invalid batch size',
          });
        if (
          inFlightPreparationCount(this.derivedCandidates) >= DERIVED_PHYSICS_LIMITS.maxCandidates
        )
          return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', {
            reason: 'in-flight',
          });
        const entities = new Set<number>();
        for (let index = 0; index < count; index++) {
          const resolved = this.resolveBodyTypeRow(inputs, index, records, entities);
          if (!resolved.ok) return resolved;
          const retained = this.retainBodyTypeCandidate(
            resolved.value.active,
            resolved.value.bodyType,
            batch,
          );
          if (!retained.ok) return retained;
          records.push(retained.value);
          entities.add(resolved.value.active.entity);
        }
        Object.freeze(records);
        complete = true;
        return ok(Object.freeze(records.map((record) => record.token)));
      } catch (cause) {
        return DerivedPhysicsError.fail(
          'derived-candidate-stale',
          { reason: errorMessage(cause) },
          { cause },
        );
      } finally {
        if (!complete)
          for (const record of records) this.releaseDerivedCandidate(record.token.candidateId);
      }
    });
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

  private refuseExistingBodyCandidate(
    input: DerivedPhysicsCandidateInput,
  ): Result<never, DerivedPhysicsError> | undefined {
    if (this.derivedPoisonedEntities.has(input.entity))
      return DerivedPhysicsError.fail('derived-recovery-invalid', { entity: input.entity });
    const active = this.derivedBodies.get(input.entity);
    if (active !== undefined && input.revision <= active.revision)
      return DerivedPhysicsError.fail('derived-candidate-stale', {
        entity: input.entity,
        actual: input.revision,
        expected: `>${active.revision}`,
      });
    const pendingId = findPendingCandidate(
      this.pendingDerivedCandidates,
      this.derivedCandidates,
      input.entity,
    );
    return pendingId === undefined
      ? undefined
      : DerivedPhysicsError.fail('derived-candidate-pending', {
          entity: input.entity,
          candidateId: pendingId,
        });
  }

  private preflightShapeCandidate(
    input: DerivedPhysicsCandidateInput,
    copied: DerivedPhysicsCandidateInput,
    hasEntityBody: boolean,
    batch?: DerivedAdmissionBatch,
  ): Result<
    {
      body: RapierRigidBody;
      mass: PhysicsMassProperties | undefined;
      candidateBytes: number;
    },
    DerivedPhysicsError
  > {
    const activeSource = this.derivedBodies.get(copied.entity);
    if (
      activeSource?.sourceTransform !== undefined &&
      copied.sourceTransform === undefined &&
      (copied.shapes.length > 0 || (copied.bodyType !== undefined && copied.bodyType !== 'static'))
    )
      return DerivedPhysicsError.fail('derived-candidate-invalid', {
        entity: copied.entity,
        actual: { sourceKey: activeSource.sourceKey, revision: copied.revision },
      });
    const mass = validateMassProperties(copied.massProperties);
    if (!mass.ok) return mass;
    if (!hasEntityBody)
      return DerivedPhysicsError.fail('derived-body-not-found', { entity: input.entity });
    const candidateBytes = estimateDerivedPhysicsInputBytes(copied);
    if (this.derivedCandidateBytes + candidateBytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes)
      return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', {
        entity: input.entity,
        actual: this.derivedCandidateBytes + candidateBytes,
        reason:
          candidateBytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes ? 'oversized' : 'in-flight',
      });
    const body = this.bodyForEntity(input.entity);
    if (body === undefined)
      return DerivedPhysicsError.fail('derived-body-not-found', { entity: input.entity });
    // Recheck the group's preparation credit after potentially reentrant getters.
    const first = batch?.records[0];
    if (
      first === undefined ||
      this.derivedCandidates.get(first.token.candidateId) !== first ||
      first.batch !== batch
    ) {
      const count = inFlightPreparationCount(this.derivedCandidates, batch);
      if (count >= DERIVED_PHYSICS_LIMITS.maxCandidates)
        return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', {
          entity: input.entity,
          actual: count,
          reason: 'in-flight',
        });
    }
    return ok({ body, mass: mass.value, candidateBytes });
  }

  private prepareDerivedShapeCandidateInternal(
    input: DerivedPhysicsCandidateInput,
    batch?: DerivedAdmissionBatch,
  ): ReturnType<NonNullable<PhysicsWorld['prepareDerivedShapeCandidate']>> {
    if (input.worldIdentity !== undefined && input.worldIdentity !== this.worldIdentity)
      return DerivedPhysicsError.fail('derived-world-mismatch', { entity: input.entity });
    const hasEntityBody = this.entityMap.has(input.entity);
    if (hasEntityBody) {
      const existingFailure = this.refuseExistingBodyCandidate(input);
      if (existingFailure !== undefined) return existingFailure;
    }
    const copied = this.copyInput(input);
    if (!copied.ok) return copied;
    const preflight = this.preflightShapeCandidate(input, copied.value, hasEntityBody, batch);
    if (!preflight.ok) return preflight;
    const { body, mass, candidateBytes } = preflight.value;
    const privateInput = Object.freeze({
      ...copied.value,
      ...(mass === undefined ? {} : { massProperties: mass }),
    });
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
    const allowGroups =
      privateInput.bodyType === 'dynamic' && privateInput.massProperties?.mode === 'explicit';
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
            allowGroups,
            privateInput.sourceTransform,
          ),
        (handle) =>
          (!this.derivedColliderToShape.get(handle)?.grouped || allowGroups) &&
          colliderOwnedByBody(this.raw, handle, body.handle),
        (handle) => this.removeNativeCollider(handle),
      );
    } catch (cause) {
      return DerivedPhysicsError.fail('derived-backend-failed', {
        entity: input.entity,
        reason: errorMessage(cause),
      });
    }
    const candidateId = this.nextCandidateId(input.entity, input.revision);
    let record!: DerivedCandidateRecord;
    const token = this.buildCandidateToken(candidateId, tokenInput, () => record.state);
    record = {
      token,
      ...staged,
      input: privateInput,
      bytes: candidateBytes,
      state: 'ready',
      ...(batch === undefined ? {} : { batch }),
    };
    const retained = this.retainCandidate(record, input.entity);
    if (!retained.ok) return retained;
    return ok(token);
  }

  /** Queue a prepared candidate for the next call to `step()`. */
  admitDerivedShapeCandidate(
    candidate: DerivedPhysicsCandidate,
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidate']>> {
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidate');
    if (blocked) return blocked;
    const prepared = this.derivedCandidates.get(candidate.candidateId);
    if (prepared?.batch !== undefined && candidate.owner === this.physicsOwner)
      return DerivedPhysicsError.fail('derived-candidate-invalid');
    const admitted = this.admitDerivedShapeCandidateInternal(candidate);
    if (admitted.ok && commitGeometry !== undefined) {
      const record = this.derivedCandidates.get(candidate.candidateId);
      if (record !== undefined) record.commitGeometry = commitGeometry;
    }
    return admitted;
  }

  /** Queue the union of complete declared preparation groups as one bounded replacement. */
  admitDerivedShapeCandidateGroups(
    groups: readonly (readonly DerivedPhysicsCandidate[])[],
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidateGroups']>> {
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidateGroups');
    if (blocked) return blocked;
    const candidates: DerivedPhysicsCandidate[] = [];
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!Array.isArray(group) || group.length === 0)
        return DerivedPhysicsError.fail('derived-candidate-invalid');
      candidates.push(...group);
    }
    return this.admitDerivedShapeCandidates(candidates, commitGeometry, true);
  }

  /** Queue one complete declared preparation group (or individually prepared candidates). */
  admitDerivedShapeCandidates(
    candidates: readonly DerivedPhysicsCandidate[],
    commitGeometry?: () => Result<void, Error>,
    unionOfGroups = false,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidates']>> {
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidates', unionOfGroups);
    if (blocked) return blocked;
    const records: DerivedCandidateRecord[] = [];
    const sources = new Map<number, DerivedBodySource>();
    if (candidates.length === 0 || candidates.length > DERIVED_PHYSICS_LIMITS.maxBatchCandidates)
      return DerivedPhysicsError.fail('derived-candidate-invalid', {
        reason: 'invalid batch size',
      });
    const credentialFailure = this.resolveAdmissionCredentials(
      candidates,
      records,
      sources,
      new Set(),
    );
    if (credentialFailure !== undefined) return credentialFailure;
    const first = records[0] as DerivedCandidateRecord;
    const refusal = derivedRosterRefusal(records, unionOfGroups);
    if (refusal !== undefined)
      return DerivedPhysicsError.fail('derived-candidate-invalid', { reason: refusal });
    const queuedSources = this.pendingDerivedSources();
    for (const [entity, source] of queuedSources)
      if (!sources.has(entity)) sources.set(entity, source);
    const projection = { sources, queuedSources };
    for (const record of records) {
      const checked = this.admitDerivedShapeCandidateInternal(record.token, projection, true);
      if (!checked.ok) {
        for (const member of records) {
          if (this.derivedCandidates.has(member.token.candidateId))
            this.rejectPreparedCandidate(member, checked.error);
        }
        return checked;
      }
    }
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
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidatesGuarded');
    if (blocked) return blocked;
    if (typeof guard !== 'function') return DerivedPhysicsError.fail('derived-candidate-invalid');
    const result = this.admitDerivedShapeCandidates(candidates, commitGeometry);
    if (!result.ok || result.value.length === 0) return result;
    const first =
      result.value[0] === undefined
        ? undefined
        : this.derivedCandidates.get(result.value[0].candidateId);
    if (first?.batch === undefined) throw new Error('queued derived admission group disappeared');
    const batch = Object.freeze({ ...first.batch, preflight: guard });
    for (const record of batch.records) record.batch = batch;
    return result;
  }

  private preflightDerivedBatch(
    group: readonly DerivedCandidateRecord[],
  ): DerivedPhysicsError | undefined {
    const guard = group[0]?.batch?.preflight;
    if (guard === undefined) return;
    let reason = 'admission guard rejected';
    try {
      const states: readonly DerivedPhysicsAdmissionState[] = Object.freeze(
        group.map((record) => {
          const body = this.bodyForEntity(record.input.entity);
          if (body === undefined) throw new Error('admission guard body disappeared');
          const old = this.derivedBodies.get(record.input.entity),
            motion = readNativeBodyMotion(body);
          return Object.freeze({
            entity: record.input.entity,
            candidateId: record.token.candidateId,
            generation: this.backendGeneration,
            source:
              old === undefined
                ? undefined
                : Object.freeze({ sourceKey: old.sourceKey, revision: old.revision }),
            bodyType: body.isDynamic()
              ? ('dynamic' as const)
              : body.isFixed()
                ? ('static' as const)
                : ('kinematic' as const),
            position: Object.freeze(motion.position),
            rotation: Object.freeze(motion.rotation),
            linearVelocity: Object.freeze(motion.linearVelocity),
            angularVelocity: Object.freeze(motion.angularVelocity),
            sleeping: motion.sleeping,
          });
        }),
      );
      const accepted: unknown = this.withNativeExecution(() => {
        this.activeDerivedPreflight = true;
        try {
          return guard(states);
        } finally {
          this.activeDerivedPreflight = false;
        }
      });
      if (accepted instanceof Promise)
        void Promise.prototype.then.call(accepted, undefined, () => undefined);
      if (accepted === true) {
        const sources = this.pendingDerivedSources();
        for (const record of group) {
          if (
            this.derivedCandidates.get(record.token.candidateId) !== record ||
            record.state !== 'queued' ||
            !this.pendingDerivedCandidates.has(record.token.candidateId)
          ) {
            reason = 'admission guard roster changed';
            break;
          }
          const invalid = this.validateDerivedAdmission(record.input, sources);
          if (invalid !== undefined) return invalid;
        }
        if (reason === 'admission guard rejected') return;
      }
    } catch (cause) {
      reason = errorMessage(cause);
    }
    return DerivedPhysicsError.from('derived-candidate-stale', { reason });
  }

  getDerivedAdmission(
    entity?: number,
  ):
    | { readonly entity: number; readonly revision: number; readonly fixedStep: number }
    | undefined {
    const active = this.activeDerivedAdmission;
    const record =
      entity === undefined
        ? active
        : (active?.batch?.records.find((item) => item.input.entity === entity) ??
          (active?.input.entity === entity ? active : undefined));
    return record === undefined
      ? undefined
      : {
          entity: record.input.entity,
          revision: record.input.revision,
          fixedStep: this.nextFixedStep(),
        };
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
    )
      return DerivedPhysicsError.fail('derived-candidate-not-found', {
        candidateId: candidate.candidateId,
      });
    if (this.derivedPoisonedEntities.has(record.input.entity))
      return DerivedPhysicsError.fail('derived-recovery-invalid', {
        entity: record.input.entity,
        candidateId: candidate.candidateId,
      });
    if (record.state === 'cancelled' || record.state === 'invalidated')
      return DerivedPhysicsError.fail('derived-candidate-cancelled', {
        candidateId: candidate.candidateId,
      });
    if (record.state !== 'ready')
      return DerivedPhysicsError.fail('derived-candidate-pending', {
        candidateId: candidate.candidateId,
      });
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
    const rejectStale = (extra?: { expected: string; actual: number }) => {
      const stale = DerivedPhysicsError.from('derived-candidate-stale', {
        entity: record.input.entity,
        candidateId: candidate.candidateId,
        ...extra,
      });
      this.rejectPreparedCandidate(record, stale);
      return err(stale);
    };
    if (
      (record.sharedGeometry !== undefined && active !== record.sharedGeometry.owner) ||
      (record.retainedGeometry !== undefined
        ? active !== record.retainedGeometry
        : active !== undefined && record.input.revision <= active.revision)
    )
      return rejectStale();
    if (newestPendingRevision !== undefined && record.input.revision <= newestPendingRevision)
      return rejectStale({ expected: `>${newestPendingRevision}`, actual: record.input.revision });
    if (validateOnly) return ok(record.token);
    record.state = 'queued';
    this.pendingDerivedCandidates.add(candidate.candidateId);
    if (projection === undefined) {
      const queueError = this.revalidatePendingDerivedCandidates(record);
      if (queueError !== undefined) return err(queueError);
    }
    return ok(record.token);
  }

  private revalidatePendingDerivedCandidates(
    admitted: DerivedCandidateRecord,
  ): DerivedPhysicsError | undefined {
    let changed = true;
    while (changed) {
      changed = false;
      const sources = this.pendingDerivedSources();
      for (const queuedId of [...this.pendingDerivedCandidates]) {
        const record = this.derivedCandidates.get(queuedId);
        if (record?.state !== 'queued') continue;
        const projected = sources.get(record.input.entity);
        const error =
          projected !== undefined && record.input.revision < projected.revision
            ? DerivedPhysicsError.from('derived-candidate-stale', {
                entity: record.input.entity,
                candidateId: record.token.candidateId,
                expected: `>=${projected.revision}`,
                actual: record.input.revision,
              })
            : this.validateDerivedAdmission(record.input, sources);
        if (error === undefined) continue;
        this.rejectPreparedCandidate(record, error);
        changed = true;
        if (
          record === admitted ||
          (admitted.batch !== undefined && record.batch === admitted.batch)
        )
          return error;
      }
    }
    return undefined;
  }

  /** Cancel candidate-native resources; the committed state remains untouched. */
  cancelDerivedShapeCandidate(
    candidate: DerivedPhysicsCandidate,
  ): ReturnType<NonNullable<PhysicsWorld['cancelDerivedShapeCandidate']>> {
    const blocked = this.guardDerivedMutation('cancelDerivedShapeCandidate');
    if (blocked) return blocked;
    const record = this.derivedCandidates.get(candidate.candidateId);
    if (
      record === undefined ||
      candidate.owner !== this.physicsOwner ||
      this.derivedBodies.get(record.input.entity)?.candidateId === candidate.candidateId
    ) {
      if (
        candidate.owner === this.physicsOwner &&
        [...this.derivedBodies.values()].some((body) => body.candidateId === candidate.candidateId)
      )
        return DerivedPhysicsError.fail('derived-candidate-cancelled', {
          candidateId: candidate.candidateId,
        });
      return DerivedPhysicsError.fail('derived-candidate-not-found', {
        candidateId: candidate.candidateId,
      });
    }
    for (const member of record.batch?.records ?? [record])
      this.retireCandidateRecord(member, 'cancelled');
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
      this.retireCandidateRecord(record, 'invalidated');
    }
    this.pendingDerivedCandidates.clear();
    void reason;
  }

  getTerrainAssetVersion(
    entity: number,
  ): { readonly asset: number; readonly version: number } | undefined {
    if (!this.readable('getTerrainAssetVersion')) return undefined;
    const binding = this.terrainColliders.get(entity);
    const version = binding === undefined ? undefined : this.sharedGeometry?.version(binding.asset);
    return binding === undefined || version === undefined
      ? undefined
      : { asset: binding.asset, version };
  }

  getDerivedPublication(entity: number): DerivedPhysicsPublication | undefined {
    return this.readable('getDerivedPublication')
      ? this.derivedPublications.get(entity)
      : undefined;
  }

  private pruneShapeEvents(
    events: { entityA: number; entityB: number; shapeA?: string; shapeB?: string }[],
    entity: number,
    shapeIds: ReadonlySet<string>,
  ): void {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if (event === undefined) continue;
      if (
        (event.entityA === entity && event.shapeA !== undefined && shapeIds.has(event.shapeA)) ||
        (event.entityB === entity && event.shapeB !== undefined && shapeIds.has(event.shapeB))
      )
        events.splice(index, 1);
    }
  }

  private retireCredentialAccepted(
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
    candidate: DerivedCandidateRecord | undefined,
    body: DerivedBodyRecord | undefined,
    publication: DerivedPhysicsPublication | undefined,
  ): boolean {
    return (
      credential.generation === this.backendGeneration &&
      ('owner' in credential
        ? credential.owner === this.physicsOwner &&
          candidate?.token === credential &&
          (candidate.state === 'ready' || candidate.state === 'queued')
        : publication === credential && body?.candidateId === credential.candidateId)
    );
  }

  private retireCredentialCurrent(
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
    entity: number,
    sourceKey: string,
    candidate: DerivedCandidateRecord | undefined,
    body: DerivedBodyRecord | undefined,
    expectedBody: DerivedBodyRecord | undefined,
    record: PhysicsEntityRecord,
  ): boolean {
    const current = this.derivedBodies.get(entity);
    return (
      this.entityMap.get(entity) === record &&
      (expectedBody === undefined
        ? this.derivedCandidates.get(credential.candidateId) === candidate &&
          (current === body || current?.candidateId === credential.candidateId)
        : current === expectedBody && current.sourceKey === sourceKey) &&
      ('owner' in credential || this.derivedPublications.get(entity) === credential)
    );
  }

  async retireDerivedSource(
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
  ): Promise<Result<void, DerivedPhysicsError>> {
    const candidate =
      'owner' in credential ? this.derivedCandidates.get(credential.candidateId) : undefined;
    const entity = 'owner' in credential ? credential.input.entity : credential.entity;
    const body = this.derivedBodies.get(entity);
    const record = this.entityMap.get(entity);
    const stale = () =>
      DerivedPhysicsError.fail('derived-candidate-stale', {
        entity,
        candidateId: credential.candidateId,
      });
    const sourceKey = candidate?.input.sourceKey ?? body?.sourceKey;
    if (
      this.disposed ||
      !record ||
      sourceKey === undefined ||
      !this.retireCredentialAccepted(
        credential,
        candidate,
        body,
        this.derivedPublications.get(entity),
      )
    )
      return stale();
    const expectedBody = body?.candidateId === credential.candidateId ? body : undefined;
    try {
      while (this.solverPending) await this.solverCompletion;
    } catch (cause) {
      if (this.disposed) return ok(undefined);
      return DerivedPhysicsError.fail(
        'derived-backend-failed',
        { entity, reason: String(cause) },
        { cause },
      );
    }
    if (this.disposed) return ok(undefined);
    if (
      !this.retireCredentialCurrent(
        credential,
        entity,
        sourceKey,
        candidate,
        body,
        expectedBody,
        record,
      )
    )
      return stale();
    return this.completeRetiringSource(
      entity,
      sourceKey,
      credential,
      candidate,
      this.derivedBodies.get(entity),
      record,
    );
  }

  private completeRetiringSource(
    entity: number,
    sourceKey: string,
    credential: DerivedPhysicsPublication | DerivedPhysicsCandidate,
    candidate: DerivedCandidateRecord | undefined,
    current: DerivedBodyRecord | undefined,
    record: PhysicsEntityRecord,
  ): Result<void, DerivedPhysicsError> {
    const busy = this.guardDerivedMutation('retireDerivedSource', true);
    if (busy) return busy;
    try {
      this.assertActive('retireDerivedSource');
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
      if (current?.candidateId !== credential.candidateId) {
        if (candidate && this.derivedCandidates.get(candidate.token.candidateId) === candidate)
          return this.cancelDerivedShapeCandidate(candidate.token);
        return ok(undefined);
      }
      const retired = this.retiredDerivedBodies.filter(
        (previous) => previous.entity === entity && previous.sourceKey === sourceKey,
      );
      const ownedBodies = [current, ...retired];
      const shapeIds = new Set(
        ownedBodies.flatMap((owned) => owned.shapes.map((shape) => shape.input.id)),
      );
      for (const owned of ownedBodies) {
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
      this.removeConstraintsMatching(
        ({ input }) =>
          (input.bodyA === entity && input.bodyASource.sourceKey === sourceKey) ||
          (input.bodyB === entity && input.bodyBSource.sourceKey === sourceKey),
        true,
      );
      this.pruneShapeEvents(this.derivedContacts, entity, shapeIds);
      this.derivedContactPublication = undefined;
      this.groupedContactEvents.removeShapes(entity, shapeIds);
      this.pruneShapeEvents(this.pendingCollisionEvents, entity, shapeIds);
      this.pruneShapeEvents(this.collisionEventHistory, entity, shapeIds);
      this.derivedCollisionReceipts.delete(current);
      this.clearEntityDerivedMaps(entity);
      this.derivedBodySources.delete(entity);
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
      this.stopCollisionPairs(entity, { checkShared: true, fixedStep: this.fixedStep });
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(entity);
      return DerivedPhysicsError.fail(
        'derived-backend-failed',
        { entity, reason: String(cause) },
        { cause },
      );
    }
  }

  getDerivedCollisionReceipt(entity: number): DerivedPhysicsCollisionReceipt | undefined {
    if (!this.readable('getDerivedCollisionReceipt')) return undefined;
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
        if (input.kind !== 'convex-compound' && input.kind !== 'trimesh') return [];
        const base = {
          id: input.id,
          revision: input.revision,
          origin: Object.freeze([...input.origin]) as typeof input.origin,
          rotation: Object.freeze([...input.rotation]) as typeof input.rotation,
        };
        return [
          Object.freeze(
            input.kind === 'convex-compound'
              ? {
                  ...base,
                  kind: 'convex-compound' as const,
                  pieces: Object.freeze(
                    input.pieces.map((piece) => Object.freeze(Array.from(piece))),
                  ),
                }
              : {
                  ...base,
                  kind: 'trimesh' as const,
                  vertices: Object.freeze(Array.from(input.vertices)),
                  indices: Object.freeze(Array.from(input.indices)),
                },
          ),
        ];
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
    if (!this.readable('getDerivedBodyType')) return undefined;
    const body = this.bodyForEntity(entity);
    return body === undefined
      ? undefined
      : rapierBodyTypeToString(this.rapierModule, body.bodyType());
  }

  getDerivedBodyMass(entity: number): number | undefined {
    return this.readable('getDerivedBodyMass') ? this.bodyForEntity(entity)?.mass() : undefined;
  }

  getDerivedMotion(entity: number): DerivedPhysicsMotion | undefined {
    if (!this.readable('getDerivedMotion') || !this.derivedBodies.has(entity)) return undefined;
    const body = this.bodyForEntity(entity);
    return body === undefined ? undefined : readNativeDerivedMotion(body);
  }

  applyDerivedImpulse(
    input: Parameters<NonNullable<PhysicsWorld['applyDerivedImpulse']>>[0],
  ): Result<void, DerivedPhysicsError> {
    const blocked = this.guardDerivedMutation('applyDerivedImpulse');
    if (blocked) return blocked;
    const refuse = (code: DerivedPhysicsError['code']) =>
      DerivedPhysicsError.fail(code, { entity: input.entity });
    if (this.recoveryBlocked()) return refuse('derived-recovery-invalid');
    const record = this.derivedBodies.get(input.entity);
    const body = this.bodyForEntity(input.entity);
    if (record === undefined || body === undefined) return refuse('derived-body-not-found');
    if (record.sourceKey !== input.sourceKey || record.revision !== input.revision)
      return refuse('derived-candidate-stale');
    if (
      this.derivedPublicationPending ||
      findPendingCandidate(this.pendingDerivedCandidates, this.derivedCandidates, input.entity) !==
        undefined
    )
      return refuse('derived-candidate-pending');
    if (
      rapierBodyTypeToString(this.rapierModule, body.bodyType()) !== 'dynamic' ||
      ![input.impulse, input.point].every(
        (vector) =>
          Array.isArray(vector) &&
          vector.length === 3 &&
          vector.every((value) => Number.isFinite(value) && Number.isFinite(Math.fround(value))),
      )
    )
      return refuse('derived-candidate-invalid');
    try {
      this.contactDeltaTime = 0;
      body.applyImpulseAtPoint(toRapierVec3(input.impulse), toRapierVec3(input.point), true);
      const linear = body.linvel(),
        angular = body.angvel();
      if (![linear.x, linear.y, linear.z, angular.x, angular.y, angular.z].every(Number.isFinite))
        throw new Error('native impulse produced non-finite motion');
      return ok(undefined);
    } catch (cause) {
      this.derivedPoisonedEntities.add(input.entity);
      return DerivedPhysicsError.fail('derived-backend-failed', {
        entity: input.entity,
        reason: errorMessage(cause),
      });
    }
  }

  getDerivedRecoveryState(): 'ready' | 'rebuild-required' {
    return this.recoveryBlocked() ? 'rebuild-required' : 'ready';
  }

  getDerivedShapes(entity: number): readonly DerivedShapeState[] {
    if (!this.readable('getDerivedShapes')) return [];
    const body = this.derivedBodies.get(entity);
    if (body === undefined) return [];
    return body.shapes.map(({ input }) => ({
      id: input.id,
      revision: input.revision,
      entity,
      kind: input.kind,
      origin: [...input.origin] as PhysicsVector,
      rotation: [...input.rotation] as PhysicsQuaternion,
      generation: body.generation,
      ...(body.sourceTransform === undefined ? {} : { sourceTransform: body.sourceTransform }),
    }));
  }

  getDerivedConstraintStates(): readonly Pick<
    PhysicsConstraintInput,
    'id' | 'revision' | 'bodyA' | 'bodyB'
  >[] {
    this.assertCommittedReadable('getDerivedConstraintStates');
    return [...this.derivedConstraints.values()].map(({ input }) => ({
      id: input.id,
      revision: input.revision,
      bodyA: input.bodyA,
      bodyB: input.bodyB,
    }));
  }

  private optionalBodyPolicy(
    body: Partial<
      Pick<DerivedBodyRecord, 'bodyType' | 'velocityPolicy' | 'sourceTransform' | 'massProperties'>
    >,
  ) {
    return {
      ...(body.bodyType === undefined ? {} : { bodyType: body.bodyType }),
      ...(body.velocityPolicy === undefined ? {} : { velocityPolicy: body.velocityPolicy }),
      ...(body.sourceTransform === undefined ? {} : { sourceTransform: body.sourceTransform }),
      ...(body.massProperties === undefined ? {} : { massProperties: body.massProperties }),
    };
  }

  captureDerivedPhysicsState(): DerivedPhysicsSnapshot {
    this.assertCommittedReadable('captureDerivedPhysicsState');
    return Object.freeze({
      generation: this.backendGeneration,
      fixedStep: this.fixedStep,
      bodies: Object.freeze(
        [...this.derivedBodies.values()].map((body) => {
          const motion =
            body.sourceTransform !== undefined ? undefined : this.getDerivedMotion(body.entity);
          return {
            entity: body.entity,
            revision: body.revision,
            sourceKey: body.sourceKey,
            ...this.optionalBodyPolicy(body),
            shapes: copyDerivedShapeInputs(body),
            ...(motion === undefined ? {} : { motion }),
            constraints: Object.freeze(this.constraintsForBody(body.entity)),
          };
        }),
      ),
    });
  }

  restoreDerivedPhysicsState(
    snapshot: DerivedPhysicsSnapshot,
  ): ReturnType<NonNullable<PhysicsWorld['restoreDerivedPhysicsState']>> {
    const blocked = this.guardDerivedMutation('restoreDerivedPhysicsState');
    if (blocked) return blocked;
    const seen = new Set<number>();
    for (const body of snapshot.bodies) {
      if (seen.has(body.entity))
        return DerivedPhysicsError.fail('derived-candidate-invalid', { entity: body.entity });
      seen.add(body.entity);
    }
    const preparedCandidates: DerivedPhysicsCandidate[] = [];
    const restoredConstraintIds = new Set<string>();
    for (const body of snapshot.bodies) {
      const prepared = this.prepareDerivedShapeCandidate({
        entity: body.entity,
        revision: body.revision,
        sourceKey: body.sourceKey,
        shapes: body.shapes,
        ...this.optionalBodyPolicy(body),
        ...(body.motion === undefined ? {} : { motion: body.motion }),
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
    const blocked = this.guardDerivedMutation('removeDerivedConstraint');
    if (blocked) return blocked;
    const existing = this.derivedConstraints.get(id);
    if (existing === undefined)
      return DerivedPhysicsError.fail('derived-constraint-not-found', { constraintId: id });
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
      return DerivedPhysicsError.fail('derived-constraint-not-found', { constraintId: id });
    if (record.input.revision !== revision)
      return DerivedPhysicsError.fail('derived-constraint-stale', {
        constraintId: id,
        actual: revision,
        expected: String(record.input.revision),
      });
    for (const candidate of this.derivedCandidates.values()) {
      if (candidate.state !== 'ready' && candidate.state !== 'queued') continue;
      if (
        candidate.input.entity === record.input.bodyA ||
        candidate.input.entity === record.input.bodyB ||
        candidate.input.constraints?.some((constraint) => constraint.id === id)
      )
        return DerivedPhysicsError.fail('derived-candidate-pending', { constraintId: id });
    }
    const { motor: previous, ...base } = record.input;
    const input = { ...base, ...(motor === null ? {} : { motor: { ...motor } }) };
    const checked = validateConstraintInput(input);
    if (!checked.ok) return checked;
    try {
      const joint = this.raw.getImpulseJoint(record.handle);
      if (!joint) throw Error('Native hinge is unavailable');
      this.configureHingeMotor(joint, motor);
      this.derivedConstraints.set(id, {
        input: clonePhysicsConstraintInput(input),
        handle: record.handle,
      });
      this.bodyForEntity(input.bodyA)?.wakeUp();
      this.bodyForEntity(input.bodyB)?.wakeUp();
      return ok(undefined);
    } catch (cause) {
      let reason = errorMessage(cause);
      try {
        const joint = this.raw.getImpulseJoint(record.handle);
        if (joint) this.configureHingeMotor(joint, previous);
      } catch (rollback) {
        reason += `; motor rollback failed: ${String(rollback)}`;
      }
      return DerivedPhysicsError.fail('derived-backend-failed', { constraintId: id, reason });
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
      if (bodyA === undefined || bodyB === undefined)
        return DerivedPhysicsError.fail('derived-body-not-found', { constraintId: input.id });
      const jointData = createDerivedJointData(this.rapierModule, input);
      native = this.raw.createImpulseJoint(jointData, bodyA, bodyB, true);
      if (input.kind === 'hinge' && input.limits !== undefined)
        native.setLimits(input.limits[0], input.limits[1]);
      if (input.kind === 'hinge' && input.motor) this.configureHingeMotor(native, input.motor);
      return ok({ handle: native.handle });
    } catch (cause) {
      if (native !== undefined) this.removeNativeConstraint(native.handle);
      return DerivedPhysicsError.fail('derived-backend-failed', {
        constraintId: input.id,
        reason: errorMessage(cause),
      });
    }
  }

  protected rememberDerivedFailure(
    record: DerivedCandidateRecord,
    error: DerivedPhysicsError,
    recovery: DerivedPhysicsFailure['recovery'],
  ): void {
    record.state = 'failed';
    this.pendingDerivedCandidates.delete(record.token.candidateId);
    this.recordDerivedFailure(
      record.input.entity,
      record.token.candidateId,
      record.input.revision,
      error,
      recovery,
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
        DerivedPhysicsError.from('derived-constraint-invalid', { candidateId: key }),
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
      const sources = this.pendingDerivedSources();
      let rejected: DerivedPhysicsError | undefined;
      for (const record of group) {
        rejected = this.derivedRecordRejection(record, sources);
        if (rejected !== undefined) break;
      }
      rejected ??= this.preflightDerivedBatch(group);
      if (rejected !== undefined) {
        this.rejectPreparedCandidate(first, rejected);
        continue;
      }
      if (this.admitDerivedGroup(group)) geometryCommitted = true;
    }
    return geometryCommitted;
  }

  private derivedRecordRejection(
    record: DerivedCandidateRecord,
    sources: ReadonlyMap<number, DerivedBodySource>,
  ): DerivedPhysicsError | undefined {
    const entity = record.input.entity;
    const projected = sources.get(entity);
    if (projected !== undefined && record.input.revision < projected.revision)
      return DerivedPhysicsError.from('derived-candidate-stale', { entity });
    if (
      (record.retainedGeometry !== undefined || record.sharedGeometry !== undefined) &&
      !retainedDerivedGeometryCurrent(
        record,
        this.derivedBodies.get(entity),
        this.raw,
        this.bodyForEntity(entity)?.handle,
      )
    )
      return DerivedPhysicsError.from('derived-candidate-stale', { entity });
    if (this.derivedPoisonedEntities.has(entity))
      return DerivedPhysicsError.from('derived-recovery-invalid', { entity });
    if (this.bodyForEntity(entity) === undefined)
      return DerivedPhysicsError.from('derived-body-not-found', { entity });
    return this.validateDerivedAdmission(record.input, sources);
  }

  /** Commits every member or rolls back the whole group; returns whether geometry was accepted. */
  private admitDerivedGroup(group: readonly DerivedCandidateRecord[]): boolean {
    let geometryCommitted = false;
    const undos: DerivedAdmissionUndo[] = [];
    for (const record of group) {
      const undo = this.captureDerivedAdmissionUndo(record);
      try {
        const committed = this.applyStagedBody(undo);
        const policy = this.entityMap.get(record.input.entity);
        if (policy && undo.body)
          this.syncBodyAxes(
            record.input.entity,
            undo.body,
            policy.lockRotation,
            policy.translationAxes,
            policy.rotationAxes,
          );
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
    const entityRecord = this.entityMap.get(entity);
    return {
      record,
      body,
      bodyState: captureDerivedBodyState(body),
      old,
      automaticAdditionalMass: entityRecord?.automaticAdditionalMass ?? 0,
      automaticRecordMass: entityRecord?.automaticAdditionalMass,
      entityScale: entityRecord?.scale,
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

  private applyStagedBody(undo: DerivedAdmissionUndo): DerivedBodyRecord {
    const { record, body, old } = undo;
    // Invalidation carries no native values and remains valid if admission rolls back.
    this.notifyMotion(record.input.entity, true);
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
      body.setTranslation(toRapierVec3(transform.position), true);
      body.setRotation(toRapierQuat(transform.rotation), true);
      const entityRecord = this.entityMap.get(record.input.entity);
      if (entityRecord !== undefined)
        entityRecord.scale = Object.freeze(
          transform.scale.map(Math.abs),
        ) as typeof entityRecord.scale;
    }
    if (record.input.motion?.rotation !== undefined)
      body.setRotation(toRapierQuat(record.input.motion.rotation), true);
    this.applyDerivedMass(undo);
    if (record.input.motion !== undefined) {
      const entityRecord = this.entityMap.get(record.input.entity);
      applyDerivedMotion(
        body,
        record.input.motion,
        entityRecord?.lockRotation === true,
        entityRecord?.translationAxes ?? 7,
        entityRecord?.rotationAxes ?? 7,
      );
    }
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
    this.removeConstraintsMatching(
      (current, id) =>
        !replacementConstraintIds.has(id) &&
        !this.constraintDependenciesMatch(current.input, committedSources),
    );
  }

  private retireReplacedDerivedShapes(
    record: DerivedCandidateRecord,
    old: DerivedBodyRecord,
  ): void {
    const retained = new Set(record.sharedGeometry?.shapes.flatMap(derivedShapeHandles));
    for (const handle of old.shapes.flatMap(derivedShapeHandles))
      if (!retained.has(handle)) this.setColliderEnabled(handle, false);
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
    const tryRollback = (undo: DerivedAdmissionUndo) => {
      try {
        return this.rollbackDerivedAdmission(undo);
      } catch {
        return false;
      }
    };
    let restored = tryRollback(failed);
    for (const undo of committed.reverse()) if (!tryRollback(undo)) restored = false;
    const error =
      cause instanceof DerivedPhysicsError
        ? cause
        : DerivedPhysicsError.from('derived-backend-failed', {
            entity: failed.record.input.entity,
            candidateId: failed.record.token.candidateId,
            reason: errorMessage(cause),
          });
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

  private rollbackDerivedAdmission(undo: DerivedAdmissionUndo): boolean {
    for (const staged of undo.stagedConstraints.values())
      this.removeNativeConstraint(staged.handle);
    // A partial commit may have replaced joints. Recreate old native joints
    // after restoring bodies instead of retaining stale JS handles.
    this.removeConstraintsMatching(() => true);
    if (undo.old !== undefined) this.reinstateDerivedBody(undo.record.input.entity, undo.old);
    this.discardCandidateColliders(undo);
    const restored = this.restoreDerivedNativeBody(undo);
    this.restoreDerivedOwnership(undo);
    return restored;
  }

  private reinstateDerivedBody(entity: number, old: DerivedBodyRecord): void {
    for (const handle of old.shapes.flatMap(derivedShapeHandles))
      this.setColliderEnabled(handle, true);
    const retiredIndex = this.retiredDerivedBodies.indexOf(old);
    if (retiredIndex >= 0) this.retiredDerivedBodies.splice(retiredIndex, 1);
    this.derivedBodies.set(entity, old);
    this.derivedBodySources.set(entity, { sourceKey: old.sourceKey, revision: old.revision });
  }

  /** Removes staged colliders and restores the prior colliders' density and enablement. */
  private discardCandidateColliders(undo: DerivedAdmissionUndo): void {
    for (const native of undo.record.nativeColliders) this.setColliderEnabled(native.handle, false);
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
    const restore = <V>(map: Map<number, V>, value: V | undefined) =>
      value === undefined ? map.delete(entity) : map.set(entity, value);
    restore(this.derivedBodies, undo.old);
    restore(this.derivedBodySources, undo.source);
    restore(this.derivedPublications, undo.publication);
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

  private applyDerivedMass(undo: DerivedAdmissionUndo): void {
    const { body, record } = undo;
    const entity = record.input.entity;
    const properties = record.input.massProperties;
    const entityRecord = this.entityMap.get(entity);
    const oldVelocity = body.linvel();
    const oldAngularVelocity = entityRecord?.lockRotation ? { x: 0, y: 0, z: 0 } : body.angvel();
    if (properties?.mode === 'explicit') {
      // Explicit mass is the sole source for this body. Zero every ordinary
      // and derived collider density first so Rapier does not add a hidden
      // density contribution to the authored value.
      this.rememberAuthoredDensity(entity, body);
      for (const collider of this.bodyColliders(body)) {
        if (typeof collider.setDensity === 'function') collider.setDensity(0);
      }
      applyExplicitMass(body, properties);
    } else {
      restoreDerivedDensities(
        this.bodyColliders(body),
        properties?.mode === 'automatic' ? properties.density : undefined,
        entityRecord?.authoredDensity ?? 1,
        record.input.shapes,
        candidateNativeColliders(record),
        this.derivedColliderToShape,
      );
      this.restoreAutomaticMass(body, entityRecord?.additionalMass ?? 0);
    }
    if ((record.input.velocityPolicy ?? 'preserve') === 'reset') {
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      return;
    }
    const prevCom = undo.bodyState.worldCom;
    const nextWorldCom = body.worldCom();
    const next = preserveCenterOfMassVelocity(
      [oldVelocity.x, oldVelocity.y, oldVelocity.z],
      [oldAngularVelocity.x, oldAngularVelocity.y, oldAngularVelocity.z],
      [prevCom.x, prevCom.y, prevCom.z],
      [nextWorldCom.x, nextWorldCom.y, nextWorldCom.z],
    );
    body.setLinvel(toRapierVec3(next), true);
    body.setAngvel(oldAngularVelocity, true);
  }

  /** Restore the complete committed mass policy after a failed admission. */
  protected restoreCommittedMass(
    body: RapierRigidBody,
    previous: DerivedBodyRecord | undefined,
    automaticAdditionalMass: number,
  ): void {
    if (previous?.massProperties?.mode === 'explicit') {
      applyExplicitMass(body, previous.massProperties);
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
        this.removeConstraintsMatching(() => true);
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
    const sources = new Map<number, DerivedBodySource>();
    for (const candidateId of this.pendingDerivedCandidates) {
      const record = this.derivedCandidates.get(candidateId);
      if (record === undefined || record.state !== 'queued') continue;
      const current = sources.get(record.input.entity);
      if (current === undefined || record.input.revision > current.revision)
        sources.set(record.input.entity, {
          sourceKey: record.input.sourceKey,
          revision: record.input.revision,
        });
    }
    return sources;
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
    for (const [entity, dependency] of constraintEndpoints(input)) {
      if (this.derivedPoisonedEntities.has(entity))
        return DerivedPhysicsError.from('derived-recovery-invalid', {
          constraintId: input.id,
          entity,
        });
      if (!this.entityMap.has(entity))
        return DerivedPhysicsError.from('derived-body-not-found', {
          constraintId: input.id,
          entity,
        });
      const expected =
        candidate !== undefined && entity === candidate.entity
          ? { sourceKey: candidate.sourceKey, revision: candidate.revision }
          : (sourceOverrides?.get(entity) ?? this.sourceForEntity(entity));
      if (!endpointMatches(dependency, expected))
        return DerivedPhysicsError.from('derived-constraint-stale', {
          constraintId: input.id,
          entity,
          expected: `${expected.sourceKey}@${expected.revision}`,
          actual: `${dependency.sourceKey}@${dependency.revision}`,
        });
    }
    return undefined;
  }

  private constraintDependenciesMatch(
    input: PhysicsConstraintInput,
    sourceOverrides: ReadonlyMap<number, DerivedBodySource>,
  ): boolean {
    return constraintEndpoints(input).every(
      ([entity, dependency]) =>
        this.entityMap.has(entity) &&
        endpointMatches(dependency, sourceOverrides.get(entity) ?? this.sourceForEntity(entity)),
    );
  }

  private validateDerivedAdmission(
    input: DerivedPhysicsCandidateInput,
    sourceOverrides?: ReadonlyMap<number, DerivedBodySource>,
  ): DerivedPhysicsError | undefined {
    if (input.bodyType !== undefined && !VALID_BODY_TYPES.has(input.bodyType))
      return DerivedPhysicsError.from('derived-candidate-invalid', {
        entity: input.entity,
        actual: input.bodyType,
      });
    const seen = new Set<string>();
    for (const constraint of input.constraints ?? []) {
      const validation = validateConstraintInput(constraint);
      if (!validation.ok) return validation.error;
      if (seen.has(constraint.id))
        return DerivedPhysicsError.from('derived-constraint-invalid', {
          entity: input.entity,
          constraintId: constraint.id,
        });
      seen.add(constraint.id);
      const dependencyError = this.validateConstraintDependencies(
        constraint,
        input,
        sourceOverrides,
      );
      if (dependencyError !== undefined) return dependencyError;
      const existing = this.derivedConstraints.get(constraint.id);
      if (existing !== undefined && constraint.revision <= existing.input.revision)
        return DerivedPhysicsError.from('derived-constraint-stale', {
          entity: input.entity,
          constraintId: constraint.id,
          expected: `>${existing.input.revision}`,
          actual: constraint.revision,
        });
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
    const blocked = this.guardDerivedMutation(
      updating ? 'updateDerivedConstraint' : 'createDerivedConstraint',
    );
    if (blocked) return blocked;
    const validation = validateConstraintInput(input);
    if (!validation.ok) return validation;
    const dependencyError = this.validateConstraintDependencies(
      input,
      undefined,
      this.pendingDerivedSources(),
    );
    if (dependencyError !== undefined) return err(dependencyError);
    const existing = this.derivedConstraints.get(input.id);
    if (existing !== undefined && !updating)
      return DerivedPhysicsError.fail('derived-constraint-stale', { constraintId: input.id });
    if (existing !== undefined && input.revision <= existing.input.revision)
      return DerivedPhysicsError.fail('derived-constraint-stale', {
        constraintId: input.id,
        actual: input.revision,
        expected: `>${existing.input.revision}`,
      });
    input = clonePhysicsConstraintInput(input);
    const native = this.createNativeConstraint(input);
    if (!native.ok) return native;
    if (existing !== undefined) this.removeNativeConstraint(existing.handle);
    this.derivedConstraints.set(input.id, { input, handle: native.value.handle });
    return ok({ id: input.id, revision: input.revision });
  }

  protected removeNativeConstraint(handle: number): void {
    try {
      const joint = this.raw.getImpulseJoint(handle);
      if (joint != null) this.raw.removeImpulseJoint(joint, true);
    } catch {
      // Cleanup is idempotent across backend teardown and entity removal.
    }
  }

  protected assertCommittedReadable(operation: string): void {
    // A Worker owns detached bytes; the main realm retains the last completed world.
    if (this.nativeExecuting && !this.solverPending)
      throw new Error(`RapierPhysicsWorld3D.${operation} cannot reenter native execution`);
    if (this.activeDerivedAdmission !== undefined)
      throw DerivedPhysicsError.from('derived-candidate-pending', {
        entity: this.activeDerivedAdmission.input.entity,
        reason: operation,
      });
    if (this.disposed)
      throw new Error(`RapierPhysicsWorld3D.${operation} cannot run on a disposed instance`);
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

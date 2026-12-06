import {
  cloneDerivedPhysicsInput,
  DERIVED_PHYSICS_LIMITS,
  type DerivedPhysicsAdmissionGuard,
  type DerivedPhysicsAdmissionState,
  type DerivedPhysicsCandidate,
  type DerivedPhysicsCandidateInput,
  type DerivedPhysicsCollisionReceipt,
  DerivedPhysicsError,
  type DerivedPhysicsFailure,
  type DerivedPhysicsPublication,
  type DerivedPhysicsSourceTransform,
  type DerivedShapeInput,
  type DerivedShapeState,
  estimateDerivedPhysicsInputBytes,
  PhysicsError,
  type PhysicsMassProperties,
  type PhysicsQuaternion,
  type PhysicsVector,
  type PhysicsWorld,
  preserveCenterOfMassVelocity,
  validateMassProperties,
} from '@forgeax/engine-physics';
import { RapierCollisionLedger, rapierBodyTypeFromString } from '@forgeax/engine-physics/rapier';
import { canonicalJson, err, ok, type Result, sha256 } from '@forgeax/engine-types';
import { allowedBodyVelocity, BodyMotionReadback, readNativeBodyMotion } from './body-motion.js';
import {
  applyDerivedMotion,
  candidateNativeColliders,
  candidateShapeRecords,
  captureDerivedBodyState,
  colliderOwnedByBody,
  type DerivedAdmissionUndo,
  derivedBodyStateRestored,
  findPendingCandidate,
  inFlightPreparationCount,
  restoreDerivedDensities,
  retainedDerivedGeometryCurrent,
} from './derived-admission-preflight.js';
import {
  type DerivedAdmissionBatch,
  type DerivedAdmissionProjection,
  type DerivedBodyRecord,
  type DerivedBodySource,
  type DerivedCandidateRecord,
  type DerivedShapeRecord,
  derivedRosterRefusal,
} from './derived-candidate-records.js';
import {
  createDerivedCollider as createNativeDerivedCollider,
  projectSourceOwnedShape,
  sourceNativePose,
  stageDerivedColliders,
} from './derived-collider.js';
import { RapierNativeQueries } from './native-query-operations.js';
import {
  applyExplicitMass,
  errorMessage,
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

/** Owns preparation, admission and retirement of derived native shapes. */
export abstract class RapierDerivedWorld extends RapierNativeQueries {
  protected abstract readonly staticResidency: StaticPhysicsResidency;

  protected readonly motionReadback = new BodyMotionReadback();
  protected readonly collisions = new RapierCollisionLedger<Rapier3DCollisionEvent>();

  /** One backend owns every derived shape; these maps are not a second world. */
  protected readonly derivedBodies = new Map<number, DerivedBodyRecord>();
  private readonly derivedCollisionReceipts = new WeakMap<
    DerivedBodyRecord,
    DerivedPhysicsCollisionReceipt
  >();
  protected readonly derivedCandidates = new Map<string, DerivedCandidateRecord>();
  protected readonly pendingDerivedCandidates = new Set<string>();
  protected readonly retiredDerivedBodies: DerivedBodyRecord[] = [];
  protected readonly derivedColliderToShape = new Map<number, { entity: number; id: string }>();
  protected readonly derivedBodySources = new Map<number, DerivedBodySource>();
  protected readonly derivedPublications = new Map<number, DerivedPhysicsPublication>();
  protected readonly derivedFailures = new Map<number, DerivedPhysicsFailure>();
  protected readonly derivedPoisonedEntities = new Set<number>();
  private readonly physicsOwner = {};
  private candidateSequence = 0;
  protected derivedCandidateBytes = 0;
  protected backendGeneration = 1;
  protected solverCompletion: Promise<void> | undefined;
  protected contactDeltaTime = 0;
  protected derivedPublicationPending = false;
  protected sharedGeometry: SharedCollisionGeometry | undefined;
  protected readonly terrainColliders = new Map<
    number,
    { asset: number; collider: number; body: number }
  >();

  protected notifyMotion(entity: number, enroll = false): void {
    if (enroll) this.motionReadback.enroll(entity, true);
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
    for (const other of [...(this.collisions.pairs.get(entity) ?? [])]) {
      opts?.onPair?.(other);
      if (opts?.checkShared && this.bodiesShareCollision(entity, other)) continue;
      if (this.collisions.removePair(entity, other))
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
      for (const shape of derived.shapes) this.removeNativeCollider(shape.colliderHandle);
    }
    this.clearEntityDerivedMaps(entity);
    this.derivedPoisonedEntities.delete(entity);
    for (const [id, candidate] of this.derivedCandidates) {
      if (candidate.input.entity !== entity) continue;
      for (const collider of candidate.nativeColliders) this.removeNativeCollider(collider.handle);
      this.pendingDerivedCandidates.delete(id);
      this.releaseDerivedCandidate(id);
    }
    this.stopCollisionPairs(entity);
    this.collisions.removeEntity(entity);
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
    this.collisions.push(ordered);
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

  protected clearPendingDerivedCandidates(): void {
    const committedCandidateIds = new Set(
      [...this.derivedBodies.values()].map((body) => body.candidateId),
    );
    for (const [id, record] of this.derivedCandidates) {
      if (record.state === 'published' || committedCandidateIds.has(id)) continue;
      this.retireCandidateRecord(record, 'invalidated');
    }
    this.pendingDerivedCandidates.clear();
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
    const copied = cloneDerivedPhysicsInput(input);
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
          this.createDerivedCollider(body, shape, previous, privateInput.sourceTransform),
        (handle) => colliderOwnedByBody(this.raw, handle, body.handle),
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
    guard?: DerivedPhysicsAdmissionGuard,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidate']>> {
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidate');
    if (blocked) return blocked;
    if (guard !== undefined && typeof guard !== 'function')
      return DerivedPhysicsError.fail('derived-candidate-invalid');
    const prepared = this.derivedCandidates.get(candidate.candidateId);
    if (prepared?.batch !== undefined && candidate.owner === this.physicsOwner)
      return DerivedPhysicsError.fail('derived-candidate-invalid');
    const admitted = this.admitDerivedShapeCandidateInternal(candidate);
    if (admitted.ok) {
      const record = this.derivedCandidates.get(candidate.candidateId);
      if (record !== undefined) {
        if (commitGeometry !== undefined) record.commitGeometry = commitGeometry;
        if (guard !== undefined) record.preflight = guard;
      }
    }
    return admitted;
  }

  private collectBatchCandidateRecords(candidates: readonly DerivedPhysicsCandidate[]): Result<
    {
      readonly records: DerivedCandidateRecord[];
      readonly sources: Map<number, DerivedBodySource>;
    },
    DerivedPhysicsError
  > {
    if (candidates.length === 0 || candidates.length > DERIVED_PHYSICS_LIMITS.maxBatchCandidates)
      return DerivedPhysicsError.fail('derived-candidate-invalid', {
        reason: 'invalid batch size',
      });
    const records: DerivedCandidateRecord[] = [];
    const sources = new Map<number, DerivedBodySource>();
    for (const candidate of candidates) {
      const record = this.derivedCandidates.get(candidate.candidateId);
      if (
        !record ||
        candidate.owner !== this.physicsOwner ||
        candidate.generation !== this.backendGeneration ||
        record.state !== 'ready'
      )
        return DerivedPhysicsError.fail('derived-candidate-invalid', {
          reason: 'batch member is not a current prepared candidate',
        });
      if (sources.has(record.input.entity))
        return DerivedPhysicsError.fail('derived-candidate-invalid', { reason: 'duplicate body' });
      records.push(record);
      sources.set(record.input.entity, {
        sourceKey: record.input.sourceKey,
        revision: record.input.revision,
      });
    }
    const refusal = derivedRosterRefusal(records);
    if (refusal !== undefined)
      return DerivedPhysicsError.fail('derived-candidate-invalid', { reason: refusal });
    return ok({ records, sources });
  }

  /** Queue one complete declared preparation group (or individually prepared candidates). */
  admitDerivedShapeCandidates(
    candidates: readonly DerivedPhysicsCandidate[],
    commitGeometry?: () => Result<void, Error>,
  ): ReturnType<NonNullable<PhysicsWorld['admitDerivedShapeCandidates']>> {
    const blocked = this.guardDerivedMutation('admitDerivedShapeCandidates');
    if (blocked) return blocked;
    const collected = this.collectBatchCandidateRecords(candidates);
    if (!collected.ok) return collected;
    const { records, sources } = collected.value;
    const first = records[0] as DerivedCandidateRecord;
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

  private preflightDerivedBatch(
    group: readonly DerivedCandidateRecord[],
  ): DerivedPhysicsError | undefined {
    const guard = group[0]?.batch?.preflight ?? group[0]?.preflight;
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
        for (const record of group) {
          if (
            this.derivedCandidates.get(record.token.candidateId) !== record ||
            record.state !== 'queued' ||
            !this.pendingDerivedCandidates.has(record.token.candidateId)
          ) {
            reason = 'admission guard roster changed';
            break;
          }
          const invalid = this.validateDerivedAdmission(record.input);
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
    const admissionError = this.validateDerivedAdmission(record.input);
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
      (active !== undefined && record.input.revision <= active.revision)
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
          : this.validateDerivedAdmission(record.input);
      if (error === undefined) continue;
      this.rejectPreparedCandidate(record, error);
      if (record === admitted || (admitted.batch !== undefined && record.batch === admitted.batch))
        return error;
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
        for (const shape of owned.shapes) {
          this.removeNativeCollider(shape.colliderHandle);
          if (this.raw.colliders.contains(shape.colliderHandle))
            throw new Error('Native collider retirement failed');
        }
        this.pendingDerivedCandidates.delete(owned.candidateId);
        this.releaseDerivedCandidate(owned.candidateId);
        const index = this.retiredDerivedBodies.indexOf(owned);
        if (index >= 0) this.retiredDerivedBodies.splice(index, 1);
      }
      this.pruneShapeEvents(this.collisions.pending, entity, shapeIds);
      this.pruneShapeEvents(this.collisions.history, entity, shapeIds);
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

  getDerivedBodyMass(entity: number): number | undefined {
    return this.readable('getDerivedBodyMass') ? this.bodyForEntity(entity)?.mass() : undefined;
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

  private createDerivedCollider(
    body: RapierRigidBody,
    shape: DerivedShapeInput,
    previous?: DerivedShapeRecord,
    sourceTransform?: DerivedPhysicsSourceTransform,
  ): { readonly handle: number } {
    const collider = createNativeDerivedCollider(
      this.rapierModule,
      this.raw,
      body,
      sourceTransform === undefined ? shape : projectSourceOwnedShape(shape, sourceTransform),
      previous,
    );
    this.derivedColliderToShape.set(collider.handle, { entity: body.userData, id: shape.id });
    return { handle: collider.handle };
  }

  protected removeNativeCollider(handle: number): void {
    this.sensorColliderIdentities.delete(handle);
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
    const seen = new Set<string>();
    const groups: (readonly DerivedCandidateRecord[])[] = [];
    for (const id of this.pendingDerivedCandidates) {
      const record = this.derivedCandidates.get(id);
      if (record?.state !== 'queued') continue;
      const group = record.batch?.records ?? [record];
      const key = group[0]?.token.candidateId ?? record.token.candidateId;
      if (seen.has(key)) continue;
      seen.add(key);
      groups.push(group);
    }
    let geometryCommitted = false;
    for (const group of groups) {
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
      record.sharedGeometry !== undefined &&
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
    return this.validateDerivedAdmission(record.input);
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
      geometryCommitUncertain: false,
    };
  }

  private applyStagedBody(undo: DerivedAdmissionUndo): DerivedBodyRecord {
    const { record, body, old } = undo;
    this.notifyMotion(record.input.entity, true);
    if (record.input.bodyType !== undefined)
      body.setBodyType(rapierBodyTypeFromString(this.rapierModule, record.input.bodyType), true);
    this.enableCandidateColliders(record);
    if (old !== undefined) this.retireReplacedDerivedShapes(record, old);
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
    };
  }

  private enableCandidateColliders(record: DerivedCandidateRecord): void {
    for (const native of record.nativeColliders) {
      const collider = (this.raw as RapierWorld).getCollider(native.handle);
      if (collider === null || collider === undefined)
        throw new Error('candidate collider disappeared');
      collider.setEnabled(true);
    }
  }

  private retireReplacedDerivedShapes(
    record: DerivedCandidateRecord,
    old: DerivedBodyRecord,
  ): void {
    const retained = new Set(record.sharedGeometry?.shapes.map((shape) => shape.colliderHandle));
    for (const shape of old.shapes)
      if (!retained.has(shape.colliderHandle)) this.setColliderEnabled(shape.colliderHandle, false);
    this.retiredDerivedBodies.push(old);
  }

  /** The last group member runs the consumer geometry commit; returns whether it ran. */
  private acceptDerivedGeometry(
    undo: DerivedAdmissionUndo,
    group: readonly DerivedCandidateRecord[],
  ): boolean {
    const record = undo.record;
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
    if (undo.old !== undefined) this.reinstateDerivedBody(undo.record.input.entity, undo.old);
    this.discardCandidateColliders(undo);
    const restored = this.restoreDerivedNativeBody(undo);
    this.restoreDerivedOwnership(undo);
    return restored;
  }

  private reinstateDerivedBody(entity: number, old: DerivedBodyRecord): void {
    for (const shape of old.shapes) this.setColliderEnabled(shape.colliderHandle, true);
    const retiredIndex = this.retiredDerivedBodies.indexOf(old);
    if (retiredIndex >= 0) this.retiredDerivedBodies.splice(retiredIndex, 1);
    this.derivedBodies.set(entity, old);
    this.derivedBodySources.set(entity, { sourceKey: old.sourceKey, revision: old.revision });
  }

  /** Removes staged colliders and restores the prior colliders' density and enablement. */
  private discardCandidateColliders(undo: DerivedAdmissionUndo): void {
    for (const native of undo.record.nativeColliders) this.setColliderEnabled(native.handle, false);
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
      this.releaseDerivedCandidate(body.candidateId);
    }
  }

  protected retireDerivedBodies(): void {
    for (const body of this.retiredDerivedBodies.splice(0)) {
      const retained = new Set(
        this.derivedBodies.get(body.entity)?.shapes.map((shape) => shape.colliderHandle),
      );
      for (const shape of body.shapes)
        if (!retained.has(shape.colliderHandle)) this.removeNativeCollider(shape.colliderHandle);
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

  private validateDerivedAdmission(
    input: DerivedPhysicsCandidateInput,
  ): DerivedPhysicsError | undefined {
    if (input.bodyType !== undefined && !VALID_BODY_TYPES.has(input.bodyType))
      return DerivedPhysicsError.from('derived-candidate-invalid', {
        entity: input.entity,
        actual: input.bodyType,
      });
    return undefined;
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

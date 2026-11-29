import { FixedTime } from '@forgeax/engine-ecs';
import { type Vec3, vec3 } from '@forgeax/engine-math';
import {
  DerivedPhysicsError,
  finitePhysicsVector,
  type PhysicsBodyDynamics,
  type PhysicsBodyObbQuery,
  type PhysicsColliderPrimitives,
  PhysicsFixedError,
  type PhysicsSensorOverlap,
  type PhysicsSensorOverlaps,
  type PhysicsSweepError,
  type PhysicsVector,
  type RaycastHit,
  type RaycastOptions,
  type SphereSweepHit,
} from '@forgeax/engine-physics';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { Collider as RapierCollider } from '../pkg/rapier.mjs';
import {
  aggregateColliderCount,
  intersectsBodyObb,
  readColliderPrimitives,
  validBodyObbQuery,
} from './collider-primitives.js';
import { type DerivedCandidateRecord, derivedShapeHandles } from './derived-candidate-records.js';
import type {
  Rapier3DCollisionEvent,
  RapierRigidBody,
  RapierWorld,
} from './physics-entity-records.js';
import type { PhysicsSyncState } from './physics-sync-descriptor.js';
import type { SharedCollisionGeometry } from './shared-collision-geometry.js';
import type { Rapier3DModule } from './wasm-loader.js';

export function fixedFailure(
  entity: number,
  code: PhysicsFixedError['code'],
  reason: string,
  extra?: Omit<PhysicsFixedError['detail'], 'entity' | 'reason'>,
) {
  return err(new PhysicsFixedError(code, { entity, reason, ...extra }));
}

export interface CompletedSensorStep {
  readonly step: number;
  readonly throughGeneration: number;
}

export const EMPTY_OVERLAPS: readonly PhysicsSensorOverlap[] = Object.freeze([]);

function emptySensorRoster(
  rootEntity: number,
  rootGeneration: number,
  completedStep: number,
  exited = EMPTY_OVERLAPS,
): PhysicsSensorOverlaps {
  return Object.freeze({
    rootEntity,
    rootGeneration,
    completedStep,
    current: EMPTY_OVERLAPS,
    entered: EMPTY_OVERLAPS,
    exited,
    stale: EMPTY_OVERLAPS,
  });
}

export function publishSensorExits(
  entityMap: Map<number, import('./physics-entity-records.js').PhysicsEntityRecord>,
  rosters: Map<number, PhysicsSensorOverlaps>,
  step: number,
): void {
  for (const [entity, prior] of rosters) {
    if (prior.current.length === 0 || entityMap.get(entity)?.generation !== prior.rootGeneration)
      rosters.delete(entity);
    else rosters.set(entity, emptySensorRoster(entity, prior.rootGeneration, step, prior.current));
  }
}

export function retireRemovedPhysicsEntity(
  entityMap: Map<number, import('./physics-entity-records.js').PhysicsEntityRecord>,
  derivedCandidates: Map<string, import('./derived-candidate-records.js').DerivedCandidateRecord>,
  derivedBodies: Map<number, import('./derived-candidate-records.js').DerivedBodyRecord>,
  removeNativeCollider: (handle: number) => void,
  derivedPublications: Map<number, import('@forgeax/engine-physics').DerivedPhysicsPublication>,
  derivedFailures: Map<number, import('@forgeax/engine-physics').DerivedPhysicsFailure>,
  derivedPoisonedEntities: Set<number>,
  derivedConstraints: Map<string, import('./derived-candidate-records.js').DerivedConstraintRecord>,
  removeNativeConstraint: (handle: number) => void,
  pendingDerivedCandidates: Set<string>,
  releaseDerivedCandidate: (candidateId: string) => void,
  collisionPairs: Map<number, Set<number>>,
  removePair: (a: number, b: number) => boolean,
  pushCollisionEvent: (event: Rapier3DCollisionEvent) => void,
  removeKccController: (entity: number) => void,
  readRaw: () => RapierWorld,
  readSharedGeometry: () => SharedCollisionGeometry | undefined,
  terrainColliders: Map<number, { asset: number; collider: number; body: number }>,
  dirtyPairPolicies: Map<number, import('./physics-entity-records.js').PhysicsEntityRecord>,
  derivedBodySources: Map<number, import('./derived-candidate-records.js').DerivedBodySource>,
  motionReadback: import('./body-motion-readback.js').BodyMotionReadback,
  entity: number,
  record: import('./physics-entity-records.js').PhysicsEntityRecord,
  removedColliders: RapierWorld[],
): void {
  const derived = derivedBodies.get(entity);
  if (derived !== undefined) {
    for (const handle of derived.shapes.flatMap(derivedShapeHandles)) removeNativeCollider(handle);
    derivedBodies.delete(entity);
    derivedPublications.delete(entity);
  }
  derivedFailures.delete(entity);
  derivedPoisonedEntities.delete(entity);
  for (const [id, constraint] of derivedConstraints) {
    if (constraint.input.bodyA === entity || constraint.input.bodyB === entity) {
      removeNativeConstraint(constraint.handle);
      derivedConstraints.delete(id);
    }
  }
  for (const [id, candidate] of derivedCandidates) {
    if (candidate.input.entity !== entity) continue;
    for (const collider of candidate.nativeColliders) removeNativeCollider(collider.handle);
    pendingDerivedCandidates.delete(id);
    releaseDerivedCandidate(id);
  }
  const ownPairs = [...(collisionPairs.get(entity) ?? [])];
  for (const other of ownPairs) {
    if (removePair(entity, other)) {
      pushCollisionEvent({ type: 'stopped', entityA: entity, entityB: other });
    }
  }
  removeKccController(entity); // D-3: clear cached KCC before body removal
  // biome-ignore lint/suspicious/noExplicitAny: Rapier World.removeRigidBody
  (readRaw() as any).removeRigidBody({ handle: record.bodyHandle } as RapierRigidBody);
  for (const collider of removedColliders) readSharedGeometry()?.detach(collider.handle);
  terrainColliders.delete(entity);
  entityMap.delete(entity);
  dirtyPairPolicies.delete(entity);
  derivedBodySources.delete(entity);
  motionReadback.notify(entity);
  // Clear the despawned entity from every overlap set so a collected Core does
  // not linger in the player's CollidingEntities (Rapier emits no `stopped`
  // event when a collider is removed mid-overlap).
  const own = collisionPairs.get(entity);
  if (own) {
    for (const other of own) collisionPairs.get(other)?.delete(entity);
    collisionPairs.delete(entity);
  }
}

/** Queries read the current backend directly, including after a Worker world replacement. */
export abstract class RapierNativeQueries {
  protected abstract assertCommittedReadable(operation: string): void;
  protected abstract recoveryBlocked(): boolean;
  protected abstract readonly rapierModule: Rapier3DModule;
  abstract readonly raw: RapierWorld;
  protected abstract readonly disposed: boolean;
  protected abstract readonly nativeExecuting: boolean;
  protected abstract readonly solverPending: boolean;
  protected abstract readonly activeDerivedAdmission: DerivedCandidateRecord | undefined;
  protected abstract fixedOperationAvailable(access?: 'read' | 'write'): boolean;
  protected abstract readonly entityMap: Map<
    number,
    import('./physics-entity-records.js').PhysicsEntityRecord
  >;
  protected abstract bodyForEntity(entity: number): RapierRigidBody | undefined;
  protected abstract readonly solverRetiredEntities: Set<number>;
  protected abstract awaitingNativeBodySynchronization(entity: number): boolean;
  protected abstract readonly fixedStep: number;
  protected abstract readonly syncState: PhysicsSyncState | undefined;
  protected abstract acceptedBodyColliders(entity: number, body: RapierRigidBody): RapierCollider[];
  protected abstract sensorIdentity(collider: RapierWorld): PhysicsSensorOverlap | undefined;
  protected abstract readonly completedSensorRosters: Map<
    number,
    import('@forgeax/engine-physics').PhysicsSensorOverlaps
  >;
  protected abstract readonly sensorColliderIdentities: Map<
    number,
    import('@forgeax/engine-physics').PhysicsSensorOverlap
  >;
  protected abstract readonly completedSensorStep: CompletedSensorStep | undefined;
  protected abstract bodyColliders(body: RapierRigidBody): RapierWorld[];
  protected abstract colliderHandleToEntity(colliderHandle: number): number | undefined;

  raycast(
    origin: Vec3,
    direction: Vec3,
    maxDist: number,
    filterMask?: number,
    options?: RaycastOptions,
  ): RaycastHit | undefined {
    const rapierModule = this.rapierModule;
    this.assertCommittedReadable('raycast');
    if (this.recoveryBlocked()) {
      throw new DerivedPhysicsError(
        'derived-recovery-invalid',
        'raycasts observe a complete healthy physics state',
        'rebuild the PhysicsWorld before querying after an unrecoverable admission',
        {},
      );
    }
    const excluded = options?.excludeEntities ? new Set(options.excludeEntities) : undefined;
    const RAPIER = rapierModule;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier Ray constructor comes from a namespace module
    const RayCtor = (RAPIER as any).Ray as new (
      origin: { x: number; y: number; z: number },
      dir: { x: number; y: number; z: number },
    ) => { pointAt(t: number): { x: number; y: number; z: number } };
    const ray = new RayCtor(
      { x: origin[0] ?? 0, y: origin[1] ?? 0, z: origin[2] ?? 0 },
      { x: direction[0] ?? 0, y: direction[1] ?? 0, z: direction[2] ?? 0 },
    );
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World castRayAndGetNormal
    const hit = (this.raw as any).castRayAndGetNormal(
      ray,
      maxDist,
      true,
      undefined,
      filterMask,
      undefined,
      undefined,
      excluded
        ? (collider: RapierCollider) => {
            const parent = collider.parent();
            return parent === null || !excluded.has(parent.userData as number);
          }
        : undefined,
    ) as {
      collider: { parent(): { userData: number } | null };
      timeOfImpact: number;
      normal: { x: number; y: number; z: number };
    } | null;

    if (hit === null) return undefined;

    const point = ray.pointAt(hit.timeOfImpact);
    // `hit.collider.parent()` already returns the owning RigidBody OBJECT (compat
    // build), whose userData holds the ECS entity — read it directly, mirroring
    // `colliderHandleToEntity` (the proven CollidingEntities path). The prior code
    // treated the object as a body HANDLE and re-resolved it via `bodies.get(...)`,
    // which returned a DIFFERENT body → raycast reported the wrong entity.
    const colliderParentBody = hit.collider.parent();
    const entity = colliderParentBody !== null ? colliderParentBody.userData : 0;

    return {
      entity,
      point: vec3.create(point.x, point.y, point.z),
      normal: vec3.create(hit.normal.x, hit.normal.y, hit.normal.z),
      timeOfImpact: hit.timeOfImpact,
    };
  }

  sweepSphereAll(
    startM: Vec3,
    endM: Vec3,
    radiusM: number,
    filterMask?: number,
  ): Result<readonly SphereSweepHit[], PhysicsSweepError> {
    const rapierModule = this.rapierModule;
    const invalid = (field: string, actual?: unknown): Result<never, PhysicsSweepError> =>
      err({
        code: 'sweep-input-invalid',
        expected:
          'finite 3D sphere endpoints, positive radius in meters and an unsigned packed collision mask',
        hint: 'repair the named sphere sweep input and retry',
        detail: { field, actual },
      });
    const startX = startM[0];
    const startY = startM[1];
    const startZ = startM[2];
    const endX = endM[0];
    const endY = endM[1];
    const endZ = endM[2];
    if (
      startM.length !== 3 ||
      startX === undefined ||
      startY === undefined ||
      startZ === undefined ||
      ![startX, startY, startZ].every(Number.isFinite)
    )
      return invalid('startM', Array.from(startM));
    if (
      endM.length !== 3 ||
      endX === undefined ||
      endY === undefined ||
      endZ === undefined ||
      ![endX, endY, endZ].every(Number.isFinite)
    )
      return invalid('endM', Array.from(endM));
    if (!Number.isFinite(radiusM) || radiusM <= 0) return invalid('radiusM', radiusM);
    if (
      filterMask !== undefined &&
      (!Number.isInteger(filterMask) || filterMask < 0 || filterMask > 0xffff_ffff)
    )
      return invalid('filterMask', filterMask);
    const refuseUnavailableSweep = (): Result<never, PhysicsSweepError> | undefined => {
      if (
        this.disposed ||
        this.recoveryBlocked() ||
        (this.nativeExecuting && !this.solverPending) ||
        this.activeDerivedAdmission !== undefined
      )
        return err({
          code: 'sweep-unavailable',
          expected: 'a complete healthy physics state outside native execution and admission',
          hint: 'query after physics synchronization or rebuild a recovery-blocked PhysicsWorld',
          detail: { field: 'physicsState' },
        });
      return undefined;
    };
    const unavailableSweep = refuseUnavailableSweep();
    if (unavailableSweep !== undefined) return unavailableSweep;
    const sphere = new rapierModule.Ball(radiusM);
    const velocity = { x: endX - startX, y: endY - startY, z: endZ - startZ };
    const origin = { x: startX, y: startY, z: startZ };
    const rotation = { x: 0, y: 0, z: 0, w: 1 };
    const center = { x: (startX + endX) * 0.5, y: (startY + endY) * 0.5, z: (startZ + endZ) * 0.5 };
    const halfExtents = {
      x: Math.abs(velocity.x) * 0.5 + radiusM,
      y: Math.abs(velocity.y) * 0.5 + radiusM,
      z: Math.abs(velocity.z) * 0.5 + radiusM,
    };
    const hits: SphereSweepHit[] = [];
    // The swept sphere AABB includes starting overlaps and every linear TOI.
    this.raw.collidersWithAabbIntersectingAabb(center, halfExtents, (collider: RapierCollider) => {
      if (!collider.isEnabled()) return true;
      const groups = collider.collisionGroups() >>> 0;
      if (
        filterMask !== undefined &&
        (((groups >>> 16) & filterMask & 0xffff) === 0 ||
          ((filterMask >>> 16) & groups & 0xffff) === 0)
      )
        return true;
      const parent = collider.parent();
      if (parent === null || typeof parent.userData !== 'number') return true;
      const hit = collider.castShape(
        { x: 0, y: 0, z: 0 },
        sphere,
        origin,
        rotation,
        velocity,
        0,
        1,
        true,
      );
      if (hit === null) {
        // A stationary contained shape may have no cast TOI; native contact still
        // provides the exact starting overlap and world-space witness.
        const contact = collider.contactShape(sphere, origin, rotation, 0);
        if (contact !== null && contact.distance <= 0) {
          hits.push(
            Object.freeze({
              entity: parent.userData,
              colliderId: collider.handle,
              timeOfImpact: 0,
              point: vec3.create(contact.point1.x, contact.point1.y, contact.point1.z),
              normal: vec3.create(contact.normal1.x, contact.normal1.y, contact.normal1.z),
              initialOverlap: true,
            }),
          );
        }
        return true;
      }
      const toi = Math.min(1, Math.max(0, hit.time_of_impact));
      const q = collider.rotation();
      const rotate = (value: { x: number; y: number; z: number }) => {
        const tx = 2 * (q.y * value.z - q.z * value.y);
        const ty = 2 * (q.z * value.x - q.x * value.z);
        const tz = 2 * (q.x * value.y - q.y * value.x);
        return {
          x: value.x + q.w * tx + q.y * tz - q.z * ty,
          y: value.y + q.w * ty + q.z * tx - q.x * tz,
          z: value.z + q.w * tz + q.x * ty - q.y * tx,
        };
      };
      const normal = rotate(hit.normal1);
      const witness = rotate(hit.witness1);
      const translation = collider.translation();
      hits.push(
        Object.freeze({
          entity: parent.userData,
          colliderId: collider.handle,
          timeOfImpact: toi,
          point: vec3.create(
            witness.x + translation.x,
            witness.y + translation.y,
            witness.z + translation.z,
          ),
          normal: vec3.create(normal.x, normal.y, normal.z),
          initialOverlap: toi === 0,
        }),
      );
      return true;
    });
    hits.sort((a, b) => a.timeOfImpact - b.timeOfImpact || a.colliderId - b.colliderId);
    return ok(Object.freeze(hits));
  }

  getCommittedBodyDynamics(entity: number): Result<PhysicsBodyDynamics, PhysicsFixedError> {
    const entityMap = this.entityMap;
    const solverRetiredEntities = this.solverRetiredEntities;
    if (!this.fixedOperationAvailable('read'))
      return fixedFailure(
        entity,
        'fixed-operation-unavailable',
        'native execution or admission is in progress',
      );
    const record = entityMap.get(entity),
      body = this.bodyForEntity(entity);
    if (!record || !body || solverRetiredEntities.has(entity)) {
      const pending =
        !record &&
        !body &&
        !solverRetiredEntities.has(entity) &&
        this.awaitingNativeBodySynchronization(entity);
      return fixedFailure(
        entity,
        'fixed-body-missing',
        pending ? 'new authored body has not synchronized' : 'body is missing or was retired',
        pending ? { recovery: 'await-native-sync' } : {},
      );
    }
    const tuple = (v: { x: number; y: number; z: number }): PhysicsVector =>
      Object.freeze([v.x, v.y, v.z]);
    const q = body.rotation();
    const iq = body.principalInertiaLocalFrame();
    return ok(
      Object.freeze({
        entity,
        generation: record.generation,
        completedStep: this.fixedStep,
        nextFixedStep: this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1,
        massKg: body.mass(),
        positionM: tuple(body.translation()),
        rotation: Object.freeze([q.x, q.y, q.z, q.w]) as readonly [number, number, number, number],
        centerOfMassM: tuple(body.worldCom()),
        localCenterOfMassM: tuple(body.localCom()),
        linearVelocityMps: tuple(body.linvel()),
        angularVelocityRadps: tuple(body.angvel()),
        principalInertiaKgM2: tuple(body.principalInertia()),
        principalInertiaLocalRotation: Object.freeze([iq.x, iq.y, iq.z, iq.w]) as readonly [
          number,
          number,
          number,
          number,
        ],
      }),
    );
  }

  getCommittedColliderPrimitives(
    entity: number,
    filterMask = 0xffffffff,
  ): Result<PhysicsColliderPrimitives, PhysicsFixedError> {
    const entityMap = this.entityMap;
    const rapierModule = this.rapierModule;
    const dynamics = this.getCommittedBodyDynamics(entity);
    if (!dynamics.ok) return dynamics;
    if (!Number.isInteger(filterMask) || filterMask < 0 || filterMask > 0xffffffff)
      return fixedFailure(
        entity,
        'fixed-input-invalid',
        'collider filter must be packed u32 collision groups',
      );
    const body = this.bodyForEntity(entity);
    const record = entityMap.get(entity);
    if (body === undefined || record === undefined)
      return fixedFailure(
        entity,
        'fixed-body-missing',
        'native body retired during collider snapshot',
      );
    const elements: PhysicsColliderPrimitives['elements'][number][] = [];
    try {
      const accepted = this.acceptedBodyColliders(entity, body);
      const rawAggregateCount = accepted.reduce(
        (count, collider) => count + aggregateColliderCount(collider, rapierModule.ShapeType),
        0,
      );
      for (const collider of accepted) {
        if (!body.isEnabled() || !collider.isEnabled()) continue;
        const groups = collider.collisionGroups() >>> 0;
        if (
          ((groups >>> 16) & filterMask & 0xffff) === 0 ||
          ((filterMask >>> 16) & groups & 0xffff) === 0
        )
          continue;
        const geometry = readColliderPrimitives(collider, rapierModule.ShapeType);
        if (geometry === undefined)
          return fixedFailure(
            entity,
            'fixed-input-invalid',
            'this accepted native shape needs finite primitive dimensions or supported local bounds',
          );
        const identity = this.sensorIdentity(collider);
        if (!identity)
          return fixedFailure(
            entity,
            'fixed-body-missing',
            'native collider retired during snapshot',
          );
        for (const primitive of geometry)
          elements.push(
            Object.freeze({
              colliderId: identity.colliderId,
              generation: identity.generation,
              collisionGroups: groups,
              ...primitive,
            }),
          );
      }
      const scale = record.scale;
      const d = dynamics.value;
      return ok(
        Object.freeze({
          entity,
          generation: d.generation,
          completedStep: d.completedStep,
          motionDiscontinuity: record.motionDiscontinuity,
          positionM: d.positionM,
          rotation: d.rotation,
          scale,
          centerOfMassM: d.centerOfMassM,
          linearVelocityMps: d.linearVelocityMps,
          angularVelocityRadps: d.angularVelocityRadps,
          rawAggregateCount,
          elements: Object.freeze(elements),
        }),
      );
    } catch (cause) {
      return fixedFailure(entity, 'fixed-backend-failed', String(cause));
    }
  }

  intersectsCommittedBodyObb(input: PhysicsBodyObbQuery): Result<boolean, PhysicsFixedError> {
    const entityMap = this.entityMap;
    const rapierModule = this.rapierModule;
    const accepted = this.getCommittedBodyDynamics(input.entity);
    if (!accepted.ok) return accepted;
    if (!validBodyObbQuery(input))
      return fixedFailure(
        input.entity,
        'fixed-input-invalid',
        'OBB pose, nonnegative full extents and optional local bounds must be finite',
      );
    if (accepted.value.generation !== input.generation)
      return fixedFailure(input.entity, 'fixed-generation-stale', 'OBB query body was replaced', {
        expected: accepted.value.generation,
        actual: input.generation,
      });
    if (accepted.value.completedStep !== input.completedStep)
      return fixedFailure(
        input.entity,
        'fixed-step-stale',
        'OBB query must use the exact captured completed step',
        { expected: accepted.value.completedStep, actual: input.completedStep },
      );
    const record = entityMap.get(input.entity);
    const body = this.bodyForEntity(input.entity);
    if (record === undefined || body === undefined)
      return fixedFailure(
        input.entity,
        'fixed-body-missing',
        'native body retired during OBB query',
      );
    const scale = record.scale;
    if (!finitePhysicsVector(scale, 3) || scale.some((value) => value <= 0))
      return fixedFailure(
        input.entity,
        'fixed-input-invalid',
        'accepted component scale must be finite and positive',
      );
    try {
      return ok(
        intersectsBodyObb(
          rapierModule,
          body,
          this.acceptedBodyColliders(input.entity, body),
          scale,
          input,
        ),
      );
    } catch (cause) {
      return fixedFailure(input.entity, 'fixed-backend-failed', String(cause));
    }
  }

  protected admitFixedForce(input: {
    entity: number;
    generation: number;
    fixedStep: number;
  }): Result<RapierRigidBody, PhysicsFixedError> {
    const entityMap = this.entityMap;
    if (!this.fixedOperationAvailable())
      return fixedFailure(
        input.entity,
        'fixed-operation-unavailable',
        'native execution or admission is in progress',
      );
    const record = entityMap.get(input.entity),
      body = this.bodyForEntity(input.entity);
    if (!record || !body)
      return fixedFailure(
        input.entity,
        'fixed-body-missing',
        'body has not synchronized or was retired',
      );
    if (record.generation !== input.generation)
      return fixedFailure(input.entity, 'fixed-generation-stale', 'body was replaced', {
        expected: record.generation,
        actual: input.generation,
      });
    const step = this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1;
    if (input.fixedStep !== step || input.fixedStep <= this.fixedStep)
      return fixedFailure(
        input.entity,
        'fixed-step-stale',
        'force does not target the next exact step',
        { expected: step, actual: input.fixedStep },
      );
    if (!body.isDynamic())
      return fixedFailure(
        input.entity,
        'fixed-input-invalid',
        'force requires an ordinary dynamic body',
      );
    return ok(body);
  }

  getSensorOverlaps(
    rootEntity: number,
    filterMask = 0xffffffff,
  ): Result<PhysicsSensorOverlaps, PhysicsFixedError> {
    const entityMap = this.entityMap;
    const completedSensorRosters = this.completedSensorRosters;
    const sensorColliderIdentities = this.sensorColliderIdentities;
    const completed = this.completedSensorStep;
    if (!this.fixedOperationAvailable())
      return fixedFailure(
        rootEntity,
        'fixed-operation-unavailable',
        'native execution or admission is in progress',
      );
    const record = entityMap.get(rootEntity);
    if (!record) return fixedFailure(rootEntity, 'fixed-body-missing', 'root body was retired');
    if (!Number.isInteger(filterMask) || filterMask < 0 || filterMask > 0xffffffff)
      return fixedFailure(
        rootEntity,
        'fixed-input-invalid',
        'mask must be a packed unsigned 32-bit collision group',
      );
    const roster = completedSensorRosters.get(rootEntity);
    if (!roster || roster.rootGeneration !== record.generation) {
      if (completed !== undefined && record.generation <= completed.throughGeneration)
        return ok(emptySensorRoster(rootEntity, record.generation, completed.step));
      return fixedFailure(
        rootEntity,
        'fixed-operation-unavailable',
        'root has no completed sensor step yet',
      );
    }
    const accepts = (value: PhysicsSensorOverlap) =>
      ((filterMask >>> 16) & (value.collisionGroups & 0xffff)) !== 0 &&
      ((value.collisionGroups >>> 16) & (filterMask & 0xffff)) !== 0;
    const identities = new Set(sensorColliderIdentities.values());
    const live = (value: PhysicsSensorOverlap) =>
      identities.has(value) && entityMap.get(value.entity)?.generation === value.bodyGeneration;
    return ok(
      Object.freeze({
        ...roster,
        current: Object.freeze(roster.current.filter((value) => accepts(value) && live(value))),
        entered: Object.freeze(roster.entered.filter((value) => accepts(value) && live(value))),
        exited: Object.freeze(roster.exited.filter(accepts)),
        stale: Object.freeze(roster.current.filter((value) => accepts(value) && !live(value))),
      }),
    );
  }

  protected bodiesShareCollision(entityA: number, entityB: number): boolean {
    const bodyA = this.bodyForEntity(entityA);
    const bodyB = this.bodyForEntity(entityB);
    if (bodyA === undefined || bodyB === undefined) return false;
    const raw = this.raw as RapierWorld;
    // Symmetric contact existence only needs the smaller collider roster.
    const smaller = bodyA.numColliders() <= bodyB.numColliders() ? bodyA : bodyB;
    const otherEntity = smaller === bodyA ? entityB : entityA;
    for (const colliderA of this.bodyColliders(smaller)) {
      let hasContact = false;
      raw.intersectionPairsWith(colliderA, (other: RapierWorld) => {
        if (
          !hasContact &&
          this.colliderHandleToEntity(other.handle) === otherEntity &&
          raw.intersectionPair(colliderA, other)
        )
          hasContact = true;
      });
      if (hasContact) return true;
      raw.contactPairsWith(colliderA, (other: RapierWorld) => {
        if (hasContact || this.colliderHandleToEntity(other.handle) !== otherEntity) return;
        raw.contactPair(colliderA, other, () => {
          hasContact = true;
        });
      });
      if (hasContact) return true;
    }
    return false;
  }
}

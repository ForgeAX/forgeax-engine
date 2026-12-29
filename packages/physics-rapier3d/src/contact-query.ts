import { Disabled, type World as EcsWorld, Entity, type EntityHandle } from '@forgeax/engine-ecs';
import {
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  type PhysicsContactManifold,
  type PhysicsContactNeighborsSnapshot,
  type PhysicsContactNormalFilter,
  type PhysicsContactObservation,
  type PhysicsContactPointVelocities,
  type PhysicsVector,
} from '@forgeax/engine-physics';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RigidBody, TempContactManifold, World } from '../pkg/rapier.mjs';
import { isRigidDynamic } from './body-type.js';
import { isFiniteVec3, toRapierVec3 } from './physics-entity-records.js';
import type { Rapier3DModule } from './wasm-loader.js';

const limit = 4096;
type ContactOwner = { readonly entity: number; readonly shape?: string; readonly body: RigidBody };
/** Resolve a collider handle and its native parent body to its managed owner. */
type ResolveOwner = (collider: number, parent: RigidBody | null) => ContactOwner | undefined;
type VisitKind = 'colliders' | 'pairs' | 'manifolds' | 'points';
type PhysicsVectorLike = { readonly x: number; readonly y: number; readonly z: number };

const unavailable = (reason: string) =>
  new ManagedPhysicsError('managed-physics-unavailable', { reason });
const UNAVAILABLE_STEP =
  'current contacts require a healthy completed physics step after all mutations';
const catchContactError = (cause: unknown, label: string) =>
  err(cause instanceof ManagedPhysicsError ? cause : unavailable(`${label}: ${String(cause)}`));

export function currentContactOwner(
  collider: number,
  parent: RigidBody | null,
  entities: ReadonlyMap<number, { readonly bodyHandle: number }>,
  world: EcsWorld | undefined,
  shapes: ReadonlyMap<number, { readonly id: string }>,
): ContactOwner | undefined {
  if (parent === null || parent === undefined) return undefined;
  const owner = parent.userData;
  if (
    typeof owner !== 'number' ||
    entities.get(owner)?.bodyHandle !== parent.handle ||
    (world &&
      (!world.hasComponent(owner as EntityHandle, Entity) ||
        world.hasComponent(owner as EntityHandle, Disabled)))
  )
    return undefined;
  const shape = shapes.get(collider);
  // One literal per branch: a conditional spread allocated a temporary per contact pair.
  return shape ? { entity: owner, body: parent, shape: shape.id } : { entity: owner, body: parent };
}

/** Both projections share completed-step admission and retain atomic query failures. */
export function readContactQuery<T>(
  available: boolean,
  entity: number,
  resolveBody: () => RigidBody | undefined,
  read: (body: RigidBody) => T,
): Result<T, ManagedPhysicsFailure> {
  if (!available) return err(unavailable(UNAVAILABLE_STEP));
  const body = resolveBody();
  if (!body) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
  try {
    return ok(read(body));
  } catch (cause) {
    return catchContactError(cause, 'current contact query failed');
  }
}

class ContactQueryBudget {
  private visited = 0;
  private readonly counts = { colliders: 0, pairs: 0, manifolds: 0, points: 0 };
  constructor(private readonly entity: number) {}
  get remaining(): number {
    return limit - this.visited;
  }
  add(kind: VisitKind, count = 1): void {
    this.visited += count;
    this.counts[kind] += count;
    if (!Number.isSafeInteger(count) || count < 0 || this.visited > limit)
      throw unavailable(
        `current contact query exceeds ${limit} native visits for entity ${this.entity}: ` +
          `colliders=${this.counts.colliders}, pairs=${this.counts.pairs}, ` +
          `manifolds=${this.counts.manifolds}, points=${this.counts.points}; exhausted at ${kind}`,
      );
  }
}

/** One native contact row of a body: handles plus solver-manifold facts. */
interface ContactPairRow {
  readonly collider: number;
  readonly other: number;
  readonly manifolds: number;
  /** 1 touching, 0 not touching, -1 a non-finite solver normal before any match. */
  readonly touching: number;
}

/**
 * Visit a body's managed contact pairs from one native roster read. The native
 * pass applies the enabled/sensor/group admission per pair in native order;
 * owner resolution, liveness and the visit budget stay here with the same
 * per-pair accounting as the former per-collider callback walk.
 */
function visitContactPairs(
  world: World,
  body: RigidBody,
  owner: ResolveOwner,
  budget: ContactQueryBudget,
  filterMask: number | undefined,
  direction: PhysicsVectorLike | undefined,
  minimumDot: number | undefined,
  visit: (row: ContactPairRow, own: ContactOwner, otherOwner: ContactOwner) => void,
): void {
  budget.add('colliders', body.numColliders());
  const rows = world.narrowPhase.bodyContactPairs(
    world.bodies,
    world.colliders,
    body.handle,
    filterMask,
    direction,
    minimumDot,
  );
  let index = 0;
  while (index < rows.length) {
    const collider = rows[index] as number;
    const end = index + 2 + (rows[index + 1] as number) * 4;
    index += 2;
    const own = owner(collider, body);
    // An unowned own collider is skipped without charging its pairs.
    if (own)
      for (let row = index; row < end; row += 4) {
        budget.add('pairs');
        // Removed, disabled, sensor and masked-out partners carry -1 manifolds.
        // Reject them before Native parent reads and ECS liveness checks.
        const manifolds = rows[row + 2] as number;
        if (manifolds < 0) continue;
        const parent = rows[row + 1] as number;
        const otherOwner = owner(
          rows[row] as number,
          Number.isNaN(parent) ? null : world.bodies.get(parent),
        );
        if (!otherOwner || otherOwner.entity === own.entity) continue;
        visit(
          { collider, other: rows[row] as number, manifolds, touching: rows[row + 3] as number },
          own,
          otherOwner,
        );
      }
    index = end;
  }
}

/** Query the native contact graph in place; no contact or load registry is retained. */
export function queryContactManifolds(
  world: World,
  body: RigidBody,
  owner: ResolveOwner,
  entity: number,
  filterMask?: number,
): PhysicsContactManifold[] {
  const result: PhysicsContactManifold[] = [];
  const budget = new ContactQueryBudget(entity);
  const vector = (value: { x: number; y: number; z: number } | null): PhysicsVector => {
    if (
      !value ||
      !Number.isFinite(value.x) ||
      !Number.isFinite(value.y) ||
      !Number.isFinite(value.z)
    )
      throw unavailable(
        'current contact query requires finite native world-space points and normals',
      );
    return [value.x, value.y, value.z];
  };
  visitContactPairs(
    world,
    body,
    owner,
    budget,
    filterMask,
    undefined,
    undefined,
    (row, own, otherOwner) => {
      // A non-touching pair has no manifold reads to charge. Large triangle
      // meshes can have thousands of retained empty manifolds in a single pair.
      if (row.touching === 0) return;
      const otherBody = otherOwner.body;
      const awake =
        (isRigidDynamic(body) && !body.isSleeping()) ||
        (isRigidDynamic(otherBody) && !otherBody.isSleeping());
      world.narrowPhase.contactPair(
        row.collider,
        row.other,
        world.bodies,
        (manifold, flipped) => {
          budget.add('manifolds');
          const pointCount = manifold.numSolverContacts();
          budget.add('points', pointCount);
          if (pointCount === 0) return;
          const normal = vector(manifold.normal());
          const points: PhysicsVector[] = new Array(pointCount);
          const preSolveVelocities: (PhysicsContactPointVelocities | null)[] = new Array(
            pointCount,
          );
          for (let point = 0; point < pointCount; point += 1) {
            points[point] = vector(manifold.solverContactPoint(point));
            const first = manifold.solverContactVelocity(point, true);
            // Native accessors reuse scratch storage, so detach the first side before reading the second.
            const firstVelocity = first === null ? null : vector(first);
            const second = manifold.solverContactVelocity(point, false);
            const secondVelocity = second === null ? null : vector(second);
            if ((firstVelocity === null) !== (secondVelocity === null))
              throw unavailable('native contact point velocities must publish both sides together');
            preSolveVelocities[point] =
              firstVelocity === null || secondVelocity === null
                ? null
                : {
                    body: flipped ? secondVelocity : firstVelocity,
                    other: flipped ? firstVelocity : secondVelocity,
                  };
          }
          const normalImpulses: (number | null)[] = new Array(pointCount).fill(null);
          let normalImpulse: number | null = null;
          if (awake) {
            normalImpulse = 0;
            for (let contact = 0; contact < pointCount; contact += 1) {
              const impulse = manifold.solverContactImpulse(contact);
              if (!Number.isFinite(impulse) || impulse < 0)
                throw unavailable(
                  'current contact query requires finite nonnegative native impulses',
                );
              normalImpulses[contact] = impulse;
              normalImpulse += impulse;
            }
            if (!Number.isFinite(normalImpulse))
              throw unavailable('current contact impulse sum exceeds finite numeric range');
          }
          result.push({
            other: otherOwner.entity,
            ...(own.shape === undefined ? {} : { shape: own.shape }),
            ...(otherOwner.shape === undefined ? {} : { otherShape: otherOwner.shape }),
            normal: flipped ? [-normal[0], -normal[1], -normal[2]] : normal,
            points,
            preSolveVelocities,
            normalImpulses,
            normalImpulse,
          });
        },
        true,
      );
    },
  );
  return result;
}

/** Read a complete entity relation without transporting solver points or manifold objects. */
export function queryContactNeighbors(
  world: World,
  body: RigidBody,
  owner: ResolveOwner,
  entity: number,
  filterMask?: number,
  normalFilter?: PhysicsContactNormalFilter,
): number[] {
  if (
    normalFilter !== undefined &&
    (!Array.isArray(normalFilter.direction) ||
      !isFiniteVec3(normalFilter.direction) ||
      !Number.isFinite(normalFilter.minimumDot))
  )
    throw unavailable(
      'current contact normal filter requires a finite direction and minimum dot product',
    );
  const direction = normalFilter === undefined ? undefined : toRapierVec3(normalFilter.direction);
  const result = new Set<number>();
  const budget = new ContactQueryBudget(entity);
  visitContactPairs(
    world,
    body,
    owner,
    budget,
    filterMask,
    direction,
    normalFilter?.minimumDot,
    (row, _own, otherOwner) => {
      if (result.has(otherOwner.entity)) return;
      // Charge the complete roster, including native any()'s unvisited tail.
      budget.add('manifolds', row.manifolds);
      if (row.touching < 0)
        throw unavailable(
          'current contact query failed: current contacts require a finite solver normal',
        );
      if (row.touching > 0) result.add(otherOwner.entity);
    },
  );
  return [...result];
}

export interface ContactQueryHost {
  readonly raw: World;
  readonly owner: ResolveOwner;
  readonly body: (entity: number) => RigidBody | undefined;
  readonly available: () => boolean;
  readonly fixedStep: number;
  readonly deltaTime: number;
}

/** One synchronous completed-step batch shares owner validation, never across mutations. */
export function readContactNeighborsBatch(
  host: ContactQueryHost,
  requests: readonly {
    readonly entity: number;
    readonly filterMask?: number;
    readonly normalFilter?: PhysicsContactNormalFilter;
  }[],
): Result<readonly PhysicsContactNeighborsSnapshot[], ManagedPhysicsFailure> {
  if (requests.length > 4096)
    return err(unavailable('current contact batch exceeds 4096 requests'));
  if (!host.available()) return err(unavailable(UNAVAILABLE_STEP));
  try {
    // Consume caller-owned configuration before retaining any owner evidence.
    const inputs = requests.map((r) => ({
      entity: r.entity,
      filterMask: r.filterMask,
      normalFilter:
        r.normalFilter === undefined
          ? undefined
          : {
              direction: [...r.normalFilter.direction] as [number, number, number],
              minimumDot: r.normalFilter.minimumDot,
            },
    }));
    const owners = new Map<number, ReturnType<ResolveOwner>>();
    const cachedHost: ContactQueryHost = {
      ...host,
      owner: (collider, parent) => {
        if (owners.has(collider)) return owners.get(collider);
        const value = host.owner(collider, parent);
        owners.set(collider, value);
        return value;
      },
    };
    const snapshots: PhysicsContactNeighborsSnapshot[] = [];
    for (const input of inputs) {
      const result = readContactNeighborSnapshot(
        cachedHost,
        input.entity,
        input.filterMask,
        input.normalFilter,
      );
      if (!result.ok) return result;
      snapshots.push(result.value);
    }
    return ok(snapshots);
  } catch (cause) {
    return catchContactError(cause, 'current contact batch failed');
  }
}

export function readContactNeighborSnapshot(
  host: ContactQueryHost,
  entity: number,
  filterMask?: number,
  normalFilter?: PhysicsContactNormalFilter,
): Result<PhysicsContactNeighborsSnapshot, ManagedPhysicsFailure> {
  return readContactQuery(
    host.available(),
    entity,
    () => host.body(entity),
    (body) => ({
      fixedStep: host.fixedStep,
      deltaTime: host.deltaTime,
      entities: queryContactNeighbors(host.raw, body, host.owner, entity, filterMask, normalFilter),
    }),
  );
}

/** Detached representative contact data. A retired native handle may have no sample. */
export function readContactObservation(
  world: World,
  RAPIER: Rapier3DModule,
  observation: PhysicsContactObservation,
  handleA: number,
  handleB: number,
): PhysicsContactObservation {
  let point: PhysicsVector | undefined;
  let normal: PhysicsVector | undefined;
  let geometricPoint: PhysicsVector | undefined;
  let geometricNormal: PhysicsVector | undefined;
  try {
    const colliderA = world.getCollider(handleA);
    const colliderB = world.getCollider(handleB);
    if (colliderA?.handle === handleA && colliderB?.handle === handleB) {
      const types = RAPIER.ShapeType;
      world.contactPair(colliderA, colliderB, (manifold: TempContactManifold, flipped: boolean) => {
        const dir = flipped ? -1 : 1;
        if (
          manifold.numSolverContacts() === 0 &&
          geometricPoint === undefined &&
          manifold.numContacts() > 0
        ) {
          const first = flipped ? colliderB : colliderA;
          const second = flipped ? colliderA : colliderB;
          for (let side = 0; side < 2; side += 1) {
            const collider = side === 0 ? first : second;
            const local =
              side === 0 ? manifold.localContactPoint1(0) : manifold.localContactPoint2(0);
            if (local == null) continue;
            const shapeType = collider.shapeType();
            if (
              shapeType !== types.Ball &&
              shapeType !== types.Cuboid &&
              shapeType !== types.Capsule
            )
              continue;
            const q = collider.rotation();
            const tx = 2 * (q.y * local.z - q.z * local.y);
            const ty = 2 * (q.z * local.x - q.x * local.z);
            const tz = 2 * (q.x * local.y - q.y * local.x);
            const p = collider.translation();
            geometricPoint = [
              local.x + q.w * tx + q.y * tz - q.z * ty + p.x,
              local.y + q.w * ty + q.z * tx - q.x * tz + p.y,
              local.z + q.w * tz + q.x * ty - q.y * tx + p.z,
            ];
            const n = manifold.normal();
            geometricNormal = [n.x * dir, n.y * dir, n.z * dir];
            break;
          }
        }
        if (manifold.numSolverContacts?.() > 0) {
          const c = manifold.solverContactPoint(0);
          const n = manifold.normal();
          if (c != null) point = [c.x, c.y, c.z];
          if (n != null) normal = [n.x * dir, n.y * dir, n.z * dir];
        }
      });
    }
  } catch {
    // Contact events remain useful without optional manifold sampling.
  }
  if (point === undefined && geometricPoint !== undefined) {
    point = geometricPoint;
    normal = geometricNormal;
  }
  if (point === undefined && normal === undefined) return Object.freeze(observation);
  if (point !== undefined && normal !== undefined) {
    return Object.freeze({
      ...observation,
      point: Object.freeze(point),
      normal: Object.freeze(normal),
    });
  }
  if (point !== undefined) return Object.freeze({ ...observation, point: Object.freeze(point) });
  return Object.freeze({ ...observation, normal: Object.freeze(normal as PhysicsVector) });
}

import { FixedTime, type World } from '@forgeax/engine-ecs';
import { quat, type Vec3, vec3 } from '@forgeax/engine-math';
import {
  type ClosestPointHit,
  DerivedPhysicsError,
  finitePhysicsVector,
  type PhysicsBodyDynamics,
  type PhysicsBodyObbQuery,
  type PhysicsColliderPrimitive,
  type PhysicsColliderPrimitives,
  PhysicsFixedError,
  type PhysicsQueryResult,
  type PhysicsSensorOverlap,
  type PhysicsSensorOverlaps,
  type PhysicsSweepError,
  type PhysicsVector,
  type QueryFilter,
  type QueryHit,
  type QueryPose,
  type QueryShape,
  type RaycastHit,
  type RaycastOptions,
  type SphereSweepHit,
  unitPhysicsQuaternion,
} from '@forgeax/engine-physics';
import { isFxp1World, rapierQueryFilter } from '@forgeax/engine-physics/rapier';
import { err, ok, type Result } from '@forgeax/engine-types';
import type {
  Ball,
  Capsule,
  Compound,
  ConvexPolyhedron,
  Cuboid,
  Cylinder,
  Collider as RapierCollider,
  RigidBody,
  RoundCuboid,
  Shape,
  ShapeType,
} from '../pkg/rapier.mjs';
import { isRigidDynamic } from './body-type.js';
import type { DerivedCandidateRecord } from './derived-candidate-records.js';
import {
  castFxp1RayHit,
  castNativeRay,
  fromRapierQuat,
  fromRapierVec3,
  groupsMatchMask,
  isFiniteVec3,
  isValidU32Mask,
  type PhysicsEntityRecord,
  type RapierRigidBody,
  type RapierWorld,
  readBodyDynamics,
  rotateVecByQuat,
  toRapierQuat,
  toRapierVec3,
} from './physics-entity-records.js';
import type { PhysicsSyncState } from './physics-sync-descriptor.js';
import type { Rapier3DModule } from './wasm-loader.js';

type Geometry = Pick<
  PhysicsColliderPrimitives['elements'][number],
  'positionM' | 'rotation' | 'shape' | 'elementIndex'
>;
type ShapeBounds = Readonly<{ shape: PhysicsColliderPrimitive; center: PhysicsVector }>;
const ZERO = Object.freeze([0, 0, 0]) as PhysicsVector;
const IDENTITY_ROT = [0, 0, 0, 1] as const;
const aggregateTypeSets = new WeakMap<typeof ShapeType, Set<ShapeType>>();

function aggregateShape(type: ShapeType, types: typeof ShapeType): boolean {
  let set = aggregateTypeSets.get(types);
  if (set === undefined) {
    set = new Set([
      types.Ball,
      types.Cuboid,
      types.Capsule,
      types.ConvexPolyhedron,
      types.Cylinder,
      types.Cone,
      types.RoundCuboid,
      types.RoundCylinder,
      types.RoundCone,
      types.RoundConvexPolyhedron,
    ]);
    aggregateTypeSets.set(types, set);
  }
  return set.has(type);
}

const boxBounds = (
  halfExtentsM: readonly [number, number, number],
  representation: 'native' | 'bounds' = 'bounds',
  center: PhysicsVector = ZERO,
): ShapeBounds => ({ center, shape: { kind: 'box', halfExtentsM, representation } });

function aggregateParts(collider: RapierCollider, types: typeof ShapeType) {
  const type = collider.shapeType();
  if (type !== types.Compound && !aggregateShape(type, types)) return [];
  if (type === types.ConvexPolyhedron || type === types.RoundConvexPolyhedron)
    return [
      {
        bounds: convexBounds(
          collider.vertices(),
          type === types.RoundConvexPolyhedron ? collider.roundRadius() : 0,
        ),
        index: 0,
        position: ZERO,
        rotation: IDENTITY_ROT,
      },
    ];
  // Dimension edits update native geometry without invalidating Rapier's JS shape cache.
  collider.clearShapeCache();
  const root = collider.shape;
  if (type !== types.Compound)
    return [
      { bounds: primitiveBounds(root, types), index: 0, position: ZERO, rotation: IDENTITY_ROT },
    ];
  const compound = root as Compound;
  return compound.shapes.flatMap((shape, index) => {
    if (!aggregateShape(shape.type, types)) return [];
    const position = compound.positions[index],
      rotation = compound.rotations[index];
    if (position === undefined || rotation === undefined)
      throw new Error('Rapier compound child geometry requires its matching native pose');
    return [
      {
        bounds: primitiveBounds(shape, types),
        index,
        position: fromRapierVec3(position),
        rotation: fromRapierQuat(rotation),
      },
    ];
  });
}

function aggregateColliderCount(collider: RapierCollider, types: typeof ShapeType): number {
  const type = collider.shapeType();
  if (type !== types.Compound) return aggregateShape(type, types) ? 1 : 0;
  collider.clearShapeCache();
  return (collider.shape as Compound).shapes.reduce(
    (count, shape) => count + (aggregateShape(shape.type, types) ? 1 : 0),
    0,
  );
}

function validBodyObbQuery(input: PhysicsBodyObbQuery): boolean {
  const bounds = input.emptyAggregateLocalBounds;
  const extents = (v: PhysicsVector) => finitePhysicsVector(v, 3) && v.every((value) => value >= 0);
  return (
    finitePhysicsVector(input.positionM, 3) &&
    unitPhysicsQuaternion(input.rotation) &&
    extents(input.fullExtentsM) &&
    (bounds === undefined ||
      (finitePhysicsVector(bounds.centerM, 3) && extents(bounds.halfExtentsM)))
  );
}

function intersectsBodyObb(
  module: Rapier3DModule,
  body: RigidBody,
  colliders: readonly RapierCollider[],
  scale: PhysicsVector,
  input: PhysicsBodyObbQuery,
): boolean {
  if (!body.isEnabled()) return false;
  const query = new module.Cuboid(
    input.fullExtentsM[0] / 2,
    input.fullExtentsM[1] / 2,
    input.fullExtentsM[2] / 2,
  );
  const position = toRapierVec3(input.positionM),
    rotation = toRapierQuat(input.rotation);
  if (colliders.some((collider) => aggregateColliderCount(collider, module.ShapeType) > 0))
    return colliders.some(
      (collider) => collider.isEnabled() && collider.intersectsShape(query, position, rotation),
    );
  const bounds = input.emptyAggregateLocalBounds;
  if (bounds === undefined) return false;
  const bodyRotation = body.rotation(),
    bodyPosition = body.translation();
  const center = quat.transformVec3(vec3.create(), fromRapierQuat(bodyRotation), [
    bounds.centerM[0] * scale[0],
    bounds.centerM[1] * scale[1],
    bounds.centerM[2] * scale[2],
  ]);
  return new module.Cuboid(
    bounds.halfExtentsM[0] * scale[0],
    bounds.halfExtentsM[1] * scale[1],
    bounds.halfExtentsM[2] * scale[2],
  ).intersectsShape(
    {
      x: bodyPosition.x + (center[0] as number),
      y: bodyPosition.y + (center[1] as number),
      z: bodyPosition.z + (center[2] as number),
    },
    bodyRotation,
    query,
    position,
    rotation,
  );
}

function convexBounds(points: Float32Array, borderRadius = 0): ShapeBounds | undefined {
  if (points.length < 3 || points.length % 3 !== 0) return undefined;
  const low: [number, number, number] = [Infinity, Infinity, Infinity],
    high: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i++) {
    const axis = (i % 3) as 0 | 1 | 2;
    const value = points[i] as number;
    if (value < low[axis]) low[axis] = value;
    if (value > high[axis]) high[axis] = value;
  }
  return boxBounds(
    [
      (high[0] - low[0]) / 2 + borderRadius,
      (high[1] - low[1]) / 2 + borderRadius,
      (high[2] - low[2]) / 2 + borderRadius,
    ],
    'bounds',
    [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2],
  );
}

function primitiveBounds(source: Shape, types: typeof ShapeType): ShapeBounds | undefined {
  const border = 'borderRadius' in source ? (source.borderRadius as number) : 0;
  if (source.type === types.Ball)
    return { center: ZERO, shape: { kind: 'sphere', radiusM: (source as Ball).radius } };
  if (source.type === types.Capsule) {
    const c = source as Capsule;
    return {
      center: ZERO,
      shape: { kind: 'capsule', radiusM: c.radius, halfHeightM: c.halfHeight },
    };
  }
  if (source.type === types.Cuboid || source.type === types.RoundCuboid) {
    const h = (source as Cuboid | RoundCuboid).halfExtents;
    return boxBounds(
      [h.x + border, h.y + border, h.z + border],
      source.type === types.Cuboid ? 'native' : 'bounds',
    );
  }
  if (
    source.type === types.Cylinder ||
    source.type === types.Cone ||
    source.type === types.RoundCylinder ||
    source.type === types.RoundCone
  ) {
    const c = source as Cylinder;
    return boxBounds([c.radius + border, c.halfHeight + border, c.radius + border]);
  }
  return convexBounds((source as ConvexPolyhedron).vertices, border);
}

function readColliderPrimitives(
  collider: RapierCollider,
  types: typeof ShapeType,
): readonly Geometry[] | undefined {
  const position = collider.translation(),
    rotation = fromRapierQuat(collider.rotation());
  const result: Geometry[] = [];
  for (const part of aggregateParts(collider, types)) {
    const bounds = part.bounds;
    if (!bounds) return undefined;
    const shape = bounds.shape;
    const dims =
      shape.kind === 'box'
        ? shape.halfExtentsM
        : shape.kind === 'sphere'
          ? [shape.radiusM]
          : [shape.radiusM, shape.halfHeightM];
    if (!finitePhysicsVector(bounds.center, 3) || !dims.every((v) => Number.isFinite(v) && v >= 0))
      return undefined;
    const localCenter = quat.transformVec3(vec3.create(), part.rotation, bounds.center);
    const offset = quat.transformVec3(vec3.create(), rotation, [
      part.position[0] + (localCenter[0] as number),
      part.position[1] + (localCenter[1] as number),
      part.position[2] + (localCenter[2] as number),
    ]);
    const q = quat.multiply(quat.create(), rotation, part.rotation);
    if (shape.kind === 'box') Object.freeze(shape.halfExtentsM);
    result.push({
      elementIndex: part.index,
      positionM: Object.freeze([
        position.x + (offset[0] as number),
        position.y + (offset[1] as number),
        position.z + (offset[2] as number),
      ]),
      rotation: Object.freeze([q[0] as number, q[1] as number, q[2] as number, q[3] as number]),
      shape: Object.freeze(shape),
    });
  }
  return result;
}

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
  entityMap: Map<number, PhysicsEntityRecord>,
  rosters: Map<number, PhysicsSensorOverlaps>,
  step: number,
): void {
  for (const [entity, prior] of rosters) {
    if (prior.current.length === 0 || entityMap.get(entity)?.generation !== prior.rootGeneration)
      rosters.delete(entity);
    else rosters.set(entity, emptySensorRoster(entity, prior.rootGeneration, step, prior.current));
  }
}

/** Queries read the current backend directly, including after a Worker world replacement. */
type QueryVector = Vec3 | readonly [number, number, number];

function finiteTriple(value: unknown): value is QueryVector {
  const v = value as ArrayLike<unknown> | null | undefined;
  return (
    v !== null &&
    v !== undefined &&
    v.length >= 3 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

function unitDirection(direction: unknown): { x: number; y: number; z: number } | undefined {
  if (!finiteTriple(direction)) return undefined;
  const length = Math.hypot(direction[0], direction[1], direction[2]);
  if (!(length > 1e-9)) return undefined;
  return { x: direction[0] / length, y: direction[1] / length, z: direction[2] / length };
}

function invalidQuery(field: string, actual?: unknown): PhysicsQueryResult<never> {
  return err({
    code: 'query-input-invalid',
    expected:
      'finite vectors, a nonzero direction, a positive distance, a box, sphere or capsule with positive size, a unit rotation and a packed u32 group mask',
    hint: 'repair the named query input and retry',
    detail: { field, ...(actual === undefined ? {} : { actual }) },
  });
}

export abstract class RapierNativeQueries {
  protected abstract readonly rapierModule: Rapier3DModule;
  abstract readonly raw: RapierWorld;
  protected readonly entityMap = new Map<number, PhysicsEntityRecord>();
  protected readonly solverRetiredEntities = new Set<number>();
  protected readonly completedSensorRosters = new Map<number, PhysicsSensorOverlaps>();
  protected readonly sensorColliderIdentities = new Map<number, PhysicsSensorOverlap>();
  protected completedSensorStep: CompletedSensorStep | undefined;
  protected disposed = false;
  protected nativeExecuting = false;
  protected solverPending = false;
  protected activeDerivedPreflight = false;
  protected activeDerivedAdmission: DerivedCandidateRecord | undefined;
  protected fixedStep = 0;
  protected worldIdentity: World | undefined;
  /** Persistent ECS query + projection cursor for incremental backend sync. */
  protected syncState: PhysicsSyncState | undefined;

  protected abstract assertCommittedReadable(operation: string): void;
  protected abstract recoveryBlocked(): boolean;
  protected abstract fixedOperationAvailable(access?: 'read' | 'write'): boolean;
  protected abstract bodyForEntity(entity: number): RapierRigidBody | undefined;
  protected abstract awaitingNativeBodySynchronization(entity: number): boolean;
  protected abstract acceptedBodyColliders(entity: number, body: RapierRigidBody): RapierCollider[];
  protected abstract sensorIdentity(collider: RapierWorld): PhysicsSensorOverlap | undefined;
  protected abstract colliderHandleToEntity(colliderHandle: number): number | undefined;

  protected nextFixedStep(): number {
    return this.syncState?.world.getResource(FixedTime).tick ?? this.fixedStep + 1;
  }

  raycast(
    origin: Vec3,
    direction: Vec3,
    maxDist: number,
    filterMask?: number,
    options?: RaycastOptions,
  ): RaycastHit | undefined {
    this.assertCommittedReadable('raycast');
    if (this.recoveryBlocked()) throw DerivedPhysicsError.from('derived-recovery-invalid');
    const excludeEntities = options?.excludeEntities;
    if (isFxp1World(this.raw) && excludeEntities !== undefined && excludeEntities.length === 1) {
      return castFxp1RayHit(
        this.raw,
        origin[0] ?? 0,
        origin[1] ?? 0,
        origin[2] ?? 0,
        direction[0] ?? 0,
        direction[1] ?? 0,
        direction[2] ?? 0,
        maxDist,
        filterMask,
        excludeEntities[0] as number,
      );
    }
    let predicate: ((collider: RapierCollider) => boolean) | undefined;
    if (excludeEntities !== undefined && excludeEntities.length > 0) {
      if (excludeEntities.length === 1) {
        const only = excludeEntities[0];
        predicate = (collider) => {
          const parent = collider.parent();
          return parent === null || parent.userData !== only;
        };
      } else if (excludeEntities.length <= 8) {
        const list = excludeEntities;
        predicate = (collider) => {
          const parent = collider.parent();
          if (parent === null) return true;
          const owner = parent.userData as number;
          for (let i = 0; i < list.length; i++) {
            if (list[i] === owner) return false;
          }
          return true;
        };
      } else {
        const excluded = new Set(excludeEntities);
        predicate = (collider) => {
          const parent = collider.parent();
          return parent === null || !excluded.has(parent.userData as number);
        };
      }
    }
    return castNativeRay(
      this.rapierModule,
      this.raw,
      origin,
      direction,
      maxDist,
      filterMask,
      predicate,
    );
  }

  raycastBatch(
    queries: readonly {
      readonly origin: Vec3;
      readonly direction: Vec3;
      readonly maxDist: number;
      readonly filterMask?: number;
    }[],
  ): readonly (RaycastHit | undefined)[] {
    this.assertCommittedReadable('raycast');
    if (this.recoveryBlocked()) throw DerivedPhysicsError.from('derived-recovery-invalid');
    const fxp1Raw = this.raw as unknown as {
      castRaysAndGetNormalBatch?: (
        rays: readonly {
          origin: { x: number; y: number; z: number };
          dir: { x: number; y: number; z: number };
          maxToi: number;
          solid: boolean;
          filterGroups?: number;
        }[],
      ) => Array<{
        collider: { parent(): { userData: number } | null };
        timeOfImpact: number;
        normal: { x: number; y: number; z: number };
      } | null>;
    };
    if (typeof fxp1Raw.castRaysAndGetNormalBatch !== 'function') {
      return queries.map((q) => this.raycast(q.origin, q.direction, q.maxDist, q.filterMask));
    }
    const specs = queries.map((q) => ({
      origin: toRapierVec3(q.origin),
      dir: toRapierVec3(q.direction),
      maxToi: q.maxDist,
      solid: true,
      ...(q.filterMask !== undefined ? { filterGroups: q.filterMask } : {}),
    }));
    const hits = fxp1Raw.castRaysAndGetNormalBatch(specs);
    return hits.map((hit, i) => {
      if (!hit) return undefined;
      const q = queries[i];
      if (!q) return undefined;
      const t = hit.timeOfImpact;
      return {
        entity: hit.collider.parent()?.userData ?? 0,
        point: vec3.create(
          (q.origin[0] ?? 0) + (q.direction[0] ?? 0) * t,
          (q.origin[1] ?? 0) + (q.direction[1] ?? 0) * t,
          (q.origin[2] ?? 0) + (q.direction[2] ?? 0) * t,
        ),
        normal: vec3.create(hit.normal.x, hit.normal.y, hit.normal.z),
        timeOfImpact: t,
      };
    });
  }

  private queryState(): PhysicsQueryResult<never> | undefined {
    if (
      this.disposed ||
      this.recoveryBlocked() ||
      (this.nativeExecuting && !this.solverPending) ||
      this.activeDerivedAdmission !== undefined
    )
      return err({
        code: 'query-unavailable',
        expected: 'a complete healthy physics state outside native execution and admission',
        hint: 'query after physics synchronization or rebuild a recovery-blocked PhysicsWorld',
        detail: { field: 'physicsState' },
      });
    return undefined;
  }

  private queryShape(shape: QueryShape): RapierWorld | string {
    const positive = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value > 0;
    if (shape === null || typeof shape !== 'object') return 'shape';
    if (shape.kind === 'sphere')
      return positive(shape.radius) ? new this.rapierModule.Ball(shape.radius) : 'shape.radius';
    if (shape.kind === 'capsule') {
      if (!positive(shape.radius)) return 'shape.radius';
      if (!positive(shape.halfHeight)) return 'shape.halfHeight';
      return new this.rapierModule.Capsule(shape.halfHeight, shape.radius);
    }
    if (shape.kind === 'box') {
      const h = shape.halfExtents;
      if (!h || h.length < 3 || !positive(h[0]) || !positive(h[1]) || !positive(h[2]))
        return 'shape.halfExtents';
      return new this.rapierModule.Cuboid(h[0] as number, h[1] as number, h[2] as number);
    }
    return 'shape.kind';
  }

  private queryPose(pose: QueryPose):
    | {
        readonly position: { x: number; y: number; z: number };
        readonly rotation: { x: number; y: number; z: number; w: number };
      }
    | string {
    if (pose === null || typeof pose !== 'object' || !finiteTriple(pose.position))
      return 'pose.position';
    const r = pose.rotation;
    if (r === undefined)
      return { position: toRapierVec3(pose.position), rotation: { x: 0, y: 0, z: 0, w: 1 } };
    const length = r.length === 4 ? Math.hypot(r[0], r[1], r[2], r[3]) : Number.NaN;
    if (!Number.isFinite(length) || Math.abs(length - 1) > 1e-3) return 'pose.rotation';
    return {
      position: toRapierVec3(pose.position),
      rotation: { x: r[0] / length, y: r[1] / length, z: r[2] / length, w: r[3] / length },
    };
  }

  raycastAll(
    origin: QueryVector,
    direction: QueryVector,
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly QueryHit[]> {
    const unit = unitDirection(direction);
    if (!finiteTriple(origin)) return invalidQuery('origin', origin);
    if (unit === undefined) return invalidQuery('direction', direction);
    if (!(Number.isFinite(maxDistance) && maxDistance > 0))
      return invalidQuery('maxDistance', maxDistance);
    const native = rapierQueryFilter<RapierCollider>(filter);
    if (typeof native === 'string') return invalidQuery(native);
    const blocked = this.queryState();
    if (blocked) return blocked;
    const ray = new this.rapierModule.Ray(toRapierVec3(origin), unit);
    const hits: QueryHit[] = [];
    this.raw.intersectionsWithRay(
      ray,
      maxDistance,
      true,
      (hit: {
        collider: RapierCollider;
        timeOfImpact: number;
        normal: { x: number; y: number; z: number };
      }) => {
        const point = ray.pointAt(hit.timeOfImpact);
        hits.push({
          entity: hit.collider.parent()?.userData as number,
          point: vec3.create(point.x, point.y, point.z),
          normal: vec3.create(hit.normal.x, hit.normal.y, hit.normal.z),
          distance: hit.timeOfImpact,
        });
        return true;
      },
      native.flags,
      native.groups,
      undefined,
      undefined,
      native.predicate,
    );
    hits.sort((a, b) => a.distance - b.distance || a.entity - b.entity);
    return ok(hits);
  }

  castShape(
    shape: QueryShape,
    pose: QueryPose,
    direction: QueryVector,
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<QueryHit | undefined> {
    const nativeShape = this.queryShape(shape);
    if (typeof nativeShape === 'string') return invalidQuery(nativeShape);
    const nativePose = this.queryPose(pose);
    if (typeof nativePose === 'string') return invalidQuery(nativePose);
    const unit = unitDirection(direction);
    if (unit === undefined) return invalidQuery('direction', direction);
    if (!(Number.isFinite(maxDistance) && maxDistance > 0))
      return invalidQuery('maxDistance', maxDistance);
    const native = rapierQueryFilter<RapierCollider>(filter);
    if (typeof native === 'string') return invalidQuery(native);
    const blocked = this.queryState();
    if (blocked) return blocked;
    const hit = this.raw.castShape(
      nativePose.position,
      nativePose.rotation,
      unit,
      nativeShape,
      0,
      maxDistance,
      true,
      native.flags,
      native.groups,
      undefined,
      undefined,
      native.predicate,
    ) as {
      collider: RapierCollider;
      time_of_impact: number;
      witness1: { x: number; y: number; z: number };
      normal1: { x: number; y: number; z: number };
    } | null;
    if (hit === null) return ok(undefined);
    // Witness and normal are world-space, on the hit collider.
    return ok({
      entity: hit.collider.parent()?.userData as number,
      point: vec3.create(hit.witness1.x, hit.witness1.y, hit.witness1.z),
      normal: vec3.create(hit.normal1.x, hit.normal1.y, hit.normal1.z),
      distance: hit.time_of_impact,
    });
  }

  castShapeBatch(
    shape: QueryShape,
    queries: readonly {
      readonly pose: QueryPose;
      readonly direction: QueryVector;
      readonly maxDistance: number;
    }[],
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly (QueryHit | undefined)[]> {
    const nativeShape = this.queryShape(shape);
    if (typeof nativeShape === 'string') return invalidQuery(nativeShape);
    const native = rapierQueryFilter<RapierCollider>(filter);
    if (typeof native === 'string') return invalidQuery(native);
    const blocked = this.queryState();
    if (blocked) return blocked;
    const fxp1Raw = this.raw as unknown as {
      castShapesBatch?: (
        sh: unknown,
        casts: readonly {
          pos: { x: number; y: number; z: number };
          rot: { x: number; y: number; z: number; w: number };
          vel: { x: number; y: number; z: number };
          maxToi: number;
          stopAtPenetration: boolean;
        }[],
        flags?: number,
        groups?: number,
        exCol?: undefined,
        exBody?: undefined,
        pred?: (c: RapierCollider) => boolean,
      ) => Array<{
        collider: RapierCollider;
        time_of_impact: number;
        witness1: { x: number; y: number; z: number };
        normal1: { x: number; y: number; z: number };
      } | null>;
    };
    if (typeof fxp1Raw.castShapesBatch !== 'function') {
      const out: Array<QueryHit | undefined> = [];
      for (const q of queries) {
        const res = this.castShape(shape, q.pose, q.direction, q.maxDistance, filter);
        if (!res.ok) return res;
        out.push(res.value);
      }
      return ok(out);
    }
    const specs: Array<{
      pos: { x: number; y: number; z: number };
      rot: { x: number; y: number; z: number; w: number };
      vel: { x: number; y: number; z: number };
      maxToi: number;
      stopAtPenetration: boolean;
    }> = [];
    for (const q of queries) {
      const nativePose = this.queryPose(q.pose);
      if (typeof nativePose === 'string') return invalidQuery(nativePose);
      const unit = unitDirection(q.direction);
      if (unit === undefined) return invalidQuery('direction', q.direction);
      if (!(Number.isFinite(q.maxDistance) && q.maxDistance > 0))
        return invalidQuery('maxDistance', q.maxDistance);
      specs.push({
        pos: nativePose.position,
        rot: nativePose.rotation,
        vel: unit,
        maxToi: q.maxDistance,
        stopAtPenetration: true,
      });
    }
    const hits = fxp1Raw.castShapesBatch(
      nativeShape,
      specs,
      native.flags,
      native.groups,
      undefined,
      undefined,
      native.predicate,
    );
    return ok(
      hits.map((hit) =>
        hit === null
          ? undefined
          : {
              entity: hit.collider.parent()?.userData as number,
              point: vec3.create(hit.witness1.x, hit.witness1.y, hit.witness1.z),
              normal: vec3.create(hit.normal1.x, hit.normal1.y, hit.normal1.z),
              distance: hit.time_of_impact,
            },
      ),
    );
  }

  overlapShape(
    shape: QueryShape,
    pose: QueryPose,
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly number[]> {
    const nativeShape = this.queryShape(shape);
    if (typeof nativeShape === 'string') return invalidQuery(nativeShape);
    const nativePose = this.queryPose(pose);
    if (typeof nativePose === 'string') return invalidQuery(nativePose);
    const native = rapierQueryFilter<RapierCollider>(filter);
    if (typeof native === 'string') return invalidQuery(native);
    const blocked = this.queryState();
    if (blocked) return blocked;
    const entities = new Set<number>();
    this.raw.intersectionsWithShape(
      nativePose.position,
      nativePose.rotation,
      nativeShape,
      (collider: RapierCollider) => {
        entities.add(collider.parent()?.userData as number);
        return true;
      },
      native.flags,
      native.groups,
      undefined,
      undefined,
      native.predicate,
    );
    return ok(Array.from(entities).sort((a, b) => a - b));
  }

  closestPoint(
    point: QueryVector,
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<ClosestPointHit | undefined> {
    if (!finiteTriple(point)) return invalidQuery('point', point);
    if (!(Number.isFinite(maxDistance) && maxDistance >= 0))
      return invalidQuery('maxDistance', maxDistance);
    const native = rapierQueryFilter<RapierCollider>(filter);
    if (typeof native === 'string') return invalidQuery(native);
    const blocked = this.queryState();
    if (blocked) return blocked;
    const projection = this.raw.projectPoint(
      toRapierVec3(point),
      true,
      native.flags,
      native.groups,
      undefined,
      undefined,
      native.predicate,
    ) as {
      collider: RapierCollider;
      point: { x: number; y: number; z: number };
      isInside: boolean;
    } | null;
    if (projection === null) return ok(undefined);
    const p = projection.point;
    const distance = Math.hypot(
      p.x - (point[0] as number),
      p.y - (point[1] as number),
      p.z - (point[2] as number),
    );
    if (distance > maxDistance) return ok(undefined);
    return ok({
      entity: projection.collider.parent()?.userData as number,
      point: vec3.create(p.x, p.y, p.z),
      distance,
      inside: projection.isInside,
    });
  }

  sweepSphereAll(
    startM: Vec3,
    endM: Vec3,
    radiusM: number,
    filterMask?: number,
  ): Result<readonly SphereSweepHit[], PhysicsSweepError> {
    const invalid = (field: string, actual?: unknown): Result<never, PhysicsSweepError> =>
      err({
        code: 'sweep-input-invalid',
        expected:
          'finite 3D sphere endpoints, positive radius in meters and an unsigned packed collision mask',
        hint: 'repair the named sphere sweep input and retry',
        detail: { field, actual },
      });
    if (!isFiniteVec3(startM)) return invalid('startM', Array.from(startM));
    if (!isFiniteVec3(endM)) return invalid('endM', Array.from(endM));
    if (!Number.isFinite(radiusM) || radiusM <= 0) return invalid('radiusM', radiusM);
    if (filterMask !== undefined && !isValidU32Mask(filterMask))
      return invalid('filterMask', filterMask);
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
    const sphere = new this.rapierModule.Ball(radiusM);
    const origin = toRapierVec3(startM);
    const target = toRapierVec3(endM);
    const velocity = { x: target.x - origin.x, y: target.y - origin.y, z: target.z - origin.z };
    const rotation = { x: 0, y: 0, z: 0, w: 1 };
    const center = {
      x: (origin.x + target.x) * 0.5,
      y: (origin.y + target.y) * 0.5,
      z: (origin.z + target.z) * 0.5,
    };
    const halfExtents = {
      x: Math.abs(velocity.x) * 0.5 + radiusM,
      y: Math.abs(velocity.y) * 0.5 + radiusM,
      z: Math.abs(velocity.z) * 0.5 + radiusM,
    };
    const hits: SphereSweepHit[] = [];
    const rotated: [number, number, number] = [0, 0, 0];
    const pushHit = (
      entity: number,
      colliderId: number,
      timeOfImpact: number,
      point: Vec3,
      normal: Vec3,
    ) => {
      hits.push(
        Object.freeze({
          entity,
          colliderId,
          timeOfImpact,
          point,
          normal,
          initialOverlap: timeOfImpact === 0,
        }),
      );
    };
    // The swept sphere AABB includes starting overlaps and every linear TOI.
    this.raw.collidersWithAabbIntersectingAabb(center, halfExtents, (collider: RapierCollider) => {
      if (!collider.isEnabled()) return true;
      if (
        filterMask !== undefined &&
        !groupsMatchMask(collider.collisionGroups() >>> 0, filterMask)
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
        if (contact !== null && contact.distance <= 0)
          pushHit(
            parent.userData,
            collider.handle,
            0,
            vec3.create(contact.point1.x, contact.point1.y, contact.point1.z),
            vec3.create(contact.normal1.x, contact.normal1.y, contact.normal1.z),
          );
        return true;
      }
      const toi = Math.min(1, Math.max(0, hit.time_of_impact));
      const q = collider.rotation();
      rotateVecByQuat(rotated, q.x, q.y, q.z, q.w, hit.normal1.x, hit.normal1.y, hit.normal1.z);
      const normal = vec3.create(rotated[0], rotated[1], rotated[2]);
      rotateVecByQuat(rotated, q.x, q.y, q.z, q.w, hit.witness1.x, hit.witness1.y, hit.witness1.z);
      const t = collider.translation();
      pushHit(
        parent.userData,
        collider.handle,
        toi,
        vec3.create(rotated[0] + t.x, rotated[1] + t.y, rotated[2] + t.z),
        normal,
      );
      return true;
    });
    hits.sort((a, b) => a.timeOfImpact - b.timeOfImpact || a.colliderId - b.colliderId);
    return ok(Object.freeze(hits));
  }

  private liveBodyAndRecord(
    entity: number,
    missingReason: string,
  ): Result<
    { readonly record: PhysicsEntityRecord; readonly body: RapierRigidBody },
    PhysicsFixedError
  > {
    const record = this.entityMap.get(entity);
    const body = this.bodyForEntity(entity);
    return record === undefined || body === undefined
      ? fixedFailure(entity, 'fixed-body-missing', missingReason)
      : ok({ record, body });
  }

  private requireFixedAccess(
    entity: number,
    access: 'read' | 'write' = 'write',
  ): Result<never, PhysicsFixedError> | undefined {
    return this.fixedOperationAvailable(access)
      ? undefined
      : fixedFailure(
          entity,
          'fixed-operation-unavailable',
          'native execution or admission is in progress',
        );
  }

  private requireFilterMask(
    entity: number,
    filterMask: number,
    reason: string,
  ): Result<never, PhysicsFixedError> | undefined {
    return isValidU32Mask(filterMask)
      ? undefined
      : fixedFailure(entity, 'fixed-input-invalid', reason);
  }

  private checkFence(
    entity: number,
    code: 'fixed-generation-stale' | 'fixed-step-stale',
    expected: number,
    actual: number,
    reason: string,
    invalid = expected !== actual,
  ): Result<never, PhysicsFixedError> | undefined {
    return invalid ? fixedFailure(entity, code, reason, { expected, actual }) : undefined;
  }

  getCommittedBodyDynamics(entity: number): Result<PhysicsBodyDynamics, PhysicsFixedError> {
    const unavailable = this.requireFixedAccess(entity, 'read');
    if (unavailable) return unavailable;
    const record = this.entityMap.get(entity),
      body = this.bodyForEntity(entity);
    if (!record || !body || this.solverRetiredEntities.has(entity)) {
      const pending =
        !record &&
        !body &&
        !this.solverRetiredEntities.has(entity) &&
        this.awaitingNativeBodySynchronization(entity);
      return fixedFailure(
        entity,
        'fixed-body-missing',
        pending ? 'new authored body has not synchronized' : 'body is missing or was retired',
        pending ? { recovery: 'await-native-sync' } : {},
      );
    }
    return ok(
      readBodyDynamics(body, entity, record.generation, this.fixedStep, this.nextFixedStep()),
    );
  }

  getCommittedColliderPrimitives(
    entity: number,
    filterMask = 0xffffffff,
  ): Result<PhysicsColliderPrimitives, PhysicsFixedError> {
    const dynamics = this.getCommittedBodyDynamics(entity);
    if (!dynamics.ok) return dynamics;
    const badMask = this.requireFilterMask(
      entity,
      filterMask,
      'collider filter must be packed u32 collision groups',
    );
    if (badMask) return badMask;
    const resolved = this.liveBodyAndRecord(entity, 'native body retired during collider snapshot');
    if (!resolved.ok) return resolved;
    const { body, record } = resolved.value;
    const elements: PhysicsColliderPrimitives['elements'][number][] = [];
    try {
      const accepted = this.acceptedBodyColliders(entity, body);
      const shapeTypes = this.rapierModule.ShapeType;
      const rawAggregateCount = accepted.reduce(
        (count, collider) => count + aggregateColliderCount(collider, shapeTypes),
        0,
      );
      for (const collider of accepted) {
        if (!body.isEnabled() || !collider.isEnabled()) continue;
        const groups = collider.collisionGroups() >>> 0;
        if (!groupsMatchMask(groups, filterMask)) continue;
        const geometry = readColliderPrimitives(collider, shapeTypes);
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
      const d = dynamics.value;
      return ok(
        Object.freeze({
          entity,
          generation: d.generation,
          completedStep: d.completedStep,
          motionDiscontinuity: record.motionDiscontinuity,
          positionM: d.positionM,
          rotation: d.rotation,
          scale: record.scale,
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
    const accepted = this.getCommittedBodyDynamics(input.entity);
    if (!accepted.ok) return accepted;
    if (!validBodyObbQuery(input))
      return fixedFailure(
        input.entity,
        'fixed-input-invalid',
        'OBB pose, nonnegative full extents and optional local bounds must be finite',
      );
    const stale =
      this.checkFence(
        input.entity,
        'fixed-generation-stale',
        accepted.value.generation,
        input.generation,
        'OBB query body was replaced',
      ) ??
      this.checkFence(
        input.entity,
        'fixed-step-stale',
        accepted.value.completedStep,
        input.completedStep,
        'OBB query must use the exact captured completed step',
      );
    if (stale) return stale;
    const resolved = this.liveBodyAndRecord(input.entity, 'native body retired during OBB query');
    if (!resolved.ok) return resolved;
    const { record, body } = resolved.value;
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
          this.rapierModule,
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
    const unavailable = this.requireFixedAccess(input.entity);
    if (unavailable) return unavailable;
    const resolved = this.liveBodyAndRecord(
      input.entity,
      'body has not synchronized or was retired',
    );
    if (!resolved.ok) return resolved;
    const { record, body } = resolved.value;
    const step = this.nextFixedStep();
    const stale =
      this.checkFence(
        input.entity,
        'fixed-generation-stale',
        record.generation,
        input.generation,
        'body was replaced',
      ) ??
      this.checkFence(
        input.entity,
        'fixed-step-stale',
        step,
        input.fixedStep,
        'force does not target the next exact step',
        input.fixedStep !== step || input.fixedStep <= this.fixedStep,
      );
    if (stale) return stale;
    if (!isRigidDynamic(body))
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
    const unavailable = this.requireFixedAccess(rootEntity);
    if (unavailable) return unavailable;
    const record = this.entityMap.get(rootEntity);
    if (!record) return fixedFailure(rootEntity, 'fixed-body-missing', 'root body was retired');
    const badMask = this.requireFilterMask(
      rootEntity,
      filterMask,
      'mask must be a packed unsigned 32-bit collision group',
    );
    if (badMask) return badMask;
    const roster = this.completedSensorRosters.get(rootEntity);
    if (!roster || roster.rootGeneration !== record.generation) {
      if (
        this.completedSensorStep !== undefined &&
        record.generation <= this.completedSensorStep.throughGeneration
      )
        return ok(emptySensorRoster(rootEntity, record.generation, this.completedSensorStep.step));
      return fixedFailure(
        rootEntity,
        'fixed-operation-unavailable',
        'root has no completed sensor step yet',
      );
    }
    const accepts = (value: PhysicsSensorOverlap) =>
      groupsMatchMask(value.collisionGroups, filterMask);
    const identities = new Set(this.sensorColliderIdentities.values());
    const live = (value: PhysicsSensorOverlap) =>
      identities.has(value) &&
      this.entityMap.get(value.entity)?.generation === value.bodyGeneration;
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

  protected bodiesShareCollision(
    entityA: number,
    entityB: number,
    stoppedPair?: readonly [number, number],
  ): boolean {
    const bodyA = this.bodyForEntity(entityA);
    const bodyB = this.bodyForEntity(entityB);
    if (bodyA === undefined || bodyB === undefined) return false;
    const raw = this.raw;
    // Symmetric contact existence only needs the smaller collider roster.
    const countA = bodyA.numColliders();
    const countB = bodyB.numColliders();
    if (stoppedPair !== undefined && countA === 1 && countB === 1) {
      const hA = bodyA.collider(0)?.handle;
      const hB = bodyB.collider(0)?.handle;
      if (
        (hA === stoppedPair[0] && hB === stoppedPair[1]) ||
        (hA === stoppedPair[1] && hB === stoppedPair[0])
      ) {
        return false;
      }
    }
    const smaller = countA <= countB ? bodyA : bodyB;
    const otherEntity = smaller === bodyA ? entityB : entityA;
    const count = Math.min(countA, countB);
    for (let i = 0; i < count; i++) {
      const colliderA = smaller.collider(i);
      if (colliderA === undefined || colliderA === null) continue;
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

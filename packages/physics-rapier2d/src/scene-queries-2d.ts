// Shape casts and overlaps on the Rapier 2D query pipeline.

import { vec2 } from '@forgeax/engine-math';
import type {
  PhysicsQueryResult,
  QueryFilter,
  QueryHit2D,
  QueryPose2D,
  QueryShape2D,
} from '@forgeax/engine-physics';
import { rapierQueryFilter } from '@forgeax/engine-physics/rapier';
import { err, ok } from '@forgeax/engine-types';
import type { Collider, Shape, World } from '../pkg/rapier.mjs';
import type { Rapier2DModule } from './wasm-loader';

type Pair = ArrayLike<number>;

const finitePair = (value: unknown): value is Pair =>
  value !== null &&
  typeof value === 'object' &&
  Number.isFinite((value as Pair)[0]) &&
  Number.isFinite((value as Pair)[1]);

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

function invalid(field: string, actual?: unknown): PhysicsQueryResult<never> {
  return err({
    code: 'query-input-invalid',
    expected:
      'finite 2D vectors, a nonzero direction, a positive distance, a box, sphere or capsule with positive size, a finite rotation and a packed u32 group mask',
    hint: 'repair the named query input and retry',
    detail: { field, ...(actual === undefined ? {} : { actual }) },
  });
}

function nativeShape(rapier: Rapier2DModule, shape: QueryShape2D): Shape | string {
  if (shape === null || typeof shape !== 'object') return 'shape';
  if (shape.kind === 'sphere')
    return positive(shape.radius) ? new rapier.Ball(shape.radius) : 'shape.radius';
  if (shape.kind === 'capsule') {
    if (!positive(shape.radius)) return 'shape.radius';
    if (!positive(shape.halfHeight)) return 'shape.halfHeight';
    return new rapier.Capsule(shape.halfHeight, shape.radius);
  }
  if (shape.kind === 'box') {
    const h = shape.halfExtents;
    if (!h || !positive(h[0]) || !positive(h[1])) return 'shape.halfExtents';
    return new rapier.Cuboid(h[0], h[1]);
  }
  return 'shape.kind';
}

/** The validated native inputs shared by both queries, or the failure to return. */
function prepare(
  rapier: Rapier2DModule,
  shape: QueryShape2D,
  pose: QueryPose2D,
  filter: QueryFilter | undefined,
) {
  const native = nativeShape(rapier, shape);
  if (typeof native === 'string') return invalid(native);
  if (pose === null || typeof pose !== 'object' || !finitePair(pose.position))
    return invalid('pose.position');
  const rotation = pose.rotation ?? 0;
  if (!Number.isFinite(rotation)) return invalid('pose.rotation', pose.rotation);
  const nativeFilter = rapierQueryFilter<Collider>(filter);
  if (typeof nativeFilter === 'string') return invalid(nativeFilter);
  return {
    shape: native,
    position: { x: pose.position[0] as number, y: pose.position[1] as number },
    rotation,
    filter: nativeFilter,
  };
}

export function castShape2D(
  rapier: Rapier2DModule,
  world: World,
  shape: QueryShape2D,
  pose: QueryPose2D,
  direction: Pair,
  maxDistance: number,
  filter?: QueryFilter,
): PhysicsQueryResult<QueryHit2D | undefined> {
  const query = prepare(rapier, shape, pose, filter);
  if ('ok' in query) return query;
  const length = finitePair(direction)
    ? Math.hypot(direction[0] as number, direction[1] as number)
    : 0;
  if (!(length > 1e-9)) return invalid('direction', direction);
  if (!(Number.isFinite(maxDistance) && maxDistance > 0))
    return invalid('maxDistance', maxDistance);
  const hit = world.castShape(
    query.position,
    query.rotation,
    { x: (direction[0] as number) / length, y: (direction[1] as number) / length },
    query.shape,
    0,
    maxDistance,
    true,
    query.filter.flags,
    query.filter.groups,
    undefined,
    undefined,
    query.filter.predicate,
  );
  if (hit === null) return ok(undefined);
  // Witness and normal are world-space, on the hit collider.
  return ok({
    entity: hit.collider.parent()?.userData as number,
    point: vec2.create(hit.witness1.x, hit.witness1.y),
    normal: vec2.create(hit.normal1.x, hit.normal1.y),
    distance: hit.time_of_impact,
  });
}

export function overlapShape2D(
  rapier: Rapier2DModule,
  world: World,
  shape: QueryShape2D,
  pose: QueryPose2D,
  filter?: QueryFilter,
): PhysicsQueryResult<readonly number[]> {
  const query = prepare(rapier, shape, pose, filter);
  if ('ok' in query) return query;
  const entities = new Set<number>();
  world.intersectionsWithShape(
    query.position,
    query.rotation,
    query.shape,
    (collider) => {
      entities.add(collider.parent()?.userData as number);
      return true;
    },
    query.filter.flags,
    query.filter.groups,
    undefined,
    undefined,
    query.filter.predicate,
  );
  return ok(Array.from(entities).sort((a, b) => a - b));
}

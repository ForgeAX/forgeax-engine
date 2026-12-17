// Scene queries: what a ray, a moving shape, a resting shape or a point touches.
// One filter object and one hit shape serve every query; hits name the ECS entity of rigid
// bodies, static colliders and deformables alike.

import type { Vec3 } from '@forgeax/engine-math';
import type { Result } from '@forgeax/engine-types';
import type { PhysicsQuaternion } from './derived-physics.js';

/** Convex shape used by a cast or an overlap. Capsules run along the shape's local Y axis. */
export type QueryShape =
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'box'; readonly halfExtents: Vec3 | readonly [number, number, number] }
  | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number };

/** Which colliders a query may report. Omitted fields do not restrict. */
export interface QueryFilter {
  /**
   * Packed collision groups of the query, in the same form as `Collider.collisionGroups`
   * (see {@link collisionLayers}). A collider is reported only when the two interact.
   */
  readonly groups?: number;
  /** Skip every collider attached to these entities. */
  readonly excludeEntities?: readonly number[];
  /** Report sensor colliders too. Default false. */
  readonly includeSensors?: boolean;
}

/** One surface found by a ray or a moving shape. */
export interface QueryHit {
  readonly entity: number;
  /** World-space contact point on the hit collider. */
  readonly point: Vec3;
  /** World-space surface normal at `point`, pointing away from the hit collider. */
  readonly normal: Vec3;
  /** Distance travelled along the normalized direction before contact. */
  readonly distance: number;
}

/** Nearest surface to a point. */
export interface ClosestPointHit {
  readonly entity: number;
  readonly point: Vec3;
  readonly distance: number;
  /** The query point lies inside the collider; `point` is then the query point itself. */
  readonly inside: boolean;
}

export type PhysicsQueryError = Readonly<{
  code: 'query-input-invalid' | 'query-unavailable';
  expected: string;
  hint: string;
  detail: Readonly<{ field: string; actual?: unknown }>;
}>;

export type PhysicsQueryResult<T> = Result<T, PhysicsQueryError>;

/** Pose of a query shape. Rotation defaults to identity. */
export interface QueryPose {
  readonly position: Vec3 | readonly [number, number, number];
  readonly rotation?: PhysicsQuaternion;
}

/** Scene queries offered by a 3D physics backend. */
export interface PhysicsSceneQueries {
  /** Every surface along a ray, nearest first. `direction` need not be normalized. */
  raycastAll(
    origin: Vec3 | readonly [number, number, number],
    direction: Vec3 | readonly [number, number, number],
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly QueryHit[]>;
  /** First surface met by `shape` moving from `pose` along `direction`; undefined when clear. */
  castShape(
    shape: QueryShape,
    pose: QueryPose,
    direction: Vec3 | readonly [number, number, number],
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<QueryHit | undefined>;
  /** Batched 3D shape casts sharing one shape and filter, executed in a single FXPQ stream call when FXP1 batchMode is active. */
  castShapeBatch?(
    shape: QueryShape,
    queries: readonly {
      readonly pose: QueryPose;
      readonly direction: Vec3 | readonly [number, number, number];
      readonly maxDistance: number;
    }[],
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly (QueryHit | undefined)[]>;
  /** Entities whose colliders intersect `shape` at `pose`, each listed once, ascending. */
  overlapShape(
    shape: QueryShape,
    pose: QueryPose,
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly number[]>;
  /** Nearest collider surface within `maxDistance` of `point`; undefined when none. */
  closestPoint(
    point: Vec3 | readonly [number, number, number],
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<ClosestPointHit | undefined>;
}

/**
 * Named collision layers in place of raw bit masks. At most 16 names.
 *
 * ```ts
 * const layers = collisionLayers(['world', 'player', 'enemy', 'pickup']);
 * Collider: { collisionGroups: layers.groups('player', ['world', 'enemy']) }
 * pw.castShape(shape, pose, dir, 5, { groups: layers.query(['world']) })
 * ```
 */
export function collisionLayers<const Name extends string>(names: readonly Name[]) {
  if (names.length === 0 || names.length > 16 || new Set(names).size !== names.length)
    throw new RangeError('collisionLayers needs 1 to 16 distinct layer names');
  const bit = (name: Name): number => {
    const index = names.indexOf(name);
    if (index < 0) throw new RangeError(`unknown collision layer "${name}"`);
    return 1 << index;
  };
  const mask = (list: readonly Name[] | 'all'): number =>
    list === 'all' ? 0xffff : list.reduce((bits, name) => bits | bit(name), 0);
  return {
    names,
    /** `collisionGroups` for a collider in `memberOf` that collides with `collidesWith`. */
    groups(
      memberOf: Name | readonly Name[],
      collidesWith: readonly Name[] | 'all' = 'all',
    ): number {
      const members = mask(typeof memberOf === 'string' ? [memberOf] : memberOf);
      return ((members << 16) | mask(collidesWith)) >>> 0;
    },
    /** `QueryFilter.groups` for a query that reports only colliders in `layers`. */
    query(layers: readonly Name[]): number {
      return ((0xffff << 16) | mask(layers)) >>> 0;
    },
  };
}

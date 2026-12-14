// 2D scene queries: what a moving or a resting shape touches. Filters and failures are those
// of the 3D scene queries; shapes, poses and hits are planar.

import type { Vec2 } from '@forgeax/engine-math';
import type { PhysicsQueryResult, QueryFilter } from './scene-query.js';

type Vector2 = Vec2 | readonly [number, number];

/** Convex shape used by a 2D cast or overlap. `sphere` is a circle; capsules run along local Y. */
export type QueryShape2D =
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'box'; readonly halfExtents: Vector2 }
  | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number };

/** Pose of a 2D query shape. `rotation` is counter-clockwise radians; default 0. */
export interface QueryPose2D {
  readonly position: Vector2;
  readonly rotation?: number;
}

/** One surface found by a moving 2D shape. */
export interface QueryHit2D {
  readonly entity: number;
  /** World-space contact point on the hit collider. */
  readonly point: Vec2;
  /** World-space surface normal at `point`, pointing away from the hit collider. */
  readonly normal: Vec2;
  /** Distance travelled along the normalized direction before contact. */
  readonly distance: number;
}

/** Scene queries offered by a 2D physics backend. */
export interface PhysicsSceneQueries2D {
  /** First surface met by `shape` moving from `pose` along `direction`; undefined when clear. */
  castShape(
    shape: QueryShape2D,
    pose: QueryPose2D,
    direction: Vector2,
    maxDistance: number,
    filter?: QueryFilter,
  ): PhysicsQueryResult<QueryHit2D | undefined>;
  /** Entities whose colliders intersect `shape` at `pose`, each listed once, ascending. */
  overlapShape(
    shape: QueryShape2D,
    pose: QueryPose2D,
    filter?: QueryFilter,
  ): PhysicsQueryResult<readonly number[]>;
}

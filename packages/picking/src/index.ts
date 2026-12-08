// @forgeax/engine-picking -- screen-to-entity + vertex-level + tile-cell picking.
//
// All three query surfaces are free functions (NOT methods on World -- charter F1),
// taking `(world, ...)` and returning a hit / undefined / Result. Extracted from
// @forgeax/engine-runtime in feat-20260705 (Tier 2.2). The shared skeleton
// (camera validation -> view=invert -> projection -> screenToRay -> GlobalTransform.world)
// lives once in pick-core.ts (AC-201).

export * from './display-picking';
export {
  PickError,
  type PickErrorCode,
  type PickHit,
  type PickTileError,
  type PickTileHit,
  pick,
  pickTile,
  viewportToWorld,
} from './pick-core';
export {
  pickTriangle,
  type TriangleHit,
  type TrianglePickResult,
  type TrianglePickUnavailableReason,
} from './pick-triangle';
export type { VertexHit } from './pick-vertex';
export { pickVertex, pickVertexOnEntity } from './pick-vertex';

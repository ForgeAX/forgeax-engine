// @forgeax/engine-geometry/navmesh - selectable NavMesh topology validation,
// spatial projection, corridor pathfinding, and late-loaded decoder contribution.
// No automatic steering, avoidance, or World writes.

export type { NavigationError, NavigationErrorCode } from './errors';
export {
  createNavigationMesh,
  MAX_POLYGONS,
  type NavigationMesh,
  type NavigationMeshPath,
  type NavigationPoint,
  type NavigationProjection,
  navigationMeshContribution,
  validateNavigationMesh,
} from './navmesh';

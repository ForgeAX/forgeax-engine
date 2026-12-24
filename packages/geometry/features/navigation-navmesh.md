# Recast NavMesh Baking & Corridor Pathfinding

## Overview

`@forgeax/engine/geometry/navmesh` provides runtime navigation-mesh validation, ground projection, and corridor pathfinding (`createNavigationMesh`, `project`, `ground`, `findPath`) over static ground `NavigationMeshAsset` data baked at Pack build time via `bakeNavigationMesh` (`@forgeax/engine/import/navigation-bake`).

## Minimal Usage

```ts
import {
  createNavigationMesh,
  navigationMeshContribution,
  validateNavigationMesh,
} from '@forgeax/engine/geometry/navmesh';

// 1. In Node *.pack.ts build(): call bakeNavigationMesh({ geometry, settings })
//    from '@forgeax/engine/import/navigation-bake' and emit kind: 'navigation-mesh'.
// 2. At runtime:
//    const lease = assets.installDecoder(navigationMeshContribution.kind, navigationMeshContribution.decoder);
//    const handle = (await assets.load(navGuid, navigationMeshContribution.kind)).unwrap();
//    const nav = createNavigationMesh(assets.read(handle).unwrap()).unwrap();
//    const path = nav.findPath([0, 0, 0], [10, 0, 8], { maxProjection: 2, maxVisited: 256 });
void [createNavigationMesh, navigationMeshContribution, validateNavigationMesh];
```

## Parameters & Defaults

| API / Setting | Role | Semantics |
|:--|:--|:--|
| `bakeNavigationMesh({ geometry, settings })` | Build-time Node Recast baker (`@forgeax/engine/import/navigation-bake`) | Size `settings.radius`, `height`, `maxStep`, and `maxSlopeDeg` from the actor's real collision footprint and clearance |
| `navigationMeshContribution` | Runtime decoder for `kind: 'navigation-mesh'` | Register once via `assets.installDecoder(...)` before calling `assets.load(guid, navigationMeshContribution.kind)` |
| `navMesh.project(pos, maxDist)` / `ground(pos, maxDist)` | Nearest walkable point lookup | Clamps or grounds an arbitrary world position onto the baked polygon mesh |
| `navMesh.findPath(start, goal, { maxProjection, maxVisited })` | Corridor pathfinding | Returns `points` (`Float32Array` xyz triples); pure query data with no automatic steering or World mutation |
| `MAX_POLYGONS` | Hard topology bound | Enforced by `validateNavigationMesh` before creating a query instance |

## Limits & Diagnostics

- `NavigationMesh` supplies movement intent only—feed returned `points` into your movement system or kinematic `CharacterController` (`PhysicsWorld.moveAndSlide`).
- Editing visual meshes does not update physics colliders or baked navigation meshes; update both owners and re-cook. After runtime `assets.update`/`replace`, rebuild `createNavigationMesh` and recompute active routes.
- Branch on closed `NavigationErrorCode` values: `navigation-invalid-input`, `navigation-projection-miss`, `navigation-unreachable`, `navigation-budget-exceeded`.
- See `packages/geometry/README.md` for baked navmesh layout and validation limits.

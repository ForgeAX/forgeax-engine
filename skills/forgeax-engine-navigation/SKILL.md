---
name: forgeax-engine-navigation
description: >-
  ForgeAX build-time Recast NavMesh baking and runtime corridor pathfinding. Use when baking
  static ground clearance in a Pack, loading a navigation-mesh asset, or querying project,
  ground, and findPath routes at runtime.
---

# forgeax-engine-navigation

[Simplified Chinese](SKILL.zh-CN.md)

| Need | Entry |
|:--|:--|
| Build-time static ground NavMesh bake | Call `bakeNavigationMesh({ geometry, settings })` from `@forgeax/engine/import/navigation-bake` inside a `.pack.ts` `build()`; return the `NavigationMeshAsset` POD as an ordinary Pack output (`kind: 'navigation-mesh'`). |
| Register runtime decoder & load asset | Install `navigationMeshContribution.decoder` via `assets.installDecoder(navigationMeshContribution.kind, navigationMeshContribution.decoder)` from `@forgeax/engine/geometry/navmesh`, then `await assets.load(guid, navigationMeshContribution.kind)`. |
| Runtime projection & corridor pathfinding | Pass `assets.read(handle).unwrap()` to `createNavigationMesh(asset)` (or validate first with `validateNavigationMesh`), then call `navMesh.project(pos, maxDist)`, `navMesh.ground(pos, maxDist)`, or `navMesh.findPath(start, goal, { maxProjection, maxVisited })`. |
| Actor movement & collision resolution | `NavigationMesh` is pure query data (no automatic steering, avoidance, or World writes). Feed returned `points` (`Float32Array` xyz triples) into your gameplay movement system or kinematic `CharacterController` (`PhysicsWorld.moveAndSlide`). |
| Runtime NavMesh updates | Commit updated `NavigationMeshAsset` content with `assets.update` / `assets.replace`, then rebuild the `NavigationMesh` query instance from `assets.read(handle)` and cancel/recompute active routes. |

A route supplies movement intent only. Size `settings.radius`, `settings.height`, `settings.maxStep`, and `settings.maxSlopeDeg` from the actor's real collision footprint and turning clearance. Geometry edits require updating collision geometry and navigation content through their respective owners; updating a rendered mesh alone updates neither. `bakeNavigationMesh` runs in Node/build time (Pack builds); browser runtime consumes the baked `NavigationMeshAsset` through `@forgeax/engine/geometry/navmesh`.

Use the [Geometry NavMesh contract](../../packages/geometry/README.md) for baked navmesh layout, validation limits, and query error codes (`navigation-invalid-input`, `navigation-projection-miss`, `navigation-unreachable`, `navigation-budget-exceeded`). Invalid, unreachable, or budget-exhausted results never prove arrival.

Run package tests and verify real actor movement along computed corridors in browser/runtime checks. For unexplained visible output, capture the real frame through RHI Debug before editing shaders/materials.

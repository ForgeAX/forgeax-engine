# Rigid-Body Physics & Character Controller

## Overview

`@forgeax/engine/physics` defines component-driven rigid-body dynamics (`RigidBody`, `Collider`, `CollidingEntities`, `Joint`, `CharacterController`, `Deformable`, `Wind`, `PhysicsDebugLines`) and the `PhysicsWorld` resource backed by `@forgeax/engine/physics-rapier3d`. Static/kinematic colliders synchronize from resolved world TRS; dynamic bodies write simulated poses back to `Transform` on `FixedUpdate`.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { Collider, ColliderShapeValue, RigidBody, RigidBodyTypeValue } from '@forgeax/engine/physics';
import { Transform } from '@forgeax/engine/scene';

const world = new World();
world
  .spawn(
    { component: Transform, data: { pos: [0, 5, 0] } },
    { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
    { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
  )
  .unwrap();
```

Register `physics3d` from `@forgeax/engine/physics-rapier3d` in `createApp(canvas, { plugins: [physics3d] })` or `await ctx.plugin(physics3d, { solverIterations: 4 })`.

## Parameters & Defaults

| Surface | Key Options / Semantics | Notes |
|:--|:--|:--|
| `RigidBody` / `Collider` | `RigidBodyTypeValue.{dynamic,static,kinematic}`; `ColliderShapeValue.{box,sphere,capsule,convexHull,trimesh}` | Use enum constants, not raw numbers; `convexHull` allows dynamic bodies, `trimesh` is static/kinematic only |
| `CharacterController` + `PhysicsWorld.moveAndSlide(entity, desiredDelta)` | Kinematic movement on `FixedUpdate` (`after: [PhysicsSync]`, `before: [PhysicsSimulation]`) | `desiredDelta` must be a branded `Vec3` (`Float32Array`), not an array literal; updates `Transform` and boolean `grounded` (`=== true`) |
| `Joint` | `JointKindValue.{fixed,hinge,slider,ball,distance,spring}`, `connectedTo`, `anchor`, `axis`, `limited`/`drive` | Changing `drive`/`driveTarget` updates without rebuilding; check `getJointStatus(entity)` |
| Scene queries & collisions | `raycast`, `raycastAll`, `castShape`, `overlapShape`, `closestPoint`, `CollidingEntities`, `collisionEvents(after)` | Name layers once with `collisionLayers([...])`; use `mergeGridRectangles` to merge tile colliders |
| `Deformable` & `Wind` | Opt-in Cloth (`silk`/`cotton`/`denim`/`leather`/`rubber`) & Flesh with `Wind { velocity, turbulence }` | Bake display-to-control proxy weights via `bakeClothSurface` (`@forgeax/engine/geometry`); CPU deformation runs automatically, while GPU cloth registers `KernelRenderHost.createClothFeature()` via `devkitAppOptions.renderFeatures` in `assets/project-configuration.ts`; call `teleportDeformable(entity, 'keep' \| 'reset')` on teleports |
| `solverIterations` / `PhysicsDebugLines` | Default `4` (`[1, 32]`); `{ enabled: true }` overlays colliders/joints/deformables | Retire settled debris via `prepareDerivedShapeCandidate` / `admitDerivedShapeCandidate`; keep `ccdEnabled: false` on piled debris |

## Limits & Diagnostics

- **Capsule height & rest spawn**: Total capsule height is `2 * (halfHeight + radius)` plus KCC `offset` clearance; spawn at `groundTop + radius + halfHeight + offset`. After changing `Collider.halfHeight` at runtime, call `pw.synchronizeCharacter(entity, { position, grounded })`.
- **Async WASM readiness**: Guard early ticks with `if (!pw.hasBody(entity)) return;`; do not catch `body-not-found`.
- **Moving platforms**: Rapier KCC carries characters on moving supports automatically—do not add platform displacement again into `desiredDelta`.
- **Mesh collisions**: Cook via glTF/FBX `importSettings.meshCollision: true` or `buildMeshCollision`; trimeshes are hollow surfaces and require floor triangles underneath.
- See `packages/engine/examples/physics-basics.ts` and `packages/physics/README.md`.

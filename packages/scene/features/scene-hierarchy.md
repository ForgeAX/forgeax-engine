# Scene Hierarchy, Transforms, Mobility & Timers

## Overview

`@forgeax/engine/scene` owns scene identity, parent-child hierarchy (`ChildOf` / `Children`), local-to-world transform propagation (`Transform` -> `GlobalTransform`), visibility inheritance, `Mobility` declarations, camera rig helpers, `Timer` / `Tween` components, and `SceneAsset` instantiation.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { ChildOf, GlobalTransform, Mobility, MobilityKindValue, propagateTransforms, Transform } from '@forgeax/engine/scene';

const world = new World();
const root = world
  .spawn(
    { component: Transform, data: { pos: [0, 0, 0] } },
    { component: GlobalTransform, data: {} },
    { component: Mobility, data: { kind: MobilityKindValue.static } },
  )
  .unwrap();

const child = world
  .spawn(
    { component: Transform, data: { pos: [0, 2, 0] } },
    { component: GlobalTransform, data: {} },
  )
  .unwrap();

world.addChild(root, child, ChildOf, {}).unwrap();
propagateTransforms(world);
```

## Parameters & Defaults

| Component / Helper | Role & Defaults | Notes |
|:--|:--|:--|
| `Transform` | Authored local TRS (`pos`, `quat` quaternion in XYZW order, `scale`) | Local space only; never write world matrices directly into `Transform` |
| `GlobalTransform` | Derived 16-float column-major world matrix (`world`) | Updated topologically by `propagateTransforms`; read pose via `mat4.getTranslation/getForward/getUp/getRight` |
| `ChildOf` / `Children` | Exclusive parent-child hierarchy relationship | Reparent via `world.addChild` / `world.reparent`; transforms and visibility propagate down parent chains |
| `Mobility` | `MobilityKindValue.static`, `stationary` (lights only), `movable` (default when omitted) | Mark static level geometry `static`; observe violations via `subscribeMobilityDiagnostics` |
| `Timer` / `Tween` | Cooldowns, delays, lifetimes, and eased field interpolation | Follows pause and time scale; chooses update, fixed, or unscaled clock per timer |
| Camera rigs | `integratePointerLook`, `cameraRelativeMove`, `orbitClearDistance`, `stepOrbitFollow`, `setTransformLookAt` | Built-in third-person orbit/follow helpers without hand-written camera math |
| `WaterZoneInstance` / `WaterBodyInstance` | Authored scene bindings for Single-Layer Water zones and bodies | Consumed by the opt-in `@forgeax/engine/water` addon |

## Limits & Diagnostics

- Raw `world.spawn` requires attaching both `Transform` and `GlobalTransform` (or relying on component `requires` / `SceneAsset` mounting); newly spawned `GlobalTransform` is identity until `propagateTransforms` runs.
- Mobility violations report once per `(World, code, entity)`: `mobility-static-moved`, `mobility-invalid-kind` (`stationary` on meshes), and `mobility-physics-conflict` (`static` with dynamic/kinematic `RigidBody`).
- Keep enabled `Transform` descendants under enabled ancestors; `Disabled` ancestors reject enabled children during scene preparation.
- See `packages/scene/README.md` for visibility, `SceneAsset` streaming/instantiation, and prefabs.

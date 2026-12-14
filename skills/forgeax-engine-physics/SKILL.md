---
name: forgeax-engine-physics
description: >-
  ForgeAX ECS physics and Rapier backend route. Use when adding bodies, colliders, character
  movement, collisions, joints, skeletal blending, retiring stopped colliders, or selecting a 2D/3D backend.
---

# forgeax-engine-physics

[Simplified Chinese](SKILL.zh-CN.md)

> Physics attaches `Transform + RigidBody + Collider` to an entity. Static/kinematic colliders synchronize resolved world TRS; dynamic bodies write simulated pose back to `Transform`. `@forgeax/engine/physics` defines component schemas (`RigidBody` / `Collider` / `CollidingEntities`), `PhysicsWorld` / `PhysicsWorld2D` resources, and the closed `PhysicsErrorCode` union. Import the default backend plugin from `@forgeax/engine/physics-rapier3d` or `@forgeax/engine/physics-rapier2d` and pass it in `createApp` plugins (or register it in a root plugin).

## Usage skeleton

Register `physics3d` from `@forgeax/engine/physics-rapier3d` (or `physics2d` from `@forgeax/engine/physics-rapier2d`) in `createApp(canvas, { plugins: [physics3d] })`, then spawn entities with `Transform`, `RigidBody` (`RigidBodyTypeValue.dynamic` / `static` / `kinematic`), and `Collider` (`ColliderShapeValue.*`). See the compiled example in [`physics-basics.ts`](../../packages/engine/examples/physics-basics.ts).

## Mental model

Physics is component-driven: attach components instead of calling a body-creation API. `physicsSyncBackend` scans `(Transform, RigidBody, Collider)` archetypes and calls `ensureBody` for new entities; `physicsStepSimulation` advances simulation; `physicsWriteback` writes dynamic positions/rotations to `Transform`. After `propagateTransforms`, resolved world TRS supplies static and non-CharacterController kinematic collider poses, including hierarchy, rotation, and scale. Rapier owns dynamic pose after creation. The selected backend publishes its ready resource under `PhysicsWorldResource` or `PhysicsWorld2DResource`; the interfaces are `PhysicsWorld2D` and `PhysicsWorld`. World clamps host delta into `Time.delta`, then advances constant `FixedTime.delta` up to `maxStepsPerUpdate`. Discarded whole steps accumulate in `droppedSeconds` / `droppedUpdates`; only fractional `overstep` survives, with no later replay. Native plugin readiness completes before the App starts simulation. Read current collision pairs through read-only `CollidingEntities`.

Ordinary `Collider` projection follows resolved world TRS and treats negative
scale as magnitude. Source-owned static derived geometry is an explicit
exception: `sourceTransform.sceneMatrix` supplies the full Scene affine matrix,
and Rapier maps supported convex-compound or trimesh geometry into its native
pose, preserving shear. Mirrored trimeshes reverse triangle winding. While this
source is accepted, the Scene matrix remains the sole pose authority; ECS pose
edits, direct motion calls and body-type-only updates do not transfer ownership.
Retire it with its exact empty static candidate before transferring pose or
body-type ownership. See the Physics README's Derived Physics contract.

Browser/Node Rapier 3D loading selects the SIMD payload only after a WebAssembly
feature probe succeeds; unsupported runtimes retain the scalar payload. Geometry
math and solver policy remain unchanged. Explicit native Hosts continue to load
their scalar transport and do not infer support from the JS runtime. Both browser
payloads are producer-owned, verified SDK inputs; do not substitute a separately
compiled WASM into a published game. See the backend README's Patched WASM delivery.

## Solver precision

In a root plugin, configure the selected backend with
`await ctx.plugin(physics3d, { solverIterations: 2 })` (or `physics2d`).
`PhysicsOptions.solverIterations` is an integer [1,32], defaults to 4, and applies
at activation; manual world constructors/factories accept the same options.
Fewer iterations can soften contacts/joints, increase penetration or jitter and
delay sleep. This changes solver convergence, not fixed cadence, CCD or rendering.
`RigidBody.additionalSolverIterations` only adds work to its connected island.
Report a native-step saving as step-time only, and validate the actual
workload and settling. Read the [owning contract](../../packages/physics/README.md#solver-precision).

## Core API and components

| Name | Package | Form | Purpose |
|:--|:--|:--|:--|
| `RigidBody` | physics | Component | Body `type` (`RigidBodyTypeValue.{dynamic,static,kinematic}`), `mass`, and other parameters. |
| `Collider` | physics | Component | `shape` (see `ColliderShapeValue`), dimensions, and ordinary `mesh` shared ref. |
| `CollidingEntities` | physics | Read-only component | Entities touching this entity in the current frame. |
| `collisionEvents(after)` | physics | `PhysicsWorld` / `PhysicsWorld2D` method | Started/stopped records `{ type, entityA, entityB, sequence }` for contacts and sensors. Keep the last `sequence` handled and pass it back; every reader sees each record once. Use it to react when touching begins or ends; use `CollidingEntities` for who touches now. |
| `CharacterController` | physics | Component | Offset, slope, autostep, snap; angles in degrees; engine-written boolean `grounded`. |
| `CharacterMotor` + `stepCharacterMotor` | physics | Component + function (3D) | Gravity, jump with coyote time, landing, ceiling stop and resolved velocity on top of `moveAndSlide`. The game passes `{ velocityX, velocityZ, jump }` once per fixed tick. Start here for a walking, jumping character. |
| `PhysicsWorld.moveAndSlide` | physics | Method (3D `Vec3` / 2D `Vec2`) | Collision-aware movement: resolve `desiredDelta`, then write `Transform` and `grounded`. |
| `Deformable` | physics | Component | Opt-in ECS deformable physics paired with `Transform` and `Cloth` or `Flesh` (`@forgeax/engine/scene`); reads asset `pinnedNodes`/`anchors`/`physics` and writes local poses back in `physicsWriteback`. Cloth needs no physics block; choose a fabric with `physics: { preset }` (`silk`, `cotton`, `denim`, `leather`, `rubber`) and weight with `arealDensity`. The pose is drawn with no renderer feature to register, and queries and collision events report the entity. |
| `Joint` | physics | Component | Connect two `RigidBody` entities: `kind` from `JointKindValue` (`fixed`, `hinge`, `slider`, `ball`, `distance`, `spring`), `connectedTo`, `anchor` and `axis` in the first body's space; the other side is derived. `limited`/`limitMin`/`limitMax` and `drive` (`JointDriveValue.position`/`velocity`) with `driveTarget` make doors, lifts and motors; changing the drive does not rebuild the joint. Read failures with `PhysicsWorld.getJointStatus(entity)`. |
| `raycastAll` / `castShape` / `overlapShape` / `closestPoint` | physics | `PhysicsWorld` methods | Scene queries returning the owning entity (deformables included). Filter with `{ groups, excludeEntities, includeSensors }`; name layers once with `collisionLayers([...])` and use `layers.groups(...)` on colliders and `layers.query([...])` in filters. Probe `inspectPhysicsCapabilities(world).sceneQueries`. |
| `Wind` | physics | Resource | `{ velocity, turbulence }` blows every simulated `Cloth`; `Deformable.windScale` scales it per cloth. Never write a per-node force loop for wind. |
| `PhysicsWorld.teleportDeformable(entity, 'keep' \| 'reset')` | physics | Method | Call with a `Transform` write that is a teleport: `keep` carries shape and velocity, `reset` returns to rest. Jumps over 3 m or 60 degrees are carried automatically; ordinary motion drags the cloth by its pins. A cape is a child entity of its character with a pinned collar. |
| `PhysicsDebugLines` | physics | Resource | `{ enabled: true }` overlays colliders, joints and deformables; first step when physics looks wrong. `getDeformableStatus(entity)` / `getDeformableErrors()` say why a `Deformable` is not simulated. |
| `PhysicsWorld` | physics | 3D resource interface | Backend implements `step()` / `ensureBody` / `moveAndSlide` / `writebackDynamicBodies()` (awake dynamic bodies only; unchanged poses are not rewritten). Rapier 0.36.1 optionally exposes ECS deformable interaction (`*Deformable*`; probe `inspectPhysicsCapabilities(...).deformable`) and direct SoftBody constructors (`inspectPhysicsCapabilities(...).softBody`). |
| `PhysicsWorld2D` | physics | 2D resource interface | Equivalent 2D interface; `moveAndSlide` accepts and returns `Vec2`. `castShape` / `overlapShape` take `[x, y]` and an angle with the 3D `QueryFilter` (ground probes, pickups, wall checks). `Joint` components work in 2D (anchors and slider axis in the XY plane; `getJointStatus` / `getJointErrors`). |
| `mergeGridRectangles(columns, rows, solid)` | physics | Function | Tile grid to few rectangles: spawn one static box per rectangle instead of one collider per tile. |
| `RigidBodyTypeValue` / `ColliderShapeValue` | physics | Enum constants and `*FromF32` narrowing helpers | Type-safe component enum values. |
| `createRapier3DPhysicsWorld` | rapier3d | `async fn` | Construct a 3D PhysicsWorld manually; also used internally by `createApp`. |
| `createRapier2DPhysicsWorld` | rapier2d | `async fn` | Construct a 2D PhysicsWorld manually. |
| `PhysicsErrorCode` | physics (types SSOT) | Closed union; read members from source | Structured failure codes. |

### Collider transform projection

Physics consumes resolved world TRS, so child colliders follow parent translation, rotation, and scale. Cuboid half-extents use absolute per-axis scale. Spheres conservatively use the largest absolute scale. Capsules scale half-height along Y and cross-section by max(X,Z) in 3D or X in 2D. Negative scale uses its magnitude, without mirrored collision shapes. 2D projects only Z rotation into Rapier's scalar angle.

Use render `Visibility` to hide a mesh while keeping collision. When replacing a
starter prop, remove its scene entry with its body and collider. Rapier 3D
suspends an ordinary static Collider at zero world scale and restores it on
the next valid fixed sync. For `invalid-body-config`, check authored dimensions
and resolved scale, including the parent chain. See [Transform Pose Projection](../../packages/physics/README.md#transform-pose-projection).

> [!IMPORTANT]
> Use enum constants such as `RigidBodyTypeValue.dynamic` / `ColliderShapeValue.sphere`, not raw numbers. See [`packages/physics/README.md`](../../packages/physics/README.md) for component schemas and defaults.

## Kinematic characters: moveAndSlide

Character movement is explicitly driven once per fixed tick with `PhysicsWorld.moveAndSlide(entity, desiredDelta)`, using `Vec3` in 3D and `Vec2` in 2D. Attach kinematic `RigidBody`, `Collider`, and `CharacterController`; combine input, gravity, and jump into `desiredDelta` inside a `FixedUpdate` system ordered `after: [PhysicsSync]` and `before: [PhysicsSimulation]`. The method resolves collisions, slopes, autostep, and ground snapping; writes resolved position to `Transform` and contacts to `CharacterController.grounded`; returns actual displacement. There are no options or `dt` argument because displacement already includes time. Parameters are reread from components every frame. See `addCharacterControllerSystem` in [`physics-basics.ts`](../../packages/engine/examples/physics-basics.ts).

> [!CAUTION]
> Common pitfalls: compare boolean `grounded` with `=== true` (`!== 0` is always true). A capsule's total height is `2 * (halfHeight + radius)` (not `2 * halfHeight`), and KCC adds `offset` clearance; spawn capsules at rest height (`groundTop + radius + halfHeight + offset`) so they do not embed in the floor. To resize a character collider at runtime (e.g. crouch), update `Collider.halfHeight` via `world.set` and call `pw.synchronizeCharacter(entity, { position, grounded })` to commit the resized capsule before the next `moveAndSlide`. Check trajectory Y for continuous-slope snapping rather than relying on `computedGrounded()`. Guard asynchronous initialization with `if (!pw.hasBody(entity)) return;`, not by catching `body-not-found`. `physicsSyncBackend` skips kinematic mirroring for CharacterController archetypes to avoid double writes.

## Moving supports and dynamic pushes

Keep platform motion, contact queries and the character solve on the same fixed
timeline. Author platform Transform before physics sync; resolve the character
after sync and before step. Rapier KCC already accounts for contacted moving supports. Do not add platform
displacement again to `desiredDelta`: this duplicates the native carry and causes
relative drift. Pass input plus integrated gravity once per fixed tick. Do not copy
an interpolated render/camera pose into Physics or add a second post-solve
Transform translation. Clear support identity on jump, lost contact or
entity removal; reversal must not replay a stale delta. Scene's presentation
sampler supplies the matching camera/render pose.

Rapier controllers apply native dynamic-body contact impulses during movement.
Verify actual crate displacement and remove generic game-side contact-push
workarounds when adopting this backend. Explicit game forces such as knockback can use the public
impulse route; never translate a dynamic body's Transform each frame. Keep the
selected material/color and body mass in the acceptance fixture. Test sustained
standing, reversal, edge departure, jump and support deletion in the real game,
not only controller arithmetic.

## Three-phase tick order

```mermaid
flowchart TD
  PT["propagateTransforms: engine prerequisite"] --> SB["1. physicsSyncBackend: scan Transform/RigidBody/Collider, ensureBody"]
  SB --> SS["2. physicsStepSimulation: read FixedTime.delta, PhysicsWorld.step()"]
  SS --> WB["3. physicsWriteback: writebackDynamicBodies() awake bodies -> Transform (skip identical pose)"]
```

> `createApp` with physics enabled registers these systems in this order. All return safely until the PhysicsWorld resource is ready.

## Pitfalls

- **Components attached but no movement**: check `Transform` (writeback target) and `createApp(canvas, { plugins: [physics3d] })` (tick installation). All three components are required.
- **No physics in initial frames**: asynchronous WASM loading leaves PhysicsWorld temporarily unavailable; systems return early by design.
- **Large host deltas**: let World feed physics: it clamps `Time.delta` to `maxDeltaSeconds`, runs at most `maxStepsPerUpdate` fixed steps, and records dropped whole steps without later catch-up. The `physicsStepSimulation` guard for `dt <= 0` / `> 0.1s` is backend defense, not host-frame recovery.
- **2D/3D mismatch**: `'rapier-2d'` uses `PhysicsWorld2D`; `'rapier-3d'` uses `PhysicsWorld`. Schemas are shared but coordinate dimensions differ.

## Managed joints and skeletal motion

| Task | Execute |
|:--|:--|
| Ordinary body joints | Check `PhysicsWorld.createManagedJoints`; create a bounded validated group over existing body entities and retain its disposable lease. See [`packages/physics/README.md`](../../packages/physics/README.md) for anchors, limits and recovery. |
| Spring hair or tail | Import the motion API from `@forgeax/engine/animation/skeletal-motion`. Install `animationPlugin(lookup, { cadence: 'fixed' })` and `skeletalMotionPlugin()` in an assembled World. Bind saved plain-JSON `SkeletalMotionDefinition` to explicit animation targets. |
| Physical skeleton blend | Add `physics3d` and `skeletalMotionPlugin({ physics: true })`; use `bindSkeletalMotion`, `simulate(targets)` and visual weight controls. See [`packages/animation/README.md`](../../packages/animation/README.md). |

> [!IMPORTANT]
> Bone Transform and Physics writeback targets must be disjoint. Reset a discontinuous input before the next fixed tick. A native cleanup failure requiring `rebuild-world` is not a successful rebind.

## Retiring stopped dynamic bodies

When many settled dynamic bodies no longer need active simulation, remove their `RigidBody` and `Collider` before `physicsSyncBackend` and publish their occupancy on a static body through `prepareDerivedShapeCandidate` / `admitDerivedShapeCandidate` (same `sourceKey`, strictly increasing `revision`). See Compact voxel shapes in [`packages/physics/README.md`](../../packages/physics/README.md).

## Further reading

- Component schemas, enum constants, character movement, fixed dynamics, solver participants, and mesh collision: [`packages/physics/README.md`](../../packages/physics/README.md).
- App bootstrap and plugin setup: [`forgeax-engine-app`](../forgeax-engine-app/SKILL.md).

## Simulation participant

Register one ready physics participant with the ECS World when deterministic
source/fresh-target evidence must include portable physics state. Let ECS own
the record, restore transaction, trace, report, tolerance, and error contract.
Keep Rapier handles and native values inside the backend; keep them hidden from
App, Preview, and Remote. Recover by switching on the error code and following
its `expected`, `hint`, and `detail`.

## Mesh collision

Use `Collider.mesh` with a cooked MeshAsset and `ColliderShapeValue.convexHull`
or `.trimesh` in Rapier 3D. Convex hulls allow dynamic bodies; triangle meshes
allow static/kinematic bodies. Rapier 2D rejects these shapes and cylinder/cone.
Opt into glTF/FBX `importSettings.meshCollision: true`, or call Geometry's
`buildMeshCollision` for Scriptable Packs. Source/scale changes rebuild native
shapes; stable ticks and pose-only motion reuse them. Runtime vertex edits
invalidate the cooked attachment. Repair and recook the producer, then rebind
the ordinary mesh ref. Contract and lifetime: `packages/physics/README.md`,
Source mesh collision; `packages/import/README.md`, Mesh collision cooking.

A trimesh is a hollow surface: a character only stands on triangles that are
actually under it. Bounds or wall-only meshes (Three ports often keep these
for wall raycasts and take the floor from separate ground probes) need a
separate floor collider. A parented collider (`ChildOf`) uses the Scene world
matrix, so `world.addChild(root, collider, ChildOf, {})` puts it under
`root`'s pose. To check a spawn point, cast `PhysicsWorld.raycast` downward
from below the capsule and read `CharacterController.grounded` after
`moveAndSlide`.

For several read-only completed-step neighbor consumers, use optional
`PhysicsWorld.getCurrentContactNeighborsBatch` when available. Masks and normal
filters remain per request; results and owner reuse never survive a mutation.
The batch retains all-or-error admission and per-query visit limits.

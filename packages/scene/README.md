# `@forgeax/engine-scene`

## Saved Water fluid instance

`WaterFluidSimulation` binds a saved `water-simulation-recipe` with
`system: 'fluid-simulation'` to one live `WaterBodyInstance` entity through the
normal Scene asset/entity reference remapping. Its entity transform supplies
the world XZ grid center; the visual grid stays axis-aligned and uses metres.
`waveFoamCenterM` is a separate explicit world-space center on the same component;
its capture size and resolution come from the recipe's `waveFoam` configuration.
Changing that live center does not edit the recipe or reset solver history.
`enabled` defaults true. Increment `resetRevision` to discard accepted impulses
and submitted RT history. Only one enabled simulation may own a Body in a World.
Scene persists these references and controls; CPU simulation state and graph
handles are not saved fields. See the [Water contract](../water/README.md#local-fluid-simulation).

## Saved Water anchors

`WaterPontoonSet.configurationVersion: 1` persists one exclusive anchor mode.
Relative mode stores packed XYZ centers in `anchorsM` and no socket references.
Socket mode stores one descendant `socketEntities` reference and one world
offset per radius. Scene instantiation remaps `array<entity>` references through
the normal instance binding; runtime validates the live hierarchy each fixed
step; the root itself is not a valid socket. Radii are world meters.
`enabledPontoons` is empty (all enabled) or one 0/1 value per radius.
Disabled points do not participate in the sprung
coefficient solve. The [Water README](../water/README.md) owns formula, SI-unit
and source-quirk details.

## Saved Water displacement source

`WaterContactProbeSet` explicitly owns contact appearance for its native root
and generation. Render retains its latest pending state per probe; it takes
precedence over implicit pontoon foam proxies. This does not change pontoon
forces or the independently evolved wave field.

`WaterShallowCollider` retains its ordinary native collision participation.
For the opt-in gravity-wave model, `dispersiveMotion` uses the closed
`WaterDispersiveMotion` enum. `fullDisplacement` is the default: moving and
entering geometry contributes its complete submerged-volume change.
`surfaceTransport` uses the current native submerged geometry and horizontal
velocity to export water from its facing boundary. Compound elements form one
submerged union. The conservative flux divergence drives depth-resolved waves;
retreating stern geometry is not a second entry source. Zero horizontal velocity
injects no wave even during passive heave, pitch or roll. Existing waves continue
propagating and foam decays after stopping. Primitive and distance-field geometry
use the current native pose, without freezing an initial immersion envelope.
Native buoyancy retains its mass, force points and pose authority; it receives
background and external waves through its receiver-qualified field. Abort and
partial submission cannot advance wave or source history.
Use full displacement for falling objects and surface transport for sustained
floating displacement. This source model remains experimental; it does not
establish fully coupled fluid-body radiation or UE equivalence.

## Explicit instance field writes

`worldWriteSceneField(world, root, sceneEntity(sourceKey, address), component,
field, value)` changes one declared scalar or short vector through normal
`World.set`. It validates the component schema and resolves the exact existing
instance binding, including nested addresses. References and structural fields
require their domain owner. A retired root or mismatched sourceKey rejects the
write. `worldSceneEntityAddressOf` reverses one known instance binding without
searching entities or other scenes. Updating a SceneAsset still affects future
instantiation; it does not broadcast to existing instances.

> [!IMPORTANT]
> Owner: scene identity, hierarchy, world-space propagation, and shared deformation pose components (`Cloth`, `Flesh`). This package is the sole authority for `Transform`, `ChildOf`, `Children`, `Name`, `Mobility`, `Cloth`, `Flesh`, and `scenePlugin`.

## Smallest useful example

```ts
import { scenePlugin, Transform } from '@forgeax/engine/scene';
import { createWorldContext, World } from '@forgeax/engine/ecs';

const world = new World();
const context = await createWorldContext(world, [scenePlugin()]);
const entity = world
  .spawn({ component: Transform, data: {} })
  .unwrap();
void entity;
await context.fiber.restart();
```

`scenePlugin()` is a native Cordis plugin. Its Fiber installs hierarchy
propagation and removes it when the realm unloads.

`PropagateTransformsFixed` is the public FixedUpdate ordering anchor for
local Transform writers, including navigation and distance-based path following. Register a writer with
`before: [PropagateTransformsFixed]` after installing `scenePlugin()`.

The direct `propagateTransforms(world)` entry point returns `Result<void, SceneError>`;
branch on `error.code` and repair a diagnosable stale edge, mirror mismatch, or
cycle through `World.set`/`World.removeComponent` (or the owning structural
command) before retrying while the World is healthy.

## Spawning authored prefabs during play

A prefab is a SceneAsset. Load it once, then spawn and retire instances as play needs them:

```ts
import { SceneInstance } from '@forgeax/engine/render';
import { Transform, worldDespawnScene } from '@forgeax/engine/scene';

const prefab = (await assets.load(projectileGuid, 'scene')).unwrap();

const root = assets.instantiate(prefab, world).unwrap();      // one instance
world.set(root, Transform, { pos: [x, y, z] }).unwrap();       // place it by its root
const [body] = world.get(root, SceneInstance).unwrap().mapping; // members, in authored order
// ...
worldDespawnScene(world, root).unwrap();                       // retire it with every member
```

- The returned root carries `SceneInstance` and `Transform`; every authored entity is
  below it. Placing, turning or scaling the root moves the whole instance, including
  dynamic physics bodies, which keep their world pose under a moved parent.
- It works without a renderer: a [gameplay test](../app/README.md#gameplay-tests-without-a-browser)
  World registers `SceneInstance`, so prefab rules can be tested in Node.
- Instantiation reads the committed Scene where it is. A spawn pays for the entities
  it creates, not for a copy of the Scene. Replacing the asset's content affects later
  spawns only.
- A retired root is a stale handle: retiring it again does nothing to newer instances.
- Tie a run's instances to its lifetime with `scope.defer(() => worldDespawnScene(world, root))`
  from `createWorldScope`.

## Numeric workspace ownership

Scene topology uses the World's synchronous FrameArena for temporary numeric
indegree/visited buffers and returns an independently owned order. Direct
instantiation opens its own scope; instantiation inside an active World execution
joins that scope. Propagation's persistent hierarchy markers use `world.buffers`
and are released with their last propagation registration. Their semantic dirty
state remains Scene-owned; no per-frame mirror or extra ECS entities are added.

## Authored transform

`Transform` stores one authored local transform: `pos`, `quat` and `scale`. The
matrix is `T * R * S`. A source matrix with shear is not representable here; a
consumer that needs shear must refuse it explicitly instead of dropping the
shear terms. `mat4.decomposeAffine` still reports shear for a general affine
input, and the consumer owns the structured error when that shear cannot be
represented. `GlobalTransform` stays derived.

## Simulation and presentation poses

`Transform` and `GlobalTransform.world` remain the exact simulation pose. Scene
samples marked local translation, rotation and scale between the final two fixed ticks using
`FixedTime.overstep / FixedTime.delta`; rendering never writes that pose back
into Physics or animation. Update propagation runs after the fixed block.

| Surface | Ownership and use |
|:--|:--|
| `TransformInterpolation` | Transient marker opting local TRS into fixed sampling; RigidBody and AnimationTargetId require it |
| `GlobalTransform.world` | Exact hierarchy for simulation, physics sync and gameplay queries |
| `readPresentationWorldMatrix(world, entity)` | Borrowed world matrix for camera following and every render consumer; descendants inherit the sampled parent |
| `setTransformLookAt(world, entity, eye, target, up?)` | Camera-style write: position at `eye`, -Z toward `target`; writes (and marks changed) only when the stored f32 pose differs |
| `resetTransformInterpolation(world, entity)` | Reset history after an explicit fixed-tick teleport or discontinuity |

### Camera rigs

Pure functions for a pointer-look orbit camera and camera-relative movement. They hold no
World state and read no input or physics: the game passes the pointer delta, the follow
target and a ray callback, and writes the result with `setTransformLookAt`. Yaw 0 looks
toward world -Z, camera-right is +X, and moving the pointer down raises the pitch.

| Function | Use |
|:--|:--|
| `integratePointerLook(yaw, pitch, dx, dy, limits, out?)` | Pointer delta to orbit angles; pitch clamped to the limits |
| `cameraRelativeMove(yaw, horizontal, vertical, out?)` | Stick or WASD axes to a world XZ direction; `length` is clamped to 1 |
| `facingYaw(moveX, moveZ)` | Yaw that turns authored forward (-Z) onto a move direction |
| `orbitPosition(target, yaw, pitch, distance, out?)` | Eye position on the orbit; also used to place the authored camera |
| `orbitClearDistance(cast, target, yaw, pitch, clearance)` | Orbit distance that stays in front of the first surface the ray meets |
| `createOrbitFollow()`, `stepOrbitFollow(follow, target, yaw, pitch, distance, dt, tuning)` | `eye` and `look` points eased toward their goals; set `follow.snap` after a teleport |
| `followAmount(rate, dt)` | Frame-rate independent easing factor, `1 - exp(-rate * dt)` |

```ts
const follow = createOrbitFollow();
const angles = { yaw: 0, pitch: 0.2 };
const cast = (origin: Vec3, direction: Vec3, max: number) =>
  physics.raycast(origin, direction, max)?.timeOfImpact;

// Each frame, after gameplay has moved the target:
integratePointerLook(angles.yaw, angles.pitch, pointer.dx, pointer.dy, LOOK, angles);
const clear = orbitClearDistance(cast, target, angles.yaw, angles.pitch, CLEARANCE);
stepOrbitFollow(follow, target, angles.yaw, angles.pitch, clear, dt, TUNING);
setTransformLookAt(world, camera, follow.eye, follow.look);
```

`stepOrbitFollow` and the functions given an `out` write into caller storage and create no
objects or arrays. `templates/game-3d/assets/camera/camera.pack.ts` is the reference consumer.

### Timers and tweens

`Timer` is a countdown on the World clock and `Tween` an eased write to one float field.
Both are ordinary components that `scenePlugin` registers and advances; there is no
callback queue and no tween registry. Cancel with `despawn` or `removeComponent`.

| Need | Author |
|:--|:--|
| Cooldown or delay on a gameplay entity | `Timer { seconds }`; read `timerFinished(timer)` or `finishedCount`; restart with `elapsed: 0` |
| Repeating pulse | `mode: TimerMode.repeat`; `finishedCount` is the completions of the step just run, more than 1 after a long step |
| Lifetime | `onFinish: TimerFinish.despawn` despawns the timer's entity when a `once` timer completes |
| Runs while the game is paused | `clock: TimerClock.unscaled` (raw host time); `update` and `fixed` follow `acquireTimeScale` |
| Deterministic simulation | `clock: TimerClock.fixed` advances once per fixed step |
| Move, scale, rotate or fade over time | `Tween` beside a `Timer`; `mode: TweenMode.pingPong` with a repeat timer loops there and back |

```ts
import { Timer, TimerFinish, Transform, Tween, TweenEase, timerFinished } from '@forgeax/engine/scene';

// A popup that rises one metre in half a second and removes itself.
world.spawn(
  { component: Transform, data: { pos: [x, y, z] } },
  { component: Timer, data: { seconds: 0.5, onFinish: TimerFinish.despawn } },
  {
    component: Tween,
    data: {
      component: Transform.name,
      field: 'pos',
      from: [x, y, z, 0],
      to: [x, y + 1, z, 0],
      ease: TweenEase.cubicOut,
    },
  },
);

// A cooldown: put the Timer on the actor and read it in the actor's own system.
if (timerFinished(world.get(turret, Timer).unwrap())) {
  fire();
  world.set(turret, Timer, { elapsed: 0 });
}
```

- An actor that needs several timers spawns one entity per timer. A tween whose
  `target` is another entity ends itself when that entity or component is gone.
- The tween has no duration of its own: duration, clock, pause and repeat come from the
  `Timer` on the same entity. Progress for your own curve is `timerFraction(timer)` with
  `easing.*` from `@forgeax/engine/math`.
- `Tween.component` is a registered component name and `field` an `f32` or
  `array<f32, 2..4>` field; anything else fails the step with `tween-binding-invalid`.
  `Transform.quat` is renormalized after the lerp, which suits turns under 90 degrees.
- A system that reads `finishedCount` or tweened values in the same step orders itself
  `after: [TimerSet]` (`TimerFixedSet` in `FixedUpdate`). Both run before transform propagation.
- Timers and tweens know nothing about game phases. A phase that should stop its timers
  despawns them or holds a time-scale lease.

Before Update propagation, the reader samples the same hierarchy prospectively.
After propagation, it borrows the published matrix. Consume the borrow before
the next World mutation. Outside-fixed TRS writes use the current author pose;
Update animation therefore keeps its current joint sample on the interpolated
root. Rotation uses shortest-arc quaternion interpolation. Reparenting, missed
catch-up intervals and explicit resets discard unrelated history. Removing the
last propagation lease retires the sampler and its World-local history.

The synchronous sampler copies current TRS directly into its existing pose scratch
through the ECS read capability and borrows Children storage while computing
matrices. A World-local matrix scratch compares the previous publication without
creating another row view. History still owns copied fixed poses; no per-entity
view cache is added. Numeric traversal paths retain capacity between reads and
use explicit active lengths; structure changes discard that capacity.
Moving-subtree reads avoid component wrappers, transient TRS
views and detached Children snapshots while resolving the entity's current row.

Continuously moving fixed histories reuse the previous pose settled by
before-capture. After-capture reads the final source pose without copying the
same previous pose again; a stopped writer still receives its final settlement.

> [!NOTE]
> This opt-in CPU benchmark requires `process.threadCpuUsage` and verifies four
> fixed steps per update. It reports phase wall time and thread CPU separately,
> with moving and stopped pose digests for equivalent-work comparisons. It does
> not qualify browser FPS.

## Keyed SceneAsset authoring

`SceneAsset` is authored as ordinary data. The key in `entities` is the only
persistent local identity; runtime numeric slots and mount windows are derived
inside this package and never belong in source files.

```ts
const level: SceneAsset = {
  kind: 'scene',
  entities: {
    root: { components: { Transform: {} } },
    house: {
      components: { ChildOf: { parent: 'root' } },
      instance: {
        source: houseSceneGuid,
        overrides: [{ target: ['door'], components: { Name: { value: 'front-door' } } }],
      },
    },
  },
};
```

| Source value | Meaning |
|:--|:--|
| `'root'` | Entity in the current scene |
| `['house', 'door']` | Entity `door` inside instance `house`; every segment is a key |
| `sceneEntity(guid, address)` | Reference bound to one catalog identity and address |
| `sceneEntity('', address)` | Reference to an anonymous direct POD scene |

> [!IMPORTANT]
> Unknown components, unknown fields, missing targets, hierarchy cycles, and
> recursive instance graphs fail before entity creation. A direct POD scene has
> no persistent source identity; choose a Pack output key before saving it.

Authored primitive fields are checked before storage conversion: scalar types, finite floating-point values, integer ranges and fixed-array lengths must match the declared schema. Typed numeric author arrays project their values instead of reinterpreting bytes. Malformed values return `asset-package-invalid` before any scene entity is spawned. Omitted fields still use schema defaults.

Byte fields use `array<u8>` or `array<u8, N>`. Producers that need the raw bytes
of another native view pass an explicit `Uint8Array(buffer, byteOffset, byteLength)`;
externalization writes an ordinary JSON number array. All authored fixed arrays,
including byte, entity and shared-handle arrays, enforce their schema length.
Shape annotations do not change the underlying storage type.

Schema-declared scalar and array entity references bind after all owned entities and mount carriers exist. Forward and cyclic references therefore resolve to the current instance; hierarchy still follows its parent-first ordering. This does not make hierarchy cycles valid.

### Publication fence for loaded scenes

Catalog-loaded scenes carry their publication evidence in the producer/loading
context, not in the authored `instance` declaration. Acquire the current fence
from that context, then pass it to
`AssetRegistry.instantiateWithPublicationFence` or
`instantiateFlatWithPublicationFence`; the call compares the complete tuple:
source path and revision, generation, package digest, output-set digest, and
receipt identity. Ordinary `instantiate`/`instantiateFlat` still validate every
nested scene output against the parent publication before spawning. A missing or
mismatched tuple returns `asset-generation-fence-mismatch` with `expected`,
`actual`, `currentGeneration`, `lastKnownGood`, and recovery actions; repair or
recook the producer, then open the current publication and retry. Direct
anonymous POD scenes have no Catalog fence and remain addressable only for their
current in-memory instance; saving one requires an explicit Pack/output key.

Each `SceneInstance.state` names the actual `SceneInstanceState` payload in
World's managed reference store. `worldGetSceneInstanceState` resolves that
identity; reverse binding diagnostics query live SceneInstance entities. There
is no parallel state catalogue or placeholder payload. Override records are
projected directly into the owned state; the former internal
`worldMountOverridesToStateMap` export is removed.

Each SceneInstanceState retains the schema-declared shared references in its
source, including arrays and instance overrides, until that state is destroyed.
Changing a live field therefore does not invalidate the original value needed
by `worldRemoveSceneOverride`. Nested instances own their source references
independently; flat top-level entities retain only their live component values.
Replacing an owned scene root can release the old instance without affecting
another consumer of the same asset.

When the plugin runs from the scheduled path, `world.update(deltaSeconds)`
wraps a thrown Scene failure as `system-failed`; the wrapper's
`error.detail.cause` is the original `SceneError` (including its structured
`code`/`detail`). That post-write system failure poisons the World, so the next
use returns `world-poisoned`. Inspect `detail.cause`, stop using that World
identity, discard it, and ask the App execution owner to call
`app.execution.rebuild()` for a fresh World. Do not retry a poisoned or
partially-written World in place.

If an explicitly malformed internal fixture reports a `Children` mirror
mismatch, never write the target array directly. A same-target
`world.set(child, ChildOf, { parent })` intentionally records the source
evidence but skips mirror/index churn, so it cannot repair that mismatch. On a
healthy World, repair through the source owner by removing and re-adding
`ChildOf` (or reparenting through another target and then back to the intended
one); if the failure has poisoned the World, discard it and rebuild through the
App instead.

Transform propagation writes the exact recomputed frontier into
`GlobalTransform` and advances those rows' ordinary component versions only
after a successful pass. A no-change pass advances no `GlobalTransform` row.
Persistent consumers keep a `changed: [GlobalTransform]` Query, so a moved
subtree is exposed as contiguous spans without a parallel event journal.
`Transform` remains authored local TRS; `GlobalTransform` is the resolved
world-space authority.

Visibility and other hierarchy consumers share one World-local parent-edge
projection. Its invalidation comes from the existing ECS relationship revision
and `ChildOf` write evidence. Unrelated structural changes recheck edge order
and parent generations through the retained read Query before reusing the
snapshot. Changed edges, iteration order, or existing diagnostics rebuild the
projection. Root lookup stays empty, malformed edges keep sorted diagnostics,
and previously returned snapshots remain unchanged.

The first propagation, and the next one after any hierarchy error, validates
the full hierarchy through ECS-maintained `Children` lists. After that, work is
driven by change evidence: edited `Transform`/`ChildOf`/`GlobalTransform` rows,
plus the exact structural identities from spawn, despawn and component changes. Only the highest such entities and
their subtrees are expanded in parent-first order, so an unrelated spawn or
despawn does not rescan unrelated Transform storage. Changed rows are recorded
during computation, then published through the ECS-owned numeric write fence.
Only touched row markers are cleared; a table grows only its own scratch storage. A `ChildOf`
value write whose target `Children` list does not mirror the edge, a parent
cycle detected on the actual parent path, or an entity that leaves the Transform pair
while still holding a hierarchy edge falls back to the full pass so malformed
graphs report the same diagnostics as a cold evaluation. An unexpected planning
exception invalidates discovery before rethrowing, so a healthy explicit retry
rebuilds the baseline even if private dirty cursors had already advanced. Numeric
producer/staging failures instead poison the World through ECS. A second
FixedUpdate/Update propagation without intervening writes performs no
hierarchy traversal. External writes to `GlobalTransform` (flat roots
included) are reconciled back to the derived value; the owner's own
publications are consumed before returning. `Children` remains a read-only relationship projection;
there is no duplicate Scene graph or per-node matrix cache.

Ordinary propagation excludes Disabled rows. A valid disabled child remains in
its parent's relationship mirror and is skipped without changing its derived
matrix. Re-enabling it restores ordinary parent-first evaluation. A participating
descendant cannot use a disabled Transform ancestor; preparation rejects that
combination. Disabled does not repair a malformed relationship or missing pair
encountered during a participating hierarchy walk.

Removing `ChildOf` is a structural root transition. Even when the authored
`Transform` is unchanged, the next propagation composes and publishes that
entity as a flat local root; ordinary same-value hierarchy recomputation still
does not publish an unchanged `GlobalTransform` row.

Flat propagation uses the same numeric kernel inline or through an installed
SharedKernel executor. It borrows the existing changed query, joins root
matrices before resolving the hierarchy, and leaves small or fragmented ranges
inline. Scene builds its self-contained kernel module into `pkg/` from the same
TypeScript source; no new Worker pool, component-name registry, or transform
change journal is introduced. Partial shared writes poison the owning World.

`Transform` declares the generic ECS requirement `GlobalTransform`. Therefore
ordinary `world.spawn`, `world.addComponent`, and deferred `Commands.spawn`
materialize the transient world column automatically at the structural
boundary; scene code does not need a special pair-completion helper and the
frame loop never scans entities to repair them. Explicit `GlobalTransform`
data remains valid when an importer or recovery path needs to provide it.

`ChildOf` declares `Transform` as a relationship-source requirement. A child
created with only `{ component: ChildOf, data: { parent } }` therefore receives
the full local/world pair transitively, while explicit `Transform` data still
wins. This keeps hierarchy authoring small without adding per-frame repair or
an additional scene-side component registry.

Deferred `Commands.spawn` uses the same `{ component, data }` entries as
`World.spawn`; the pending child is materialized and linked at command flush.
For an existing child, the generic reparent call is
`world.reparent(child, newParent, ChildOf, { parent: newParent })` and routes
through the same relationship owner.

`ChildOf` uses `linkedSpawn: true`: despawning a parent recursively despawns
its linked hierarchy. A generic relationship may opt out, but that is not the
Scene hierarchy lifecycle.

Removing the required component is still an explicit malformed-state escape
hatch, not an automatic cascade. Propagation reports that state as a
structured `SceneError`, preserving a clear owner and recovery path.

The authority also applies to dynamic loading: import `Transform`, `ChildOf`, and `scenePlugin` from `@forgeax/engine/scene` when a host resolves packages at runtime.

## Mobility

`Mobility { kind }` is the author's commitment about motion, stored as the
closed enum `MobilityKind = 'static' | 'stationary' | 'movable'` (numeric
values in `MobilityKindValue`, narrowed by `mobilityKindFromU32`). An entity
without `Mobility` is movable; runtime spawns stay movable unless authoring
writes `static`.

```ts
world.spawn(
  { component: Transform, data: { pos: [0, 0, -5] } },
  { component: Mobility, data: { kind: MobilityKindValue.static } },
);
```

| Kind | Mesh entity | Light entity |
|:--|:--|:--|
| `static` | Never moves after placement; eligible for baking and static caches (a shadow caster joins the static shadow layer on its first frame) | Fully baked |
| `stationary` | Invalid: `mobility-invalid-kind` | Fixed position, runtime direct light |
| `movable` / absent | No promise; caches use observed motion | Fully realtime |

`Mobility` is the rendering and baking authority; physics `RigidBodyType` is the
simulation authority. Neither is derived from the other.

Violations are non-blocking diagnostics with one closed union,
`MobilityDiagnosticCode` in [`src/errors.ts`](src/errors.ts). Each diagnostic
carries `code`, `expected`, `hint`, and `detail.entity`, plus
`detail.sceneEntityRef` when a SceneInstance binds the entity. Each
`(World, code, entity)` is reported once through
`subscribeMobilityDiagnostics(listener)` and `console.warn`. The package that
sees both sides of each contract detects it:

| Code | Detector | Trigger |
|:--|:--|:--|
| `mobility-static-moved` | `scenePlugin` Update system | A `static` entity's `Transform` changes after the frame that declared it |
| `mobility-invalid-kind` | Renderer source systems | `stationary` on an entity with `MeshFilter` |
| `mobility-physics-conflict` | `physics backend plugin` | `static` with `RigidBody` type `dynamic` or `kinematic` |

Diagnostics never change behaviour: a moved static entity still propagates and
renders correctly. Repair by declaring `MobilityKindValue.movable` (or removing
`Mobility`) on entities that move. Detector packages report through
`emitMobilityDiagnostic(world, entity, violation)`; they do not define another
channel.

## Boundary

| This package owns | Excluded concepts |
|:--|:--|
| Identity, parent/child links, local/world transforms | Meshes, materials, cameras, skins, animation, GPU/RHI |

See [`src/index.ts`](src/index.ts) for the public roster and [`src/errors.ts`](src/errors.ts) for recovery details.

## Visibility hierarchy boundary

Quick start: create `ChildOf` links through the scene package, then let
`resolveVisibility(world)` consume the projected hierarchy when a render or
remote diagnostic asks for an effective state.

| Fact | Scene owns | Consumer owns |
|:--|:--|:--|
| Parent relation | `ChildOf`, `Children`, and hierarchy projection | Visibility intent and render filtering |
| Effective lookup | Valid parent traversal and hierarchy diagnostics | `Visibility` field values and renderer statistics |
| Recovery | Repair a stale/cyclic relation from `SceneHierarchyDiagnostic` | Do not reinterpret a hierarchy error as a camera or picking error |

Read `VisibilityResolution.source` to distinguish `self`, `parent`, and the
default root case. If diagnostics report an invalid hierarchy, fix the scene
relation and resolve again; do not add a render-only parent or bypass the
scene graph. Camera, picking, lifecycle, assets, and VFX shadow behavior are
out of scope for this package.

## Internal instance preparation

`@forgeax/engine-scene/internal` exposes owner-only continuations for keyed
compilation, instance construction, initial disabled Transform preparation and
child-first retirement. Synchronous instantiation drives the same compiler and
materialization algorithm without yielding. The split build shares component
and instance-state identities with the public entry.

The calling owner supplies fixed closure/schema guards, retains every partial
member and records author Disabled intent separately from its temporary tag.
Before each resume it validates ownership; initial Transform preparation reads
and writes only the complete owned roster, parent first, including disabled
members. An author-disabled ancestor of a participating descendant is rejected.
No FrameArena view or borrowed World array may survive a continuation.
The source guard uses an independent StateProjection cursor over the closed
source vocabulary; unrelated world edits can advance that cursor, while an
owned source edit or structural/generation change invalidates it. Its initial
World scan and later index work belong to the preparation budget. Asset/schema
guards remain separate, and legitimate derived outputs are not authored inputs.

`prepareSceneRosterParticipation` qualifies a fixed, wholly Disabled roster and
its ancestor inputs. It preserves author Disabled intent and issues exact,
owner-local observations. A switch requires the current observation, validates
fixed content and source facts before writing, then changes only Disabled in one
synchronous legal source boundary. World qualifies and moves the affected rows
in its existing Disabled batch. Scene validates the counted structural changes
and authored source facts before issuing the successor. External guards cannot
reenter acceptance or refresh an old observation. Arbitrary structural edits
and edit-and-restore invalidate qualification.

This internal source operation does not accept Render or Physics participation.
The App coordinator must fence those owners before switching and handle a failed
source operation immediately. A write or post-write qualification failure keeps
participation unconfirmed, including when some or all ECS writes already took
effect. Disposal drops qualification and leaves Scene cleanup with the caller.
Report the synchronous World migration and source change projection with the
acceptance cost. Native readiness is established by the consuming owners.

Source-reference custody transfers existing holds before materialization; the
managed root callback then performs only the once-only handoff. The custodian
owns later AssetRegistry/shared decrements. Scene retirement requires stopped
participation and that custody handoff; its work budget covers planning and at
most one leaf despawn per quantum. Failed retirement preserves its cursor and
remaining ownership. It does not prove native or GPU retirement.

These primitives do not implement or advertise a Level service. Render staging,
static native participation, App scheduling, Worker acceptance and full-frame
performance qualification remain separate owner responsibilities.

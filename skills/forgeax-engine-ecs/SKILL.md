---
name: forgeax-engine-ecs
description: >-
  ForgeAX archetype ECS, schedules, resources, and shared numeric kernels. Use when
  defining components, queries, systems, relationships, fixed-step simulation, or World recovery.
---

# forgeax-engine-ecs

[Simplified Chinese](SKILL.zh-CN.md)

> **A World's simulation schedules are `Update` for variable-rate work and `FixedUpdate` for fixed-rate work.** Register with a schedule token first, then advance both through `world.update(deltaSeconds)`. A non-simulation domain (the renderer) declares its phases with `defineSchedule(name)` and runs them explicitly with `world.run(token)`, which never advances time.

## One-screen takeoff

Define components with `defineComponent`, create `new World({ time: { fixedDeltaSeconds, maxStepsPerUpdate, maxDeltaSeconds } })`, register systems on `Update` and `FixedUpdate` via `defineSystem` (`row.mut(Component)` for writes, `row.get(Component)` for reads), and advance both schedules with `world.update(deltaSeconds)`. See the compiled example in [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts).

A retained Query also supports synchronous `query.forEach(row => { ... })`.
It reuses that Query's borrowed cursor instead of allocating another iterator.
Read the row during the callback; do not suspend or retain it. Callback failure
closes without advancing a temporal observation, and same-Query reentry is
rejected. Use numeric batches/spans for numerical kernels and the existing row
iterator when traversal must be suspended or exited early.

`Time` and `FixedTime` are World-owned resources. Systems read them; hosts never write time resources directly.

For owner-package numeric reads into existing scratch, use
`world[worldRead].copyArray` from `@forgeax/engine/ecs/world-read`. It resolves the
live row and returns the current count, or `undefined` without writing for a
missing field or insufficient target. Inline fields avoid transient row views;
variable fields retain live pool lookup. Keep ordinary gameplay on World/Query.

`Disabled` excludes an entity from ordinary queries; it does not remove its
relationships. Scene propagation skips a valid disabled child, preserves its
derived matrix and resumes it after re-enabling. Keep participating descendants
under participating Transform ancestors; Scene preparation rejects an enabled
descendant of an author-disabled ancestor. Follow the [Scene contract](../../packages/scene/README.md)
for owner-only inactive preparation and bounded retirement.

## Cordis owns lifecycle; ECS runs the hot path

`createWorldContext(world, plugins?)` creates a native DeepSeek Cordis realm and
`worldPlugin(world)` supplies its single World service. Plugins use `ctx.effect` to install/remove systems, resources,
simulation participants, resource descriptors, or transform publishers; dispose via `await ctx.fiber.dispose()` (or `await ctx.fiber.restart()`). Context does not copy components,
query rows, or frame data. See `runWithCordisPlugin` in [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts).

Fiber determines whether an ECS contribution exists; `world.update(deltaSeconds)` still runs schedules, queries, SoA
access, and Commands directly. Do not query Context inside systems or register per-entity/per-frame data as services.

## Saved paths and distance following

Install `pathPlugin()` from `@forgeax/engine/navigation/path` in the World realm. Author `Path` and `PathFollower` in an ordinary keyed SceneAsset and deliver it through Pack/GUID. `FixedUpdate` advances signed world-unit distance before Scene propagation. For physics entities choose desired motion, add `DesiredPathPose`, and consume it in the existing motor.

Use [`packages/navigation/src/path/README.md`](../../packages/navigation/src/path/README.md) for axes, scale, reimport and closed error recovery.

## Curve-driven joint chains

Use `@forgeax/engine/animation/spline-ik` for an explicit root-to-tip chain driven by an ordinary saved `Path`. Install `splineIKPlugin()` beside Scene and Animation; saved `SplineIK` entity references remain instance-local. Author base-pose systems between `SplineIKRestore` and `SplineIKSolve`; Scene and Skin consume the committed Transform pose. Use [the Animation contract](../../packages/animation/README.md#spline-ik) for length, axes, twist, scale and stale-binding failures.

## Shared Kernel

An independently loadable kernel module default-exports `{ queries, run }` operating on `readonly QuerySpan[]` (`span.mut(Component)` / `span.get(Component)`). The producer imports that module and registers `defineSharedKernel(kernelModuleUrl, { ...kernelModule, name })` from `@forgeax/engine/ecs/shared` onto `Update` (see [`packages/ecs/README.md`](../../packages/ecs/README.md)).

Worker bindings carry query and component slots, not component names. A different
component with the same label has no access to a declared component's columns.

Use `World({ storage: 'shared' })` only inside a selected shared Engine realm. A Kernel must be an independently loadable named module function with explicit read/write descriptors and numeric table fields. Optional, change-detection, sparse, object, DOM, GPU, and structural access is ineligible. Small work and pre-dispatch pool failure run inline; any failure after a possible shard write poisons the World and forbids retry. Recovery belongs to `app.execution.rebuild()`, not ECS mutation of the old identity.

## Schedule-scoped registration

Scheduling mutations (`world.addSystem`, `world.addSystems`, `world.removeSystem`, `world.replaceSystem`) take the nominal schedule token (`Update`, `FixedUpdate`, or a custom `defineSchedule(name)` token — never strings) as their first argument, with optional `defineSystemSet({ name })` grouping.

A system belongs to the schedule selected at registration. Use `after: [FixedUpdate]` or `before: [FixedUpdate]` only as the intrinsic fixed-anchor edge inside `Update`; pick the schedule at registration to place a system.

### Run and phase lifetimes

`createWorldScope(world)` owns what one lifetime adds (a run, a phase, a pause): `scope.spawn(...)`, `scope.adopt(entity)`, `scope.addSystem(schedule, system)`, `scope.insertResource(key, value)` and `scope.defer(release)` for leases and listeners. `scope.close()` removes all of it newest first and skips what gameplay already removed; afterwards every call returns `world-scope-closed`, and a late `adopt` despawns its entity. Keep the phase union and its transitions in game code with `runIf` (see [`state-machine.ts`](../../packages/engine/examples/state-machine.ts)).

### Domain schedules

A non-simulation owner (the renderer's Render World) declares phases with `defineSchedule('Name')`, registers systems by passing that token to `addSystem`, and executes them with `world.run(token)`. Only the empty diagnostic name is rejected. Same-name tokens remain distinct. A run orders only its own schedule, flushes its commands, never advances `Time`, and is never driven by `world.update`. Game code stays on `Update`/`FixedUpdate`.

## Time policy and resources

Configure `new World({ time: { fixedDeltaSeconds, maxStepsPerUpdate, maxDeltaSeconds } })` and read `world.getResource(Time)` (`delta`, `elapsed`, `maxDeltaSeconds`) and `world.getResource(FixedTime)` (`delta`, `tick`, `maxStepsPerUpdate`, `droppedSeconds`, `droppedUpdates`). See [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts).

`world.update(deltaSeconds)` validates a finite non-negative delta, clamps it by `maxDeltaSeconds`, runs `Update` once, and drains `FixedUpdate` in fixed increments. If the cap prevents full catch-up, `FixedTime.droppedSeconds` and `FixedTime.droppedUpdates` report the discarded work. They are observable metrics, not errors and not an app-level clamp.

Use `Time.delta` for variable-rate integration and `Time.elapsed` for absolute-time behavior. Use `FixedTime.delta` for deterministic fixed simulation. A manually constructed World can run a zero-delta frame with `world.update(0)`.

Cooldowns, delays, lifetimes and eased motion need no hand-written countdown: add `Timer` (and `Tween` for an eased field write) from `@forgeax/engine/scene`. They follow pause and time scale and choose the update, fixed or unscaled clock per timer ("Timers and tweens" in `packages/scene/README.md`).

For a backend completion fence, use `deferFixedStep(world, completion)` only
inside an update-driven `FixedUpdate` with `catchUp: 'substeps'`. Adopt the
backend result before resolving. ECS retains the remaining systems, commands
and original catch-up budget; rejection or poison aborts retained commands
without retrying partial work. Keep the system synchronous and retain no
borrowed query or arena view across that boundary. `World.run` and aggregate
catch-up do not support deferral. See [the ECS scheduling contract](../../packages/ecs/README.md#schedules-time-and-resources).

## Scope failures and Result handling

Every schedule mutation, `world.update` and `world.run(token)` returns `Result`. Switch on `result.error.code` (for example `'schedule-scope-mismatch'`) and read `result.error.hint` / `result.error.detail`.

`'schedule-scope-mismatch'` means a referenced system, set, or fixed anchor belongs to another schedule. Keep dependent systems and sets in the same scope. Running a valid empty domain succeeds without work.

## Numeric workspace lifetime

Use `world.frameArena.alloc(TypedArrayConstructor, count)` for synchronous
scratch inside `update`/`run`; initialize the elements read. It survives fixed
ticks and command drains, then expires on outer scope close. Group contiguous
synchronous domain runs with `withFrameArena`; never carry scratch across await,
yield, transport, snapshots or GPU completion.
Returning a Promise/iterator from a system or scope poisons the World; schedule
suspended work through its existing owner instead.

For system-owned cross-frame numeric buffers, use `world.buffers.alloc`,
`view`, `resize` and `release`. Bind release to the real plugin owner. Borrow a
lease for an independently completing reader; owner release retires storage,
and the last lease return permits reuse. Resize requires no active leases.
Public grants never revive with raw slot reuse. Components retain their schema
and World write paths. Read the [ECS memory contract](../../packages/ecs/README.md#numeric-memory-services)
for budgets, trim, borrowed-view limits and observation coverage.

## Query model

`world.query(descriptor)` is the only query constructor. It returns `Result<Query, QueryCreationError>`.

| Role | Meaning | Row access |
|:--|:--|:--|
| `read` | required data, immutable intent | `row.get(Component)` |
| `write` | required data, mutation intent | `row.mut(Component)` |
| `optional` | data may be absent | `row.get(Component)` returns value or `undefined` |
| `with` / `without` | presence-only filter | no data access |
| `changed` / `added` | query-owned observation filter | no extra data permission |

`for...of query` is canonical (`world.query({ read: [...], with: [...] }).unwrap()` — see [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts)). A yielded `QueryRow` is transient; consume it in the loop and retain `row.entity` when later work needs identity. Structural mutation invalidates active iteration with a structured ECS error.

Use `query.spans()` only for dense, table-only descriptors. It rejects optional
data and sparse components with `query-span-unavailable`; `changed` and `added`
filters are supported and yield only matching contiguous runs. Span columns
are zero-copy transient TypedArray views and become invalid after a structure
epoch change.

For a read-only query with sparse membership or optional numeric data, use
`query.batches().unwrap()`. Each batch exposes original physical columns through
`read(Component, field)` and `stride(Component, field)`. A `range` batch uses
`start <= row < end`; an `indexed` batch uses the valid `rows[0..count)` prefix.
Index entities and columns with the physical row. Resolve optional columns once
per batch; `undefined` means absent, while zero remains a value. Current batches
reject write and changed/added descriptors explicitly. Keep their existing row,
span or projection routes. Read/index arrays are borrowed, and structural
mutation inside the raw loop is prohibited. Retained Query validation removes
repeated setup allocation; traversal/batch allocation remains.

Relationship sources remain writable through `World.set` and row mutation so
the ECS owner can update the source, materialized target list, and backpointer
together. Relationship targets are read-only projections. Numeric writable
spans and the internal derived writer reject only relationship source/target
fields that appear in the descriptor's write set; a relationship input listed
only in `read` remains eligible (Scene reads `ChildOf` while writing
`GlobalTransform`). Use a row or World source write for relationship changes.
Liveness, cycle, capacity, version, and epoch failures are reported at the
owner boundary before relationship facts are committed. For dense numeric loops over contiguous TypedArray columns, iterate `query.spans().unwrap()` and index `span.mut(Component).<field>` / `span.get(Component).<field>` up to `span.length`.

For pairwise work, collect handles with `Array.from(query, (row) => row.entity)`
and traverse pairs with indices `i < j` in the owning system.

## Storage choice

`defineComponent` uses table storage unless the token explicitly declares a zero-field sparse tag via `{ storage: 'sparse' }` (e.g. `defineComponent('Selected', {}, { storage: 'sparse' })`).

Use table storage for every data component and for stable identity tags. Use sparse only for frequently flipped membership. Sparse tags still participate in Archetype identity, hooks, cardinality, scene round-trip, inspection, and ordinary row queries, but Archetypes that differ only by sparse membership share the same physical Table.

Sparse tags have no fields, so they belong in `with`, `without`, `changed`, or `added`, never `read`, `write`, or `optional`. A sparse predicate makes `query.spans()` return `query-span-unavailable` with reason `sparse-component`; use read-only numeric batches when eligible, or row iteration for semantic/writable/temporal access. A writable relationship source or target makes both `query.spans()` and the internal derived writer return `query-span-unavailable` with reason `relationship-component`; route source changes through `World.set`, `row.mut`, or structural commands so the materialized mirror stays atomic. `Disabled` is always a table tag.

### Array fields: replace or write a range

`World.set` replaces an `array<T>` field as one value (O(length)). To change a few elements of a large array, such as moving one row of `Instances.transforms`, write the window in place with `world.setArrayRange(entity, Instances, 'transforms', row * 16, matrix).unwrap()`.

The length never changes (resize with `set`). An out-of-range window or a non-array field returns `array-range-out-of-bounds` with no mutation. Consumers read `readArrayRangesChangedSince(world, entity, component, field, since)` from `@forgeax/engine/ecs/projection`: merged element ranges after an epoch, or `'whole'` when the history cannot prove them. The renderer uses it so a moved instance row costs O(1) instead of O(N). A write covering the whole field reports `'whole'` and keeps no range history.

For O(changes) loops over many entities, prefer `setArrayRange` or a scalar `set` for hot writes, and use a sparse tag, not a table tag, for membership that flips every frame.

## Required components

Declare intrinsic structural dependencies once on the component schema via `{ requires: [GlobalTransform] }` in `defineComponent(name, schema, { requires })`.

`World.spawn`, `World.addComponent`, and deferred `Commands` materialization
expand `requires` transitively at the structural boundary. Explicit data for a
required component wins; missing identities are appended once. This is generic
ECS behavior, so scene/import helpers rely on it and systems skip per-frame repair scans. Removing a requirement does not cascade;
an owner that does so explicitly gets the owning domain's structured invariant
error on the next use.

## Systems and structural mutation

Systems receive the owning `World`, a tuple of persistent Query objects, and deferred `Commands`. Use `commands` (`commands.despawn(row.entity)`, `commands.spawn({ component, data }, ...)`) for structural changes; the schedule validates the batch and flushes commands at defined boundaries. See [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts).

For a generic exclusive relationship, the direct convenience signature passes
the relationship component and its declared source-field data explicitly:
`world.reparent(child, newParent, RelationshipSource, sourceData)`.
`sourceData` must set that schema's source field to `newParent`; the
relationship component and its source-field data are required. The same owner
path is also reached by `world.set(child, RelationshipSource, data)` or an
exclusive `addComponent`.

Expected command/preparation failures leave the World healthy and can be
retried after correcting the input. An unknown exception after a row or
derived range may have been written poisons the World; stop using that World
and let `app.execution.rebuild()` create the replacement rather than retrying
the old identity.

For component schema, storage, relationship, reflection, and errors, read [`packages/ecs/README.md`](../../packages/ecs/README.md). Scheduling is token-first and query construction has one entry; no compatibility overload exists.

## Visibility inspection quick start

Query `Visibility` (`row.get(Visibility).state`) and compute effective hierarchy visibility with `resolveVisibility(world).effective(entity)` from `@forgeax/engine/render` (see [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts)).

| Observation | Read from | Do not infer |
|:--|:--|:--|
| Current | `QueryRow.get` and `Visibility.state` | Final render participation |
| Effective | `resolveVisibility(world)` | Camera or picking state |
| Invalid write | `Result.error.code`, `.expected`, `.hint`, `.detail` | A message-only failure |

If a write fails, use the reflected enum labels to choose a valid value and
retry `world.set`. If effective resolution reports hierarchy diagnostics, repair
the scene relation before retrying. The app host only transports JSON-safe
reflection; ECS remains the component owner.

Out of scope: renderer culling, camera, picking, app lifecycle, assets, and VFX
shadow policy. Route each question to its owning package skill.

## Mobility declaration

`Mobility { kind }` (`MobilityKindValue.static` / `stationary` / `movable` from `@forgeax/engine/scene`) declares whether an entity
moves; absent means movable. Write `static` for placed level geometry that
never moves, leave runtime spawns movable, and observe violations with `subscribeMobilityDiagnostics((world, diagnostic) => ...)` (see [`ecs-basics.ts`](../../packages/engine/examples/ecs-basics.ts)).

| Code | Cause | Repair |
|:--|:--|:--|
| `mobility-static-moved` | `Transform` of a `static` entity changed after its declaring frame | Declare `movable` (rendering stays correct meanwhile) |
| `mobility-invalid-kind` | `stationary` on a `MeshFilter` entity (lights only) | Use `static` or `movable` |
| `mobility-physics-conflict` | `static` with `RigidBody` `dynamic`/`kinematic` | Declare `movable`, or make the body `static` |

Each diagnostic is reported once per `(World, code, entity)` and carries
`detail.entity` plus `detail.sceneEntityRef` for authored scene members.
`Mobility` and `RigidBody` never derive each other. Details:
`packages/scene/README.md` §Mobility.

## Render capture authoring boundary

`CubeCamera` and `ReflectionProbe` are ECS authoring facts paired with
`Transform`; they carry update intent, bounds, and stable revisions, not GPU
resources. The render owner derives six face cameras, target generations,
bounded PMREM work, material selection, and recovery from those facts. Keep
target/source/readback tokens and `FrameReceipt` observation in the Renderer
contract rather than adding them to World components.

## Resource identity

Declare `const Score = defineResource<number>('Score')` once in the owner module.
Use `world.insertResource(Score, 0)` and `world.getResource(Score)`; the token determines
its value type. Pass resource and system objects directly. Keep their names for diagnostics.
Use exported SystemSet objects for ordering against systems produced by per-World factories.

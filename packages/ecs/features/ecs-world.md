# ECS World, Components & Schedules

## Overview

`@forgeax/engine/ecs` is an archetype-based SoA Entity Component System storing typed components, singleton resources, relationships, and ordered schedules (`Update` for variable-rate frame logic, `FixedUpdate` for deterministic fixed-step simulation, and custom `defineSchedule` tokens for non-simulation domains).

## Minimal Usage

```ts
import {
  defineComponent,
  defineSystem,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  World,
} from '@forgeax/engine/ecs';

const Velocity = defineComponent('Velocity', { x: 'f32', y: 'f32', z: 'f32' });
const Position = defineComponent('Position', { x: 'f32', y: 'f32', z: 'f32' });

const world = new World({ time: { fixedDeltaSeconds: 1 / 60 } });
const entity: EntityHandle = world
  .spawn(
    { component: Position, data: { x: 0, y: 0, z: 0 } },
    { component: Velocity, data: { x: 1, y: 0, z: 0 } },
  )
  .unwrap();

const integrate = defineSystem({
  name: 'game/integrate',
  queries: [{ read: [Velocity], write: [Position] }],
  fn: (w, [query]) => {
    const dt = w.getResource(FixedTime).unwrap().delta;
    for (const row of query) {
      const v = row.get(Velocity);
      const p = row.mut(Position);
      p.x += v.x * dt;
    }
  },
});

world.addSystem(FixedUpdate, integrate).unwrap();
world.update(1 / 60).unwrap();
```

## Parameters & Defaults

| Concept / API | Behavior & Defaults | Guidance |
|:--|:--|:--|
| `defineComponent(name, schema, opts?)` | Table storage by default; `{ storage: 'sparse' }` for zero-field frequently toggled tags; `{ requires: [...] }` for transitive required components | Use table storage for all data components; sparse tags belong only in `with`/`without`/`changed`/`added` |
| `defineResource<T>(name)` | Typed singleton resource token (`world.insertResource` / `world.getResource`) | `Time` (`delta`, `elapsed`, `maxDeltaSeconds`) and `FixedTime` (`delta`, `tick`, `droppedSeconds`, `droppedUpdates`) are World-owned |
| `world.query(descriptor)` | Roles: `read` (`row.get`), `write` (`row.mut`), `optional`, `with`/`without`, `changed`/`added` | Use `for...of query` or zero-alloc `query.forEach(row => ...)` for rows; `query.spans()` for dense table-only TypedArray loops; `query.batches()` for read-only sparse/optional numeric columns |
| `Update` / `FixedUpdate` / `defineSystemSet` | Token-first schedule registration (`world.addSystem`, `removeSystem`, `replaceSystem`) | Use `before`/`after` tokens within the same schedule; cross-schedule refs return `schedule-scope-mismatch` |
| `Commands` (3rd system arg) | Deferred `commands.spawn` / `despawn` / `addComponent` flushed at schedule boundaries | Never mutate structure directly while iterating a query |
| `createWorldScope(world)` | Scoped lifetime (`scope.spawn`, `adopt`, `addSystem`, `insertResource`, `defer`, `close`) | Clean teardown for runs, levels, or gameplay phases (`packages/engine/examples/state-machine.ts`) |
| `world.setArrayRange(e, Comp, field, offset, data)` | O(window) in-place partial write for `array<T>` fields (e.g. `Instances.transforms`) | Avoids O(N) full-array copies; renderer consumes merged dirty ranges automatically |
| `world.frameArena` / `world.buffers` | Synchronous frame scratch vs cross-frame leased numeric buffers | Never retain `frameArena` slices across `await` or frame boundaries |
| `Disabled` component | Excludes entity from ordinary queries without removing relationships | Keep participating descendants under participating `Transform` ancestors |
| `defineSharedKernel` (`@forgeax/engine/ecs/shared`) | Parallel worker numeric kernels over `QuerySpan[]` when `World({ storage: 'shared' })` | Eligible for pure numeric table columns only; no DOM/GPU/object/structural writes |

## Limits & Diagnostics

- **Read vs write access**: `row.get(Component)` is read-only; mutate fields via `row.mut(Component)` or `world.set(...)`. After in-place TypedArray mutations on components like `Transform`, call `world.markComponentChanged(entity, Transform)` in split-worker mode.
- **Transient views**: `QueryRow` and `query.spans()` views are invalidated by any structural epoch change; store `row.entity` handles across frames.
- **Error recovery**: Expected schedule/command failures return structured `Result` errors and leave `World` healthy. An unknown exception mid-write poisons the `World`; recover via `app.execution.rebuild()`.
- See compiled example `packages/engine/examples/ecs-basics.ts` and `packages/ecs/README.md`.

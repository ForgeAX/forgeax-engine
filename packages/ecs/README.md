# `@forgeax/engine-ecs`

Archetype Entity Component System (`World`, `defineComponent`, `defineSystem`, typed resources, events, queries, schedules, and `WorldReplica` delta replication) powering all ForgeAX simulation and render worlds.

## Feature Documentation

- [ECS World, Components & Schedules](features/ecs-world.md) (`core.ecs`)
- Consumer guide: [ECS Skill](features/ecs-world.md)

## Package Responsibility

- Stores entity components in dense typed SoA columns with generation-checked `EntityHandle`s and structured `Result<T, EcsError>` mutation/query errors.
- Supports `WorldReplica` / `createWorldReplicaSource` for zero-live-object delta synchronization between engine and render workers.

## Schema Vocabulary Quick-Ref

| Field vocabulary | Semantics | Example |
|:--|:--|:--|
| `'f32'`, `'f64'`, `'i32'`, `'u32'`, `'bool'` | Typed numeric / boolean columns | `{ type: 'f32', default: 0 }` |
| `'string'` | Managed string column | `Name { value: 'string' }` |
| `'array<T,N>'` | Fixed-length numeric/entity array (`FixedArrayView`) | `{ type: 'array<f32, 3>' }` |
| `'array<T>'` | Variable-length array (`VarArrayView`) | `Children { entities: 'array<entity>' }`, `Instances { transforms: 'array<f32>' }` |
| `'entity'`, `'shared<T>'` | Remapped entity / shared ref handles | Replicated safely by `WorldReplica` |

## Schedules, time, and resources

- Built-in schedules (`FixedUpdate`, `Update`, `PostUpdate`) execute systems in deterministic registered order.
- Singleton state (such as `Time`, `ActiveCamera`, input snapshots) lives in typed `World` resources via `defineResource` / `insertResource` / `getResource`.

## Numeric memory services

- `FrameArena`, `OwnedBuffers`, and `BufferLease` provide bounded, zero-GC-churn temporary and owned typed-array storage for hot-path systems and kernels.

## Physical numeric batches

- `query.batches()` and `query.spans()` expose contiguous physical numeric columns directly for tight SIMD/WASM/kernel loops with zero per-entity object allocation.

## Verification

- `pnpm --filter @forgeax/engine-ecs test`
- `pnpm check:ecs-iteration`

# `@forgeax/engine-scene`

Scene hierarchy, `Transform` / `GlobalTransform` propagation, `Children` / `Parent` relationships, visibility inheritance, camera rigs, prefab spawning, timers/tweens, and keyed `SceneAsset` instantiation.

## Feature Documentation

- [ECS World, Components & Schedules](../ecs/features/ecs-world.md) (`core.ecs`)
- [Standard Render Pipeline & Cameras](../render/features/standard-pipeline.md) (`rendering.pipeline`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Package Responsibility

- Owns `Transform`, `GlobalTransform`, `propagateTransforms`, hierarchy relationships, mobility flags, visibility inheritance, and scene-graph instantiation from cooked `SceneAsset` definitions.
- Separates simulation transforms from presentation poses so interpolated rendering never corrupts deterministic simulation state.
- Owns saved water instance/anchor metadata and publication fences for loaded scenes.

## Explicit instance field writes

- `Instances` component fields (`transforms`, bounds, counts) are mutated through explicit ECS writes or typed numeric workspaces rather than hidden shadow arrays; dirty ranges propagate directly to render publication without full-scene scans.

## Contracts & Boundaries

- **Authored transform & mobility**: Static vs. dynamic mobility controls transform propagation work; hierarchies update in topological parent-before-child order.
- **Visibility hierarchy**: Effective visibility resolves down parent chains (`inherited`, `hidden`, `visible`) as a single authority consumed by rendering and picking.
- **Prefabs & `SceneAsset`**: Keyed scene spawning creates deterministic entity subtrees and cleans up cleanly on despawn.

## Verification

- `pnpm --filter @forgeax/engine-scene test`

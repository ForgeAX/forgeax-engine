# `@forgeax/engine-runtime`

Worker-capable runtime host bridging ECS Worlds, `AssetRegistry` publication, `RenderPublication` delta encoding/decoding, `WorldReplica` reception, picking, and `createRenderer` assembly.

## Feature Documentation

- [Standard Render Pipeline & Cameras](../render/features/standard-pipeline.md) (`rendering.pipeline`)
- [App Host & Plugin Assembly](../app/features/app-runtime.md) (`core.app`)
- [ECS World, Components & Schedules](../ecs/features/ecs-world.md) (`core.ecs`)

## Package Responsibility

- Owns `createRenderPublisher`, `encodeRenderPublication`, `decodeRenderPublication`, `applyReceivedScene`, `createReceivedReplica`, and asset/mesh/shader residency synchronization across local and Worker render threads.
- Replicates ECS components (`RENDER_WORLD_COMPONENTS`), transforms, `ActiveCamera { entity, viewEntity }`, `Children { entities: 'array<entity>' }`, and `Instances { transforms: 'array<f32>' }` cleanly into the render World without transferring live JS objects.
- Publishes camera `LocalExposure` values and removal to the Render Worker. The receiver resolves each `LOCAL_EXPOSURE_INHERIT` contrast scale against the applied view quality, so switching tiers does not require a camera edit.
- Owns screen-to-entity and triangle picking (`@forgeax/engine/runtime/picking`) and backend capability selection.

## GPU-driven PBR / Shadow / Skin navigation

- Published mesh buffers, skin joint palettes, material slots, and light/shadow inputs flow through one unified publication contract so rigid, skinned, instanced, forward, and deferred passes consume identical world-space data on both local and Worker renderers.
- Naming rules: public symbols use descriptive domain nouns (`RenderPublication`, `ReceivedAssetTable`, `PublishedMeshResidency`); avoid ambiguous abbreviations or parallel compatibility copies.

## Contracts & Boundaries

- The display draw freezes the render host's selected, unjittered camera for picking. Its pose, projection and far plane come from the same view. Offscreen draws cannot replace this snapshot. A frame with no backing render targets or pending readbacks or snapshots skips offscreen planning and still evaluates display views.
- **Single authority**: Simulation World owns gameplay mutations; render World owns GPU residency and advances frame history only after accepted submission.
- **Public recovery sequence**: Expected runtime and renderer failures return structured `Result` errors with closed codes and typed `detail` payloads (such as `RenderPublicationError`). Inspect readiness via `inspect()`, repair the named owner, and retry the same request without exposing internal graph, device, or submission state.

## Verification

- `pnpm --filter @forgeax/engine-runtime test`
- `pnpm check:runtime-boundaries` and `pnpm check:runtime-boundaries:dist`

Camera `Outline` selection is part of the standard render publication. Entity references are translated to replica handles during scene application. Removing the component clears the receiver's selection on the next accepted update.

# Entity, Triangle & Vertex Picking

## Overview

`@forgeax/engine/runtime/picking` provides screen-space pointer targeting (`Pickable` + `PointerTargets`) and exact ray/triangle/vertex picking (`pick`, `pickTriangle`, `pickVertex`, `pickVertexOnEntity`) against resolved `GlobalTransform.world` poses and CPU mesh geometry.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { pick, Pickable, pickVertex, PointerTargets, PointerTargetSet } from '@forgeax/engine/runtime/picking';

const world = new World();
void [world, pick, Pickable, pickVertex, PointerTargets, PointerTargetSet];
```

## Parameters & Defaults

| API / Component | Signature / Form | Semantics |
|:--|:--|:--|
| `Pickable` + `PointerTargets` | Component + Resource (system ordered `after: [PointerTargetSet]`) | Reports per-pointer `entity`, `held`, and one-frame edges `entered`, `left`, `pressed`, `released`, `clicked` |
| `pick(world, camera, sx, sy, vpW, vpH)` | Broad-phase / entity ray pick | Returns nearest `PickHit` using world AABBs and geometry |
| `pickTriangle(world, camera, sx, sy, vpW, vpH)` | Exact triangle intersection | Returns hit triangle or `{ status: 'unavailable', reason: 'cpu-geometry-unavailable' }` |
| `pickVertexOnEntity(w, cam, sx, sy, vpW, vpH, e, opts?)` | `VertexHit \| undefined` (or `VertexHit[]` with `{ limit }`) | Nearest vertex ordered by ascending `screenDist` (also reports `worldDist`, `worldPos`, `deformed`) |
| `pickVertex(w, cam, sx, sy, vpW, vpH, opts?)` | Scene-wide vertex pick | Broad-phase AABB filter then per-entity vertex query; excludes behind-camera vertices |
| `viewportToWorld` | Screen-to-world ray helper | Converts canvas pixel coordinates through the active camera |

## Limits & Diagnostics

- **CPU geometry requirement**: Loading a scene with `{ usage: 'render' }` (the `game-3d` template default) releases CPU vertex/index buffers after GPU upload, causing `pickTriangle` to return `cpu-geometry-unavailable` and `pickVertex` to return no hits. Load pickable meshes with default usage.
- **Transform propagation**: Run `propagateTransforms(world)` before calling `pick` / `pickVertex` directly; newly spawned entities retain identity `GlobalTransform` until propagated.
- **Cursor-aimed games**: Disable pointer lock (`gameHost.setPointerLockAllowed(false)`) when using `PointerTargets` hover/click, because a locked cursor points at nothing.
- **Deformation scope**: Vertex/triangle queries share CPU Morph-then-Skin projection (propagate joints first); custom WGSL vertex displacement and alpha cutout are not reconstructed on CPU.
- See compiled example `packages/engine/examples/math-picking.ts` and `packages/runtime/src/picking/README.md`.

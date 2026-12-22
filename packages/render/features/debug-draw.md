# Immediate-Mode Debug Draw

## Overview

`@forgeax/engine/render/debug-draw` stages immediate-mode 3D wireframe overlays (`line`, `sphere`, `aabb`, `frustum`, `arrow`, `axes`) directly onto a CPU-only `DebugDrawSource` (`app.debugDraw`) without creating ECS entities. The renderer draws staged vertices once per frame after tone mapping and clears the batch for the next frame.

## Minimal Usage

```ts
import { vec3 } from '@forgeax/engine/math';
import { createDebugDrawSource } from '@forgeax/engine/render/debug-draw';

// In a browser/App game, use `app.debugDraw` (attached automatically by `createApp`).
const debugDraw = createDebugDrawSource();
debugDraw.line(vec3.create(0, 0, 0), vec3.create(0, 2, 0), [1, 0, 0, 1]);
debugDraw.sphere(vec3.create(0, 1, 0), 0.5, [0, 1, 0, 1], 16);
```

## Parameters & Defaults

| Method | Vertices Staged | Notes |
|:--|:--|:--|
| `line(a, b, color)` | `2` | `ColorLike` accepts `[r, g, b, a?]`, `Float32Array`, or branded `Color` |
| `sphere(center, radius, color, segments?)` | `6 * segments` (default `segments = 16`: 96) | 3 orthogonal rings |
| `aabb(min, max, color)` | `24` | 12 wireframe box edges |
| `frustum(viewProj, color)` | `24` | Unprojects NDC corners from combined view-projection matrix |
| `arrow(start, end, color, tipLength?)` | `10` | Shaft + directional arrowhead |
| `axes(worldMat, length)` | `30` | RGB local XYZ basis arrows from a 4×4 matrix |

## Limits & Diagnostics

- **Immediate mode**: Shapes persist for one frame only; re-stage every frame the overlay should remain visible.
- **Depth & capacity**: Drawn with read-only scene depth (`less-equal`) so opaque geometry occludes lines behind it. Staging grows dynamically from `1024` up to `1,000,000` vertices; overflow keeps what fits and warns once.
- **Scope**: Use `debugDraw` for gameplay overlays (colliders, rays, paths) and `forgeax rhi` (`tooling.rhi-debug.capture`) for GPU pass/binding/shader debugging.
- See `packages/engine/examples/debug-draw.ts` and `packages/render/src/debug-draw/README.md`.

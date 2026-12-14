---
name: forgeax-engine-debug-draw
description: >-
  ForgeAX immediate-mode debug geometry. Use when visualizing positions, colliders,
  frustums, axes, or radii without creating ECS entities.
---

# forgeax-engine-debug-draw

[Simplified Chinese](SKILL.zh-CN.md)

> debug-draw visualizes gameplay facts: `app.debugDraw.line(a, b, RED)` draws wire geometry in the final frame without ECS entities, components or systems. GPU recording and frame analysis use [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).

## Mental model

- Shape calls (`line` / `sphere` / `aabb` / `frustum` / `arrow` / `axes`) stage vertices in a CPU-only `DebugDrawSource`.
- The renderer takes the staged batch once per frame, draws it over the scene after tone mapping, and the source starts the next frame empty.
- Nothing persists: omit a shape call and it is gone from the next frame.
- Consolidated into `packages/render/src/debug-draw` (`@forgeax/engine/render/debug-draw` / `@forgeax/engine-render`): `DebugDrawSource` stages CPU-only vertices using `@forgeax/engine/math`, and the renderer owns every GPU object with no device-level entry and no manual flush.

## Use

`createApp` attaches `app.debugDraw` automatically. Call `line`, `sphere`, `aabb`, `frustum`, `arrow`, or `axes` from any update system using `vec3.create(...)` / `Mat4` from `@forgeax/engine/math` and `[r, g, b, a]` colors — no manual flush is needed. `app.debugDraw` belongs to the App and `app.dispose()` destroys it. See the compiled example in [`debug-draw.ts`](../../packages/engine/examples/debug-draw.ts).

## Quick reference

| API | Vertices |
|:--|:--|
| `line(a, b, color)` | 2 |
| `sphere(center, radius, color, segments?)` | $3 \times 2 \times \text{segments}$ (default 16: 96) |
| `aabb(min, max, color)` | 24 |
| `frustum(viewProj, color)` | 24 |
| `arrow(start, end, color, tipLength?)` | 10 |
| `axes(worldMat, length)` | 30 |

`ColorLike` accepts `[r, g, b, a?]` tuples, `Float32Array`, or a branded `Color`.

- **Depth**: drawn with scene depth read-only and the `less-equal` comparison, so opaque geometry in front hides the lines.
- **Capacity**: staging starts at 1024 vertices and doubles up to 1,000,000. A frame over the bound keeps what fits, discards the rest and warns once; the next frame is unaffected.

## Pitfalls

- **Spawning mesh entities for debug lines**: they outlive the frame and leave stale geometry. Stage shapes instead.
- **Staging once**: immediate mode means every visible frame stages its shapes again.
- **Expecting an error after destroy**: shape calls stage nothing and warn once.
- **Confusing debug-draw and rhi-debug**: one draws gameplay overlays, the other records GPU calls.
- **Large `segments`**: 10,000 segments are 60,000 vertices per sphere; staging grows but the frame still completes.

## Further reading

- Contract and ownership: [`packages/render/src/debug-draw/README.md`](../../packages/render/src/debug-draw/README.md).

# @forgeax/engine-render/debug-draw

> Immediate-mode debug visualization: one call per shape per frame (`line` / `sphere` / `aabb` / `frustum` / `arrow` / `axes`), drawn as a wireframe overlay on the scene. No ECS entity, no component registration, no shader manifest.

## Quickstart

```ts
import { createApp } from '@forgeax/engine-app';

const app = (await createApp(canvas)).unwrap();
// In an Update system, every frame the shape should be visible:
app.debugDraw.line([0, 0, 0], [1, 1, 1], [1, 0, 0, 1]); // red line
app.debugDraw.sphere([0, 0, 0], 1, [0, 1, 0, 1]); // green sphere
app.debugDraw.aabb([-1, -1, -1], [1, 1, 1], [0, 0, 1, 1]);
app.debugDraw.frustum(cameraViewProj, [1, 1, 0, 1]);
```

All shapes are line-list wireframe. Nothing persists: a shape that is not staged again is gone from the next frame.

## Ownership

This entry is CPU-only and depends on `@forgeax/engine-math` alone. A `DebugDrawSource` stages vertices; the renderer owns every GPU object and draws them.

| Owner | Responsibility |
|:--|:--|
| `@forgeax/engine/render/debug-draw` | Shape generation, staging, capacity and the overlay WGSL (`DEBUG_OVERLAY_SHADER`) |
| `engine-app` | Creates one source per App, exposes it as `app.debugDraw`, destroys it with the App |
| `engine-render` / `engine-render-kernel` | Take the source once per frame (`take()`), upload it, and draw it into the scene colour target with scene depth attached read-only |

Geometry belongs to the frame that staged it: `take()` hands the batch over and empties the source, and a frame that never reaches a renderer calls `discard()` instead of accumulating. The overlay is drawn after tone mapping, so its colours reach the screen unchanged.

`createDebugDrawSource(options)` is the constructor used by hosts that bind a source themselves:

| Option | Default | Purpose |
|:--|:--|:--|
| `initialVertexCapacity` | `1024` | Initial staging capacity in vertices |
| `maxVertexCapacity` | `1_000_000` | Hard bound on vertices per frame |

## Shape API

Colours accept `ColorLike`: an `[r, g, b, a?]` tuple, a `Float32Array`, or a branded `Color` from `@forgeax/engine-math`.

| Method | Vertices | Notes |
|:--|:--|:--|
| `line(a, b, color)` | 2 | One segment |
| `sphere(center, radius, color, segments?)` | $3 \times 2 \times \text{segments}$ | Three orthogonal great circles; `segments` defaults to 16 (96 vertices) |
| `aabb(min, max, color)` | 24 | 12 edges |
| `frustum(viewProj, color)` | 24 | 12 edges between the 8 corners of the view-projection; a near-singular matrix warns and stages nothing |
| `arrow(start, end, color, tipLength?)` | 10 | Body plus a 4-line head at `end`; `tipLength` defaults to `\|end - start\| / 10`; a zero-length arrow stages only the body |
| `axes(worldMat, length)` | 30 | The matrix's local frame as three arrows: X red, Y green, Z blue |

## Depth

The renderer draws the overlay with scene depth attached and depth writes off. The default comparison is `less-equal` (nearer or equal, in the Engine's Reverse-Z convention), so lines behind opaque geometry are hidden. A host that binds the source itself can select `always` to draw on top of everything.

## Capacity

Staging starts at `initialVertexCapacity` and doubles when a frame needs more, up to `maxVertexCapacity`. A frame that would exceed the bound keeps the vertices that fit, discards the rest, warns once for that frame, and marks its batch `truncated`. The next frame starts empty and unmarked.

```ts
import { INITIAL_VERTEX_CAPACITY, MAX_VERTEX_CAPACITY, VERTEX_STRIDE_BYTES } from '@forgeax/engine-render/debug-draw';
// 1024, 1_000_000, 16 (12 B position float32x3 + 4 B colour unorm8x4)
```

## Lifetime

`app.debugDraw` belongs to the App; `app.dispose()` destroys it. After `destroy()`, shape calls stage nothing and warn once, and `take()` returns `null`.

## Not RHI Debug

`@forgeax/engine/render/debug-draw` draws gameplay facts on screen (positions, colliders, frusta). `@forgeax/engine-rhi-debug` records and inspects what crossed the GPU API boundary. They share a word and nothing else.

## Proof

- Staging, shapes and capacity: `packages/render/src/debug-draw/__tests__/`.
- Drawn pixels, empty frames, both depth comparisons, and truncation with recovery: `packages/runtime/src/__tests__/debug-draw-kernel-overlay.browser.test.ts`.
- 60-frame smoke on Dawn and the browser App path: `apps/hello/debug-draw/scripts/`.

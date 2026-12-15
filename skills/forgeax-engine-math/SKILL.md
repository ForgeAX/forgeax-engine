---
name: forgeax-engine-math
description: >-
  ForgeAX allocation-explicit vector, matrix, quaternion, color, and picking math. Use when
  computing transforms, reading world pose, converting color, projecting, or casting rays.
---

# forgeax-engine-math

[Simplified Chinese](SKILL.zh-CN.md)

> Pure functions, out-parameter-first, SoA-friendly math. Functions that write output storage require an explicit `out` to reuse caller-owned buffers. Returning the same `out` is allowed; optional/default output allocation is forbidden. Covers `@forgeax/engine/math`.

## Mental model

Namespaces (`vec3` / `mat4` / `quat` / `color` ...) group pure functions with `out` first: `vec3.add(out, a, b)` writes and returns `out`, allowing buffer reuse without GC. A common task is reading an entity's world pose: `GlobalTransform.world` is a derived column-major mat4 of 16 floats, updated every frame. Author local TRS; let the engine derive world transforms. Read position and basis vectors with `mat4.getTranslation/getForward/getUp/getRight` instead of unpacking matrices. Conversely, `screenToRay` constructs a world ray from screen coordinates and view/projection matrices.

## Core API quick reference

| Namespace / function | Form | Purpose |
|:--|:--|:--|
| `vec3.add/sub/scale/cross/normalize/lerp(out, ...)` | out-param | Vector operations (`vec2`/`vec4` follow the same pattern). |
| `vec3.smoothDamp(out, current, target, decayRate, dt)` | `=> Vec3` | Frame-rate-independent exponential smoothing: `lerp(current, target, 1−exp(−decayRate·dt))`, equivalent to Bevy `Vec3::smooth_nudge` / Three.js `MathUtils.damp`; also available for `vec2`/`vec4`. Do not use `lerp(p, target, rate·dt)` for tracking: it varies between 30/60 fps and overshoots when `rate·dt>1`. |
| `vec3.catmullRom(out, p0, p1, p2, p3, t)` | `=> Vec3` | Catmull-Rom spline sampling through control points, tension 0.5: `t=0` selects `p1`, `t=1` selects `p2`; `p0`/`p3` determine endpoint tangents. Uniform mode, equivalent to Bevy `CubicCardinalSpline::new_catmull_rom` / Three.js explicit `catmullrom`; Three.js defaults to centripetal; also available for `vec2`. Use for camera/animation paths and procedural curves instead of hand-written cubic matrices. Slide a four-point window `[pts[i-1..i+2]]` along the polyline. |
| `mat4.multiply/invert/lookAt/perspective/compose(out, ...)` | out-param | Matrix operations. |
| `mat4.getTranslation(out, m)` | `=> Vec3` | Read position from world mat4 column 3. |
| `mat4.getForward/getUp/getRight(out, m)` | `=> Vec3` | Read basis vectors; forward is -Z. |
| `mat4.unproject(out, ndcPoint, invVP)` | `=> Vec3` | NDC to world coordinates. |
| `quat.fromEuler/slerp/multiply/transformVec3(out, ...)` | out-param | Rotation. |
| `quat.fromLookAt(out, eye, target, up)` | `=> Quat` | Orientation quaternion with local -Z toward target; replaces manual `lookAt→invert→mat3→fromRotationMatrix` composition. |
| `quat.rotateAxis(out, q, axis, angleRadians)` | `=> Quat` | Incrementally rotate `q` around world `axis` by the angle in radians and renormalize. Use for per-frame spin/animation, like Bevy `Transform::rotate_y`/`rotate_axis`; premultiplying the delta uses world-axis order. Repeated manual `multiply(q, fromAxisAngle(...))` without normalization drifts away from a unit quaternion. |
| `quat.right/up/forward(out, q)` | `=> Vec3` | Local basis vectors expressed in world space: right=q·+X / up=q·+Y / forward=q·−Z. Matches `mat4.getRight/getUp/getForward` and Bevy `Transform::local_x`/`local_y`/`forward`. Use for movement/aiming along local orientation instead of manual `transformVec3(out, q, [0,0,-1])`; unit quaternion input gives unit vectors. |
| `color.srgbToLinear/linearToSrgb/fromHex/toHex` | out-param / value | Color-space conversion. |
| `easing.linear / quadIn / quadOut / quadInOut / cubicIn / cubicOut / cubicInOut / sineInOut / expoOut / backOut / bounceOut / smoothstep / smootherstep / elasticInOut(t)` | `=> number` | Scalar time remapping, clamped to [0,1]. `*In` starts slow, `*Out` ends slow, `backOut` and `elasticInOut` overshoot, like Bevy `EaseFunction`. Scene `Tween` applies one to a component field over a `Timer`. Use for animation/UI/camera transitions instead of hand-written polynomials; `easing` is an extensible namespace. |
| `ray.screenToRay(out, sx, sy, vpW, vpH, view, proj)` | `=> Ray` | Screen coordinates to world ray. |
| `ray.worldToScreen(out, worldPos, viewProj, canvasW, canvasH)` | `=> { onScreen, behind }` | World coordinates to screen pixels; dual of `ray.screenToRay`. |
| `ray.rayAabbIntersects(r, aabb)` | `=> RayAabbResult` | Ray/bounding-box intersection. |
| `ray.rayTriangleIntersects(r, a, b, c)` | `=> RayTriResult` | Double-sided Moller-Trumbore ray/triangle intersection. |
| `mat4.computeViewProj(out, eye, target, up, fov, aspect, near, far)` | `=> Mat4` | Convenience composition: perspective * lookAt, plain numeric parameters, no dependencies. |

> [!NOTE]
> `Transform` stores authored local TRS only; transient `GlobalTransform.world` stores the resolved world matrix, written each frame by `propagateTransforms`. Raw `world.spawn` must attach both components; SceneAsset/mount helpers supply the pair automatically.

## Sample a path by distance

Use `curve3.catmullRom(out, controls, t, { parameterization: 'centripetal' })`
(default) or explicit `uniform` / `chordal`. `closed: true` wraps controls without
a duplicate endpoint. `curve3.catmullRomTangent` supplies the analytic direction.
Build `curve3.arcLengths(new Float32Array(subdivisions + 1), sample)` once, then
sample at `curve3.parameterAtDistance(lengths, travelledDistance)`. Rebuild after
control edits; increase subdivisions until the application's error budget
converges. The caller owns the table; no Scene/animation cache is introduced.

## Read an entity pose

```mermaid
flowchart LR
  T["world.get(e, GlobalTransform).unwrap().world<br/>16 floats, column-major mat4"] --> G["mat4.getTranslation / getForward / getUp / getRight"]
  G --> P["Use position and basis vectors in game logic"]
  S["screenX, screenY + view/proj"] --> R["screenToRay -> Ray"]
  R --> H["rayAabbIntersects -> hit test"]
```

## Usage skeleton

See the compiled end-to-end example in [`math-picking.ts`](../../packages/engine/examples/math-picking.ts), covering `GlobalTransform.world` pose reads (`mat4.getTranslation/getForward/getUp`), reusable out-parameter vector math, `ray.screenToRay` + `ray.rayAabbIntersects`, `mat4.computeViewProj` + `ray.worldToScreen`, and `propagateTransforms` + `pickVertexOnEntity` / `pickVertex`.

> [!NOTE]
> `pickTriangle` and `pickVertex*` read CPU mesh geometry. Loading a scene with `{ usage: 'render' }` (the `game-3d` template default) releases CPU vertex/index buffers after upload, so `pickTriangle` returns `{ status: 'unavailable', reason: 'cpu-geometry-unavailable' }`. Omit `{ usage: 'render' }` or load pickable meshes with default usage.

## worldToScreen: world coordinates to screen pixels

`ray.worldToScreen(out, worldPos, vp, canvasW, canvasH)` is the dual of `ray.screenToRay`: project a world-space 3D point back to screen pixels (see [`math-picking.ts`](../../packages/engine/examples/math-picking.ts)). It computes `mat4 * vec4` internally to preserve pre-division `w`; `projectPoint` discards `w` and cannot be reused.

- **Out parameter**: the first argument is `Vec2`, written with y-down, top-left pixel coordinates: `px = (ndc.x * 0.5 + 0.5) * w`, `py = (1 - (ndc.y * 0.5 + 0.5)) * h`.
- **Plain-data flags**: returns `{ onScreen: boolean, behind: boolean }`. When `behind` is true (`w < 0`), `out` is meaningless; when `!onScreen && !behind`, `out` remains valid for screen-edge clamping.
- **Degenerate canvas**: `canvasW <= 0 || canvasH <= 0` returns `{ onScreen: false, behind: false }`, leaving `out` unchanged.
- **Namespace import**: `import { ray } from '@forgeax/engine/math'; ray.worldToScreen(...)`; symmetric with `ray.screenToRay`.

## computeViewProj: perspective and view composition

`mat4.computeViewProj(out, eye, target, up, fovYRadians, aspect, near, far)` composes `mat4.perspective * mat4.lookAt` using plain numbers and `Vec3Like` arguments without coupling to engine components (see [`math-picking.ts`](../../packages/engine/examples/math-picking.ts)).

- **Out-parameter style**: writes and returns the first argument.
- **Composition**: convenience equivalent of `lookAt` + `perspective` + `multiply`.
- **Typical use**: supply `ray.worldToScreen` for 3D-to-2D projection, without coupling to engine components.

## Screen picking: vertex queries (pickVertex / pickVertexOnEntity)

> Vertex picking queries without editing. Import from `@forgeax/engine/runtime/picking`; it composes `rayTriangleIntersects` and `screenToRay`.

| Function / type | Form | Purpose |
|:--|:--|:--|
| `pickVertexOnEntity(w, cam, sx, sy, vpW, vpH, e)` | `=> VertexHit \| undefined` | Nearest vertex on one entity; omitted `options` returns one hit or `undefined`. |
| `pickVertexOnEntity(w, cam, sx, sy, vpW, vpH, e, { limit })` | `=> VertexHit[]` | With `{ limit: N }`, returns up to N candidates in ascending `screenDist`. |
| `pickVertex(w, cam, sx, sy, vpW, vpH)` | `=> VertexHit \| undefined` | Whole scene: broad-phase AABB filtering, then per-entity `pickVertexOnEntity`; returns the globally nearest hit. |
| `pickVertex(w, cam, sx, sy, vpW, vpH, { limit })` | `=> VertexHit[]` | Whole-scene multiple-candidate mode. |
| `VertexHit` | `{ entity: EntityHandle; vertexIndex: number; worldPos: Vec3Like; screenDist: number; worldDist: number; deformed: boolean }` | `screenDist` is pixel distance; `worldDist` is perpendicular 3D distance to the ray. `worldPos` uses `Vec3Like` to avoid brand casts. |

**Return contract**: omitted `limit` returns `VertexHit | undefined`, supporting safe if-hit narrowing and direct `hit.worldPos` access without casts. With `limit`, returns `VertexHit[]`: empty means miss; a limit above the hit count returns all candidates. TypeScript distinguishes these forms; do not access `hit[0]` or `.length` when `limit` is omitted.

**Ordering**: ascending `screenDist` puts the nearest screen projection first. Use `worldDist` for world-space ordering or weighting. Behind-camera vertices (`behind=true`) are excluded; off-screen vertices in front remain candidates for edge snapping.

**Degenerate input**: skip triangle-strip, line, and point submeshes; only triangle-list participates. Without indices, use successive triples. Skip Uint16Array positions, matching `computeAABB`; exclude NaN/Inf vertices. Empty meshes return `undefined` / `[]`.

**Errors**: reuse `PickError`; the only thrown error is `camera-component-missing`. Missing/empty/degraded vertices return `undefined` / `[]` as recoverable misses without interrupting batch queries. See [`math-picking.ts`](../../packages/engine/examples/math-picking.ts) for `pickVertexOnEntity` and `pickVertex`.

## Pitfalls

- **Out parameters overwrite buffers**: `vec3.add(out, a, b)` writes and returns `out`. `const c = vec3.add(a, a, b)` overwrites `a`; use a separate buffer to preserve it.
- **Column-major layout**: `GlobalTransform.world` matches GPU/WGSL `mat4x4<f32>`; translation is column 3 (`world[12..14]`). A newly spawned `GlobalTransform` with `data: {}` is identity before its first propagation, not uninitialized data.
- **Silent degenerate fallback**: invalid math input (zero-length normalization, perspective division with `w'=0`) falls back to safe values such as `(0,0,0)` without throwing. Callers own guards for hot-path performance; see the README's degenerate-input table.
- **Check `worldToScreen.behind`** before screen-edge clamping: when true, `out` is meaningless and can project behind-camera points into an opposite quadrant.
- **Run `propagateTransforms` before vertex picking**, as with `pick()`. Queries read `GlobalTransform.world` directly without propagation; newly spawned entities otherwise retain identity and yield incorrect `worldPos` without crashing.
- **Current CPU pose only**: vertex and triangle queries share Morph-then-Skin projection. Unavailable vertex poses yield no candidates; use `pickTriangle` for a structured unavailable result. Propagate joints first. Custom shaders, displacement and alpha coverage are not reconstructed.
- For GPU rendering anomalies, see [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).

## Further reading

- Namespace/function quick reference, naming, degenerate-input policy, and NDC projection modes: [`packages/math/README.md`](../../packages/math/README.md).
- Picking (`pick`, `pickTriangle`, `pickVertex`, `pickVertexOnEntity`): [`packages/runtime/src/picking/README.md`](../../packages/runtime/src/picking/README.md).
- Derived `GlobalTransform.world` contract: [`packages/scene/README.md`](../../packages/scene/README.md).

# Vectors, Matrices, Quaternions & Color Math

## Overview

`@forgeax/engine/math` provides pure, allocation-explicit, SoA-friendly vector, matrix, quaternion, spline, easing, color, and ray intersection functions. Functions that write composite outputs require an explicit `out` first parameter so callers reuse pre-allocated buffers without per-frame GC.

## Minimal Usage

```ts
import { color, mat4, quat, ray, vec3 } from '@forgeax/engine/math';

const pos = vec3.create(0, 2, 5);
const forward = vec3.create();
const rot = quat.fromLookAt(quat.create(), pos, vec3.create(0, 1, 0), vec3.create(0, 1, 0));
quat.forward(forward, rot); // local -Z in world space

const linearAlbedo = color.srgbToLinear(color.create(), color.fromHex(color.create(), 0xd9a066));
const vp = mat4.computeViewProj(mat4.create(), pos, [0, 1, 0], [0, 1, 0], Math.PI / 4, 16 / 9, 0.1, 200);
const hitScreen = ray.worldToScreen(new Float32Array(2) as never, [0, 1, 0], vp, 1280, 720);
void [linearAlbedo, hitScreen];
```

## Parameters & Defaults

| Namespace / Function | Signature | Semantics & Intuition |
|:--|:--|:--|
| `vec2` / `vec3` / `vec4` | `add`, `sub`, `scale`, `cross`, `normalize`, `lerp`, `smoothDamp(out, cur, tgt, decay, dt)` | Out-param first; `smoothDamp` uses `1 - exp(-decay * dt)` (frame-rate independent, no overshoot) |
| `quat` | `fromEuler`, `fromLookAt`, `rotateAxis`, `slerp`, `multiply`, `right`/`up`/`forward` | Local forward is `-Z`, right `+X`, up `+Y`; `rotateAxis` increments around world axis and renormalizes |
| `mat4` | `compose`, `multiply`, `invert`, `lookAt`, `perspective`, `computeViewProj`, `getTranslation`/`getForward`/`getUp`/`getRight`, `unproject` | Column-major 16-float layout matching WGSL `mat4x4<f32>` (translation in `m[12..14]`) |
| `color` | `srgbToLinear`, `linearToSrgb`, `fromHex`, `toHex`, `kelvinToLinearRgb` | Convert sRGB hex/UI colors to linear RGB before passing to lights, materials, or fog; `kelvinToLinearRgb(K)` converts Kelvin color temperatures to linear RGB |
| `curve3` | `catmullRom`, `catmullRomTangent`, `arcLengths`, `parameterAtDistance` | Centripetal Catmull-Rom by default (`uniform` / `chordal` optional); build `arcLengths` table once per edit |
| `easing` | `linear`, `quadIn/Out/InOut`, `cubic*`, `sineInOut`, `expoOut`, `backOut`, `bounceOut`, `smoothstep`, `smootherstep`, `elasticInOut` | Scalar `[0, 1]` remapping for animations, tweens, and camera transitions |
| `ray` | `screenToRay`, `worldToScreen`, `rayAabbIntersects`, `rayTriangleIntersects` | `worldToScreen` writes y-down top-left pixels and returns `{ onScreen, behind }`; double-sided Moller-Trumbore triangle hit |

## Limits & Diagnostics

- **Out-parameter aliasing**: `vec3.add(a, a, b)` overwrites `a` in place; allocate a dedicated scratch buffer when the input must be preserved.
- **Degenerate inputs**: zero-length normalization or singular perspective projection (`w' = 0`) falls back safely (e.g. `(0, 0, 0)`) without throwing; check `worldToScreen(...).behind` before screen-edge clamping.
- **Entity world pose**: read resolved world matrices from `GlobalTransform.world` via `mat4.getTranslation` / `getForward` / `getUp` / `getRight` rather than unpacking raw indices.
- See compiled example `packages/engine/examples/math-picking.ts` and `packages/math/README.md`.

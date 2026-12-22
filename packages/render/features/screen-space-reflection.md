# Screen-Space Reflections (SSR)

## Overview

`ScreenSpaceReflection` traces reflected rays against the Hi-Z depth pyramid and previous/scene HDR color buffer to add glossy reflections across arbitrary curved and non-planar surfaces. Use SSR for general wet props and glossy floors where planar capture cannot cover every orientation.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { Camera, ScreenSpaceReflection, perspective } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const world = new World();
world
  .spawn(
    { component: Transform, data: { pos: [0, 1.6, 6] } },
    { component: Camera, data: { ...perspective({ fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 250 }) } },
    { component: ScreenSpaceReflection, data: { maxDistance: 18, thickness: 0.16, maxRoughness: 0.5 } },
  )
  .unwrap();
```

## Parameters & Defaults

| Field | Units / Guidance | Intuition |
|:--|:--|:--|
| `maxDistance` | Meters | Maximum ray march distance in world space |
| `thickness` | Meters | Depth tolerance for surface hit acceptance; too large causes stretching behind thin objects |
| `maxRoughness` | `[0, 1]` | Surfaces rougher than this skip SSR and fall back directly to probes/IBL |

## Limits & Diagnostics

- SSR can only reflect geometry visible in the current screen frame; off-screen objects and back faces fall back to `ReflectionProbe` and `Skylight` IBL.
- When `PlanarReflection` covers a pixel, planar reflection takes precedence over SSR (`1 - planar.a` scaling).
- Inspect Hi-Z depth and SSR color bindings via `forgeax rhi summary --passes`.

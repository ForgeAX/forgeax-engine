# Reflection Probes & Cube Cameras

## Overview

`ReflectionProbe` and `CubeCamera` provide local prefiltered cubemap reflections for interiors, alleys, and enclosed spaces where a global `Skylight` sky dome does not match surrounding walls and lights.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { ReflectionProbe } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const world = new World();
world
  .spawn(
    { component: Transform, data: { pos: [0, 2.0, 0] } },
    { component: ReflectionProbe, data: { boxProjection: true } },
  )
  .unwrap();
```

## Parameters & Defaults

| Component / Field | Default | Intuition |
|:--|:--|:--|
| `ReflectionProbe.boxProjection` | `false` | Enables parallax-corrected cubemap lookup inside rectangular rooms/corridors |
| `CubeCamera` | Explicit target | Captures 6 cubemap faces into a `RenderTarget` for dynamic reflection maps |
| Reflection hierarchy | Planar > SSR > Probe > Skylight | Local probes fill disoccluded pixels that SSR misses |

## Limits & Diagnostics

- Enable `boxProjection: true` for indoor rooms so reflected walls stay grounded rather than sliding at infinity.
- A `ReflectionProbe` captures local opaque geometry (excluding `VolumetricCloudLayer`) and overrides global `Skylight` IBL inside its `halfExtents`. Bound probes to enclosed interiors or local structures; placing an oversized probe in open outdoor space replaces sky+cloud IBL and creates a transition seam at the probe boundary.
- Initial cold-start PMREM filtering drains in a single frame once all 6 cubemap faces are captured; subsequent continuous updates amortize filtering to one step per frame.
- Verify probe cubemap bindings and mip levels via `forgeax rhi inspect`.

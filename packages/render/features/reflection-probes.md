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
    // Enclosed architectural rooms with real walls/ceiling only; keep false for open tabletops/studios
    { component: ReflectionProbe, data: { boxProjection: true } },
  )
  .unwrap();
```

## Parameters & Defaults

| Component / Field | Default | Intuition |
|:--|:--|:--|
| `ReflectionProbe.halfExtents` | `[1, 1, 1]` | Axis-aligned world box half-extents in meters defining probe influence volume |
| `ReflectionProbe.priority` | `0` | Higher-priority probes take precedence in overlapping regions before lower-priority probes fill remaining weight |
| `ReflectionProbe.boxProjection` | `false` | Enables parallax-corrected cubemap lookup strictly inside enclosed architectural rooms with real walls/ceilings (keep `false` for open-air or studio tabletops) |
| `ReflectionProbe.intensity` | `1` | Linear radiance multiplier for the probe's PMREM reflection contribution |
| `ReflectionProbe.resolution` | `256` | Cubemap capture face resolution in texels |
| Edge `blendBand` | `0.15` (fixed in probe table) | Normalized inner transition band (`clamp(blendBand, 0.02, 0.5)`): probe coverage fades smoothly via `smoothstep(1.0, 1.0 - band, max(abs(pos - center) / halfExtents))` across the outer 15% of each half-extent |
| `CubeCamera` | Explicit target | Captures 6 cubemap faces into a `RenderTarget` for dynamic reflection maps |
| Reflection hierarchy | Planar > SSR > Probe > Skylight | Local probes fill disoccluded pixels that SSR misses |

## Limits & Diagnostics

- **Open tabletop / studio warning**: Do **not** set `boxProjection: true` on a `ReflectionProbe` covering an open studio tabletop — box projection reprojects distant studio softboxes onto a low phantom ceiling and warps glossy highlights. Keep `boxProjection: false` for open-air scenes and studio tabletops, and reserve `boxProjection: true` strictly for enclosed architectural rooms with real walls and ceilings so reflected walls stay grounded rather than sliding at infinity.
- A `ReflectionProbe` captures local opaque geometry and sky/emissive surfaces only (automatically skipping transparent/transmissive glass and `VolumetricCloudLayer`, matching real-time reflection capture contracts so refractive bottles or windows never pollute probe cubemaps) and overrides global `Skylight` IBL inside its `halfExtents`. By contrast, `PlanarReflection` and `CubeCamera` propagate scene transmission backdrops so mirrored transmissive glass refracts the real reflected background. Place `ReflectionProbe` centers in open air outside enclosures or solid props. When an active `Skylight` carries an `equirect` or `generatedEquirect` (e.g. `GpuTextures.bakeStudioEnvironment`) without an explicit `SkyboxBackground`, probe captures automatically render the `Skylight` cubemap behind unoccluded sky pixels so open ceilings reflect HDR studio softboxes instead of black `clearColor`. For fully enclosed dark rooms, author visible emissive ceiling softbox cards or bounced wall lighting so local metals catch rich specular highlights. Inside a probe volume where neither a `LightProbe` nor DynamicGi GI covers the pixel, metallic surfaces (`metallic > 0`) also blend their multiple-scattering specular irradiance (`_multi`) toward the probe's lowest-mip diffuse sample (`roughness = 1.0` along the surface normal) weighted by probe coverage and `metallic`, preventing outdoor `Atmosphere` sky irradiance from leaking onto enclosed metallic surfaces.
- Because the outer 15% of `halfExtents` (`blendBand = 0.15`) fades probe weight from `1` to `0`, size indoor `halfExtents` slightly past interior wall surfaces so metallic trim and walls inside the room stay in the full-weight interior region (`max_rel <= 0.85`). Bound probes to enclosed interiors or local structures; placing an oversized probe in open outdoor space replaces sky+cloud IBL and creates a transition seam at the probe boundary.
- Initial cold-start PMREM filtering drains in a single frame once all 6 cubemap faces are captured; subsequent continuous updates amortize filtering to one step per frame.
- Verify probe cubemap bindings and mip levels via `forgeax rhi inspect`.

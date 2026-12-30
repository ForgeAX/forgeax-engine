# Height Fog & Volumetric Fog

## Overview

`Fog` provides analytical linear-HDR exponential-height (and compatibility distance) fog. `VolumetricFog` adds 3D froxel ray-marched scattering so directional lights, shadowed spotlights, and up to 32 scene `PointLight`/`SpotLight` entities carve real volumetric haze and light cones.

## Minimal Usage

```ts
import { Fog, FogModeValue, VolumetricFog, VolumetricFogSamplingValue } from '@forgeax/engine/render';

// 1. Analytical exponential height fog paired with Atmosphere (keep color [0,0,0] for sunny skies)
world.spawn({
  component: Fog,
  data: { mode: FogModeValue.exp, color: [0, 0, 0], density: 0.001, heightFalloff: 0.02 * Math.LN2, maxOpacity: 0.85 },
}).unwrap();

// 2. Scene-wide Froxel VolumetricFog (omit light/spotLight to scatter sun + up to 32 Point/Spot lights)
world.spawn({
  component: VolumetricFog,
  data: {
    boundsMin: [-40, -2, -60], boundsMax: [40, 24, 30],
    extinction: [0.012, 0.012, 0.012], albedo: [0.65, 0.75, 0.9], anisotropy: 0.62, maxDistance: 55,
  },
}).unwrap();

// 3. Unbounded global exponential volume (attach Fog on the SAME entity to continue past maxDistance on Deferred)
const medium = world.spawn({
  component: VolumetricFog,
  data: {
    light: sun, sampling: VolumetricFogSamplingValue.uniform,
    extinction: [0.001, 0.001, 0.001], albedo: [1, 1, 1], anisotropy: 0.2,
    maxDistance: 60, heightFalloff: 0.02 * Math.LN2, baseHeight: 0,
  },
}).unwrap();
world.addComponent(medium, { component: Fog, data: {} }).unwrap();
```

At world height `y`, uniform volume density scales by `exp(-heightFalloff * (y - baseHeight))` (`0.02 * LN2` halves every 50 m). To match reference height `h` on analytical `Fog`, set `Fog.density = densityAtRef * exp(k * h)` and `heightFalloff: k`.

## Parameters & Defaults

| Field | Default | Meaning & Units |
| --- | --- | --- |
| `Fog.mode` | `FogModeValue.exp` | Native exponential height fog (`exp`). `linear`/`exp2` are compat distance modes; `near`/`far` apply **only** to `linear` (ignored in `exp` — use `startDistance`) |
| `Fog.color` | `[0, 0, 0]` | Additive HDR inscattering stacked **on top of** physical distant-sky scattering when `Atmosphere.heightFogContribution > 0`. Keep `[0, 0, 0]` for sunny skies; bright/grey values wash out 15–200 m contrast |
| `Fog.density` / `heightFalloff` | `0.002 * LN2²` / `0.02 * LN2` | Natural extinction (`~0.00096 / m`) and vertical exponential falloff per meter |
| `Fog.directionalInscatteringLuminance` / `Exponent` / `StartDistance` | `[0,0,0]` / `4` / `100` | Optional RGB sun-side forward scatter scaled by sun luminance, cosine lobe exponent (`1e-6..1000`), and lobe start distance (m) |
| `Fog.startDistance` / `cutoffDistance` / `maxOpacity` | `0` / `0` / `1` | Exponential height fog start (m), stop (`0` = disabled), and opacity cap `[0, 1]` |
| `Atmosphere.heightFogContribution` | `1` | Scales physical distant-sky ambient & directional scattering in height fog (`StandardProfile.skyAtmosphereAffectsHeightFog` gates both) |
| `VolumetricFog.boundsMin` / `boundsMax` / `sampling` | `[0,0,0]` / `[0,0,0]` / `0` | World AABB (m); `boundsMax <= boundsMin` = unbounded up to `maxDistance`; `VolumetricFogSamplingValue.uniform` for global height volume |
| `VolumetricFog.extinction` / `albedo` / `emission` | `[0,0,0]` each | RGB extinction (`m^-1`), scattering albedo `[0, 1]`, optional HDR ambient glow |
| `VolumetricFog.anisotropy` / `maxDistance` | `0` / `100` | Henyey-Greenstein `g` in `[-0.95, 0.95]` (`0.5–0.75` for light shafts) and view/ray depth (m) |
| `VolumetricFog.heightFalloff` / `baseHeight` | `0` / `0` | Exponential height decay (`m^-1`) and reference Y (m) for unbounded uniform media |
| `VolumetricFog.light` / `spotLight` | unset | Optional single light entity; **omit both** for scene-wide scattering (sun + up to 32 `PointLight`/`SpotLight` entities) |

## Limits & Diagnostics

- **Sunny-sky recipe**: Verify lighting and sky blue without `Fog` first. With `Atmosphere` (`heightFogContribution > 0`), keep `Fog.color: [0, 0, 0]`, `density: ~0.00096–0.0015 / m`, use `Fog.startDistance` (never `near`/`far`) for clear foregrounds, and use `Fog.directionalInscatteringLuminance` for optional warm sun-side scatter.
- **Extinction & froxel resolution**: Uniform transmittance is `exp(-extinction * dist)` (over 25 m: `0.001` = 98%, `0.012` = 74%). Coarse shafts come from `StandardProfile.volumetricFog` (`tileSize: 4, depth: 64` on High vs `16` on Low), not extinction.
- **Lights, ambient sky & planar reflections**: Scene-wide `VolumetricFog` packs up to 32 lights (with blackbody `temperature` and `0.16 m²` near-light floor), uses `pow(slice, 1.5)` froxel depth + IGN jitter, receives `Skylight` L0 SH ambient in-scattering (`0` if no `Skylight`), and auto-skips oblique planar-reflection views.
- **Compute & shafts**: Froxel `VolumetricFog` requires WebGPU compute (`supportsCompute`); analytical `Fog` runs on WebGPU & WebGL2. Configure screen-space sun-shaft occlusion on `DirectionalLight.lightShaftOcclusion` ([cascaded-shadows.md](cascaded-shadows.md)).

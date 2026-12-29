# Height Fog & Volumetric Fog

## Overview

`Fog` provides cheap analytical linear-HDR distance and exponential-height fog. `VolumetricFog` adds 3D froxel ray-marched scattering so directional lights, shadowed spotlights, and scene-wide local `PointLight` / `SpotLight` sources carve real volumetric haze and light cones through humid or dusty air.

## Minimal Usage

```ts
import { Fog, FogModeValue, VolumetricFog } from '@forgeax/engine/render';

// 1. Analytical exponential-height fog (scene-linear HDR)
world.spawn({
  component: Fog,
  data: {
    mode: FogModeValue.exp,
    color: [0.035, 0.055, 0.095],
    density: 0.03,
    heightFalloff: 0.02,
    maxOpacity: 0.85,
  },
}).unwrap();

// 2. Scene-wide Froxel VolumetricFog (omitting light/spotLight automatically scatters
//    the directional light plus up to 32 active scene PointLight & SpotLight entities)
world.spawn({
  component: VolumetricFog,
  data: {
    boundsMin: [-40, -2, -60],
    boundsMax: [40, 24, 30],
    extinction: [0.012, 0.012, 0.012],
    albedo: [0.65, 0.75, 0.90],
    anisotropy: 0.62,
    maxDistance: 55,
  },
}).unwrap();
```

## Global exponential scattering

Use a single unbounded uniform medium for a height-dependent volume. The example assumes a directional light entity named `sun`. The volume is opt-in. Omit bounds and density textures.

```ts
import { Fog, VolumetricFog, VolumetricFogSamplingValue } from '@forgeax/engine/render';

const medium = world.spawn({
  component: VolumetricFog,
  data: {
    light: sun,
    sampling: VolumetricFogSamplingValue.uniform,
    extinction: [0.001, 0.001, 0.001],
    albedo: [1, 1, 1],
    anisotropy: 0.2,
    maxDistance: 60,
    heightFalloff: 0.02 * Math.LN2,
    baseHeight: 0,
  },
}).unwrap();
```

At world height `y` in meters, density scales by `Math.exp(-heightFalloff * (y - baseHeight))` (`0.02 * Math.LN2` halves density every 50 m). An unbounded uniform volume ends at view depth `maxDistance`; to continue the same profile past `maxDistance` on opaque Deferred surfaces, attach exponential `Fog` to **the same entity** (for reference height `h` and falloff `k`, set `Fog.density = densityAtReference * Math.exp(k * h)` and match `heightFalloff: k`; separate entities stay independent).

```ts
world.addComponent(medium, { component: Fog, data: {} }).unwrap();
```

## Parameters & Defaults

| Component / Field | Default | Meaning & Units |
| --- | --- | --- |
| `Fog.mode` | `FogModeValue.exp` | `linear`, `exp`, `exp2` |
| `Fog.color` | `[0, 0, 0]` | Scene-linear HDR inscattering color |
| `Fog.density` / `heightFalloff` | `0.002 * Math.LN2 ** 2` / `0.02 * Math.LN2` | Natural extinction and vertical exponential falloff per meter |
| `Fog.directionalInscatteringExponent` | `4` | Cosine lobe exponent of exponential height fog. The renderer clamps it to 0.000001–1000. |
| `Fog.directionalInscatteringStartDistance` | `100` | Distance in metres before directional inscattering begins. Independent of the ambient opacity cap. |
| `Fog.sunScatter` | `0` | Additional authored directional radiance per unit of ground illuminance. Physical atmosphere supplies its own isotropic contribution at zero. |
| `Atmosphere.heightFogContribution` | `1` | Scale sky ambient and the physical directional term in height fog. The profile's `skyAtmosphereAffectsHeightFog` flag gates both. |
| `Fog.cutoffDistance` | `0` | Height fog stops beyond this distance in metres. Zero disables the cut. |
| `Fog.maxOpacity` / `skyOpacity` | `1` / `1` | Caps geometry fog opacity and background sky fog blending. Setting `Fog.skyOpacity < 1.0` scales fog on sky pixels only and creates a horizon opacity step against distant ocean/terrain (default `1.0` keeps the horizon continuous). |
| `VolumetricFog.boundsMin` / `boundsMax` | `[0,0,0]` / `[0,0,0]` | World-space AABB in meters; when `boundsMax <= boundsMin`, treated as unbounded camera-centered fog up to `maxDistance` |
| `VolumetricFog.sampling` | `0` | Use `VolumetricFogSamplingValue.uniform` without bounds for an exponential height volume. |
| `VolumetricFog.extinction` | `[0, 0, 0]` | RGB extinction in inverse meters. Set explicitly for a participating medium. |
| `VolumetricFog.albedo` | `[0, 0, 0]` | Single-scattering albedo in `[0, 1]`. Set explicitly for scattering. |
| `VolumetricFog.emission` | `[0, 0, 0]` | Optional self-luminous ambient medium glow (scene-linear HDR) |
| `VolumetricFog.anisotropy` | `0` | Henyey-Greenstein phase `g` in `[-0.95, 0.95]`. Values `0.5–0.75` create strong forward-scattering light haloes and shafts around lights. |
| `VolumetricFog.heightFalloff` / `baseHeight` | `0` / `0` | Natural exponential falloff per meter and world Y in meters for unbounded uniform media. Zero falloff keeps density constant. |
| `VolumetricFog.maxDistance` | `100` | View depth for the unbounded uniform ECS medium, ray distance for local media, in meters |
| `VolumetricFog.light` / `spotLight` | unset | Optional explicit single light entity (e.g. a dedicated shadowed `SpotLight` shaft). **Omit both** for scene-wide fog that automatically scatters directional light plus up to 32 active scene `PointLight` and `SpotLight` entities. |

## Limits & Diagnostics

- Choose extinction against the length of the camera ray inside the medium. For uniform density, per-channel direct transmittance is `exp(-extinction * lengthInMeters)`. Over 25 m, `0.001` transmits about 98% and `0.012` about 74%. Height falloff and local bounds change the optical depth. Compare a lit edge and its shadow at fixed exposure before adding more skylight or stacking analytic fog.
- For coarse shaft edges, inspect the froxel grid in `StandardProfile.volumetricFog`. The high profile uses `tileSize: 4` and `depth: 64`. At equal resolution, a tile size of 16 samples one quarter as many cells along each screen axis. Grid resolution and extinction solve different problems.

- **Local light scattering budget**: Scene-wide `VolumetricFog` (no explicit `light`/`spotLight`) packs up to 32 active `PointLight` and `SpotLight` entities sorted by intensity and evaluates per-light Henyey-Greenstein phase with a `0.16 m²` near-light soft floor to prevent froxel-center singularities. Light `useTemperature` / `temperature` blackbody tints are applied to directional, point, and spot lights feeding volumetric scattering.
- **Froxel depth distribution & ambient scattering**: Depth slices use a near-weighted nonlinear distribution (`pow(slice, 1.5)`) with per-pixel spatial interleaved gradient noise jitter during integration and smooth CSM cascade blending. When a scene `Skylight` is active (`intensity > 0`), volumetric fog receives isotropic ambient in-scattering: a solid `Skylight` contributes `color * intensity / (4 * PI)`, while physical `Atmosphere` or specified-equirect `Skylight` contributes the active `SkyShPolynomial` L0 DC term (`GetSkySHDiffuseSimple(0) * intensity`), falling back to analytic distant atmosphere mean sky radiance tinted by `Skylight.color * intensity` before async GPU SH readback completes. When `Skylight` is absent or `intensity === 0`, ambient sky in-scattering is `0`.
- **Planar reflection views**: Froxel `VolumetricFog` is automatically skipped on oblique-clipped planar reflection capture views (`fogStartsAtMirror`) so mirror captures do not corrupt main-view temporal froxel history.
- Use a shared entity for a continuous exponential profile on opaque Deferred surfaces. Use separate entities for independent media.
- **Directional light-shaft occlusion**: Screen-space sun-shaft occlusion against `Atmosphere`, `Fog`, and `VolumetricFog` is configured on `DirectionalLight.lightShaftOcclusion` (see [cascaded-shadows.md](cascaded-shadows.md)).
- **Compute requirement**: Froxel `VolumetricFog` requires WebGPU compute (`supportsCompute`); analytical `Fog` works on both WebGPU and WebGL2.

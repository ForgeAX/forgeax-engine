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

At world height `y` in meters, the density multiplier is `Math.exp(-heightFalloff * (y - baseHeight))`. A falloff of `0.02 * Math.LN2` halves density 50 meters above the reference height and doubles it 50 meters below. Extinction already represents inverse meters. An unbounded directional medium uses normalized Henyey–Greenstein scattering with or without atmospheric transmittance.

An unbounded uniform ECS volume ends at the camera view depth `maxDistance`. Use it alone for a finite medium. To continue the same profile on opaque Deferred surfaces, put exponential `Fog` on **the same entity**. For the example above at world Y zero, use the built-in analytical defaults.

```ts
world.addComponent(medium, { component: Fog, data: {} }).unwrap();
```

The screen fog pass starts its integral at the occupied plane, including off-axis rays. It evaluates density at that intersection. The later volume composite adds near scattering and attenuates the remaining radiance. Removing the volume restores the full analytic interval. A bounded medium, a density texture, a different entity or an unavailable volume pass does not reserve a depth interval. Separate entities therefore describe independent media.

`Fog.density` is defined at world Y zero. For reference height `h` and natural falloff `k`, use `densityAtReference * Math.exp(k * h)` and set both falloffs to `k`. For UE 5.9 defaults with extinction scale one, the analytic reference density is `0.002 * Math.LN2 ** 2` per meter and the volumetric extinction is `0.001` per meter. These come from the two base-2 operations in the analytic integral and the volume material's density conversion. The screen-space exclusion does not extend to inline Forward, translucent materials or reflection captures.

### Reproduce the range check

Run `packages/render/src/kernel/__tests__/height-fog-range.dawn.test.ts` in the Dawn project. The default-profile case moves the camera through depths 30, 60, 120, 60 and 30 meters with matched history. It reads unlit and Standard surfaces above, on and below the horizon. At and before the 60 m plane, pairing must preserve the finite-only pixels on both approaches. Beyond the plane both materials must receive the remaining segment. Moving `Fog` to a separate entity is the negative control. A separate pure-absorption test checks the output against Beer transmittance with a local box, range edits and removal.

The volume pass composites using opaque depth. Blended surfaces do not provide independent per-layer volume intervals. The analytic material opt-out applies to that material's own fog path. It cannot mask a later scene-wide volume composite.

## Direct-light units

ECS fog uses a normalized Henyey–Greenstein phase function for both explicitly linked and automatically collected lights. At zero anisotropy the direct contribution is irradiance times the scattering coefficient divided by `4π`. Changing the density sampling mode does not change this convention. Global and atmospheric sunlight already use this normalization.

Direct kernel callers can set `FroxelVolumetricMediumInput.primaryLightUnits` to `'photometric'` for the same behavior. Omitting this field preserves the earlier direct API and Three conventions. Existing ECS scenes with bounded primary lights may appear dimmer. Extinction, transmittance, emissive color, sky and additional local lights are unchanged.

## Temporal visibility

Each resolved fog sample stores the distance from the camera to the end of its integrated segment. The endpoint follows scene depth, medium bounds and maximum distance. Reprojection accounts for camera movement and changes in the translated world origin. Before interpolation, the temporal pass rejects previous endpoints outside the current cell’s projected half-diagonal in world space. It uses the current integral when no tap matches. Changing `Camera.historyVersion` invalidates history for a cut.

The four passes use two additional R32Float textures at the resolved extent, eight bytes per resolved pixel combined. The history pool advances them with the scattering pair and releases them on trim. The fog feature allocates neither texture when omitted. The representation remains a single integral per resolved ray. A thin surface absent from all four resolved samples can still lack a matching integral at composite time.

## Parameters & Defaults

| Component / Field | Default | Meaning & Units |
| --- | --- | --- |
| `Fog.mode` | `FogModeValue.exp` | `linear`, `exp`, `exp2` |
| `Fog.color` | `[0, 0, 0]` | Scene-linear HDR inscattering color |
| `Fog.density` / `heightFalloff` | `0.002 * Math.LN2 ** 2` / `0.02 * Math.LN2` | Natural extinction and vertical exponential falloff per meter |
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

- **Local light scattering budget**: Scene-wide `VolumetricFog` (no explicit `light`/`spotLight`) packs up to 32 active `PointLight` and `SpotLight` entities sorted by intensity and evaluates per-light Henyey-Greenstein phase with a `0.16 m²` near-light soft floor to prevent froxel-center singularities. Light `useTemperature` / `temperature` blackbody tints are applied to directional, point, and spot lights feeding volumetric scattering.
- **Froxel depth distribution & ambient scattering**: Depth slices use a near-weighted nonlinear distribution (`pow(slice, 1.5)`) with per-pixel spatial interleaved gradient noise jitter during integration and smooth CSM cascade blending. When a scene `Skylight` is active (`intensity > 0`), volumetric fog receives isotropic ambient in-scattering: non-`Atmosphere` hemisphere `Skylight` contributes `(skyColor + groundColor) * 0.5 * intensity / (4 * PI)`, while physical `Atmosphere` or specified-equirect `Skylight` contributes the active `SkyShPolynomial` L0 DC term (`GetSkySHDiffuseSimple(0) * intensity`), falling back to analytic distant atmosphere mean sky radiance tinted by `Skylight.color * intensity` before async GPU SH readback completes. When `Skylight` is absent or `intensity === 0`, ambient sky in-scattering is `0`.
- **Planar reflection views**: Froxel `VolumetricFog` is automatically skipped on oblique-clipped planar reflection capture views (`fogStartsAtMirror`) so mirror captures do not corrupt main-view temporal froxel history.
- Use a shared entity for a continuous exponential profile on opaque Deferred surfaces. Use separate entities for independent media.
- **Compute requirement**: Froxel `VolumetricFog` requires WebGPU compute (`supportsCompute`); analytical `Fog` works on both WebGPU and WebGL2.

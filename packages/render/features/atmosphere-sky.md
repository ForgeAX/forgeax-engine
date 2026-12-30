# Physical Atmosphere & Skylight IBL

## Overview

`Atmosphere` renders physical sky, solar transmittance, distant sky radiance, and aerial perspective. A `Skylight` without an environment image captures that sky (and active `VolumetricCloudLayer`) for diffuse/specular IBL. For indoor or studio scenes, pair `GpuTextures.bakeStudioEnvironment(assets, { preset, cards })` with `Skylight.generatedEquirect`. `SkyboxBackground` controls the visible backdrop independently.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { Transform } from '@forgeax/engine/scene';
import { Atmosphere, DirectionalLight, Skylight } from '@forgeax/engine/render';

const world = new World();
world.spawn({ component: Atmosphere, data: {} }).unwrap();
// Neutral white sun (intensity 8-10) + auto exposure (or manual ~1.0); avoid warm-yellow midday tints.
world.spawn({
  component: DirectionalLight,
  data: { direction: [-0.3, -0.8, -0.5], color: [1, 1, 1], intensity: 10, castCloudShadows: true },
}).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, 1.5, 0] } },
  { component: Skylight, data: { realTimeCapture: true, cloudResolutionDivider: 4 } },
).unwrap();
```

Studio HDR environment (positive `cards` intensity = softbox, negative = dark negative-fill flag):

```ts
import { GpuTextures, SkyboxBackground, Skylight } from '@forgeax/engine/render';

const studio = GpuTextures.bakeStudioEnvironment(assets, {
  preset: 'atelier',
  cards: [
    { azimuthRad: 0.65, elevationRad: 0.45, widthRad: 0.5, heightRad: 0.32, color: [1, 0.96, 0.9], intensity: 4.5 },
    { azimuthRad: -1.1, elevationRad: 0.2, widthRad: 0.45, heightRad: 0.6, color: [1, 1, 1], intensity: -0.9 },
  ],
}).unwrap();
world.spawn({ component: Skylight, data: { generatedEquirect: studio.equirect, intensity: 1.0 } }).unwrap();
world.spawn({ component: SkyboxBackground, data: { generatedEquirect: studio.equirect } }).unwrap();
```

## Parameters & Defaults

| Parameter | Default | Meaning |
|:--|:--|:--|
| `DirectionalLight.atmosphereSunLight` / `atmosphereSunLightIndex` | `true` / `0` | Enables air/cloud lighting in slot `0` or `1` (brightest eligible light per slot wins) |
| `DirectionalLight.sourceAngle` | `0.5357` | Solar angular diameter (deg); single authority for sky sun disc, specular lobe, and soft-shadow penumbra |
| `DirectionalLight.cloudScatteredLuminanceScale` | `[1, 1, 1]` | Linear RGB multiplier for cloud scattering (ground lighting unaffected) |
| `DirectionalLight.castShadowsOnAtmosphere` / `castShadowsOnClouds` | `false` / `false` | Opaque directional CSM occludes air scattering / sunlight in clouds (requires `castShadow`) |
| `DirectionalLight.castCloudShadows` | `false` | Projects cloud Beer shadow map (`cloudShadowExtentMeters: 150000`, `MapResolutionScale: 1` [512–2048], `RaySampleCountScale: 1` [16 base], `DepthBiasMeters: 0`, `Strength: 1`, `OnAtmosphereStrength: 1`, `OnSurfaceStrength: 1`) |
| `Atmosphere.groundAlbedo` | `[0.4, 0.4, 0.4]` | Large-scale terrain reflectance in multiple scattering; default `0.4` bounces near-white into lower sky (lowering deepens low-elevation blue and reduces diffuse fill) |
| `Atmosphere.mieScattering` / `mieAbsorption` | `3.996e-6` / `0.444e-6` | Sea-level aerosol per meter (`mieScaleHeight: 1200`, `mieAnisotropy: 0.8`); scale down proportionally (keeping albedo `~0.9`) for cleaner air |
| `Atmosphere.heightFogContribution` / `skyLuminanceFactor` | `1` / `[1, 1, 1]` | Scales distant-sky scattering in height fog (keep `Fog.color: [0, 0, 0]` for sunny skies) and overall sky radiance |
| `Atmosphere.aerialPerspectiveDepth` / `aerialPerspectiveStart` | `0` / `100` | Volume slices (`0` = profile; overrides `4`/`8`/`16`) and start distance (m) |
| `Atmosphere.skyViewSampleCountMin` / `Max`, `transmittanceSmallFormat` | `4` / `32`, `false` | Sky-view LUT samples (ramping to 150 km) and optional RGBA8 256×64 transmittance LUT |
| `VolumetricCloudRendering.highQualityAerialPerspective` | `false` | Separate cloud aerial ray march (`rayMarchSampleCountMin/Max: 2/32`, `DistanceToMaxSamplesMeters: 150000`; needs `enableAerialPerspectiveSampling`) |
| `Skylight.equirect` / `generatedEquirect`, `SkyboxBackground.*` | unset | Overrides physical sky capture / sets visible skybox independently; `GpuTextures.bakeStudioEnvironment` produces `rgba16float` HDR studio equirects |
| `Skylight.color` / `intensity` / `cubemapResolution` / `sourceCubemapAngle` | `[1,1,1]` / `1` / `128` / `0` | Linear tint, radiance multiplier, per-face cubemap size (pow2 `64..512`), and yaw rotation (deg) for specified env maps |
| `Skylight.realTimeCapture` / `timeSlice` / `cloudResolutionDivider` | `false` / `true` / `2` | Continuous sky capture (time-sliced over 16 submissions); divides 128-texel face by `1–8` for clouds |
| `Skylight.lowerHemisphereIsSolidColor` / `lowerHemisphereColor` | `true` / `[0, 0, 0]` | Replaces lower hemisphere in captured environment |
| `Skylight.cloudAmbientOcclusion` | `false` | Cloud sky-cone occlusion (`ExtentMeters: 150000`, `Strength: 1`, `MapResolutionScale: 1`, `ApertureScale: 0.05`) |

## Limits & Diagnostics

- **Clear blue-sky authoring sequence**:
  1. **Neutral white sun + calibrated exposure**: Use neutral white `DirectionalLight` (`[1, 1, 1]`, `intensity: 8–10`) + auto exposure or manual `~1.0`. Warm midday sun tints (`4800–5100 K`) cut blue Rayleigh scattering at the source by ~25%; reserve warm sun tints for low-angle golden hour.
  2. **Verify bare-sky baseline first**: Check sky blue, shadows, and exposure with **no clouds and no additive grey fog**.
  3. **Tune clean air & ground bounce**: Lower `mieScattering`/`mieAbsorption` proportionally (e.g. `0.9e-6` / `0.1e-6`) and darken `groundAlbedo` (e.g. `[0.125, 0.155, 0.175]`) for darker terrain/water. Do not inflate Rayleigh constants or abandon `TONEMAP_FILMIC`.
  4. **Layer clouds & black-base height fog last**: Add `VolumetricCloudLayer` and exponential `Fog` with pure black `color: [0, 0, 0]`.
- **Skylight lifecycle**: Without a `Skylight`, environment IBL is zero; an equirect overrides physical capture. GPU prefills cubemap + GGX mips on frame 1; call `assets.update(studio.generator, { values })` to re-bake live. Real-time captures publish only after mip/convolution/SH submission; camera motion does not move the capture point.
- **Diagnostics**: Inspect `cloudLayer` / `lighting` inspection fields and RHI passes under `kernel.atmosphere-sky.ibl-`, `cloud-shadow-`, and `cloud-sky-ao-` via [RHI Debug](../../rhi-debug/features/rhi-frame-debug.md). Surface cloud shadow maps require the extended lighting layout.

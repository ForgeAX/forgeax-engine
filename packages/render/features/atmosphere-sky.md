# Physical Atmosphere & Skylight IBL

## Overview

`Atmosphere` renders the physical sky and supplies solar transmittance, distant
sky radiance and aerial perspective. A `Skylight` without an environment image
captures that atmosphere (and any active `VolumetricCloudLayer`) for diffuse and
specular lighting. For indoor, tabletop, or product studio scenes,
`GpuTextures.bakeStudioEnvironment(assets, { preset, cards })` + `Skylight.generatedEquirect`
provides 100% GPU HDR softbox and negative-fill lighting. `SkyboxBackground`
controls the visible image independently (and when paired with `VolumetricCloudLayer`,
clouds inherit diffuse ambient lighting from the bound `Skylight` SH/hemisphere
and direct rim lighting from the primary `DirectionalLight`).

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { Transform } from '@forgeax/engine/scene';
import { Atmosphere, DirectionalLight, Skylight } from '@forgeax/engine/render';

const world = new World();
world.spawn({ component: Atmosphere, data: {} }).unwrap();
world.spawn({
  component: DirectionalLight,
  data: { direction: [-0.3, -0.8, -0.5], intensity: 10, castCloudShadows: true },
}).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, 1.5, 0] } },
  { component: Skylight, data: { realTimeCapture: true, cloudResolutionDivider: 4 } },
).unwrap();
```

For a studio scene, use the app's asset registry to bake an HDR environment
on the GPU (optional `cards` add bright softboxes with `intensity > 0` or dark
negative-fill flags with `intensity < 0`). Use this Skylight in place of the
outdoor capture above. The background is optional and uses the same image.

```ts
import { GpuTextures, SkyboxBackground, Skylight } from '@forgeax/engine/render';

const studio = GpuTextures.bakeStudioEnvironment(assets, {
  preset: 'atelier',
  cards: [
    { azimuthRad: 0.65, elevationRad: 0.45, widthRad: 0.5, heightRad: 0.32, color: [1.0, 0.96, 0.9], intensity: 4.5 },
    { azimuthRad: -1.1, elevationRad: 0.2, widthRad: 0.45, heightRad: 0.6, color: [1, 1, 1], intensity: -0.9 },
  ],
}).unwrap();
world.spawn({ component: Skylight, data: { generatedEquirect: studio.equirect, intensity: 1.0 } }).unwrap();
world.spawn({ component: SkyboxBackground, data: { generatedEquirect: studio.equirect } }).unwrap();
```

## Parameters & Defaults

| Parameter | Default | Meaning |
|:--|:--|:--|
| `DirectionalLight.atmosphereSunLight` | true | Allow this directional to illuminate the air and clouds. |
| `DirectionalLight.atmosphereSunLightIndex` | 0 | Slot 0 or 1. The brightest eligible light in each slot wins. |
| `DirectionalLight.cloudScatteredLuminanceScale` | [1,1,1] | Linear RGB multiplier for cloud scattering. Ground lighting stays independent. |
| `DirectionalLight.castShadowsOnAtmosphere` | false | Allow this atmospheric light’s opaque cascades to occlude direct air scattering on clouds. Requires `castShadow` and the active directional CSM slot. |
| `DirectionalLight.castShadowsOnClouds` | false | Allow primary opaque shadow cascades to occlude sunlight within the layer. |
| `DirectionalLight.castCloudShadows` | false | Project the cloud Beer shadow map for this light. |
| `DirectionalLight.cloudShadowExtentMeters` | 150000 | Radius controlling the light projection. |
| `DirectionalLight.cloudShadowMapResolutionScale` | 1 | Scale a 512-texel square up to 2048 before spatial filtering. |
| `DirectionalLight.cloudShadowRaySampleCountScale` | 1 | Scale the 16-sample base count, with additional samples at grazing angles. |
| `DirectionalLight.cloudShadowDepthBiasMeters` | 0 | Bias the encoded front depth. |
| `DirectionalLight.cloudShadowStrength` | 1 | Scale the map's optical depth. |
| `DirectionalLight.cloudShadowOnAtmosphereStrength`, `cloudShadowOnSurfaceStrength` | 1 | Independent weights for air and surfaces. |
| `Atmosphere.backgroundOnly` | false | Keep the sky dome while disabling aerial transport on surfaces. |
| `Atmosphere.skyLuminanceFactor` | [1,1,1] | Scale the sky and distant ambient radiance in linear RGB. |
| `VolumetricCloudRendering.highQualityAerialPerspective` | false | Enable a separate atmospheric ray march after cloud tracing. Requires `enableAerialPerspectiveSampling` and an atmosphere with active aerial perspective. |
| `Atmosphere.rayMarchSampleCountMin`, `rayMarchSampleCountMax` | 2, 32 | Full per-ray sample limits for high-quality cloud aerial perspective. Minimum at least 1, maximum capped at 32 for the default trace scale and raised to the minimum when necessary. |
| `Atmosphere.rayMarchDistanceToMaxSamplesMeters` | 150000 | Distance in meters to maximum ray-march samples, minimum 0.1 m. |
| `Atmosphere.skyViewSampleCountMin`, `skyViewSampleCountMax` | 4, 32 | Quadratic view-ray samples, ramping to the maximum at 150 km. |
| `Atmosphere.transmittanceSmallFormat` | false | Select RGBA8 for the 256×64 solar lookup. |
| `Atmosphere.aerialPerspectiveDepth` | 0 | Scalar volume slice count. Zero follows the profile. Supported overrides are 4, 8 and 16. |
| `Atmosphere.aerialPerspectiveStart` | 100 | Start distance in metres. |
| `Skylight.equirect`, `generatedEquirect` | Unset | Supply an imported HDR image or a generated GPU texture to replace physical sky capture. |
| `GpuTextures.bakeStudioEnvironment` | — | 100% GPU `rgba16float` HDR studio softbox equirect accepting `{ preset, cards?, ... }` where `cards` entries specify `{ azimuthRad, elevationRad, widthRad, heightRad, color, intensity }` (positive adds luminous softboxes; negative carves dark negative-fill flags). |
| `SkyboxBackground.equirect`, `generatedEquirect` | Unset | Select the visible image independently of environment lighting. |
| `Skylight.color`, `intensity` | [1,1,1], 1 | Linear tint and radiance multiplier. |
| `Skylight.realTimeCapture`, `timeSlice` | false, true | Refresh the environment continuously. Time slicing spreads later updates over 16 submissions. |
| `Skylight.cloudResolutionDivider` | 2 | Divide a 128-texel capture face by 1–8 before tracing the cloud contribution. |
| `Skylight.lowerHemisphereIsSolidColor`, `lowerHemisphereColor` | true, [0,0,0] | Replace the lower hemisphere in the captured environment. |
| `Skylight.cloudAmbientOcclusion` | false | Integrate cloud occlusion over the sky cone for atmospheric multiple scattering. |
| `Skylight.cloudAmbientOcclusionExtentMeters`, `cloudAmbientOcclusionStrength` | 150000, 1 | Ground projection radius and optical depth multiplier. |
| `Skylight.cloudAmbientOcclusionMapResolutionScale`, `cloudAmbientOcclusionApertureScale` | 1, 0.05 | Scale the base 512-texel map and select a fraction of the upper hemisphere. |

## Limits & Diagnostics

- The optional `cloud-aerial-perspective` pass reads the original cloud depth
  and applies identical air transport to the far and closest cloud colors.
  Coverage remains independent. Fog follows air, either here or during late
  composition. The direct path needs two RGBA16F color attachments for the
  intermediate color and depth. Reflection captures use the ordinary path.
- The two sunlight slots can each contribute a cloud shadow. Sky occlusion
  attenuates the first light's multiple scattering. Only the light that owns
  the current directional cascade array can cast an opaque shadow into the air.
  This pass uses cloud blue noise when available and a 0.3 sample offset otherwise.

- Without a Skylight there is no environment contribution. An equirectangular
  image overrides physical capture. Without an image or physical sky the color
  and intensity define a uniform environment.
- The GPU converts the environment image into a cubemap and prefilters GGX
  reflections on the first frame. Updating the generator through
  `assets.update(studio.generator, { values })` triggers a new bake. Use
  `rotation` to orient the image.
- Solar colors describe incident light outside the atmosphere. Ground-level
  transmittance affects surface lighting. The cloud layer can instead request
  per-sample transmittance. The 192×104 sky view and the 64-direction,
  6-km distant-sky integral use the selected atmospheric lights.
- The first real-time capture initializes all six faces and eight mips. Further
  captures update a separate destination. The renderer publishes it only after
  mip generation, convolution and irradiance projection have been submitted.
  Camera motion does not move the Skylight's capture point.
- The cloud feature's `lighting` inspection lists directional slots, incident
  and ground illuminance, shadow resolution, SkyAO resolution, admitted local
  lights, submitted capture faces and aerial slice count. Inspect pass names
  under `kernel.atmosphere-sky.ibl-`, `cloud-shadow-` and `cloud-sky-ao-` with
  [RHI Debug](../../rhi-debug/features/rhi-frame-debug.md).
- Surface maps require the extended lighting layout. A compact layout without
  the texture binding retains direct light. With no cloud layer, sky capture
  uses the ordinary physical-sky passes only.

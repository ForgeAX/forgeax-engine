# Direct Lights & Cascaded Shadows

## Overview

Direct lighting supports directional sun lights with Cascaded Shadow Maps (CSM) plus clustered point, spot, and area lights in linear HDR. Only the primary shadow-casting `DirectionalLight` acts as the sun driving CSM and `Atmosphere`.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  PointLight,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { srgbToLinear } from '@forgeax/engine/types';

const world = new World();
world
  .spawn({
    component: DirectionalLight,
    data: {
      direction: [-0.45, -0.85, -0.25],
      useTemperature: true,
      temperature: 5600,
      intensity: 10.0,
      castShadow: true,
      // Optional soft-penumbra override (omitting shadowFilter uses auto: pcfMobile3 on mobile Forward, pcfVogel elsewhere)
      shadowFilter: DirectionalShadowFilterValue.pcssHigh,
      sourceAngle: 0.5357,
      maxPenumbraTexels: 32,
    },
  })
  .unwrap();
world
  .spawn(
    { component: Transform, data: { pos: [2, 2.5, 0] } },
    {
      component: PointLight,
      data: { useTemperature: true, temperature: 2500, intensity: 12, range: 10 },
    },
  )
  .unwrap();
// Custom non-blackbody accents (e.g. neon/cyan): convert sRGB hex explicitly to linear RGB
world
  .spawn(
    { component: Transform, data: { pos: [-2, 2.5, 0] } },
    { component: PointLight, data: { color: srgbToLinear('#22e6ff'), intensity: 10, range: 8 } },
  )
  .unwrap();
// Optional directional light shafts (occlusion modulates fog/atmosphere scattering; bloom adds radial sun shafts)
world
  .spawn({
    component: DirectionalLight,
    data: {
      direction: [-0.45, -0.25, -0.85],
      intensity: 10.0,
      castShadow: true,
      lightShaftOcclusion: true,
      occlusionMaskDarkness: 0.05,
      occlusionDepthRange: 1000,
      lightShaftBloom: true,
      bloomScale: 0.2,
      bloomThreshold: 0,
      bloomMaxBrightness: 100,
      bloomTint: [1, 1, 1],
    },
  })
  .unwrap();
```

## Parameters & Defaults

| Light / Field | Units / Default | Intuition |
|:--|:--|:--|
| `color` (all lights) | **Linear RGB** `[1, 1, 1]` | Scene-linear, NOT sRGB. Raw sRGB ratios like `[1, 0.56, 0.18]` look pale cream-yellow instead of warm orange; use `useTemperature` + `temperature` or `srgbToLinear('#ff9238')` (`[1, 0.29, 0.04]`). |
| `useTemperature` / `temperature` | `false` / `6500` K (`[1000, 15000]`) | Planckian blackbody color temperature tint multiplied with `color` on `DirectionalLight`, `PointLight`, `SpotLight`, and `RectAreaLight` (`2200–2700` K warm tungsten/lanterns, `6500` K neutral D65, `7500–9000` K cool moonlight) |
| `DirectionalLight.direction` | World-space travel vector (fallback `[0, -1, 0]`) | Normalized travel direction from light toward scene. Any explicit non-zero `direction` is authoritative even if `Transform` is attached; when omitted/zero, a rotated `Transform` aims along world `-Z`, while an identity or absent `Transform` falls back straight down `[0, -1, 0]`. |
| `DirectionalLight.intensity` | Lux (`10.0` daylight baseline) | Physical outdoor sunlight uses `10.0` lux with `Atmosphere`, `Skylight`, and `CAMERA_EXPOSURE_MODE_AUTO` (`0.18` middle grey, `+1.0 EV` default bias). |
| `DirectionalLight.castShadow` | `false` | First shadow-casting directional light is the sole CSM sun and drives `Atmosphere` |
| `DirectionalLight.shadowFilter` / `sourceAngle` / `maxPenumbraTexels` | `auto` / `0.5357°` / `32` | `DirectionalShadowFilterValue` (`pcfMobile3`, `pcf3`, `pcfSoft`, `pcfVogel`, `pcssMedium`, `pcssHigh`); `sourceAngle` (degrees) drives sun disc, BRDF specular, and `pcssMedium`/`pcssHigh` penumbra (`maxPenumbraTexels` applies only to PCSS) |
| `DirectionalLight.lightShaftOcclusion` / `occlusionMaskDarkness` / `occlusionDepthRange` | `false` / `0.05` (`[0, 1]`) / `1000` m (`[0, 1e7]`) | Pre-TAA scattering occlusion mask (`StandardProfile.lightShafts.enabled` defaults to `true`); values closer to `0` darken occluded atmosphere/fog shafts more strongly, while `1` disables darkening |
| `DirectionalLight.lightShaftBloom` / `bloomScale` / `bloomThreshold` / `bloomMaxBrightness` / `bloomTint` | `false` / `0.2` / `0` / `100` / `[1, 1, 1]` (linear RGB) | Pre-TAA radial sun-shaft bloom (`StandardProfile.lightShafts.enabled` defaults to `true`); extracts highlights above `bloomThreshold`, clamps at `bloomMaxBrightness`, and scales by `bloomScale * bloomTint` |
| `DirectionalLight.lightShaftOverrideDirection` | `[0, 0, 0]` | Non-zero world-space travel vector overriding `DirectionalLight.direction` for light-shaft screen projection only; `[0, 0, 0]` uses `direction` |
| `PointLight.range` / `SpotLight.range` | Meters | Tighter ranges improve clustered light-culling performance |
| `SpotLight.innerConeDeg` / `outerConeDeg` | Degrees | Smooth angular falloff between inner and outer cones |
| `ShadowParticipation` (`cast`, `receive`) | `true`, `true` | Disable `cast` on huge ground planes or tiny decorative decals |

## Limits & Diagnostics

- `StandardProfile.lightShafts.enabled` defaults to `true`, so enabling `lightShaftOcclusion` or `lightShaftBloom` on a `DirectionalLight` activates directional light shafts on perspective cameras with post-processing without extra profile configuration. Direct output, capture views, and orthographic views skip these effects. `direction` points along the light's travel; the camera must face the half-space containing the source (`dot(cameraForward, -direction) > 0`). A nonzero `lightShaftOverrideDirection` replaces the travel vector for shaft projection only.
- Occlusion modulates scattering from atmosphere, analytic fog or volumetric fog. It needs an active scattering consumer and `occlusionMaskDarkness` below one. For radial bloom, check `bloomScale`, `bloomTint` and whether scene highlights exceed `bloomThreshold`. To see shadows crossing a volume from a side view, inspect `VolumetricFog` and the shadow map.

- Secondary `DirectionalLight` entities illuminate the scene without casting shadows.
- On the `high` render quality tier, unspecified shadow maps default to `2048×2048` while explicit `DirectionalLight.mapSize` values up to `4096×4096` are honored (`low`/`medium` remain capped by their quality tier budgets).
- **Close-range / tabletop shadow precision**: `DirectionalLight.shadowDistance` defaults to `200` m for outdoor worlds. For close-range tabletop, still-life, or indoor showcases (`< 5` m across), set tight `shadowDistance: 4`–`8`, `contactShadowLength: 0.04`–`0.12`, and smaller `normalBias` (`0.005`–`0.02`) so cascade 0 packs sub-millimeter shadow detail onto small props instead of stretching texels over 200 m.
- `virtualShadowMap: true` replaces the sun's CSM passes on single-sample WebGPU Deferred and Desktop Forward (defaults: `clipmapLevels: 3`, `firstLevelExtent: 64` m, `maxPhysicalPages: 1024`, `maxRasterWindows: 64`). Unsupported requests fail before submission with `kernel-capability-unsupported`. For large open vistas under tight page budgets, opt into `dynamicBudget: { enabled: true }` or tune `firstLevelExtent` / `maxPhysicalPages`; for ray-marched soft penumbras, use `DirectionalShadowFilterValue.pcssMedium`/`pcssHigh` or `virtualShadowMap.smrt: { enabled: true }`.
- Shadow acne or peter-panning: tune `depthBias` and `normalBias` rather than shrinking camera `near` excessively; verify shadow map contents via `forgeax rhi inspect`.
- Batch static shadow-casting meshes or use `Instances` to avoid multiplying draw calls across all CSM cascades.

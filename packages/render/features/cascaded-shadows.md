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
      intensity: 3.0,
      castShadow: true,
      // Optional soft-penumbra override (omitting shadowFilter uses auto: pcfMobile3 on mobile Forward, pcfVogel elsewhere)
      shadowFilter: DirectionalShadowFilterValue.pcssHigh,
      shadowAngularRadius: 0.00465,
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
```

## Parameters & Defaults

| Light / Field | Units / Default | Intuition |
|:--|:--|:--|
| `color` (all lights) | **Linear RGB** `[1, 1, 1]` | Scene-linear, NOT sRGB. Raw sRGB ratios like `[1, 0.56, 0.18]` look pale cream-yellow instead of warm orange; use `useTemperature` + `temperature` or `srgbToLinear('#ff9238')` (`[1, 0.29, 0.04]`). |
| `useTemperature` / `temperature` | `false` / `6500` K (`[1000, 15000]`) | UE 5.9 Planckian blackbody tint multiplied with `color` on `DirectionalLight`, `PointLight`, `SpotLight`, and `RectAreaLight` (`2200–2700` K warm tungsten/lanterns, `6500` K neutral D65, `7500–9000` K cool moonlight) |
| `DirectionalLight.direction` | World-space travel vector (fallback `[0, -1, 0]`) | Normalized travel direction from light toward scene. Any explicit non-zero `direction` is authoritative even if `Transform` is attached; when omitted/zero, a rotated `Transform` aims along world `-Z`, while an identity or absent `Transform` falls back straight down `[0, -1, 0]`. |
| `DirectionalLight.castShadow` | `false` | First shadow-casting directional light is the sole CSM sun and drives `Atmosphere` |
| `DirectionalLight.shadowFilter` / `shadowAngularRadius` / `maxPenumbraTexels` | `auto` / `0.00465` / `32` | `DirectionalShadowFilterValue` (`pcfMobile3`, `pcf3`, `pcfSoft`, `pcfVogel`, `pcssMedium`, `pcssHigh`); `shadowAngularRadius` and `maxPenumbraTexels` apply only to `pcssMedium`/`pcssHigh` |
| `DirectionalLight.lightShaftOcclusion` / `lightShaftBloom` | `false`, `false` | Pre-TAA scattering occlusion mask and pre-TAA radial sun-shaft bloom (`StandardProfile.lightShafts`) |
| `PointLight.range` / `SpotLight.range` | Meters | Tighter ranges improve clustered light-culling performance |
| `SpotLight.innerConeDeg` / `outerConeDeg` | Degrees | Smooth angular falloff between inner and outer cones |
| `ShadowParticipation` (`cast`, `receive`) | `true`, `true` | Disable `cast` on huge ground planes or tiny decorative decals |

## Limits & Diagnostics

- To check directional light shafts, use a perspective camera with post-processing and `StandardProfile.lightShafts.enabled`. Direct output, capture views and orthographic views skip these effects. `direction` points along the light's travel. The camera must face the half-space containing the source (`dot(cameraForward, -direction) > 0`). A nonzero `lightShaftOverrideDirection` replaces the travel vector for shaft projection only.
- Occlusion modulates scattering from atmosphere, analytic fog or volumetric fog. It needs an active scattering consumer and `occlusionMaskDarkness` below one. For radial bloom, check `bloomScale`, `bloomTint` and whether scene highlights exceed `bloomThreshold`. To see shadows crossing a volume from a side view, inspect `VolumetricFog` and the shadow map.

- Secondary `DirectionalLight` entities illuminate the scene without casting shadows.
- On the `high` render quality tier, unspecified shadow maps default to `2048×2048` while explicit `DirectionalLight.mapSize` values up to `4096×4096` are honored (`low`/`medium` remain capped by their quality tier budgets).
- `virtualShadowMap: true` replaces the sun's CSM passes on single-sample WebGPU Deferred and Desktop Forward (defaults: `clipmapLevels: 3`, `firstLevelExtent: 64` m, `maxPhysicalPages: 1024`, `maxRasterWindows: 64`). Unsupported requests fail before submission with `kernel-capability-unsupported`. For large open vistas under tight page budgets, opt into `dynamicBudget: { enabled: true }` or tune `firstLevelExtent` / `maxPhysicalPages`; for ray-marched soft penumbras, use `DirectionalShadowFilterValue.pcssMedium`/`pcssHigh` or `virtualShadowMap.smrt: { enabled: true }`.
- Shadow acne or peter-panning: tune `depthBias` and `normalBias` rather than shrinking camera `near` excessively; verify shadow map contents via `forgeax rhi inspect`.
- Batch static shadow-casting meshes or use `Instances` to avoid multiplying draw calls across all CSM cascades.

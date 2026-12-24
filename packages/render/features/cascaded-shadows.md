# Direct Lights & Cascaded Shadows

## Overview

Direct lighting supports directional sun lights with Cascaded Shadow Maps (CSM) plus clustered point, spot, and area lights in linear HDR. Only the primary shadow-casting `DirectionalLight` acts as the sun driving CSM and `Atmosphere`.

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { DirectionalLight, PointLight } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { srgbToLinear } from '@forgeax/engine/types';

const world = new World();
world
  .spawn(
    { component: Transform, data: { pos: [0, 10, 0] } },
    {
      component: DirectionalLight,
      data: { useTemperature: true, temperature: 5600, intensity: 3.0, castShadow: true },
    },
  )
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
| `DirectionalLight.castShadow` | `false` | First shadow-casting directional light is the sole CSM sun and drives `Atmosphere` |
| `PointLight.range` / `SpotLight.range` | Meters | Tighter ranges improve clustered light-culling performance |
| `SpotLight.innerConeDeg` / `outerConeDeg` | Degrees | Smooth angular falloff between inner and outer cones |
| `ShadowParticipation` (`cast`, `receive`) | `true`, `true` | Disable `cast` on huge ground planes or tiny decorative decals |

## Limits & Diagnostics

- Secondary `DirectionalLight` entities illuminate the scene without casting shadows.
- On the `high` render quality tier, unspecified shadow maps default to `2048×2048` while explicit `DirectionalLight.mapSize` values up to `4096×4096` are honored (`low`/`medium` remain capped by their quality tier budgets).
- Enabling `virtualShadowMap` on single-sample WebGPU Deferred switches directional sun shadows to independent VSM clipmap variants (omitting CSM lookups); unsupported requests fail pre-submission with `kernel-capability-unsupported`.
- `virtualShadowMap: true` defaults to `clipmapLevels: 3` (`near`, `middle`, `outer`), `firstLevelExtent: 64` m (`middleLevelExtent: 128` m), `maxPhysicalPages: 1024` (64 MiB, accepting up to 4096 at 64 KiB/page), and `maxRasterWindows: 64`. Page allocation prioritizes camera-center pages first and applies the active directional PCF filter across all clipmap levels including `outer`. The depth pool is auto-clamped by `maxPoolBytes`, the device's `maxStorageBufferBindingSize` and `maxBufferSize` (a 128 MiB binding fits 2048 pages). For large open vistas under tight page budgets, opt into `dynamicBudget: { enabled: true }` or tune `firstLevelExtent` / `maxPhysicalPages`. Check `poolPages`, `poolBytes` and `replacementPeakBytes` before comparing runs. Raising the page budget does not change virtual resolution.
- Shadow acne or peter-panning: tune `depthBias` and `normalBias` rather than shrinking camera `near` excessively; verify shadow map contents via `forgeax rhi inspect`.
- Batch static shadow-casting meshes or use `Instances` to avoid multiplying draw calls across all CSM cascades.

## Directional filter selection

Omitting `shadowFilter` stores `DirectionalShadowFilterChoice.auto` until extraction.
Android and iOS Forward views using browser or native profiles resolve it to
`pcfMobile3`. Other views retain `pcfVogel`. Explicit numeric values from
`DirectionalShadowFilterValue` retain their meaning across views. An older
scene that already stores 6 continues to request Vogel. Clear the override by
setting `DirectionalShadowFilterChoice.auto`.

`pcfMobile3` evaluates a 3×3 kernel across 16 depth texels with fractional
outer weights. A soft reverse-Z comparison uses the first cascade's transition
width. When receiver-plane correction is enabled, each sample uses its own
depth offset on the receiver plane. This keeps exposed slopes lit without
moving a whole shadow away from the caster. The filter retains projection, blend, shadow strength,
caster and receiver offsets. It leaves point and spot lights alone.
`pcf3` retains its nine tap locations and `pcfSoft` its existing comparisons.
Only `pcssMedium` and `pcssHigh` use the two PCSS fields.

```ts
import { DirectionalLight, DirectionalShadowFilterValue } from '@forgeax/engine/render';

world.spawn({ component: DirectionalLight, data: {
  direction: [0.2, -0.98, 0],
  shadowFilter: DirectionalShadowFilterValue.pcssHigh,
  shadowAngularRadius: 0.00465,
  maxPenumbraTexels: 32,
} });
```

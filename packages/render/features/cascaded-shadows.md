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
  .spawn({
    component: DirectionalLight,
    data: {
      direction: [-0.45, -0.85, -0.25],
      useTemperature: true,
      temperature: 5600,
      intensity: 3.0,
      castShadow: true,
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
| `DirectionalLight.lightShaftOcclusion` / `lightShaftBloom` | `false`, `false` | Pre-TAA scattering occlusion mask and pre-TAA radial sun-shaft bloom (`StandardProfile.lightShafts`) |
| `PointLight.range` / `SpotLight.range` | Meters | Tighter ranges improve clustered light-culling performance |
| `SpotLight.innerConeDeg` / `outerConeDeg` | Degrees | Smooth angular falloff between inner and outer cones |
| `ShadowParticipation` (`cast`, `receive`) | `true`, `true` | Disable `cast` on huge ground planes or tiny decorative decals |

## Limits & Diagnostics

- Secondary `DirectionalLight` entities illuminate the scene without casting shadows.
- On the `high` render quality tier, unspecified shadow maps default to `2048×2048` while explicit `DirectionalLight.mapSize` values up to `4096×4096` are honored (`low`/`medium` remain capped by their quality tier budgets).
- `virtualShadowMap` replaces the sun's CSM passes on single-sample WebGPU Deferred and Desktop Forward. Unsupported requests fail before submission with `kernel-capability-unsupported`.
- Desktop Forward needs compute, four bind groups and an internal depth prepass. Leave `forwardPrepass` on automatic or enable it. Disable contact shadows and HWRT directional shadows. External depth, direct output, Forward screen-shadow projection and VSM debug viewports are outside this path.
- Forward reconstructs normals from neighboring depths before opaque shading. Page demand includes all covered depths. Standard opaque PBR applies projected visibility only to the receiving primary sun contribution, including when decals use the screen atlas. Transparent surfaces do not consume this mask.
- With `clusterLod.enabled`, each shadow level retains admitted cluster draws up to `clusterLod.maxShadowInstances` (default 256 per level). Excess casters use their ordinary geometry only on the affected levels. `getVirtualShadowMapDiagnostics()?.clusterAdmission` lists admitted rows, fallback-only rows and rejections per view before GPU culling. Ordinary casters without a cluster asset are counted separately in the regular caster total.
- All levels use indexed draws by default. To enable dense caster references on the near, middle and outer levels, set `virtualShadowMap.fineClusterReferences: true` and leave `maxWindowClusterIndices` unset. An explicit limit forces indexed draws on all levels.
- A source index table larger than 65,536 entries can use two words per visible cluster span of up to 384 vertices. References share the window index pool and can increase vertex work on short spans. Overflow rolls back affected writable pages for retry. Check `levels[].cluster.referenceBytes`, `windows[].clusterReferences` and `totalIndexOverflowRollbackPages` in the attribution readback.
- Volumetric fog linked to a shadow-casting directional light requests the outer virtual level as well as screen-visible pages. Injection projects each froxel into the current clipmap and samples the first valid page down to the outer level. The fog uses the same frame uniform, page table, flags and reverse-Z pool as the surface pass. Budget up to 256 outer pages within the existing physical limit. A volume with no valid mapping remains fully lit.
- The ECS bridge publishes one retained scene row per casting `Instances` member while virtual shadows are active. The shadow raster uses its instance index for dirty windows. This increases scene row and CPU preparation costs for large streams. Switching back restores the usual spatial batches.
- Each admitted row has one packed indirect record per level. Window counters scale with rows times `maxRasterWindows`. Raising the row limit leaves the shared compacted index pool capped at 32 MiB. Read `readVirtualShadowMapTelemetry()` after submission for page hits, rollbacks and missing coverage. Check the caster budget separately from main-view occlusion.
- `virtualShadowMap: true` defaults to `clipmapLevels: 3` (`near`, `middle`, `outer`), `firstLevelExtent: 64` m (`middleLevelExtent: 128` m), `maxPhysicalPages: 1024` (64 MiB, accepting up to 4096 at 64 KiB/page), and `maxRasterWindows: 64`. Page allocation prioritizes camera-center pages first and applies the active directional PCF filter across all clipmap levels including `outer`. The depth pool is auto-clamped by `maxPoolBytes`, the device's `maxStorageBufferBindingSize` and `maxBufferSize` (a 128 MiB binding fits 2048 pages). For large open vistas under tight page budgets, opt into `dynamicBudget: { enabled: true }` or tune `firstLevelExtent` / `maxPhysicalPages`; for ray-marched soft penumbras, use `DirectionalShadowFilterValue.pcssMedium`/`pcssHigh` or `virtualShadowMap.smrt: { enabled: true }`. Check `poolPages`, `poolBytes` and `replacementPeakBytes` before comparing runs. Raising the page budget does not change virtual resolution.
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

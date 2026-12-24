# Single-Layer Water System

## Overview

`@forgeax/engine/water` renders oceans, harbors, lakes, and rivers using Unreal-aligned Single-Layer Water shading (depth-based absorption, scattering, refraction, Gerstner/FFT waves, scene-depth shoreline/obstacle foam, clustered local-light specular, SSR + `ReflectionProbe` reflections, underwater volume, and CPU height/buoyancy queries).

## Minimal Usage

Water is an opt-in App addon (`meters`, `XZ` horizontal, `+Y` up) so non-water projects pay zero water bundle cost. Wire three items:

1. **Mount built-in water content in `forge.json`**: add `"assetLibraries": ["@forgeax/engine/content"]` so stock `WaterContent.materials` and `WaterContent.textures` resolve.
2. **Enable the Water addon**:
   - Pack project (`forge.json#roots.build`): provide `ctx.provide('devkitAppOptions', { water: true })` in the build root plugin.
   - Programmatic browser App: pass `water: appWater` (`import { appWater } from '@forgeax/engine/water/app'`) to `createApp(...)`.
3. **Cook & spawn `WaterZoneInstance` + `WaterBodyInstance`**: cook `WaterZoneInput`, `WaterWaveSetInput`, and `WaterBodyInput` via `buildWaterPackOutputs` in a `*.pack.ts`, then load and attach them to entities with `Transform`, `WaterZoneInstance`, and `WaterBodyInstance` (`@forgeax/engine/scene`).

### Minimal Ocean / Harbor Pack & Spawn

```ts
// 1) In your *.pack.ts — cook zone, Gerstner waves, and ocean body (uses built-in WaterContent automatically)
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterMaterialFamily,
  buildWaterPackOutputs,
  type WaterBodyInput,
  type WaterWaveSetInput,
  type WaterZoneInput,
  waterMaterialFamilySlots,
} from '@forgeax/engine/water';
import { ok } from '@forgeax/engine/types';

const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pkgId, key));

// Optional: customize absorption/scattering/roughness/foam while keeping built-in WaterContent textures
const waterFamily = buildWaterMaterialFamily(
  pkgId,
  'material/water',
  {
    absorptionPerM: [0.42, 0.16, 0.10],
    scatteringPerM: [0.012, 0.032, 0.048],
    roughness: 0.04,
    normalStrength: 0.35,
    sceneDepthFoamAmount: 0.75,
    sceneDepthFoamWidthM: 1.1,
  },
  { stockTextures: true },
);

const zone: WaterZoneInput = {
  kind: 'water-zone',
  extentM: { spanXM: 400, spanZM: 400 },
  farExtentM: { spanXM: 2000, spanZM: 2000 },
  farMaterialGuid: waterFamily.guids.far,
  farWaterLevelM: 0,
  farOwnerBodyGuid: guid('body/ocean'),
};
const waves: WaterWaveSetInput = {
  kind: 'water-wave-set',
  waveSource: { kind: 'generated', seed: 42, generatorConfig: { count: 8, amplitudeMaxM: 0.09 } },
};
const ocean: WaterBodyInput = {
  kind: 'water-body',
  type: 'ocean',
  zoneGuid: guid('zone/ocean'),
  waveSetGuid: guid('waves/ocean'),
  fixedWaterDepthM: 6,
  ...waterMaterialFamilySlots(waterFamily, 'ocean'),
};
// Merge `{ ...waterFamily.outputs, ...cookedWater.value }` into definePack build outputs.
```

```ts
// 2) In your engine root plugin — load cooked handles and spawn at desired water surface Y
import { Transform, WaterBodyInstance, WaterZoneInstance } from '@forgeax/engine/scene';

const zoneHandle = (await ctx.assets.load(guid('zone/ocean'), 'water-zone')).unwrap();
const bodyHandle = (await ctx.assets.load(guid('body/ocean'), 'water-body')).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, waterY, 0] } },
  { component: WaterZoneInstance, data: { zone: zoneHandle } },
).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, waterY, 0] } },
  { component: WaterBodyInstance, data: { body: bodyHandle } },
).unwrap();
```

## Parameters & Defaults

| Concept | Role | Intuition |
|:--|:--|:--|
| `WaterContent.materials` (`@forgeax/engine/water/content`) | `ocean`, `ocean-surf`, `lake`, `river`, `far`, `water-info`, `underwater`, `*-lod` | Built-in materials; omitting material slots on `WaterBodyInput` auto-binds stock `WaterContent.materials` |
| `absorptionPerM` / `scatteringPerM` / `specular` | Linear RGB per meter / `[0, 1]` | Controls optical volume absorption, in-scattering, and dielectric `F0 = 0.08 * specular` (`specular: 0.25` gives `F0 = 0.02` for water `IOR = 1.333`; default `0.5` gives `F0 = 0.04`) |
| `roughness` / `normalStrength` | `[0, 1]` | Controls glossy mirror/SSR reflections vs. wind-rippled specular light paths from lamps, moon, and neon |
| `WaterWaveSetInput` (`generatorConfig`) | World meters (`amplitudeMaxM`, `count`) | Shared Gerstner waves across GPU surface normals and CPU height/buoyancy queries; keep `amplitudeMaxM` modest (`0.04–0.12` m) for sheltered harbors |
| `sceneDepthFoamAmount` / `sceneDepthFoamWidthM` | Contact depth in meters | Generates shoreline, quay-wall, and pier-piling contact foam shaded by scene lighting |
| `WaterBodyInput.spline` | Optional closed polygon | Omit on `ocean` for an open sea; pass a closed `spline` on `ocean` to cut out a land/island interior (or use `WaterExclusionVolume`), or use `type: 'lake'` / `'river'` |
| `WaterBodyInput.overlapPriority` | Integer (`-8192..8191`, default `0`) | Resolves multi-body XZ overlap at render time: higher `overlapPriority` cuts out lower-priority water meshes (ties break `river > lake > custom > ocean`) so rivers flowing into lakes/oceans do not double-blend |

## Limits & Diagnostics

- Multi-body scenes combining `river`, `lake`, and `ocean` in the same `WaterZone` automatically subtract higher-priority footprints from lower-priority water surfaces (`overlapPriority`, tie-broken `river > lake > custom > ocean`). For an island surrounded by an ocean, pass a closed `spline` on the `ocean` body to cut out dry land (the cooked outer ocean panels are subdivided for Gerstner waves) or attach `WaterExclusionVolume` to exclude dry basins.
- Single-Layer Water evaluates clustered local lights (point/spot/rect-area), SSR (`ScreenSpaceReflection`), `PlanarReflection`, `ReflectionProbe`, and physical `Skylight` IBL (including captured `Atmosphere` + `VolumetricCloudLayer`) automatically — avoid replacing oceans/harbors with flat Standard PBR quads when water waves, shoreline foam, and optical depth are needed.
- Detail normal evaluation uses a 3-band rotated, domain-warped anti-tiling cascade (near capillary, mid swell bridge, far macro) with horizon-safe Nyquist filtering, and ocean clipmap skirts extend with camera far distance (`>= max(2048 m, 0.94 × far)`).
- During `PlanarReflection` capture views (`fogStartsAtMirror`), coplanar Single-Layer Water surfaces on or below the reflection clip plane are excluded automatically so wave crests never self-capture into planar reflections.
- Single-Layer Water requires depth prepass/opaque scene copy so refraction, absorption, and shoreline foam read true underwater geometry depth (place a seabed or pool-floor mesh beneath the water surface; `type: 'lake'` with a closed `spline` also supports bounded basins/pools directly). For small static refractive surfaces that do not need wave deformation or shoreline foam, `Materials.standard({ baseColor: [1, 1, 1, 1], transmission: 0.96, ior: 1.333, thickness, attenuationColor, attenuationDistance, roughness, planarReflection })` provides refractive volume transmission directly — keep `transmission` near `1.0` with neutral `baseColor` because the `(1 - transmission)` remainder renders as lit opaque diffuse `baseColor`.
- Inspect water scene-depth bindings, wave normals, and foam shading with `forgeax rhi inspect` or `inspectWaterScene` (`@forgeax/engine/water/scene`).

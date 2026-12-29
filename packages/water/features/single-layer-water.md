# Single-Layer Water System

## Overview

`@forgeax/engine/water` renders oceans, lakes, rivers, and custom basins with Single-Layer Water shading (Beer-Lambert depth absorption, Schlick single-scattering, bilateral depth-guarded refraction, Gerstner/FFT waves, C1 detail normals with LEADR/Toksvig roughness conservation, shoreline/crest/shallow foam, SSR + Lumen HWRT + `ReflectionProbe` + `PlanarReflection`, 3D OBB exclusions, underwater post-process, and CPU surface/buoyancy queries). SI meters (`XZ` horizontal, `+Y` up).

| Scene Need | Authoring Route | Setup Required |
| --- | --- | --- |
| Pools, fountains, stepped basins, channels (any static mesh) | `createWaterMaterialAsset({ kind: 'custom', overrides })` on `MeshRenderer` | Runtime `assets.create(...)` only — zero `WaterZone`, `WaterBody`, or `.pack.ts` cook |
| Ocean, lake, river (waves, foam, flowing splines, underwater, buoyancy) | `buildWaterPackOutputs` in `*.pack.ts` + spawn `WaterZoneInstance` & `WaterBodyInstance` | Mount `"assetLibraries": ["@forgeax/engine/content"]` in `forge.json`; pass `sceneComponents: WATER_SCENE_COMPONENTS` for Pack scenes |
| Solid refractive media (glass, crystal, acrylic) | `Materials.standard({ transmission })` (`@forgeax/engine/render`) | Do not use `transmission` for water surfaces; always prefer Single-Layer Water |

DevKit **auto-enables** `appWater` whenever project source or Packs reference `@forgeax/engine/water` (zero bundle cost otherwise; opt out via `devkitAppOptions: { water: false }`; programmatic `createApp(...)` callers pass `water: appWater` from `@forgeax/engine/water/app`). Query live `.d.ts` via `pnpm exec forgeax api --facade water`.

## Minimal Usage

### Standalone SLW Surface (Any Mesh, Zero Pack)

```ts
import { createPlaneGeometry, transformGeometry } from '@forgeax/engine/geometry';
import { MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { createWaterMaterialAsset } from '@forgeax/engine/water';

const waterMesh = assets.create(
  transformGeometry(createPlaneGeometry(24, 24, 1, 1).unwrap(), { euler: [-Math.PI / 2, 0, 0] }).unwrap(),
).unwrap();
const waterMat = assets.create(
  createWaterMaterialAsset({
    kind: 'custom',
    overrides: {
      absorptionDistanceM: [0.35, 1.4, 2.8],
      absorptionScale: 2.5,
      scatteringColor: [0.02, 0.14, 0.22],
      scatteringScalePerM: 0.06,
      waterRoughness: 0.025,
      nearNormalStrength: 0.22,
      causticsMaxIntensity: 0.35,
    },
  }),
).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, waterY, 0] } },
  { component: MeshFilter, data: { assetHandle: waterMesh } },
  { component: MeshRenderer, data: { materials: [waterMat] } },
).unwrap();
```

### Ocean / Lake / River Pack & Runtime Spawn

```ts
// 1) *.pack.ts — cook zone, waves, and ocean/lake/river bodies (auto-binds WaterContent)
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterPackOutputs,
  WATER_SCENE_COMPONENTS,
  type WaterBodySourceInput,
  type WaterWaveSetSourceInput,
  type WaterZoneSourceInput,
} from '@forgeax/engine/water';

const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pkgId, key));

export default definePack({
  schemaVersion: '2.0.0',
  packageId: pkgId,
  sceneComponents: WATER_SCENE_COMPONENTS,
  async build() {
    const zone: WaterZoneSourceInput = {
      kind: 'water-zone',
      extentM: { spanXM: 512, spanZM: 512 },
      farExtentM: { spanXM: 4096, spanZM: 4096 },
    };
    const waves: WaterWaveSetSourceInput = {
      kind: 'water-wave-set',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorConfig: { count: 16, amplitudeMinM: 0.02, amplitudeMaxM: 0.45, smallWaveSteepness: 0.1 },
      },
    };
    // ocean: omit spline (or closed island cutout); lake: closed spline (>=3 pts);
    // river: open spline with { positionM, widthM, depthM, velocityMPerSec }.
    const ocean: WaterBodySourceInput = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid: guid('zone/ocean'),
      waveSetGuid: guid('waves/ocean'),
      fixedWaterDepthM: 12.0,
      targetWaveMaskDepthM: 16.0,
      materialOverrides: { absorptionDistanceM: [0.35, 1.5, 3.0], absorptionScale: 5.0, waterRoughness: 0.04, foamDistanceM: 2.0 },
    };
    return buildWaterPackOutputs({ 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean }, { packageId: pkgId });
  },
});

// 2) Engine plugin — load cooked handles and spawn at water surface Y
const zoneHandle = (await ctx.assets.load(guid('zone/ocean'), 'water-zone')).unwrap();
const bodyHandle = (await ctx.assets.load(guid('body/ocean'), 'water-body')).unwrap();
world.spawn({ component: Transform, data: { pos: [0, waterY, 0] } }, { component: WaterZoneInstance, data: { zone: zoneHandle } }).unwrap();
world.spawn({ component: Transform, data: { pos: [0, waterY, 0] } }, { component: WaterBodyInstance, data: { body: bodyHandle } }).unwrap();
```

## Parameters & Defaults

| Parameter / Concept | Default / Range | Contract |
| --- | --- | --- |
| `WaterContent.materials` (`@forgeax/engine/water/content`) | `ocean`, `lake`, `river`, `custom`, transitions, `far-mesh`, `water-info`, `underwater` | Omitted slots auto-bind stock materials; `materialOverrides`/`staticSwitches` emit derived variants automatically when `"@forgeax/engine/content"` is mounted |
| `absorptionDistanceM` / `absorptionScale` / `scatteringColor` / `scatteringScalePerM` / `waterAlbedo` | `absorptionScale: 8.0`, `waterAlbedo: [0.85, 0.85, 0.85]` | $\sigma_a = 1 / (\text{absorptionDistanceM} \cdot \text{absorptionScale})$ (higher `absorptionScale` = clearer). `waterAlbedo` is **foam diffuse**, not bulk water color |
| `waterSpecular` / `fresnelSpecular` / `waterRoughness` / `nearNormalStrength` | `0.225` / `0.225` / `0.02..0.1` / `0.25` | $F_0 = 0.08 \cdot \text{Specular} = 0.018$ (`IOR = 1.333`), LEADR/Toksvig roughness conservation, C1 rotated near/far detail normals |
| `WaterWaveSetSourceInput.generatorConfig` | `amplitudeMinM: 0.04`, `wavelengthMinM: 5.21`, `smallWaveSteepness: 0.1`, `largeWaveSteepness: 0.2`, `directionAngularSpreadDegrees: 1325` | Shared `'gerstner-simple'` GPU WPO + CPU buoyancy waves. Must satisfy `Min <= Max` (lower `amplitudeMinM`/`wavelengthMinM` when shrinking max below defaults). Narrow spread to `25..45` for directional swell |
| `refractionNear` / `refractionFar` / `riverNormalFlatness` / `riverFoamScaleM` | Screen-space offset multipliers / normal blend / world UV scale | `refractionNear`/`Far` scale UV offset from normal delta (keep small over shallow beds; setting `1.33` exaggerates distortion). `riverNormalFlatness` trades ripple breakup vs clarity; `riverFoamScaleM` sets flow foam/normal wavelength |
| `enableOceanFoam` / `foamDistanceM` / `foamPower` / `foamBoost` | **`f32`** `1.0` (`ocean`) / `0.0` (others) | Shoreline + crest convergence foam (`enableOceanFoam` is numeric `1.0`/`0.0`, not `boolean`) |
| `channelDepthM` / `overlapPriority` | `20` (`ocean`), `5` (`lake`), `2.56` (`river`); `-8192..8191` | Higher `overlapPriority` wins in multi-body zones (tie-break: `river > lake > custom > ocean`) |

## Limits & Diagnostics

- **Opaque bed depth & `WaterTerrainProvider`**: SLW requires opaque geometry below water for refraction, Beer-Lambert depth, and caustics. In `WaterZone`/`WaterBody` scenes, attach `WaterTerrainProvider` (`{}`) on static-mesh `MeshFilter` beds to feed GPU `WaterInfoTexture` (plus a physics `Collider` for `WaterPontoonSet` buoyancy raycasts), or bind a `Terrain` asset for CPU `queryBody` ground sampling.
- **Seabed caustics**: Evaluated on water-surface fragments over refracted opaque color before tonemapping (`causticsMaxIntensity` base `0.4`, signed RGB modulation clamped to `[-0.35, 1.5]`). Contributes zero on far mesh, underwater back faces, missing refracted depth, effective intensity `<= 0.001`, or effective depth outside `(0.04 m, 4.5 m)`.
- **Multi-body zones, exclusions & `FarMesh`**: Higher-priority footprints auto-subtract via `WaterInfo` + transition buckets (`river-to-lake-transition`, `river-to-ocean-transition`). `lake` has no `holes` (use a closed `spline` on `ocean` for islands, or attach `WaterExclusionVolume` to clip 3D OBB drydocks/interiors and suppress underwater post-process). `farExtentM` enables `Water_FarMesh` (auto-matches `ocean` overrides/`waterOceanPatch: true`; non-ocean zones pair `farExtentM` + `farWaterLevelM`). For open-ocean horizons, pair `farExtentM` (`40000–60000` m) with `camera.far >= 65000`.
- **Reflections & Gerstner border**: Gerstner WPO tapers smoothly into `FarMesh` at the `WaterZone` border; `WaterInfoTexture` uses 4-tap `f32` wet-masked shoreline sampling; Deferred SLW reuses its Water GBuffer directly for Lumen HWRT; `PlanarReflection` (on the active `Camera`) masks below-horizon rays and excludes coplanar water automatically.
- **Buoyancy, Ocean FFT & Shallow Water**: `WaterPontoonSet` `buoyancyCoefficientNPerM3` (default `1000` $\text{N/m}^3$, absolute volumetric force density supporting $\sim 102\text{ kg/m}^3$ — scale up for heavier hulls; `centerPontoonsOnCOM: true` normalizes by $1/N$). Spectral FFT requires `world.insertResource(WATER_OCEAN_FFT_RESOURCE, {})` (`@forgeax/engine/water/render`) + `staticSwitches: { waterOceanPatch: true }`. Interactive shallow water (`WaterFluidSimulation` with `enabledFeatures: []`, `staticSwitches: { waterFluidSimulation: true }`, `simFoamContrast: 0.2` on ocean wakes) uses `new ShallowWaterSettings({ shallowWaterSimParameters: { worldGridSizeM: 20, resolutionMaxAxis: 512 } })` via `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` and requires both `Collider` + `WaterShallowCollider` on moving actors.
- **Inspection**: Call `inspectWaterScene(world)` (`@forgeax/engine/water/scene`) for live zones/bodies/exclusions/waterInfo/buoyancy/underwater/issues, or capture GPU passes via `forgeax rhi inspect`.

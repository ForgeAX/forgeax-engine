# Single-Layer Water System

## Overview

`@forgeax/engine/water` renders oceans, lakes, rivers, and basins via Single-Layer Water (Beer-Lambert absorption, Schlick scattering, depth-guarded refraction, Gerstner/FFT waves, C1 detail normals + LEADR/Toksvig roughness, shoreline/crest foam, SSR/DynamicGi/`ReflectionProbe`/`PlanarReflection`, 3D OBB exclusions, underwater post-process, CPU buoyancy). SI meters (`XZ` horizontal, `+Y` up).

| Scene Need | Route | Setup |
| --- | --- | --- |
| Pools, fountains, basins (any static mesh) | `createWaterMaterialAsset({ kind: 'custom', overrides })` on `MeshRenderer` | Runtime `assets.create(...)` only — zero `WaterZone`/`WaterBody`/`.pack.ts` |
| Ocean, lake, river (waves, foam, splines, underwater, buoyancy) | `buildWaterPackOutputs` in `*.pack.ts` + spawn `WaterZoneInstance` & `WaterBodyInstance` | `"assetLibraries": ["@forgeax/engine/content"]` in `forge.json`; `sceneComponents: WATER_SCENE_COMPONENTS` |
| Solid refractive glass/crystal | `Materials.standard({ transmission })` (`@forgeax/engine/render`) | Always use SLW for water, not `transmission` |

DevKit auto-enables `appWater` whenever `@forgeax/engine/water` is imported (opt out: `devkitAppOptions: { water: false }`; `createApp` passes `water: appWater` from `@forgeax/engine/water/app`). Live types: `pnpm exec forgeax api --facade water`.

## Minimal Usage

```ts
// 1. Standalone SLW surface on any mesh (zero Pack)
import { createPlaneGeometry, transformGeometry } from '@forgeax/engine/geometry';
import { MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { createWaterMaterialAsset } from '@forgeax/engine/water';

const mesh = assets.create(transformGeometry(createPlaneGeometry(24, 24, 1, 1).unwrap(), { euler: [-Math.PI / 2, 0, 0] }).unwrap()).unwrap();
const mat = assets.create(createWaterMaterialAsset({
  kind: 'custom',
  overrides: { absorptionDistanceM: [0.35, 1.4, 2.8], absorptionScale: 2.5, scatteringColor: [0.02, 0.14, 0.22], scatteringScalePerM: 0.06, waterRoughness: 0.025, nearNormalStrength: 0.22, causticsMaxIntensity: 0.35 },
})).unwrap();
world.spawn({ component: Transform, data: { pos: [0, waterY, 0] } }, { component: MeshFilter, data: { assetHandle: mesh } }, { component: MeshRenderer, data: { materials: [mat] } }).unwrap();
```

```ts
// 2. Ocean/Lake/River *.pack.ts (ocean: omit spline or closed island; lake: closed spline >=3 pts; river: open spline w/ widthM, depthM, velocityMPerSec)
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { buildWaterPackOutputs, WATER_SCENE_COMPONENTS, type WaterBodySourceInput, type WaterWaveSetSourceInput, type WaterZoneSourceInput } from '@forgeax/engine/water';

const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
const guid = (k: string) => AssetGuid.format(AssetGuid.derive(pkgId, k));
export default definePack({
  schemaVersion: '2.0.0', packageId: pkgId, sceneComponents: WATER_SCENE_COMPONENTS,
  build: async () => buildWaterPackOutputs({
    'zone/ocean': { kind: 'water-zone', extentM: { spanXM: 512, spanZM: 512 }, farExtentM: { spanXM: 4096, spanZM: 4096 } } satisfies WaterZoneSourceInput,
    'waves/ocean': { kind: 'water-wave-set', waveSource: { kind: 'generated', seed: 42, generatorConfig: { count: 16, amplitudeMinM: 0.02, amplitudeMaxM: 0.45, smallWaveSteepness: 0.1 } } } satisfies WaterWaveSetSourceInput,
    'body/ocean': { kind: 'water-body', type: 'ocean', zoneGuid: guid('zone/ocean'), waveSetGuid: guid('waves/ocean'), fixedWaterDepthM: 12, targetWaveMaskDepthM: 16, materialOverrides: { absorptionDistanceM: [0.35, 1.5, 3.0], absorptionScale: 5.0, waterRoughness: 0.04, foamDistanceM: 2.0 } } satisfies WaterBodySourceInput,
  }, { packageId: pkgId }),
});
// Runtime: load 'zone/ocean' ('water-zone') & 'body/ocean' ('water-body'), spawn WaterZoneInstance & WaterBodyInstance at waterY.
```

## Parameters & Defaults

| Parameter | Default | Contract |
| --- | --- | --- |
| `WaterContent.materials` (`@forgeax/engine/water/content`) | `ocean`/`lake`/`river`/`custom`/transitions/`far-mesh`/`water-info`/`underwater` | Auto-bound; `materialOverrides`/`staticSwitches` emit derived variants when `"@forgeax/engine/content"` is mounted |
| `absorptionDistanceM` / `absorptionScale` / `scatteringColor` / `scatteringScalePerM` / `waterAlbedo` | `absorptionScale: 8`, `waterAlbedo: [0.85,0.85,0.85]` | $\sigma_a = 1/(\text{absorptionDistanceM}\cdot\text{absorptionScale})$ (higher scale = clearer). `waterAlbedo` is **foam diffuse**, not bulk water color |
| `waterSpecular` / `fresnelSpecular` / `waterRoughness` / `nearNormalStrength` | `0.225`/`0.225`/`0.02..0.1`/`0.25` | $F_0 = 0.018$ (`IOR 1.333`), LEADR/Toksvig conservation, C1 detail normals |
| `WaterWaveSetSourceInput.generatorConfig` | `ampMin: 0.04`, `wlMin: 5.21`, `steep: 0.1/0.2`, `spreadDeg: 1325` | Shared Gerstner GPU WPO + CPU buoyancy. Enforce `Min <= Max`; narrow spread (`25..45`) for directional swell |
| `refractionNear` / `Far` / `riverNormalFlatness` / `riverFoamScaleM` | UV offset / normal blend / flow scale | Keep `refractionNear`/`Far` small over shallow beds (`1.33` exaggerates distortion) |
| `enableOceanFoam` / `foamDistanceM` / `foamPower` / `foamBoost` | **`f32`** `1.0` (`ocean`) / `0.0` | Numeric `1.0`/`0.0` (not `boolean`) for shoreline + crest foam |
| `channelDepthM` / `overlapPriority` | `20`/`5`/`2.56`; `-8192..8191` | Higher priority wins (`river > lake > custom > ocean` tie-break) |

## Limits & Diagnostics

- **Opaque bed & caustics**: SLW needs opaque geometry below water for refraction, depth, and caustics (`causticsMaxIntensity` base `0.4`, active within `0.04–4.5 m`). Attach `WaterTerrainProvider` (`{}`) on static-mesh beds for `WaterInfoTexture` (plus `Collider` for `WaterPontoonSet`), or bind `Terrain` for CPU `queryBody`.
- **Multi-body, exclusions & `FarMesh`**: Higher-priority footprints auto-subtract with transitions. `lake` has no `holes` (use closed `spline` on `ocean` for islands, or `WaterExclusionVolume` 3D OBB for drydocks/interiors). Pair `farExtentM` (`40000–60000 m`) with `camera.far >= 65000`; `PlanarReflection` auto-excludes coplanar water.
- **Buoyancy, FFT & shallow fluid**: `WaterPontoonSet.buoyancyCoefficientNPerM3` defaults `1000` (`~102 kg/m^3`; scale up for heavy hulls). FFT needs `WATER_OCEAN_FFT_RESOURCE` + `staticSwitches: { waterOceanPatch: true }`. Shallow fluid (`WaterFluidSimulation`, `waterFluidSimulation: true`) uses `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` + `Collider` & `WaterShallowCollider`. Inspect via `inspectWaterScene(world)` (`@forgeax/engine/water/scene`) or `forgeax rhi inspect`.

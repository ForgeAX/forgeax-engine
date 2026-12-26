# Single-Layer Water System

## Overview

`@forgeax/engine/water` renders oceans, harbors, lakes, rivers, and custom basins using ForgeaX Single-Layer Water shading (Beer-Lambert depth absorption, Schlick phase single-scattering, bilateral depth-guarded refraction, Gerstner and spectral FFT waves, C1 near/far rotated detail normals with LEADR/Toksvig roughness conservation, shoreline/crest/shallow-water foam, clustered local-light specular, SSR + Lumen HWRT Water-GBuffer + `ReflectionProbe` + `PlanarReflection` reflections, 3D OBB exclusion volumes, underwater post-processing, and CPU surface/buoyancy queries).

## Minimal Usage

Water is an opt-in App addon (`meters`, `XZ` horizontal, `+Y` up) so non-water projects pay zero water bundle cost. Use `pnpm exec forgeax api --facade water` or `pnpm exec forgeax api "WaterZoneSourceInput,WaterBodySourceInput,WaterWaveSetSourceInput"` to query exact live `.d.ts` signatures and defaults. Wire three items:

1. **Mount built-in water content in `forge.json`**: add `"assetLibraries": ["@forgeax/engine/content"]` so stock `WaterContent.materials` and `WaterContent.textures` (`@forgeax/engine/water/content`) resolve.
2. **Enable the Water addon**:
   - Pack project (`forge.json#roots.build`): provide `ctx.provide('devkitAppOptions', { water: true })` in the build root plugin.
   - Programmatic browser App: pass `water: appWater` (`import { appWater } from '@forgeax/engine/water/app'`) to `createApp(...)`.
3. **Cook & spawn `WaterZoneInstance` + `WaterBodyInstance`**: cook `WaterZoneSourceInput`, `WaterWaveSetSourceInput`, and `WaterBodySourceInput` via `buildWaterPackOutputs` in a `*.pack.ts` (pass `sceneComponents: WATER_SCENE_COMPONENTS` to `definePack` whenever authoring water components inside a Pack `SceneAsset`), then load and attach them to entities with `Transform` (`@forgeax/engine/scene`), `WaterZoneInstance`, and `WaterBodyInstance` (`@forgeax/engine/water`).

### Minimal Ocean / Harbor Pack & Spawn

```ts
// 1) In your *.pack.ts — cook zone, Gerstner waves, and ocean body (uses built-in WaterContent automatically)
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
        generatorConfig: {
          count: 16,
          amplitudeMinM: 0.02,
          amplitudeMaxM: 0.45,
          smallWaveSteepness: 0.1,
        },
      },
    };
    const ocean: WaterBodySourceInput = {
      kind: 'water-body',
      type: 'ocean',
      zoneGuid: guid('zone/ocean'),
      waveSetGuid: guid('waves/ocean'),
      fixedWaterDepthM: 12.0,
      targetWaveMaskDepthM: 16.0,
      materialOverrides: {
        absorptionDistanceM: [0.35, 1.5, 3.0],
        absorptionScale: 5.0,
        waterRoughness: 0.04,
        foamDistanceM: 2.0,
      },
    };
    return buildWaterPackOutputs(
      { 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    );
  },
});
```

```ts
// 2) In your engine root plugin — load cooked handles and spawn at desired water surface Y
import { Transform } from '@forgeax/engine/scene';
import { WaterBodyInstance, WaterZoneInstance } from '@forgeax/engine/water';

const zoneHandle = (await ctx.assets.load(guid('zone/ocean'), 'water-zone')).unwrap();
const bodyHandle = (await ctx.assets.load(guid('body/ocean'), 'water-body')).unwrap();
world
  .spawn(
    { component: Transform, data: { pos: [0, waterY, 0] } },
    { component: WaterZoneInstance, data: { zone: zoneHandle } },
  )
  .unwrap();
world
  .spawn(
    { component: Transform, data: { pos: [0, waterY, 0] } },
    { component: WaterBodyInstance, data: { body: bodyHandle } },
  )
  .unwrap();
```

## Parameters & Defaults

| Concept | Role | Intuition |
|:--|:--|:--|
| `WaterContent.materials` (`@forgeax/engine/water/content`) | `ocean`, `lake`, `river`, `custom`, `river-to-lake-transition`, `river-to-ocean-transition`, `far-mesh`, `water-info`, `underwater` | Built-in stock water materials; omitting material slots auto-binds stock `WaterContent.materials` (and `materialOverrides` / `staticSwitches` emit derived variants automatically without needing `includeMaterialClosure: true` when `"@forgeax/engine/content"` is mounted) |
| `absorptionDistanceM` / `absorptionScale` / `scatteringColor` / `scatteringScalePerM` / `waterAlbedo` | RGB meters & scale / linear RGB & $\text{m}^{-1}$ / foam RGB | Beer-Lambert absorption $\sigma_a = 1 / (\text{absorptionDistanceM} \cdot \text{absorptionScale})$ (`absorptionScale = 8.0` is in the denominator: higher = clearer, lower = darker) and single-scattering; `waterAlbedo` (`[0.85, 0.85, 0.85]`) is the foam diffuse albedo, not bulk water color |
| `waterSpecular` / `fresnelSpecular` / `waterRoughness` / `nearNormalStrength` | `[0, 1]` | Dielectric specular $F_0 = 0.08 \cdot \text{Specular}$ (default `waterSpecular: 0.225`, `fresnelSpecular: 0.225` $\implies F_0 = 0.018$, `IOR = 1.333`), grazing Fresnel roughness (`0.02..0.1`) with LEADR/Toksvig sub-pixel ripple roughness conservation, and C1 overlapping near/rotated-far 3-tap detail normals (`0.25`) |
| `WaterWaveSetSourceInput` (`generatorConfig`) | World meters (`amplitudeMinM`, `amplitudeMaxM`, `wavelengthMinM`, `wavelengthMaxM`, `smallWaveSteepness`) | Shared `'gerstner-simple'` waves across GPU WPO/normals/crest foam and CPU surface/buoyancy queries. Bounds require `amplitudeMinM` (default `0.04`) `<= amplitudeMaxM` and `wavelengthMinM` (default `5.21`) `<= wavelengthMaxM` (always lower `amplitudeMinM` / `wavelengthMinM` when shrinking max bounds below their defaults); ocean defaults use `smallWaveSteepness: 0.1`, `largeWaveSteepness: 0.2`; default `directionAngularSpreadDegrees: 1325` is omnidirectional chop, narrow to `25..45` for directional swell |
| `refractionNear` / `refractionFar` / `riverNormalFlatness` / `riverFoamScaleM` | Screen-space offset multipliers, normal blend, & world UV scale | `refractionNear` and `refractionFar` drive screen-space UV offset amplitude from the surface-to-geometric normal delta rather than physical Snell ray tracing (equating them to the full physical refractive index of water exaggerates screen-space distortion over shallow submerged detail; smaller near-baseline multipliers keep shallow beds legible, while larger multipliers amplify lens-like ripple shimmer). On flowing channels, `riverNormalFlatness` blends dual-phase flow normals toward the geometric surface normal to trade ripple breakup against underwater clarity, and `riverFoamScaleM` controls the world-space tiling wavelength of flow-advected foam and normal detail |
| `enableOceanFoam` / `foamDistanceM` / `foamPower` / `foamBoost` | Numeric `f32` switch (`1.0` / `0.0`) & contact meters | `BeachFoam` shoreline + analytic Gerstner crest convergence foam (`enableOceanFoam` is an `f32` value `1.0` = enabled by default on `ocean`, `0.0` = disabled on `lake` / `river` / `custom` / `far-mesh`, rather than `boolean`) |
| `WaterBodySourceInput.channelDepthM` / `overlapPriority` | Positive meters / integer (`-8192..8191`) | Default `channelDepthM` is `20.0 m` (`ocean`), `5.0 m` (`lake`), `2.56 m` (`river`); higher `overlapPriority` wins in multi-body zones (ties break `river > lake > custom > ocean`) |

## Limits & Diagnostics

- Single-Layer Water evaluates its seabed caustics on water-surface fragments. The input is the opaque scene colour sampled through refraction. The calculation adds a modulation to linear scene radiance before tone mapping. It does not write to the submerged object’s material or to an independent underwater light projection. A transmissive Standard material uses a separate path.
- `causticsMaxIntensity` (base `0.4`) scales a procedural pattern under directional lighting. The effective intensity, bottom and cloud shadows, optical transmission, sampling footprint and far blend enter the modulation. The signed RGB modulation is clamped to [−0.35, 1.5] before multiplying the transmitted scene colour. Far mesh, underwater back faces at or below water level, missing refracted depth, effective intensity ≤ 0.001 and effective depth outside (0.04 m, 4.5 m) contribute zero.

- Multi-body scenes combining `river`, `lake`, and `ocean` in the same `WaterZone` automatically subtract higher-priority footprints via `WaterInfo` and transition buckets (`river-to-lake-transition`, `river-to-ocean-transition`). `lake` triangulates a single closed outer spline (no input `holes`): pass a closed `spline` on an `ocean` body to cut out an island interior, or attach `WaterExclusionVolume` (`@forgeax/engine/water`) to clip drydock/interior 3D OBB regions and suppress underwater post-processing inside them.
- `Water_FarMesh` tiles (`farExtentM`, single-sided outer margin around `WaterZone`; disabled when omitted) evaluate at `FixedZ / FixedWaterDepth` outside the dynamic `WaterZone` bounds; when `farMaterialGuid` is omitted on a zone paired with an `ocean` body that authors optical overrides or `waterOceanPatch: true`, `buildWaterPackOutputs` automatically synthesizes an optically matched `far-mesh` variant (and honors `waterOceanPatch: true` on `FarMesh` at runtime). Non-Ocean zones enable `FarMesh` by pairing `farExtentM` with `farWaterLevelM` (no `farOwnerBodyGuid` required). For low-camera open-ocean horizons, explicitly pair `farExtentM` (`40000–60000` m) with `camera.far >= 65000`.
- `WaterInfoTexture` uses 4-tap `f32` bilinear sampling (with wet-masked shoreline velocity filtering to eliminate dry-shore bias and shallow iso-depth contour banding), SLW above-water refraction guards against elevated dry shore slopes behind foreground water, Gerstner WPO tapers smoothly at the outer `WaterZone` border where it meets `FarMesh` (preserving full zone waves and CPU-buoyancy parity), 3-tap `WaterTextureSurface` detail normals blend continuously with rotated distant anti-tiling and LEADR/Toksvig roughness conservation, Deferred SLW reuses its rasterized Water GBuffer directly for Lumen HWRT reflections when Lumen is enabled (skipping redundant prepasses and supporting Quadtree `WaterMesh`), and `PlanarReflection` (attached directly to the active `Camera` entity) masks below-horizon mirrored rays to `alpha = 0` and smoothly fades off-frustum wave-distorted rays into SSR / probes / Skylight IBL while excluding coplanar water surfaces automatically.
- Single-Layer Water requires opaque depth/scene copy so refraction, Beer-Lambert transmittance, and shoreline foam read true underwater geometry depth: attach `WaterTerrainProvider` with `{}` on static-mesh `MeshFilter` entities to drive GPU `WaterInfoTexture` (also attach a physics `Collider` on static-mesh seabeds when `WaterPontoonSet` buoyancy depth raycasts are used), or bind a heightfield `Terrain` asset when CPU `queryBody` ground sampling is required. For small static refractive surfaces that do not need wave deformation or shoreline foam, `Materials.standard({ baseColor: [1, 1, 1, 1], transmission: 0.96, ior: 1.333, thickness, attenuationColor, attenuationDistance, roughness, planarReflection })` provides refractive volume transmission directly — keep `transmission` near `1.0` with neutral `baseColor` because the `(1 - transmission)` remainder renders as lit opaque diffuse `baseColor`.
- Buoyancy (`WaterPontoonSet`) uses `buoyancyCoefficientNPerM3 = 1000` as an absolute volumetric buoyancy force density in $\text{N/m}^3$ (applied force does not multiply by body mass, so default `1000` $\text{N/m}^3$ supports $\sim 102\text{ kg/m}^3$ — scale up `buoyancyCoefficientNPerM3` or pontoon radius for heavier hulls), with `centerPontoonsOnCOM: true` normalizing $N$ pontoons by $1/N$. Spectral ocean FFT runs with `world.insertResource(WATER_OCEAN_FFT_RESOURCE, {})` (`WaterOceanFftWorldState` from `@forgeax/engine/water/render`) on `staticSwitches: { waterOceanPatch: true }` bodies; interactive shallow water (`WaterFluidSimulation` with `enabledFeatures: []` and `staticSwitches: { waterFluidSimulation: true }`, overriding `simFoamContrast: 0.2` on `ocean` wakes) uses `new ShallowWaterSettings({ shallowWaterSimParameters: { worldGridSizeM: 20, resolutionMaxAxis: 512 }, ... })` via `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` and requires both physics `Collider` + `WaterShallowCollider` on moving actors.
- Inspect live scene state (`installed`, `cameraSubmerged`, `zones`, `bodies`, `exclusions`, `waterInfo`, `quadTree`, `buoyancy`, `underwater`, `issues`) with `inspectWaterScene(world)` (`@forgeax/engine/water/scene`) or RHI capture tools (`forgeax rhi inspect`).

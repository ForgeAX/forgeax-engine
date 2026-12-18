---
name: forgeax-engine-water
description: >-
  ForgeAX Engine water authoring guide. Use when creating lakes, rivers, oceans,
  or custom water, tuning Single-Layer Water optics, foam, or underwater views,
  or adding buoyancy, exclusion volumes, shallow fluid, Ocean FFT, or caustics.
---

# forgeax-engine-water

[Simplified Chinese](SKILL.zh-CN.md)

## Quick wiring gate

Water is an opt-in App addon (`meters`, `XZ` horizontal, `+Y` up). Without it, no water asset decoders or passes run. Wire three items:

1. **Mount Engine Content in `forge.json`** so stock `WaterContent.materials` and `WaterContent.textures` resolve from `@forgeax/engine/content`:
   - `"assetLibraries": ["@forgeax/engine/content"]`
   - Derive `roots.engine` and `roots.build` from `packageId` + lowercase kebab-case source keys (`'plugin/engine'`, `'plugin/build'`); check with `pnpm exec forgeax asset plugin inspect --json`.
2. **Enable the Water App addon**:
   - DevKit Pack project: build root plugin provides `ctx.provide('devkitAppOptions', { water: true })`.
   - Programmatic browser App: `createApp(canvas, { water: appWater })` (`appWater` from `@forgeax/engine/water/app`).
3. **Register scene components in `definePack`**: include `Transform`, `WaterZoneInstance`, and `WaterBodyInstance` from `@forgeax/engine/scene` alongside lights, camera, and meshes.

| Need | Primary API | Package facade |
|:--|:--|:--|
| Built-in stock water materials & textures | `WaterContent.materials` (`ocean`, `ocean-surf`, `lake`, `river`, `far`, `water-info`, `underwater`, `*-lod`), `WaterContent.textures`, `WaterContent.sampler` | `@forgeax/engine/water/content` |
| Custom optics/foam material family | `buildWaterMaterialFamily(pkgId, prefix, values, options)` + `waterMaterialFamilySlots(familyOrGuids, type)` | `@forgeax/engine/water` |
| Cook zones, waves, and bodies | `buildWaterPackOutputs({ ... }, { packageId })` with `WaterZoneInput`, `WaterWaveSetInput`, `WaterBodyInput` | `@forgeax/engine/water` |
| Drydocks, tunnels, hull interiors | `WaterExclusionVolume`, `WaterExclusionMode` | `@forgeax/engine/scene` |
| Buoyancy & surface/flow queries | `WaterPontoonSet`, `WATER_SYSTEM_RESOURCE`, `WATER_BUOYANCY_RESOURCE` | `@forgeax/engine/scene`, `@forgeax/engine/water` |
| Contact wakes & shallow fluid | `WaterContactProbeSet`, `WaterFluidSimulation` | `@forgeax/engine/scene`, `@forgeax/engine/water` |
| Ocean FFT, river bake, caustics | `WATER_OCEAN_FFT_RESOURCE`, `encodeWaterRiverBakeTexture`, `createWaterGerstnerCausticsFeature` | `@forgeax/engine/water/render`, `@forgeax/engine/water/caustics` |
| Runtime inspection | `inspectWaterScene`, `inspectWaterRenderCapabilities` | `@forgeax/engine/water/scene`, `@forgeax/engine/water/render` |
| Standalone decorative water prop | `Materials.surface` / stock `single-layer-medium` | [`forgeax-engine-material`](../forgeax-engine-material/SKILL.md) |

## Built-in assets and UE-aligned authoring contract

`WaterContent` (`@forgeax/engine/water/content`) ships ready-to-use built-in water materials and GPU-generated textures (`normal`, `foam`, `foam-normal`, `surf-foam`, `river-diffuse`, `river-normal`, `noise`, `volume-noise`, `impulse-noise`) through `@forgeax/engine/content`.

### Path 1: Zero-custom-material start (built-in `WaterContent`)

`buildWaterPackOutputs` normalizes minimal UE-aligned inputs (`WaterZoneInput`, `WaterWaveSetInput`, `WaterBodyInput`) into strict runtime assets:
- Omitted `WaterBodyInput` material slots default automatically to `waterMaterialFamilySlots(WaterContent.materials, body.type)` (or pass `waterMaterialFamilySlots(WaterContent.materials, 'ocean')` / `WaterContent.materials['ocean-surf']` explicitly).
- `WaterZoneInput` requires only `{ kind: 'water-zone', extentM: { spanXM, spanZM } }`; omitted `tileSizeM`, `tessellationFactor` (`6`), `lodScale` (`1`), `waterInfo` (`256×256 rgba16f`), and `farMaterialGuid` (`WaterContent.materials.far` when `farExtentM` is set) are filled automatically.
- `WaterWaveSetInput` with `waveSource: { kind: 'generated', seed }` defaults `generatorId` (`SIMPLE_GERSTNER_WAVE_GENERATOR_ID`), `generatorVersion`, `SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS`, `depthMaskM`, `timeSource: 'scene-clock'`, and auto-derives `maxWaveHeightM` onto referencing bodies.
- `WaterBodyInput`: `ocean` without `spline` cooks a hole-free open ocean; `ocean` with a closed `spline` cuts an island interior; `lake`/`river` spline points need only `{ positionM: [x, y, z] }`.

### Path 2: Custom optics / foam family (`buildWaterMaterialFamily`)

Use `buildWaterMaterialFamily(packageId, prefix, values, options)` when overriding SLW optical, normal, or foam parameters:
- `options.stockTextures: true` binds all omitted texture slots to `WaterContent.textures` + `WaterContent.sampler`.
- `options.staticSwitches` overrides root surface switches (`waterReflections`, `waterSsr`, `waterRefraction`, `waterWaves`, etc.).
- `options.branchStaticSwitches` and `options.branchValues` override specific branches (`ocean`, `ocean-lod`, `far`, `hlod`, `lake`, `river`, `underwater`, etc.) directly without post-patching `outputs`.
- Invalid branch keys throw fail-fast at Pack build time.

<!-- verified-example: packages/engine/examples/water-ocean-builtin.ts -->
```ts
import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterMaterialFamily,
  buildWaterPackOutputs,
  type WaterBodyInput,
  type WaterWaveSetInput,
  type WaterZoneInput,
  waterMaterialFamilySlots,
} from '@forgeax/engine/water';

export async function buildOceanWaterExample() {
  const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
  const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pkgId, key));

  const waterFamily = buildWaterMaterialFamily(
    pkgId,
    'material/water',
    {
      absorptionPerM: [0.35, 0.14, 0.08],
      scatteringPerM: [0.015, 0.04, 0.06],
      roughness: 0.035,
      normalStrength: 0.25,
      sceneDepthFoamAmount: 0.85,
      sceneDepthFoamWidthM: 1.2,
    },
    {
      stockTextures: true,
      branchStaticSwitches: { far: { waterSsr: false, waterRefraction: false } },
      branchValues: { far: { roughness: 0.08, distantNormalStrength: 0.1 } },
    },
  );

  const zone: WaterZoneInput = {
    kind: 'water-zone',
    extentM: { spanXM: 640, spanZM: 640 },
    farExtentM: { spanXM: 3200, spanZM: 3200 },
    farMaterialGuid: waterFamily.guids.far,
    farOwnerBodyGuid: guid('body/ocean'),
  };
  const waves: WaterWaveSetInput = {
    kind: 'water-wave-set',
    waveSource: { kind: 'generated', seed: 1337 },
  };
  const ocean: WaterBodyInput = {
    kind: 'water-body',
    type: 'ocean',
    zoneGuid: guid('zone/ocean'),
    waveSetGuid: guid('waves/ocean'),
    fixedWaterDepthM: 6,
    ...waterMaterialFamilySlots(waterFamily, 'ocean'),
  };

  return {
    waterFamily,
    cookedWater: await buildWaterPackOutputs(
      { 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    ),
  };
}
```

## Single-Layer Water optics, waves, and foam contracts

- **Units (`m^-1`)**: `absorptionPerM` and `scatteringPerM` are inverse-meter optical coefficients; transmittance over path `d` m is `exp(-(absorptionPerM + scatteringPerM) * d)`.
- **Aerial perspective and fog**: Single-Layer Water forward and deferred surfaces apply both atmospheric aerial perspective (`apply_transparent_aerial`) and scene `Fog` (`apply_view_fog`), matching opaque terrain and distant horizon.
- **Low-sun / backlit waves**: SLW volume in-scattering and crest subsurface scattering evaluate continuously across wave slopes (no binary `dot(n, l) <= 0` cutoff) and fade smoothly as directional light crosses below the ocean horizon.
- **Wave spectrum**: `SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS` constrains `sum(steepness) < 0.75` to prevent crest self-intersection. `maxWaveHeightM` must cover the sum of wave amplitudes.
- **Foam drivers**:
  - `sceneDepthFoamAmount` + `sceneDepthFoamWidthM`: shoreline/obstacle depth-contact foam from the opaque depth snapshot.
  - `surfaceCrestFoamAmount` + `surfaceCrestFoamCompressionMinimum` / `surfaceCrestFoamCompressionRange`: wave-crest Jacobian compression whitecaps.
  - `waterFoamTexture` / `waterFoamNormalTexture`: porous foam pattern (stock `WaterContent.textures.foam` or `'surf-foam'`, or custom texture).
- **Underwater post-process**: triggered automatically when camera Y drops below resolved water surface height; uses `underwaterPostProcessMaterialGuid` and `underwaterSettings` (`enabled`, `priority`, `blendRadiusM`, `blendWeight`, `maxDepthM`).

## Modular capabilities and diagnostics

- **Multi-body watersheds**: rivers (`type: 'river'`, open spline) can transition smoothly into lakes (`riverToLakeTransitionMaterialGuid`) or oceans (`riverToOceanTransitionMaterialGuid` + optional `transitionContinuity`). Higher `overlapPriority` wins overlaps.
- **Custom WGSL hooks**: pass `surfaceModule` / `deformationModule` (or `branchModules`) to `buildWaterMaterialFamily`.
- **3D OBB drydocks**: spawn `WaterExclusionVolume` (`mode: WaterExclusionMode.*`, `centerM`, `halfExtentsM`, `waterBodies`).
- **Buoyancy & queries**: attach `WaterPontoonSet` for rigid-body buoyancy; query surface height/depth/velocity via `WATER_SYSTEM_RESOURCE`.
- **Diagnostics**: inspect runtime state with `inspectWaterScene(world)` or GPU pass outputs (`water-slw-inner-color`, `waterInfo`, depth snapshot) via [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).
- **Sky / HDR / SSR**: see [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.md).

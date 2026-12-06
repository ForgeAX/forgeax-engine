---
name: forgeax-engine-water
description: >-
  ForgeAX Engine water authoring guide. Use when building lakes, rivers, oceans,
  or custom water, configuring Single-Layer Water optics, foam, or underwater
  views, adding buoyancy, fluid, or caustics, or using GPU WaterMesh.
---

# forgeax-engine-water

[Simplified Chinese](SKILL.zh-CN.md)

## Capability map and entry points

ForgeAX Water spans `@forgeax/engine/water` (assets, system state, queries, buoyancy, simulation contracts), `@forgeax/engine/scene` (scene instances and contact probes), `@forgeax/engine/render` (WaterInfo, WaterMesh, Single-Layer Water, underwater post-processing, fluid features), and `@forgeax/engine/water/caustics`.

Do not fake simulated water with plain translucent boxes or planes. Pick the matching Engine capability from the table below:

| Scene need | Engine capability | Primary entry / API |
|:--|:--|:--|
| Quick runnable single water body (lake) | `WaterZone` + `WaterBody` (`lake`) + `WaveSet` + `EngineContent.water.materials` | `buildWaterPackOutputs`, `waterMaterialFamilySlots` (Lake Starter ships with `@forgeax/engine`) |
| Natural multi-octave ocean waves and multi-body watershed (lake + curved river + ocean), reflections, refraction, underwater | `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` + `buildWaterMaterialFamily` + multiple `WaterBody` assets + `underwaterSettings` | `@forgeax/engine/water`, `@forgeax/engine/scene` |
| GPU WaterMesh acceleration, CPU/GPU comparison, and fallback | `WaterZone.gpuMesh` + `createWaterCapabilityReport` + `assets.replace` | `@forgeax/engine/water`, `@forgeax/engine/render` |
| Surface height/normal/flow queries and floating body physics | `WaterSystem.queryBody`, `WaterPontoonSet` (sync and async Worker buoyancy) | `WATER_SYSTEM_RESOURCE`, `WATER_BUOYANCY_RESOURCE` |
| Obstacle contact foam, local ripples, and shallow wakes | `WaterContactProbeSet`, `createWaterFluidFeature`, `WaterFluidSimulation` | `@forgeax/engine/scene`, `@forgeax/engine/render` |
| Advanced shallow water, River Bake, and World Ocean FFT / entry & sailing waves | `water-advanced` recipes, `prepareWaterRiverBake`, `mode-projected-gravity/1` | `createAdvancedSimulation`, `requestOceanPatch` |
| Underwater caustics | Gerstner or heightfield caustics producer and receiver | `@forgeax/engine/water/caustics` |
| Custom shaders or effects aligned to exact Gerstner waves | Shared Gerstner geometry bindings and WGSL sampling | `waterGerstnerSurfaceSource`, `waterGerstnerSurfaceBindings`, `sampleWaterGerstnerSurface` |
| Standalone water-looking mesh without Water simulation, queries, or underwater | Stock `single-layer-medium` material | [`forgeax-engine-material`](../forgeax-engine-material/SKILL.md) |

Cross-boundary routes:
- Pipeline composition (HDR, TAA/MSAA, Deferred admission, RenderGraph ownership): [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.md).
- Visual anomalies (black reflections/refraction, depth/resolution mismatches, multi-pass attribution): capture a real frame with [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md) before guessing shaders.

## Core concepts and minimal assembly

### Coordinate and Pack conventions

- All `.pack.ts` (`schemaVersion: '2.0.0'`) and `.pack.json` (`3.0.0`) water sources use **meters, XZ horizontal, and +Y up** directly, with no implicit unit conversion.
- Author water sources through `buildWaterPackOutputs(sources, { packageId, bodyWorldTransformsM? })` to validate, cook, and emit runtime payloads (visible meshes, WaterInfo meshes, and dilated meshes).

### Four core primitives

1. **`WaterZone`**
   - Owns the near-field WaterMesh quadtree, WaterInfo capture target, and far ocean ring for bound bodies.
   - Key fields:
     - `extentM: { spanXM, spanZM }`, `tileSizeM`, `tessellationFactor`, `lodScale`: define near-field animated wave coverage and tessellation density (bounded by `MAX_WATER_MESH_TREE_NODES = 131_071`).
     - `waterInfo: { resolution, format, blurRadius, localTessellation }`: captures bed depth, water depth, surface elevation, and flow; `localTessellation: true` snaps a sliding window to `tileSizeM` around the camera.
     - `farExtentM`, `farMaterialGuid`, `farMeshBoundary` (defaults to fixed Zone bounds; `'view-window'` follows the local Ocean mesh window): extends the horizon with a flat far mesh ring.
     - `gpuMesh` (optional): omit for the CPU quadtree; set to select GPU rasterization, traversal, and indirect drawing.
   - A Zone asset GUID may have at most one live `WaterZoneInstance` per Scene.

2. **`WaterBody` (`lake` | `river` | `ocean` | `custom`)**
   - **`lake`**: closed spline (`closed: true`) defining an inland basin with Gerstner waves, underwater support, queries, and buoyancy. Its visible static mesh is cooked axis-aligned in Pack space: Scene translation is valid, while rotation or scale requires recooking.
   - **`river`**: open spline (`closed: false`) with four independent per-point metadata curves — `widthM` (default `20.48 m`), `depthM` (default `1.5 m`), `velocityMPerSec` (default `1.28 m/s`), and `audioIntensity` (default `1`) — emitting flow-encoded geometry and WaterInfo velocity.
   - **`ocean`**: wide marine surface supporting island/exclusion holes and pairing with `farExtentM`. Note that `centerOnWaterZone` defaults to `true`: a Zone-bound Ocean keeping the default must provide `savedZoneLocationWorldXZ` on the source and pass `bodyWorldTransformsM[sourceKey]` to `buildWaterPackOutputs` (or set `centerOnWaterZone: false` to use the body-local origin).
   - **`custom`**: opts out of shared WaterInfo/WaterMesh by default; set `customMeshOverrideGuid` together with `affectsWaterInfo` and/or `affectsWaterMesh` to supply arbitrary mesh footprints.
   - Prefer `interpolationVersion: 'water-spline/2'` (point modes: `linear`, `curve`, `curve-clamped`, `curve-custom-tangent`). Bake orientation into normalized `rotationQuat` with `rollAngle: 0`; when using `curve-custom-tangent`, also supply `arriveRotationQuat` and `leaveRotationQuat`.
   - `overlapPriority` controls precedence where bodies overlap.

3. **`WaveSet` and the built-in spectrum generator**
   - `waveSource` supports two modes:
     - **`kind: 'generated'` (recommended for natural ocean and wind waves)**: use the deterministic multi-octave Gerstner generator `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` (`'forgeax.gerstner.simple'`) and `SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION` (`'1'`), exported from `@forgeax/engine/water`. Generate 12–32 waves across short-to-long wavelengths and wind angular spread instead of a handful of hand-authored sine waves.
     - **`kind: 'predefined'`**: explicit wave list for targeted swells or minimal calm ripples.
   - **Gerstner stability invariant**: keep the sum of `steepness` across all waves strictly **`< 1.0`** (natural oceans typically total `0.45–0.78`). At `sum(steepness) >= 1.0`, wave crests self-fold into stiff plastic ridges and produce harsh linear whitecap stripes.
   - Keep `WaveSet.maxWaveHeightM` and every referencing `WaterBody.maxWaveHeightM` in sync when scaling amplitudes, and match wave scale to the scene's meter scale.

4. **Scene components and runtime ECS tokens**
   - Scene components (`@forgeax/engine/scene`): `WaterZoneInstance`, `WaterBodyInstance`.
   - Runtime ECS tokens (`@forgeax/engine/water`): `WATER_SYSTEM_RESOURCE`, `WATER_BUOYANCY_RESOURCE`, `WATER_VISUAL_CONTACTS_RESOURCE`. Runtime installs these canonical tokens; game logic reads them directly.

### Minimal assembly checklist

1. Author `WaterWaveSetSource`, `WaterZoneAsset`, and `WaterBodySource` in a `.pack.ts` (you can start with `waterMaterialFamilySlots({ guids: EngineContent.water.materials }, bodyKind)`) and cook via `buildWaterPackOutputs`.
2. Ensure the Scene has an opaque bed/terrain below the lowest trough, a `DirectionalLight` + `Skylight`, a `Camera`, `WaterZoneInstance`, and `WaterBodyInstance`.
3. When using a custom material family, **preload every required water material branch before the first frame** (main body materials, transitions, `-lod`, `far`, `water-info`, and `underwater`) so entering estuaries or submerging never hits an unready material.

## Materials, optics, foam, and underwater

### Stock family vs derived custom family

- **Stock family**: `EngineContent.water.materials` provides all 17 `WATER_MATERIAL_FAMILY_KEYS` (`root`, `instance`, `river`, `lake`, `ocean`, `custom`, `river-to-lake`, `river-to-ocean`, `-lod` variants, `far`, `hlod`, `water-info`, `underwater`, `custom-underwater`).
- **Custom derived family**: call `buildWaterMaterialFamily(packageId, prefix, rootValues)` and override values or `staticSwitches` per child branch.
  - **Texture value shape**: texture parameters (`waterNormalTexture`, `waterFlowNormalTexture`, `waterFoamTexture`, `waterFoamNormalTexture`, `waterVolumeNoiseTexture`, etc.) expect `{ texture: guid, sampler: samplerGuid }` (for example using `EngineContent.water.textures.*` and `EngineContent.water.sampler`), not bare GUID strings.
  - **Shared `FoamRT` mapping consistency**: all material branches in the same view that consume shared contact foam must use identical `simulationLocationM` and `waveCaptureSizeM` values to avoid `FoamRT` `mapping-conflict` errors.

### Single-Layer Water optics and multi-body color continuity

Optical parameters use inverse meters (`perM`) or dimensionless ratios:
- **Volume color and clarity**: `absorptionPerM`, `scatteringPerM`, `waterAlbedo`, `phaseG`.
- **Reflections and detail normals**: `roughness`, `fresnelRoughness`, `specular`, `normalStrength`, `normalTilingM`, `normalSpeed`, `distantNormalTilingM`, `distantNormalStrength`. Open oceans typically keep moderate roughness and detail normals rather than mirror-flat plastic shading.
- **Refraction**: `refractionPixelNormalStrength`, `refractionDistanceM`, `refractionDepthBias` (gated by `waterRefraction`, `waterReflections`, `waterSsr`).
  The Water raster pass keeps the original opaque color/depth texel when it
  lacks a finite submerged receiver or the displaced footprint leaves the
  framebuffer or crosses the local water interface. A valid displaced
  footprint supplies both the sampled radiance and the optical endpoint.
- **River flow and `flowmapSpeed` scaling**: `riverNormalTilingM`, `flowmapSpeed`, `flowmapDepthBiasM`, `flowmapDepthDensityPerM`, `flowmapDetectionVelocityMPerSec`, and `maximumFlowVelocityMPerSec` (default `10.24`). The shader multiplies flow offset by **`100.0`** (`flow = flowMPerSec * 100.0 * depthResponse.x * flowmapSpeed`), so normal `flowmapSpeed` values are **`0.002–0.006`** (engine default `0.002`). Setting `0.1+` over-stretches river normals by 50x into flat grey smears.

> [!IMPORTANT]
> **Preventing hard rectangular color bands across joined water bodies**:
> `WaterMesh` switches material slots sharply along body/transition footprints with no cross-material alpha feathering. When bodies meet across open water:
> 1. **Share one base optical authority on `root`**: keep `absorptionPerM`, `scatteringPerM`, `waterAlbedo`, `roughness`, `fresnelRoughness`, and base normal settings consistent across directly joined bodies. Let real water depth (shallow clear turquoise to deep ocean blue) and bed terrain color drive natural tonal gradients instead of abruptly changing coefficients across an open-water seam.
> 2. **Ramp river endpoint velocity to `0` at junctions**: when `waterRiver && waterFlowmap` is active, the shader blends `mix(tangentNormal, flattenedRiverNormal, flowWeight)` where `flowWeight = clamp(length(flow * depthResponse) / flowmapDetectionVelocityMPerSec, 0, 1)`. If a river spline endpoint extending into a lake or ocean carries nonzero velocity, `flowWeight` jumps `0 -> 1` along the rectangular cap and cuts a flat grey patch in the lake. Set `velocityMPerSec: 0` at junction endpoints, accelerate smoothly inside the narrowed river channel, and keep the river start/end tucked into the narrowed outlet/inlet throat.

### Three-channel foam architecture and shader math

Single-Layer Water exposes three independent foam channels configurable per body branch:
1. **Shoreline depth foam**: `sceneDepthFoamAmount`, `sceneDepthFoamWidthM` — driven by water-to-opaque-scene depth clearance (`clearanceM`).
2. **Obstacle / fluid contact foam**: `contactFoamAmount` — consumes the shared `FoamRT` fed by `WaterContactProbeSet` and `WaterFluidSimulation`.
3. **Wave crest foam**: `surfaceCrestFoamAmount`, `surfaceCrestFoamCompressionMinimum`, `surfaceCrestFoamCompressionRange` — driven by Gerstner horizontal wave compression (`physicalWave.compression`).

> [!IMPORTANT]
> **Five engine foam defaults and equations to account for**:
> 1. **Static switch gating**: the shader gates all three foam channels behind `WATER_OCEAN_FOAM == true && WATER_USE_FOAM == true`. In `buildWaterMaterialFamily`, only `ocean` and `river-to-ocean` default `waterOceanFoam: true`; `lake`, `river`, and `river-to-lake` default to `false`. Enable both `waterFoam: true` and `waterOceanFoam: true` on any body that should show shoreline or contact foam.
> 2. **Inverse multiplication (`foamDepthMinimumM << sceneDepthFoamWidthM`)**: shoreline foam decays from `0` to `sceneDepthFoamWidthM`, then is multiplied by the near-edge fade-in `depthFade = clamp(clearanceM / foamDepthMinimumM, 0, 1)`. Because the default `foamDepthMinimumM` is `0.64 m`, leaving it near or above `sceneDepthFoamWidthM` cancels shoreline foam almost to zero. Keep `foamDepthMinimumM` small (e.g. `0.04–0.08 m`) as a centimeter-scale edge fade.
> 3. **HDR emissive semantics and default color**: `foamEmissiveColor` defaults to debug green `[0.28744, 1, 0.18782]` and must be overridden. It is an **additive HDR emissive lift**, not foam albedo; primary illumination comes from `foamScatteringPerM`, matte `foamRoughness`, and sky/sun lighting. Avoid pushing `foamEmissiveColor` near `1.0`, which causes self-luminous neon foam and glowing wave lines.
> 4. **Texture porosity vs height threshold**: foam opacity evaluates `foamPhase = pow(source, foamPower) * foamBoost` and `alpha = clamp(staticFoam + foamHeightBias - 1 + 2 * foamPhase, 0, 1)` (stretched by `foamContrast`). **`EngineContent.water.textures.foam` is a dense cloudy texture (~85% of texels in `0.6–1.0` with almost no dark pores).** Applying loose porous-texture thresholds (like `foamHeightBias: -0.18`, `foamPower: 0.45`, `surfaceCrestFoamCompressionMinimum: 0.04`) to that dense stock texture saturates entire waves and shallows into solid white paint. Always pair thresholds with texture porosity:
>    - For airy, lacy, broken seafoam: author a **high-porosity cellular foam height + normal texture** (60–75% dark transparent pores at `0.03–0.25`, thin bright webs at `0.75–1.0`) with Path A below.
>    - When using `EngineContent.water.textures.foam` directly: tighten thresholds with Path B below (`foamHeightBias` around `-0.45..-0.55`, higher `foamPower` and crest threshold, lower amounts).
> 5. **Tune the three channels independently (do not use global foam scalars to fix one channel)**: all three channels share the same final shaping parameters (`foamHeightBias`, `foamContrast`, `foamPower`, `foamBoost`, `foamAmount`). Set those shared shaping values once for the chosen texture's crispness, then tune each channel independently: if wave whitecaps form long continuous bands instead of sparse peak accents, raise `surfaceCrestFoamCompressionMinimum` and/or lower `surfaceCrestFoamAmount` (do not pull `foamHeightBias` down globally, which also weakens shoreline and contact foam); tune shoreline extent only via `sceneDepthFoamWidthM`/`sceneDepthFoamAmount`, and obstacle foam only via `contactFoamAmount` + `contactFoam.strengthPerMps`.

### Natural ocean and foam reference starting point

Use this calibrated 16-wave breeze ocean setup as a proven starting point, and freely adapt scale, palette, and roughness to your project's art direction:

```ts
// 1) Multi-octave wind ocean waves (16 waves, sum(steepness) < 1.0)
const oceanWaves: WaterWaveSetSource = {
  kind: 'water-wave-set',
  waveSource: {
    kind: 'generated',
    seed: 1337,
    generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
    generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
    generatorConfig: {
      count: 16,
      randomness: 0.8,
      wavelengthMinM: 1.3,
      wavelengthMaxM: 19,
      wavelengthFalloff: 2,
      amplitudeMinM: 0.006, // scale amplitudes proportionally for diorama/miniature scenes
      amplitudeMaxM: 0.16,
      amplitudeFalloff: 2.5,
      windAngleDegrees: 35,
      directionAngularSpreadDegrees: 65,
      largeWaveSteepness: 0.0625,
      smallWaveSteepness: 0.03,
      steepnessFalloff: 1,
    },
  },
  depthMaskM: 0, // keep 0 for same-level multi-body joins to prevent estuary amplitude steps
  maxWaveHeightM: 1.2, // keep synced with WaterBody.maxWaveHeightM
  timeSource: 'scene-clock',
};

// 2) Shared optical base (place on root so directly joined bodies stay color-continuous)
const oceanOpticalBase = {
  absorptionPerM: [0.26, 0.085, 0.045],
  scatteringPerM: [0.005, 0.016, 0.028],
  waterAlbedo: [0.85, 0.9, 0.93],
  roughness: 0.12,
  fresnelRoughness: 0.2,
  specular: 0.23,
  normalTilingM: 3.3,
  normalStrength: 0.22,
  distantNormalStrength: 0.25,
  refractionPixelNormalStrength: 1.04,
};

// 3A) Path A (recommended): paired with a high-porosity cellular foam height + normal texture
const porousFoamPreset = {
  foamAmount: 0.95,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.16, 0.17, 0.18],
  foamScatteringPerM: [0.35, 0.38, 0.42],
  foamPower: 0.55,
  foamBoost: 0.55,
  foamHeightBias: -0.22,
  foamContrast: 0.55,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.5, // set 0 on calm inland lakes/rivers
  surfaceCrestFoamCompressionMinimum: 0.12, // raise if whitecaps stretch into long bands
  surfaceCrestFoamCompressionRange: 0.16,
  sceneDepthFoamAmount: 0.85,
  sceneDepthFoamWidthM: 0.85,
};

// 3B) Path B: paired with dense stock EngineContent.water.textures.foam
const stockTextureFoamPreset = {
  foamAmount: 0.65,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.14, 0.15, 0.16],
  foamScatteringPerM: [0.32, 0.35, 0.38],
  foamPower: 0.95,
  foamBoost: 0.52,
  foamHeightBias: -0.48,
  foamContrast: 0.65,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.42,
  surfaceCrestFoamCompressionMinimum: 0.15,
  surfaceCrestFoamCompressionRange: 0.2,
  sceneDepthFoamAmount: 0.65,
  sceneDepthFoamWidthM: 0.55,
};
```

### Underwater rendering

- Enable `underwaterSettings` on each submergible `WaterBody` and preload the `underwater` material branch (`underwaterAbsorptionPerM`, `underwaterFogPerM`, `underwaterAmbientColor`, `underwaterScatterColor`, `underwaterBand*`, plus underside Snell-window parameters `criticalAngleDot` and `refractionBottomAmount`).
- Keep `Camera.postProcessing` enabled (default `true`; disabling it resets Water's immersion state to `-0.01 m` outside water) and keep camera `near` small enough (e.g. `<= 0.1 m`) to avoid clipping the waterline band.
- Visual underwater intent, intersection state, and audio immersion remain separate engine consumers.

## Terrain integration and seam-free multi-body topology

### Shoreline and terrain containment

- **Let opaque terrain clip the shoreline instead of placing water edges flush with the waterline**: Gerstner WPO displaces vertices horizontally and vertically, so flush water polygons or island holes open black cracks along banks and break shoreline foam. Embed lake edges, river widths/caps, and ocean island exclusion holes inside dry opaque terrain rising above `baseHeightM + maxWaveHeightM`. Keep water beds below `baseHeightM - maxWaveHeightM` on the wet side and never fill the seabed outside the coast.
- **Carve curved riverbeds along Hermite samples**: subdivide the river spline with the same tangents used by `WaterBody` rather than carving straight chords between control points.

### Multi-body junction mechanics and the two canonical layouts

Four engine rules govern `lake` + `river` + `ocean` junctions:
1. **Standalone `river` tiles have no Gerstner waves**: wave upload skips `type === 'river'`; river geometry only receives Gerstner waves where it overlaps a `lake` or `ocean` as a transition tile.
2. **Default velocity wave mask**: `waveVelocityMaskThresholdMPerSec` defaults to `1.0 m/s`, scaling transition waves by `1 - clamp(speed / threshold, 0, 1)`. Rivers at `>= 1.0 m/s` drop to zero wave amplitude at junctions unless overridden.
3. **CPU WaterMesh dual-intersection split (`differenceD`)**: if a single CPU tile contains a `river` intersecting both `lake` and `ocean`, the CPU builder assigns only the higher-priority transition and emits `differenceD(river, target)` with no waves — opening a sharp slit across the river when switching from GPU to CPU WaterMesh.
4. **`transitionContinuity` scope**: opt-in terminal continuity supports **CPU WaterMesh only** and **River `end` -> `ocean` only**; enabling `zone.gpuMesh` rejects it during validation.

Choose one of the two supported architectures explicitly:

| Layout mode | Best for | Required topology and material setup |
|:--|:--|:--|
| **Same mean water level**<br/>(GPU & CPU WaterMesh seamless) | Bays, coastal islands, estuaries, voxel dioramas, and any scene offering **live GPU/CPU WaterMesh switching** | 1. Share one `WaveSet` and `baseHeightM` across connected bodies with **`depthMaskM: 0`** (or well below the shallowest boundary depth) so differing river vs ocean depths never attenuate waves unevenly and tear open an estuary step.<br/>2. Cover the entire river footprint by either `lake` or `ocean` (river start inside lake, river end inside ocean), and align the shared boundary between the hidden inland `lake` polygon and the `ocean` land cutout to exact **`tileSizeM` integer multiples**, eliminating dual-body tiles and CPU `differenceD` slits.<br/>3. Enable `waterWaves: true` and disable `waterVertexMapping: false` on flat-level rivers to avoid `WaterInfo` quantization steps.<br/>4. Raise `waveVelocityMaskThresholdMPerSec` or disable conflicting transition velocity masks; if you want a clean two-part river-into-ocean estuary without a visible third patch, let `river-to-ocean` share ocean optics with `waterFlowmap: false, waterTransitionOcean: false`. |
| **Sloped watershed**<br/>(CPU WaterMesh only) | Elevated mountain lake -> descending river -> `0 m` ocean | 1. Omit `zone.gpuMesh`.<br/>2. Enable `transitionContinuity: { target: 'ocean', endpoint: 'end', reachM, blendWidthM }` on `body/river` (`reachM > blendWidthM > 0`, covering the complete shared estuary edge).<br/>3. Disable `waterFlowmap: false, waterTransitionOcean: false` on `river-to-ocean` so stock velocity masking does not fight `transitionContinuity`. |

## Gameplay, physics, fluid simulation, and caustics

- **Surface queries**: call `WaterSystem.queryBody` (or `queryWaterBodySnapshot`) at world XZ for surface height, normal, depth, immersion, and flow. `ComputeDepth`/`ComputeImmersionDepth` imply `ComputeLocation`; `IncludeWaves` requires a companion geometric flag; `SimpleWaves` requires `IncludeWaves`. Rivers have no Gerstner query waves; always check the returned `valid` set for excluded points. Published River Bake grids are consumed via `publishBakedQueryGrid`.
- **Buoyancy (sync and async)**: attach `WaterPontoonSet` (`configurationVersion: 1`, 1–32 pontoons, relative or descendant socket anchors) to a rigid body root. Enable `WaterBuoyancy.asyncEnabled` plus root `useAsyncPath` for Worker-solved buoyancy. Consume `WaterBuoyancy.splashWakeEvents` after Physics writeback to trigger splash and wake VFX.
- **Contact probes and local fluid simulation**: attach `WaterContactProbeSet` to submerged rocks, pilings, pier posts, and hulls, and mount `createWaterFluidFeature({ contactFoam: { resolution, decayPerSecond, strengthPerMps } })` as a RenderFeature (via `devkitAppOptions.renderFeatures` in DevKit projects or directly in custom hosts). For dynamic ripples and shallow wakes, attach `WaterFluidSimulation` bound to a `water-simulation-recipe` (`system: 'fluid-simulation'`, `configurationVersion: 2` Ripple or Shallow), inject waves via `enqueueImpulse`, and optionally enable `waveFoam`.
- **Advanced shallow, River Bake, and World Ocean FFT**: author `water-advanced` Pack recipes (`createAdvancedSimulation`, `prepareWaterRiverBake`, `requestOceanPatch`). World Ocean Patch supports `ocean-spectrum-fft/2` and `mode-projected-gravity/1` (entry displacement `entryWaveMultiplier`, sailing flux `surfaceTransportMultiplier`, `enqueueWaveImpulse`, residual buoyancy queries via `configureOceanPatchQueries`, and `configurationVersion: 2` `visualNormalDetailFft`). Bind outputs via `renderFeatureTextureSource` with `waterAdvancedOutputNames`/`waterOceanPatchOutputNames` and static switches (`waterShallowSimulation`, `waterShallowAdditive`, `waterOceanPatch`, `waterVisualNormalDetail`).
- **Caustics and shared Gerstner surface**: use `createWaterGerstnerCausticsFeature` and `createWaterCausticsReceiverFeature` from `@forgeax/engine/water/caustics` (preserve `...materialShaderSourceRoots()` when adding caustics shader roots). For custom shaders tracking fixed-height Lake/Ocean Gerstner waves, bind `waterGerstnerSurfaceSource` via `waterGerstnerSurfaceBindings` and call `forgeax_material::water_waves::sampleWaterGerstnerSurface` in WGSL.

## WaterMesh runtime, switching, and fallback

- **CPU vs GPU WaterMesh**: omitting `zone.gpuMesh` uses the CPU quadtree (broadest compatibility, supports `transitionContinuity`). Setting `zone.gpuMesh` (`supersampling` 1–8, `msaaSamples` 1 or 4, `occlusion`: `'disabled' | 'hzb' | 'precise' | 'hzb-precise'`) runs GPU static-mesh rasterization, mip reduction, per-view traversal, and indirect draws without CPU tile uploads. Size `extentM`, `tileSizeM`, `tessellationFactor`, and `farExtentM`/`farMeshBoundary` within `MAX_WATER_MESH_TREE_NODES = 131_071` so the near/far transition stays well beyond the focal coastline.
- **Capability probing, live toggling, and graceful degradation**: GPU WaterMesh requires `compute`, `storageBuffer`, `indirectDrawing`, `rgba16float` renderability, and actual device resource limits; the Engine surfaces unsupported configurations as explicit failures rather than silently falling back.
  1. Probe support at startup using `createWaterCapabilityReport` and device capabilities.
  2. Toggle `zone.gpuMesh` at runtime via `assets.replace(zoneHandle, updatedZoneAsset)` — never mutate a loaded asset in place.
  3. Listen to `app.onError` and inspect `water-gpu-mesh` diagnostics (`renderer.inspect().featureDiagnostics` on a local renderer, or `execution.inspectRenderer` on a Worker host). On capability absence or failure, immediately replace the Zone with `gpuMesh: undefined` (CPU WaterMesh) and display an explicit on-screen degradation notice without crashing or showing a black frame.
- **Temporal stability and Pack hot-reload**: pair high-frequency water highlights and porous foam with compatible AA (such as `ANTIALIAS_TAA`; respect Deferred + MSAA rules in [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.md)). During `dev` iteration, if a `.pack.ts` imports external layout modules, ensure Pack recooking runs after editing those helpers so you never judge stale cached geometry.

## Verification and quick triage

### Browser visual acceptance

Passing typechecks or unit tests never proves water pixels. Before delivering, verify in a real browser with zero console errors:
1. **Surface and optics**: complete water coverage, organic rolling waves without plastic ridges, natural reflections/refraction, and zero hard rectangular color bands across joined bodies.
2. **Shorelines and junctions**: close-up checks of banks, island edges, and every lake/river/ocean junction show no black cracks, bed pokethrough, or floating water steps.
3. **Dual-mode parity (when toggling is offered)**: inspect all junctions in both **GPU WaterMesh** and **CPU WaterMesh**, and confirm the degradation branch renders CPU water with a clear UI notice.
4. **Foam density and interactions**: main ocean color and ripples remain clearly visible (whitecaps accent crests without snow-blanketing the sea); shoreline and obstacle foam shows porous detail rather than solid white paint; underwater submersion, emergence, buoyancy, fluid impulses, and caustics behave cleanly.

### Symptom triage

| Symptom | Likely root cause | Fix |
|:--|:--|:--|
| **Plastic wave ridges and glowing white criss-cross lines** | Too few hand-authored waves with `sum(steepness) >= 1.0`, or `foamEmissiveColor` pushed near `1.0` in HDR. | Switch to `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` (e.g. 16 waves, `sum(steepness) < 1.0`), keep `foamEmissiveColor` restrained, and calibrate crest compression. |
| **Ocean turns milky white or shallows form solid white slabs** | Dense stock `EngineContent.water.textures.foam` paired with loose porous-texture thresholds (`foamHeightBias: -0.18`, `foamPower: 0.45`, `CompressionMinimum: 0.04`). | Match texture and preset strictly: use a high-porosity cellular foam texture (Path A) or tighten thresholds for the stock texture (Path B). |
| **Zero foam on lake/river, or neon-green foam** | `waterOceanFoam` defaults `false` on lake/river/river-to-lake; `sceneDepthFoamAmount` defaults `0`; `foamEmissiveColor` defaults debug green. | Enable `waterFoam: true, waterOceanFoam: true` on target branches and override channel amounts and `foamEmissiveColor`. |
| **Shoreline foam is extremely faint** | `foamDepthMinimumM` is near or larger than `sceneDepthFoamWidthM`, causing `depthFade` to cancel `depthFoam`. | Lower `foamDepthMinimumM` to centimeter scale (`0.04–0.08 m`) well below `sceneDepthFoamWidthM`. |
| **Hard rectangular color/flat-grey patch at lake-river or river-ocean join** | Mismatched `absorptionPerM`/`scatteringPerM`/`roughness` across adjacent bodies; nonzero river endpoint velocity causing a `0 -> 1` `flowWeight` jump; or `flowmapSpeed` set `>= 0.1` forgetting the shader's `100.0` multiplier. | Share base optical parameters on `root`, set river junction endpoint `velocityMPerSec: 0` with smooth downstream ramp, and keep `flowmapSpeed` in `0.002–0.006`. |
| **Contact foam missing or `mapping-conflict`** | `createWaterFluidFeature` not mounted, obstacles missing `WaterContactProbeSet`, or mismatched `simulationLocationM`/`waveCaptureSizeM` across branches. | Mount `createWaterFluidFeature`, attach probes to all submerged obstacles, and unify capture mapping across consuming branches. |
| **Black cracks at shoreline or island edges** | Water footprints or ocean holes placed flush with the visible waterline instead of embedded under dry terrain. | Extend water polygons and shrink ocean cutouts under opaque terrain above `baseHeightM + maxWaveHeightM`. |
| **Seam or floating flap at estuary, or crack appears when switching to CPU WaterMesh** | Standalone `river` lacks waves; large `depthMaskM` attenuates waves unevenly across different body depths; river velocity exceeds `waveVelocityMaskThresholdMPerSec`; or a single CPU tile spans both `lake` and `ocean` (`differenceD` strip). | Follow same-level mode (`depthMaskM: 0`, shared `WaveSet`, `tileSizeM`-aligned Lake/Ocean boundary, `waterVertexMapping: false` on flat rivers) or sloped CPU mode (`transitionContinuity`). |
| **GPU WaterMesh fails or renders black** | Missing compute/storage/indirect support, combining `gpuMesh` with `transitionContinuity`, or unhandled runtime failure. | Probe capabilities upfront, keep incompatible options mutually exclusive, and catch failures to fall back via `assets.replace` with a visible UI notice. |

## Open-source repository references (`forgeax/forgeax-engine`)

> [!NOTE]
> The published `@forgeax/engine` npm package bundles runtime modules and the `examples/lake` starter, not the `apps/water/` demo suite. This skill is self-contained for standalone npm projects; consult the open-source repository below when inspecting full engine sources or reference demos:

- Water package contract and Lake Starter: [packages/water/README.md](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/README.md), [packages/water/examples/lake](https://github.com/ForgeAX/forgeax-engine/tree/main/packages/water/examples/lake)
- Material family defaults and switches: [packages/water/src/material-family.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/material-family.ts)
- WaterMesh generation, continuity, and node budgets: [packages/water/src/water-mesh.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/water-mesh.ts), [packages/water/src/water-mesh-budget.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/water-mesh-budget.ts)
- Render-side WaterInfo, GPU WaterMesh, and advanced water ABI: [packages/render/README.md](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/render/README.md)
- Reference water demos:
  - Sloped watershed (lake -> river -> ocean + `transitionContinuity`): [apps/water/water-mesh](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/water-mesh)
  - Reflections, refraction, caustics, underwater: [apps/water/r3-slw-reflection-underwater](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r3-slw-reflection-underwater)
  - Synchronous buoyancy and foam: [apps/water/r4-buoyancy-foam](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r4-buoyancy-foam)
  - Same-level estuary, GPU WaterMesh, async buoyancy: [apps/water/r5-gpu-mesh-async-pontoons](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r5-gpu-mesh-async-pontoons)
  - Local fluid simulation (Ripple / Shallow): [apps/water/r6-legacy-rt-fluid](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r6-legacy-rt-fluid)
  - Advanced shallow, River Bake, World Ocean FFT: [apps/water/r7-advanced-shallow-bake-fft](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r7-advanced-shallow-bake-fft)
  - Integrated coast acceptance (16-wave ocean calibration & porous foam textures): [apps/water/r8-integration-acceptance](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r8-integration-acceptance)

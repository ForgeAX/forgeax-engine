---
name: forgeax-engine-render-pipeline
description: ForgeAX render pipelines, post-processing, and typed RenderGraph ownership. Use when configuring camera effects, authoring pipelines/features, or tracing compute, raster, and graph resources.
---

# forgeax-engine-render-pipeline

[Simplified Chinese](SKILL.zh-CN.md)

## Quick contract

Import render components from `@forgeax/engine/render` and `Transform` from `@forgeax/engine/scene`. One world unit is one meter (`+Y` up); numeric color tuples are linear RGB (use `color.linearRgb(0xRRGGBB)` from `@forgeax/engine/math` for sRGB hex; Pack parameter defaults remain literal linear `[r, g, b]`).

| Entity | Components & defaults | Limits / semantics |
|:--|:--|:--|
| Camera | `Transform` + `Camera { fov }` (`fov` vertical radians strictly in `(0, Math.PI)`; `deg * Math.PI / 180`; `near` 0.1, `far` 2000) | One active `Camera` per World; multiple cameras raise `render-system-multi-camera` (use `CameraView` for simultaneous views) |
| Sun | `DirectionalLight { direction, intensity, castShadow }` (`direction` required, `intensity` lux default `1`, `castShadow` default `false`) | First with `castShadow` (else first) owns CSM shadows and sun lane; `Atmosphere` requires one primary `DirectionalLight` |
| Local lights | `Transform` + `PointLight` / `SpotLight` (`intensity` candela, `I / d^2`, `decay` default `2`, `range` `Infinity`; Spot `direction`, `innerConeDeg`/`outerConeDeg`) | `StandardProfile.lightCount` (1..1024, default 1024) local lights share the clustered grid |
| Ambient / IBL | `Skylight { color, intensity, equirect?, groundColor? }` | Radiance units (UE `SkyLight` convention). Under `Atmosphere`, `Skylight` captures the physical sky; without `Atmosphere`/`equirect`, solid `color * intensity` radiates uniformly |
| Atmosphere | `Atmosphere { rayleighScattering?, mieScattering?, mieAbsorption?, mieAnisotropy?, mieScaleHeight?, multipleScattering?, aerialPerspectiveDistanceScale?, backgroundOnly? }` | Physical sky + aerial perspective + real-time `Skylight` IBL capture (requires single-sample HDR camera) |
| Fog | `Fog { mode, color, density, start, end, heightFalloff, maxOpacity, skyOpacity, sunScatter }` | `FogModeValue.linear` / `exp` / `exp2`; applies to opaque, transparent, and Single-Layer Water |
| Mesh | `Transform` + `MeshFilter { assetHandle }` + `MeshRenderer { materials: [handle] }` + optional `Instances` / `ShadowParticipation` | Handles come from `assets.load(guid, kind)` |

- **Render paths**: `StandardProfile.renderPath` defaults to `'forward'` (`'auto'` selects `'deferred'` when device supports storage buffers + 6 MRTs + Deferred attachment budget). Configure `settings.rendering.renderPath` at startup via `devkitAppOptions.configuration`.
- **Hardware GI**: `StandardProfile.gi: { mode: 'lumen-hwrt' }` requires native Rust wgpu with `EXPERIMENTAL_RAY_QUERY` and TLAS; browser WebGPU/WebGL2/Dawn fall back cleanly to `effectiveMode: 'off'` (reported in `renderer.inspect().gi`).
- **Ownership**: `RenderPipeline.build` declares typed graph topology only; `Renderer` exclusively owns compile, last-known-good replacement, execution, retirement, and one `queue.submit()` per frame.

## Volumetric clouds

Mount volumetric clouds with a single-sample HDR `Camera`, `Atmosphere`, `DirectionalLight`, and one `VolumetricCloudLayer` per World.

### Built-in Engine Content clouds (zero custom WGSL)

Mount `"assetLibraries": ["@forgeax/engine/content"]` in `forge.json` and reference `EngineContent.clouds` from `@forgeax/engine/content`:
- **Built-in material**: `EngineContent.clouds.material` (UE `M_SimpleVolumetricCloud`-aligned 3D Perlin-Worley + 3D Worley detail erosion + height/density AO).
- **Built-in presets** (`cloud-material-instance`): `EngineContent.clouds.cumulus`, `EngineContent.clouds.stratocumulus`, `EngineContent.clouds.overcast`, `EngineContent.clouds.wispy`.
- **Custom parameters on built-in material**: use `Materials.volume.cloudInstance({ material: EngineContent.clouds.material, parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS, overrides })` in your Pack:
  - `extinctionPerMeter` (`m^-1`, `[0, 0.2]`, default `0.006`)
  - `coverage` (`[0, 1]`, default `0.5`)
  - `weatherScaleMeters` (`m`, `[1000, 200000]`, default `18000`)
  - `shapeScaleMeters` (`m`, `[200, 40000]`, default `2400`)
  - `detailScaleMeters` (`m`, `[50, 10000]`, default `520`)
  - `erosionStrength` (`[0, 1]`, default `0.38`)
  - `anvilBias` (`[0, 1]`, default `0.15`)
  - `albedo` (linear RGB `vec3`, default `[0.95, 0.95, 0.96]`)
  - `ambientOcclusion` (`[0, 1]`, default `0.5`)
  - `detail` (static `boolean`, default `true`)

<!-- verified-example: packages/engine/examples/volumetric-clouds-builtin.ts -->
```ts
import { EngineContent, SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS } from '@forgeax/engine/content';
import { Materials } from '@forgeax/engine/render';

// Direct built-in preset on a SceneAsset entity:
export const presetCloudLayer = {
  material: EngineContent.clouds.material,
  materialInstance: EngineContent.clouds.stratocumulus,
  bottomMeters: 1500,
  thicknessMeters: 1800,
  windOffsetMeters: [0, 0, 0] as const,
};

// Or author a custom parameter instance in a Pack without writing WGSL:
export const customCloudInstance = Materials.volume.cloudInstance({
  material: EngineContent.clouds.material,
  parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  overrides: { coverage: 0.58, extinctionPerMeter: 0.0055, anvilBias: 0.3, erosionStrength: 0.42 },
});
```

### Custom WGSL cloud program & `VolumetricCloudLayer` bounds

To author custom volumetric cloud WGSL, bind `Materials.volume.cloud({ model: { kind: 'program', source: 'cloud.wgsl' }, parameters })` with a sibling `cloud.wgsl` exporting `fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample`. Predeclared WGSL structs (do not redeclare):
- `CloudMediumContext`: `{ positionMeters: vec3<f32>, heightFraction: f32, sampleDxMeters: vec3<f32>, sampleDyMeters: vec3<f32>, cameraRelativeMeters: vec3<f32>, windOffsetMeters: vec3<f32> }`
- `CloudMediumSample`: `{ extinctionPerMeter: f32, albedo: vec3<f32>, emissivePerMeter: vec3<f32>, materialAO: f32 }`

For four-texture sampled cloud programs, see [Cloud texture authoring](../forgeax-engine-cloud-authoring/SKILL.md).

UE-aligned `VolumetricCloudLayer` authoring fields & validated bounds (out-of-range values fail extraction with `detail.field`):
- Geometry & animation: `material`, `materialInstance`, `enabled`, `bottomMeters` (`> 0`, default `5000`), `thicknessMeters` (`> 0`, default `10000`), `windOffsetMeters` (`[x, y, z]`), `viewSampleCountScale` (`> 0`, default `1`), `stopTransmittance` (`(0, 1]`, default `0.005`).
- Lighting & scattering:
  - `phaseG`, `phaseG2`: finite strictly within `(-1, 1)` (defaults `0.15`, `-0.2`)
  - `phaseBlend`, `msContribution`, `msOcclusion`, `msEccentricity`: finite within `[0, 1]`
  - `multiScatteringOctaves`: integer within `[0, 2]` (default `2`)
  - `atmosphereTransmittanceMode`: `0` or `1`; `enableDistantSkyLightSampling`: `boolean`
- Shadows: `selfShadow`, `shadowSamples` (`[1, 64]`), `shadowDistanceMeters` (`>= 0`), `shadowMode` (`0` secondary raymarch, `1` Beer shadow map), `castCloudShadows`, `shadowExtentMeters`, `shadowResolution`, `shadowStrength`, `surfaceShadowStrength`, `atmosphereShadowStrength`.

## Water

For lakes, rivers, oceans, Single-Layer Water optics, built-in `WaterContent`, foam, underwater views, buoyancy, exclusion volumes, and caustics, see [ForgeAX Water](../forgeax-engine-water/SKILL.md).

## Directional shadow entry

Set `castShadow: true` on `DirectionalLight` and select `shadowFilter: DirectionalShadowFilterValue.<mode>` (`pcf` / `pcssLow` / `pcssMedium` / `pcssHigh`), `cascadeCount` (`1..4`), `shadowDistance` (meters), `mapSize` (e.g. `2048`), `contactShadowLength`, `sourceAngle` (degrees), and `perPixelAtmosphereTransmittance`.
- `depthBias` on Directional/Spot lights is a normalized light-depth offset (default `0.00001`), not world meters.
- Opt entities out of casting or receiving with `ShadowParticipation { cast, receive }`.
- Point/Spot shadows require `castShadow: true` (and `PointLightShadow` for point lights).

## Camera and built-in pipelines

Configure post-processing and AA directly on `Camera` (and sibling camera components on the camera entity):
- **Tonemapping & exposure**: `tonemap` (`TONEMAP_NONE`, `TONEMAP_ACES_FILMIC`, `TONEMAP_AGX`), `exposure` (linear multiplier before tonemap), optional Display-P3 output when device supports `display-p3`.
- **Antialiasing**: `antialias` — `ANTIALIAS_NONE`, `ANTIALIAS_FXAA`, `ANTIALIAS_SMAA`, `ANTIALIAS_MSAA`, `ANTIALIAS_MSAA_FXAA`, `ANTIALIAS_TAA`, `ANTIALIAS_TSR`. Note: `Atmosphere` and `VolumetricCloudLayer` require a single-sample HDR camera (`FXAA`/`SMAA`/`TAA`/`TSR`).
- **Bloom**: `bloom: BLOOM_ENABLED`, `bloomQuality`, `bloomThreshold`, `bloomIntensity`, `bloomRadius`, `bloomSmoothWidth`. Inspect pre-tonemap stops with `forgeax dev look --view luminance`.
- **Ambient Occlusion**: `AmbientOcclusion { enabled, quality, radius, bias, intensity, power, fadeDistance, fadeRadius }`.
- **Reflections**: `ScreenSpaceReflection { maxDistance, thickness, maxRoughness }`, `PlanarReflection` (plane reflection probe), and `ReflectionProbe`.
- **Camera effects**: `DepthOfField`, `LensFlare`, `LightShafts`, `BarrelDistortion`, and custom fullscreen `Materials.postProcess` handles via `Camera.postEffects`.

## Advanced rendering features

- **Local volumetric fog**: `VolumetricFog` + `VolumetricFogVolume` (resolved against nearest Reverse-Z depth).
- **Order-independent transparency**: weighted blended / per-pixel OIT lane on supported transparent materials.
- **Native Terrain / Cloth / Flesh**: mount terrain via `@forgeax/engine/terrain`; register `KernelRenderHost.createClothFeature()` / `createFleshFeature()` in `projectConfiguration.renderFeatures`.
- **Offscreen targets**: use `Renderer.draw({ source, camera, targetWrite })`; convert completed 6-face HDR cubes via `prepareRenderTargetEnvironment` + `RenderTargetEnvironment`.
- **Debugging**: inspect GPU pass outputs, depth, UBOs, and shaders with [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).

# Standard Render Pipeline & Cameras

## Overview

The Standard Render Pipeline drives linear-HDR rendering across WebGPU and WebGL2 with Reverse-Z depth, clustered forward/deferred lighting, shadow maps, reflections, volumetric fog, and HDR post-processing. Camera entities select what gets rendered; `setActiveCamera(world, entity)` routes the main viewport.

## Minimal Usage

```ts
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  perspective,
  setActiveCamera,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const cam = world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  {
    component: Camera,
    data: perspective({ fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 500, autoAspect: true }),
  },
).unwrap();
setActiveCamera(world, cam);
```

## Parameters & Defaults

| Field / API | Default | Meaning |
| --- | --- | --- |
| `perspective({ fov, near, far, autoAspect })` | `near: 0.1`, `far: 1000`, `autoAspect: true` | Vertical `fov` in **radians** (`Math.PI / 4` = 45°); Reverse-Z infinite/bounded projection |
| `Camera.clearColor` | `[0, 0, 0, 0]` | Linear RGBA background clear color when no `Atmosphere` or `Skybox` is active |
| `setActiveCamera(world, entity)` | auto-picks first `Camera` | Explicitly selects the active viewport camera and updates `ActiveCamera` resource |
| `renderer.render(world, { ...profile, stablePreViewTranslation: true })` | off | Hold a render origin for a single distant ECS view to reduce static row uploads during camera motion |
| `MeshFilter` / `MeshRenderer` | per renderable entity | Binds geometry `assetHandle` and `materials: [matHandle]` |
| `Instances` | optional component | GPU-instanced transforms (`16 * N`) plus optional linear RGB `colors` (`3 * N`), `numCustomDataFloats` / `customData` (`K * N`), and `randomSeed` |

## Preparing hidden meshes

During loading, use `MeshRenderer.preparePipelines: true` on a hidden mesh whose first appearance is sensitive to pipeline creation latency. Keep the mesh hidden while the scene is rendering and clear the flag when loading ends. Ordinary hidden meshes do no preparation. Disabled entities and resource-only level preparation keep their existing behavior.

On the WebAssembly storage-buffer path the renderer resolves each submesh and its extra forward passes, then requests matching pipelines after frame submission. The kernel uses observed forward attachments, actual vertex streams and live asset handles. It skips stale bindings and requires an observed pass. No object row, offscreen draw or depth write is needed. This is a hint, with no GPU completion guarantee. A different target, shader variant, mesh layout or view can still require work on first use. Uniform fallback does not compile storage pipelines.

## Limits & Diagnostics

With `stablePreViewTranslation`, a camera beyond 16,384 m from the world origin
uses an anchor rounded to a 64 m grid. It stays within 256 m of that anchor and
returns to absolute rendering at or below 16,320 m. Camera cuts and view or
World changes discard the anchor. Composite and multi-view rendering,
`visibleSurface`, and cameras with active `MotionBlur` keep the ordinary path.

`onCameraExtracted` reports the render-space eye. Subtract
`camera.preViewTranslation ?? [0, 0, 0]` componentwise for the absolute eye.
Use `surfaceAbsolutePositionWS(input)` for world-locked material sampling.
Supply any extra render-space lights and custom passes in the same basis.
Entering and leaving anchored rendering republishes scene rows. Within a
single anchored view the retained scene updates transforms and shadow bounds
from absolute positions when the anchor moves. Both paths invalidate motion
and temporal history. The host owns the history generation while anchored.
The ECS camera pose, projection parameters and cut counter stay unchanged.
When driving transforms outside the normal scene schedule, call
`propagateTransforms(world)` before rendering. An identity local pose can
otherwise resolve to the previous global transform on a return to the origin.
Close surfaces can lose some subpixel precision, and shadow texels can realign.

- **Static geometry batching for large scenes**: Spawning 1,000+ individual static primitive entities multiplies per-entity CPU/GPU submission across main, planar-reflection, and shadow passes. Merge static meshes that share a material with `mergeGeometries` (from `@forgeax/engine/geometry`) or use `Instances` for repeated props, and enable `staticShadowCache: true` on non-moving shadow-casting lights.
- **Coordinate system & FOV units**: Right-handed Y-up (`-Z` forward), meters for distances, **radians** for `Camera.fov` and `dev look --cameras` `lens.fov`.
- For one repeated mesh and material, `InstanceBatcher` (see `assets.geometry.primitives`) from `@forgeax/engine/geometry` packs local TRS or endpoint pairs and optional linear RGB tints. Pass `{ component: Instances, data: batch.build() }` alongside the mesh and material. Apply the entity's `Transform` once, with `quat` for rotation.
- **Per-instance data (`Instances`)**: `Instances` accepts optional `colors` (`3 * N` linear RGB, multiplying `baseColor` in built-in Standard / TwoSidedFoliage materials and exposed as `input.instanceColor`), `numCustomDataFloats` + `customData` (`numCustomDataFloats * N` contiguous `f32`, read in WGSL via `surfaceInstanceCustomData(input, index, defaultValue)` / `surfaceInstanceCustomData3` / `surfaceVertexInstanceCustomData`), and `randomSeed` (`u32`, `0` derives a deterministic seed from the entity handle, driving `input.instanceRandom` in `[0, 1)`). Out-of-range indices (`index >= numCustomDataFloats`) return `defaultValue`.
- **Single active canvas**: Always render through the engine host canvas; inspect rendered output with `pnpm exec forgeax dev look --hide-ui true --json` and inspect linear HDR ranges with `--view luminance`.

## Bilateral local exposure

Add the optional companion component to the camera that supplies view effects.
The following settings select the contrast scales used for new UE 5.9 projects.

```ts
import { Camera, LocalExposure, perspective } from '@forgeax/engine/render';

world.spawn(
  { component: Camera, data: perspective({ fov: Math.PI / 3, aspect: 16 / 9, near: 0.1, far: 100 }) },
  { component: LocalExposure, data: { highlightContrastScale: 0.8, shadowContrastScale: 0.8 } },
).unwrap();
```

Both contrast scales and `detailStrength` default to 1 (matching UE 5.9.0 bare
CVar defaults in `SceneView.cpp`, distinct from UE 5.9.0 new-project template
overrides `0.8 / 0.8` written by `GameProjectUtils.cpp:148-170,1899,2214`). At these values the
component creates no passes, shaders or GPU resources. Omitting the component
or disabling camera post-processing also bypasses it. The remaining defaults
are `blurredLuminanceBlend: 0.6`, `blurredLuminanceKernelSizePercent: 50` and
`middleGreyBias: 0` EV. Keep the selected global exposure mode. Local exposure
centers log luminance around the UE 5.9.0 `0.18` middle-grey anchor
(`log2(0.18) + middleGreyBias + compensationEv`), inheriting the active global
auto-exposure `compensationEv` (`+1.0 EV` default under `CAMERA_EXPOSURE_MODE_AUTO`
with `AUTO_EXPOSURE_MIDDLE_GREY = 0.18`, preserving any explicit user value).
Matching UE 5.9.0 `BaseScalability.ini`, bilateral local exposure has no
quality-tier hard gate and remains governed by camera authoring and device capability.

The shared half-resolution scene feeds a 32-bin grid per 64×64 input tile.
The grid stores weighted log luminance and weight in a storage buffer, sampled
with explicit trilinear interpolation. The blurred base uses mirrored
separable Gaussian filtering at 1/32 resolution. The scene and Bloom input
receive gain separately before Grade. Global metering and HDR readback retain
the unmodified HDR source. This path uses the extended histogram range
(−10 to 20), equal RGB weights, zero thresholds and no contrast curves.
It does not feed average local gain into next-frame pre-exposure.

Inspect `host.stats().localExposure` and `host.getExecutedPassNames()`.
The active status is `bilateral`. Look for `local-exposure-grid-build`,
`local-exposure-scene` and, with Bloom, `local-exposure-bloom`.
Unsupported targets, missing compute or scene storage support, unsupported
half-float targets/filtering, invalid settings and preparation failures keep
the ordinary output path. Status reports `unsupported-target`,
`unsupported-device`, `invalid-settings` or `resource-failed` respectively.
Execution or submission errors still follow normal renderer error handling.

## Quality Tiers (`low` / `medium` / `high` / `epic` / `cinematic`) & Platform-Layered Scalability

`POST_PROCESS_SCALABILITY_TIERS` and `resolvePostProcessScalabilityTier(0 | 1 | 2 | 3 | 4, platform?)`
expose the 13-field 5-tier post-processing scalability table (`0 = Low`, `1 = Medium`, `2 = High`,
`3 = Epic`, `4 = Cinematic`) aligned with UE 5.9.0 `Engine/Config/BaseScalability.ini:599-753`
(`[PostProcessQuality@0..3,@Cine]`), plus minimal per-platform deltas for `android` and `ios`
(`AndroidScalability.ini` / `IOSScalability.ini`; desktop platforms `windows`, `macos`, `linux`,
`unknown`, and `base` inherit the base table directly with zero duplication). Note this is a
13-field subset rather than the full `BaseScalability.ini` file (Cine DOF continues through line
768, and `r.SceneColorFringeQuality` `0/0/1/1/1` is tracked independently of `r.Tonemapper.Quality`):

| Field (`BaseScalability.ini` Base / Desktop) | Tier `0` (`low`) | Tier `1` (`medium`) | Tier `2` (`high`) | Tier `3` (`epic`) | Tier `4` (`cinematic`) |
| --- | --- | --- | --- | --- | --- |
| `eyeAdaptationQuality` (`r.EyeAdaptationQuality`) | `2` | `2` | `2` | `2` | `2` |
| `bloomQuality` (`r.BloomQuality`) | `4` | `4` | `5` | `5` | `5` |
| `bloomScreenPercentage` (`r.Bloom.ScreenPercentage`) | `25` | `35.355` | `50` | `50` | `100` |
| `tonemapperQuality` (`r.Tonemapper.Quality`) | `0` | `2` | `5` | `5` | `5` |
| `lutSize` (`r.LUT.Size`) | `32` | `32` | `32` | `32` | `64` |
| `lutShaper` (`r.LUT.Shaper`) | `false` | `false` | `false` | `false` | `true` |
| `lightShaftQuality` (`r.LightShaftQuality`) | `0` | `0` | `1` | `1` | `1` |
| `motionBlurQuality` (`r.MotionBlurQuality`) | `0` | `3` | `3` | `4` | `4` |
| `ambientOcclusionLevels` (`r.AmbientOcclusionLevels`) | `0` | `-1` | `-1` | `-1` | `-1` |
| `ambientOcclusionMaxQuality` (`r.AmbientOcclusionMaxQuality`) | `0` | `60` | `100` | `100` | `100` |
| `ambientOcclusionMipLevelFactor` (`r.AmbientOcclusionMipLevelFactor`) | `1.0` | `1.0` | `0.6` | `0.4` | `0.4` |
| `ambientOcclusionRadiusScale` (`r.AmbientOcclusionRadiusScale`) | `1.2` | `1.5` | `1.5` | `1.0` | `1.0` |
| `gtaoNumAngles` (`r.GTAO.NumAngles`) | `2` | `2` | `2` | `2` | `4` |

Mobile platform deltas (`android` / `ios` via `resolvePostProcessScalabilityTier(tier, 'android' | 'ios')`)
override `eyeAdaptationQuality = 1` (Basic), `bloomQuality = 0 / 1 / 2 / 3 / 3`,
`tonemapperQuality = 1 / 2 / 3 / 3 / 3`, `ambientOcclusionLevels = 0 / 0 / 1 / 1 / 1` (single-level
fast SSAO from `high` upward), and `lightShaftQuality = 0 / 1 / 1 / 1 / 1` on `android` vs
`0 / 0 / 0 / 1 / 1` on `ios`.

All 5 desktop tiers keep `eyeAdaptationQuality = 2` (64-bin histogram adaptation; only an explicit `1`
selects Basic) and impose no quality-tier hard gate on bilateral `LocalExposure`. Note the distinction
between preset budget tables and full manual override ranges (`0..5`: e.g. `tonemapperQuality` `2`
enables vignette and `4` enables grain; `bloomQuality` `0` disables bloom while `1..5` select pyramid
depth). `bloomScreenPercentage` (`25 / 35.355 / 50 / 50 / 100`) governs **FFT Bloom** screen percentage,
not standard Gaussian Bloom pyramid levels. Raw `Camera` columns still default to
`CAMERA_EXPOSURE_MODE_MANUAL` (`0`), `compensationEv: 0`, and `rangeEv: [-8, 8]` unless
`CAMERA_EXPOSURE_MODE_AUTO` or `perspective({ exposure: { kind: 'auto', ... } })` is selected.

`RenderQualityGroups` (`resolveRenderQualityBudgets`, `resolvePostProcessScalabilityBudgets`, and
`renderProfileForQuality`) maps all 5 levels 1:1 onto tiers `0..4` (`low -> 0`, `medium -> 1`,
`high -> 2`, `epic -> 3`, `cinematic -> 4`) parameterized by `ScalabilityPlatform`:

| Subsystem (Base / Desktop) | `low` (`0`) | `medium` (`1`) | `high` (`2`, desktop default) | `epic` (`3`) | `cinematic` (`4`) |
| --- | --- | --- | --- | --- | --- |
| Default render path (desktop `resolveEngineStartup`) | `forward` | `forward` | `deferred` | `deferred` | `deferred` (mobile/WeChat default `forward`) |
| Resolution scale | `0.50` | `0.75` | `1.00` | `1.00` | `1.00` |
| Directional shadows (map / cascades / contact) | `512` / `1` / off | `1024` / `2` / on | `2048` / `4` / on | `2048` / `4` / on | `4096` / `4` / on (mobile: `512/1`, `1024/1`, `2048/2`, `2048/3`, `2048/3`) |
| Ambient occlusion (`AOMultiBounce`) | Off (`levels: 0`, `maxQuality: 0`, `aoMultiBounce: false`) | Scaled SSAO / downsampled GTAO (`maxQuality: 60`, `0.5x`, `mip: 1.0`, `rad: 1.5`) | Multi-mip SSAO / full-res GTAO (`maxQuality: 100`, `1.0x`, `mip: 0.6`, `rad: 1.5`) | Multi-mip SSAO / full-res GTAO (`maxQuality: 100`, `1.0x`, `mip: 0.4`, `rad: 1.0`) | Multi-mip SSAO / 4-angle GTAO (`maxQuality: 100`, `1.0x`, `mip: 0.4`, `rad: 1.0`) |
| Mobile AO (`android` / `ios` delta) | Off (`levels: 0`) | Off (`levels: 0`) | Single-level SSAO (`levels: 1`, `0.5x`) | Single-level SSAO (`levels: 1`, `1.0x`) | Single-level SSAO (`levels: 1`, `1.0x`) |
| Bilateral `LocalExposure` | Authored (`0.18` anchor; no tier hard gate) | Authored | Authored | Authored | Authored |
| Bloom pyramid ceiling (`bloomQuality` / FFT `%`) | `4` / `25%` (mobile: disabled `0`) | `4` / `35.355%` (mobile: `1`) | `5` / `50%` (mobile: `2`) | `5` / `50%` (mobile: `3`) | `5` / `100%` (mobile: `3`) |
| Default antialiasing (`ANTIALIAS_INHERIT`) | `NONE` | Forward: `MSAA_FXAA` (direct: `MSAA`) / Deferred: `FXAA` | `TSR` (direct Forward: `MSAA` / direct Deferred: `NONE`) | `TSR` | `TSR` |
| SSR (`scale` / Hi-Z / linear / refine) | `0.5x` / `16` / `256` / `3` | `0.5x` / `32` / `512` / `4` | `1.0x` / `64` / `1024` / `5` (mobile: `0.5x` / `16` / `256` / `3`) | `1.0x` / `64` / `1024` / `5` (mobile: `0.5x` / `32` / `512` / `4`) | `1.0x` / `64` / `1024` / `5` (mobile: `0.5x` / `32` / `512` / `4`) |
| Lumen HWRT GI + Reflections | Off (`gather: 'off'`, reflections off) | `irradiance-field`, `2048` atlas, `64` RC, reflections off | `screen-probe` 32x, `3584` atlas, `100` RC, 1-bounce reflections (2x downsample) | `screen-probe` 16x, `4096` atlas, `150` RC, hit-lighting & 2-bounce full-res reflections | `screen-probe` 8x, `4096` atlas, `350` RC, hit-lighting-for-reflections & front-layer reflections |
| Clouds (`CLOUD_SCALABILITY_TIERS`) | Disabled / `25 km` | Enabled / `25 km` | Enabled / `15 km` | Enabled / `15 km` | Enabled / `15 km` |
| Volumetric fog (`quality` / depth / tile) | `low` / `48` / `16` | `high` / `48` / `4` | `high` / `64` / `4` | `high` / `64` / `4` | `high` / `64` / `4` |
| Texture mip skip / subsurface quality | `2` / `low` | `1` / `high` | `0` / `high` | `0` / `high` | `0` / `high` |

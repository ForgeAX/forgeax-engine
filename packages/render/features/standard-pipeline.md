# Standard Render Pipeline & Cameras

## Overview

The Standard Render Pipeline drives linear-HDR rendering across WebGPU and WebGL2 with Reverse-Z depth, clustered forward/deferred lighting, shadow maps, reflections, volumetric fog, and HDR post-processing. Camera entities select what gets rendered; `setActiveCamera(world, entity)` routes the main viewport.

| Area | Default / Contract | Key Entry (`@forgeax/engine/render`) |
| --- | --- | --- |
| Coordinates & FOV | Right-handed Y-up, `-Z` forward, meters, vertical `fov` in **radians** (`Math.PI / 4` = 45°) | `perspective({ fov, near, far, autoAspect })`, `setActiveCamera(world, entity)` |
| Exposure & Tonemap | `TONEMAP_FILMIC` (`1`); raw `Camera` defaults to `CAMERA_EXPOSURE_MODE_MANUAL` (`0`), `compensationEv: +1.0 EV`, `rangeEv: [-8, 8]` | `Camera`, `CAMERA_EXPOSURE_MODE_AUTO`, `LocalExposure` |
| Renderables & Instancing | 1,000+ static entities multiply pass cost — merge with `mergeGeometries` or pack with `InstanceBatcher` / `Instances` | `MeshFilter`, `MeshRenderer`, `Instances` |
| Quality Tiers (`0..4`) | `low` (`0`), `medium` (`1`), `high` (`2`, desktop default), `epic` (`3`), `cinematic` (`4`); mobile deltas for `android`/`ios` | `POST_PROCESS_SCALABILITY_TIERS`, `resolvePostProcessScalabilityTier`, `renderProfileForQuality` |
| Diagnostics | Render through the engine host canvas; inspect via `forgeax dev look --hide-ui true --json` (`--view luminance` for HDR) | `host.stats()`, `host.getExecutedPassNames()` |

## Minimal Usage

```ts
import {
  Camera,
  LocalExposure,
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
  // Explicit scales apply at every supported tier. The game-3d starter inherits each scale.
  { component: LocalExposure, data: { highlightContrastScale: 0.8, shadowContrastScale: 0.8 } },
).unwrap();
setActiveCamera(world, cam);
```

## Parameters & Defaults

| Field / API | Default | Meaning |
| --- | --- | --- |
| `perspective({ fov, near, far, autoAspect })` | `near: 0.1`, `far: 1000`, `autoAspect: true` | Vertical `fov` in **radians**; Reverse-Z infinite/bounded projection |
| `Camera.clearColor` | `[0, 0, 0, 0]` | Linear RGBA clear color when no `Atmosphere` or `Skybox` is active |
| `setActiveCamera(world, entity)` | auto-picks first `Camera` | Routes main viewport and updates `ActiveCamera` resource |
| `MeshFilter` / `MeshRenderer` | per renderable | Binds geometry `assetHandle` and `materials: [matHandle]` |
| `Instances` | optional component | Flat col-major `transforms` (`16 * N`), optional linear RGB `colors` (`3 * N`), `numCustomDataFloats`/`customData` (`K * N`), `randomSeed` (`u32`, `0` derives deterministic seed -> `input.instanceRandom`) |
| `LocalExposure` | `highlightContrastScale: 1`, `shadowContrastScale: 1`, `detailStrength: 1`, `blurredLuminanceBlend: 0.6`, `blurredLuminanceKernelSizePercent: 50`, `middleGreyBias: 0` | Bilateral local exposure around `0.18` middle-grey anchor (`log2(0.18) + middleGreyBias + compensationEv`); defaults `1/1/1` bypass with zero GPU cost; no quality-tier hard gate |
| `renderer.render(world, { ...profile, stablePreViewTranslation: true })` | off | Holds a 64 m-snapped render origin beyond 16,384 m to reduce static row uploads during camera motion |

### Quality Tiers (`low` / `medium` / `high` / `epic` / `cinematic`)

`POST_PROCESS_SCALABILITY_TIERS` / `resolvePostProcessScalabilityTier(0..4, platform?)` (13-field UE 5.9 `BaseScalability.ini` subset; desktop inherits base, `android`/`ios` apply minimal deltas) and `RenderQualityGroups` (`resolveRenderQualityBudgets`, `resolvePostProcessScalabilityBudgets`, `renderProfileForQuality`):

| Subsystem / Field (Base / Desktop) | `low` (`0`) | `medium` (`1`) | `high` (`2`, default) | `epic` (`3`) | `cinematic` (`4`) |
| --- | --- | --- | --- | --- | --- |
| Default render path / resolution scale | `forward` / `0.50` | `forward` / `0.75` | `deferred` / `1.00` | `deferred` / `1.00` | `deferred` / `1.00` (mobile/WeChat: `forward`) |
| Directional shadows (map / cascades / contact) | `512` / `1` / off | `1024` / `2` / on | `2048` / `4` / on | `2048` / `4` / on | `4096` / `4` / on (mobile: `512/1`, `1024/1`, `2048/2`, `2048/3`, `2048/3`) |
| Default AA (`ANTIALIAS_INHERIT`) | `NONE` | Fwd: `MSAA_FXAA` (direct `MSAA`) / Def: `FXAA` | `TSR` (direct Fwd `MSAA` / Def `NONE`) | `TSR` | `TSR` |
| Eye adaptation / Tonemapper / LUT (`size` / `shaper`) | `2` / `0` / `32` / `false` | `2` / `2` / `32` / `false` | `2` / `5` / `32` / `false` | `2` / `5` / `32` / `false` | `2` / `5` / `64` / `true` |
| [Inherited local exposure](post-processing.md#local-exposure) (desktop highlights / shadows) | Off | Off | `0.8 / 0.8` | `0.8 / 0.8` | `0.8 / 0.8` |
| Fast blur threshold (radius in log-luminance texels) | `0` | `2` | `3` | `100` | `100` |
| Bloom (`bloomQuality` / FFT `bloomScreenPercentage`) | `4` / `25%` | `4` / `35.355%` | `5` / `50%` | `5` / `50%` | `5` / `100%` |
| Light shafts / Motion blur (`lightShaft` / `motionBlur`) | `0` / `0` | `0` / `3` | `1` / `3` | `1` / `4` | `1` / `4` |
| AO (`levels` / `maxQuality` / `mipFactor` / `radiusScale` / `gtaoAngles`) | `0` / `0` / `1.0` / `1.2` / `2` (off) | `-1` / `60` / `1.0` / `1.5` / `2` (`0.5x`) | `-1` / `100` / `0.6` / `1.5` / `2` (`1.0x`) | `-1` / `100` / `0.4` / `1.0` / `2` (`1.0x`) | `-1` / `100` / `0.4` / `1.0` / `4` (`1.0x`) |
| SSR (`scale` / Hi-Z / linear / refine) | `0.5x` / `16` / `256` / `3` | `0.5x` / `32` / `512` / `4` | `1.0x` / `64` / `1024` / `5` | `1.0x` / `64` / `1024` / `5` | `1.0x` / `64` / `1024` / `5` (mobile `0.5x`) |
| Lumen HWRT GI + Reflections | Off | `irradiance-field` `2048` / `64` RC, refl off | `screen-probe` 32x, `3584` / `100` RC, 1-bounce (2x down) | `screen-probe` 16x, `4096` / `150` RC, hit-light 2-bounce | `screen-probe` 8x, `4096` / `350` RC, front-layer |
| Clouds (`CLOUD_SCALABILITY_TIERS`) / Vol. fog (`qual`/depth/tile) | Off / `25 km`; `low`/`48`/`16` | On / `25 km`; `high`/`48`/`4` | On / `15 km`; `high`/`64`/`4` | On / `15 km`; `high`/`64`/`4` | On / `15 km`; `high`/`64`/`4` |
| Texture mip skip / Subsurface quality | `2` / `low` | `1` / `high` | `0` / `high` | `0` / `high` | `0` / `high` |

Mobile deltas (`android`/`ios`): `eyeAdaptationQuality = 1` (Basic), `bloomQuality = 0/1/2/3/3`, `tonemapperQuality = 1/2/3/3/3`, `ambientOcclusionLevels = 0/0/1/1/1` (`0.5x` at `high`, `1.0x` at `epic`/`cinematic`), `lightShaftQuality = 0/1/1/1/1` (`android`) vs `0/0/0/1/1` (`ios`), and SSR `0.5x` (`16/256/3` at `high`, `32/512/4` at `epic`/`cinematic`). Manual overrides span `0..5` (`tonemapperQuality` `2` enables vignette, `4` grain; `bloomQuality` `0` disables bloom, `1..5` pyramid depth; `bloomScreenPercentage` governs FFT Bloom only; `r.SceneColorFringeQuality` `0/0/1/1/1` is tracked independently).

### Bilateral local exposure

The `game-3d` camera uses `LOCAL_EXPOSURE_INHERIT` for each contrast scale. The effective `shading` group sets the desktop defaults above. Mobile, WeChat, unknown hosts and unbudgeted views inherit `1`. An explicit scale (including `1`) overrides only its own side. A missing or empty component stays neutral. Global exposure stays independent.

At or above the threshold (7 without a budget), horizontal blur runs at half width. At 1280×720 with the default kernel, High uses 20×23 and Epic uses 40×23. With `blurredLuminanceBlend: 0` the graph skips six passes. Grid weights below `0.001` then fall back to zero log luminance (linear 1), so an isolated highlight can jump at zero. Scene and Bloom still use the current exposure candidate in slot 3 and grid in slot 4. Slot 5 aliases each source without sampling it.

## Preparing hidden meshes

Set `MeshRenderer.preparePipelines: true` on a hidden mesh during loading when first appearance is sensitive to pipeline compilation latency, then clear the flag when loading ends. On the WebAssembly storage-buffer path, the renderer resolves observed forward attachments, vertex streams, and live handles after submission with no visible row, offscreen draw, or depth write. It is a hint (no GPU completion guarantee; different targets, shader variants, layouts, or views may still compile on first use; uniform fallback skips it).

## Limits & Diagnostics

- **Large-scene batching & `Instances`**: Avoid spawning 1,000+ static primitive entities; merge shared-material geometry with `mergeGeometries` or pack repeated props via `InstanceBatcher` (`@forgeax/engine/geometry`) -> `{ component: Instances, data: batch.build() }` (apply entity `Transform` once with `quat`), and enable `staticShadowCache: true` on static shadow lights. In WGSL, `Instances.colors` multiplies `baseColor` (`input.instanceColor`), `customData` is read via `surfaceInstanceCustomData(input, index, defaultValue)` / `surfaceInstanceCustomData3` / `surfaceVertexInstanceCustomData` (out-of-range returns `defaultValue`), and `randomSeed` feeds `input.instanceRandom` in `[0, 1)`.
- **`stablePreViewTranslation` contract**: Engages beyond 16,384 m (snapped to a 64 m grid, stays within 256 m, exits at <= 16,320 m). Camera cuts, view/World changes, composite/multi-view, `visibleSurface`, and active `MotionBlur` keep the ordinary path. `onCameraExtracted` reports render-space eye (subtract `camera.preViewTranslation ?? [0, 0, 0]` for absolute eye); use `surfaceAbsolutePositionWS(input)` for world-locked material sampling; call `propagateTransforms(world)` if driving transforms outside the scene schedule. Anchor shifts invalidate temporal history and may realign shadow texels.
- **Bilateral `LocalExposure` diagnostics**: Uses half-res 32-bin grid per 64×64 tile (log luminance `[-10, 20]`, trilinear sampled) + 1/32 separable Gaussian base; applies gain to scene and Bloom separately before Grade without altering global metering or HDR readback. Check `host.stats().localExposure` (active: `bilateral`; fallbacks: `unsupported-target`, `unsupported-device`, `invalid-settings`, `resource-failed`) and `host.getExecutedPassNames()` (`local-exposure-grid-build`, `local-exposure-scene`, `local-exposure-bloom`).

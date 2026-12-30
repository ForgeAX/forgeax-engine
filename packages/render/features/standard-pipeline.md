# Standard Render Pipeline & Cameras

## Overview

Linear-HDR rendering across WebGPU and WebGL2 with Reverse-Z depth, clustered forward/deferred lighting, shadows, reflections, volumetric fog, and HDR post-processing. `setActiveCamera(world, entity)` routes the main viewport.

| Area | Contract | Key Entry (`@forgeax/engine/render`) |
| --- | --- | --- |
| Coords & FOV | RH Y-up, `-Z` forward, meters, vertical `fov` in **radians** (`Math.PI/4` = 45°) | `perspective({ fov, near, far, autoAspect })`, `setActiveCamera` |
| Exposure | `TONEMAP_FILMIC` (`1`); raw `Camera` defaults to manual `1.0` — use auto exposure (`compensationEv: +1`, `min/maxBrightness: -8/8`) or `DirectionalLight.intensity: 8–10` + manual `~1.0` | `Camera`, `CAMERA_EXPOSURE_MODE_AUTO`, `LocalExposure` |
| Batching | Avoid 1,000+ static entities — use `mergeGeometries` or `InstanceBatcher` / `Instances` | `MeshFilter`, `MeshRenderer`, `Instances` |
| Tiers & Diag | `low(0)..cinematic(4)` (`high=2` desktop default); inspect via `forgeax dev look --hide-ui true --json` | `POST_PROCESS_SCALABILITY_TIERS`, `renderProfileForQuality`, `host.stats()` |

## Minimal Usage

```ts
import { Camera, LocalExposure, perspective, setActiveCamera } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const cam = world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  { component: Camera, data: perspective({ fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 500, autoAspect: true }) },
  // 0.8/0.8 compresses highlights & lifts shadows; omit (or 1/1) for neutral contrast; game-3d uses LOCAL_EXPOSURE_INHERIT.
  { component: LocalExposure, data: { highlightContrastScale: 0.8, shadowContrastScale: 0.8 } },
).unwrap();
setActiveCamera(world, cam);
```

## Parameters & Defaults

| Field | Default | Meaning |
| --- | --- | --- |
| `perspective({ fov, near, far, autoAspect })` | `near: 0.1`, `far: 1000`, `autoAspect: true` | Vertical `fov` in **radians**; Reverse-Z projection |
| `Camera.clearColor` | `[0, 0, 0, 0]` | Linear RGBA clear without `Atmosphere`/`Skybox` |
| `Instances` | optional | Col-major `transforms` (`16*N`), optional linear RGB `colors` (`3*N`), `customData` (`K*N`), `randomSeed` (`u32`) |
| `LocalExposure` | `highlight/shadowContrastScale: 1`, `detailStrength: 1`, `blurredLuminanceBlend: 0.6`, `KernelSizePercent: 50`, `middleGreyBias: 0` | Bilateral local exposure around `0.18` middle grey (`1/1/1` = 0 GPU cost) |
| `stablePreViewTranslation` | `false` (render profile) | 64 m-snapped origin beyond 16,384 m (exits `<= 16,320 m`) |

### Quality Tiers (`0..4`)

`POST_PROCESS_SCALABILITY_TIERS` / `resolvePostProcessScalabilityTier(0..4, platform?)`:

| Subsystem (Desktop) | `low(0)` | `medium(1)` | `high(2)` | `epic(3)` | `cinematic(4)` |
| --- | --- | --- | --- | --- | --- |
| Path / scale | `fwd`/`0.5` | `fwd`/`0.75` | `def`/`1.0` | `def`/`1.0` | `def`/`1.0` (mobile/WC: `fwd`) |
| Dir shadows (map/casc/cont) | `512/1/off` | `1024/2/on` | `2048/4/on` | `2048/4/on` | `4096/4/on` |
| Default AA (`INHERIT`) | `NONE` | `MSAA_FXAA`/`FXAA` | `TemporalUpscaler` | `TemporalUpscaler` | `TemporalUpscaler` |
| Eye / Tonemap / LUT | `2/0/32` | `2/2/32` | `2/5/32` | `2/5/32` | `2/5/64` (shaper) |
| [Local exposure](post-processing.md#local-exposure) | Off | Off | `0.8/0.8` | `0.8/0.8` | `0.8/0.8` |
| Bloom (Q / FFT%) / Shafts / MB | `4/25%` / `0/0` | `4/35%` / `0/3` | `5/50%` / `1/3` | `5/50%` / `1/4` | `5/100%` / `1/4` |
| AO / SSR (scale/HiZ/lin/ref) | off / `0.5x/16/256/3` | `60@0.5x` / `0.5x/32/512/4` | `100@1x` / `1x/64/1024/5` | `100@1x` / `1x/64/1024/5` | `100@1x` (4 GTAO) / `1x/64/1024/5` |
| DynamicGi HWRT GI+Refl | Off | `irrad-field 2048` | `probe 32x, 1b` | `probe 16x, 2b` | `probe 8x, front` |
| Clouds / VolFog / MipSkip | Off / `48/16` / `2` | `25km` / `48/4` / `1` | `15km` / `64/4` / `0` | `15km` / `64/4` / `0` | `15km` / `64/4` / `0` |

Mobile (`android`/`ios`) deltas: `eyeAdaptation=1`, `bloomQuality=0/1/2/3/3`, `tonemapper=1/2/3/3/3`, `aoLevels=0/0/1/1/1`, shadows `512/1..2048/3`, SSR `0.5x`.

### Bilateral local exposure

`LOCAL_EXPOSURE_INHERIT` resolves to `0.8/0.8` on desktop High+ (`1/1` neutral elsewhere); omitting or `1/1/1` allocates zero GPU passes. Uses a half-res 32-bin grid per 64×64 tile (`[-10, 20]` log luma) + 1/32 Gaussian base. `blurredLuminanceBlend: 0` skips six passes and falls back to zero log luma (`linear 1`) where weight `< 0.001`.

## Preparing hidden meshes

Set `MeshRenderer.preparePipelines: true` on a hidden mesh during loading to pre-resolve forward pipelines on WASM storage-buffer paths without visible draws, then clear after loading (hint only; skipped on uniform fallback).

## Limits & Diagnostics

- **Batching & `Instances`**: Merge static meshes via `mergeGeometries` or pack props via `InstanceBatcher` -> `Instances` (+ `staticShadowCache: true`). WGSL: `input.instanceColor`, `surfaceInstanceCustomData(input, idx, def)`, `input.instanceRandom`.
- **`stablePreViewTranslation`**: Skipped on cuts, multi-view, `visibleSurface`, and `MotionBlur`. Use `surfaceAbsolutePositionWS(input)` for world-locked WGSL, subtract `camera.preViewTranslation ?? [0,0,0]` from `onCameraExtracted` eye, and call `propagateTransforms(world)` outside scene schedules.
- **Diagnostics**: Check `host.stats().localExposure` and passes `local-exposure-grid-build`, `local-exposure-scene`, `local-exposure-bloom`.

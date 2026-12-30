# Post-Processing, Bloom & Tone Mapping

## Overview

The Standard pipeline runs in scene-linear HDR. Each `Camera` applies exposure, white balance, Filmic tone mapping (`TONEMAP_FILMIC = 1`), optional 3D LUT, and output color encoding.

## Minimal Usage

**Zero-config outdoor baseline**: raw `DirectionalLight` defaults to `intensity: 1` and raw `Camera` defaults to `CAMERA_EXPOSURE_MODE_MANUAL` (`0`, `exposure: 1.0`), which leaves physical-sky scenes dark. For sunlit outdoor scenes, use `exposure: { kind: 'auto' }` (64-bin Histogram Eye Adaptation, middle grey `0.18`, default `+1.0 EV` bias) or explicit sunlit `DirectionalLight` (`intensity: 8–10`) with manual `exposure: ~1.0`.

```ts
import { Camera, perspective } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  { component: Camera, data: perspective({ fov: Math.PI / 4, aspect: 16 / 9, exposure: { kind: 'auto' } }) },
);
```

## Local exposure

Attach `LocalExposure` alongside `Camera`. Use `LOCAL_EXPOSURE_INHERIT` (`@forgeax/engine/render`) to inherit `0.8` on desktop High/Epic/Cinematic (`1` neutral on Low/Medium/mobile/WeChat), or set explicit scales in `[0, 1]`:

```ts
LocalExposure: { highlightContrastScale: LOCAL_EXPOSURE_INHERIT, shadowContrastScale: LOCAL_EXPOSURE_INHERIT }
```

- **Neutral vs active**: omitting `LocalExposure`, passing `{}`, or setting `highlightContrastScale: 1, shadowContrastScale: 1, detailStrength: 1` is neutral with zero GPU passes. Active `0.8 / 0.8` compresses highlights and lifts shadows in log luminance with equal per-channel gain (preserving chroma, trading contrast for dynamic-range readability; does not fix bright `Fog.color` or pale albedos).
- Requires HDR target, compute, and floating-point textures; inspect `host.stats().localExposure` and `local-exposure-scene`. Setting `blurredLuminanceBlend: 0` skips six passes and changes the [fallback for sparse highlights](standard-pipeline.md#bilateral-local-exposure).

## Parameters & Defaults

| Field | Default | Meaning & Calibration |
| --- | --- | --- |
| `Camera.tonemap` | `TONEMAP_FILMIC` (`1`) | `0 = none` (bypasses curve & manual exposure; keeps transfer), `1 = filmic` (slope `0.88`, toe `0.55`, shoulder `0.26`, black clip `0`, white clip `0.04`, gamut `1`, blue correction `0.6`), `2..15` reserved native, `16..22` `@forgeax/engine/three` compat (`16` linear, `17` Reinhard, `18` ext. Reinhard, `19` Cineon, `20` ACES, `21` AgX, `22` Neutral) |
| `Camera.outputGamma` | `0` | `0` = standard sRGB; positive value (`>= 1`) uses power law (`2.2` folds SDR transfer into a 32³ RGB10A2 LUT unless a user LUT is bound) |
| `Camera.infiniteFarPlane` | `false` | Optional infinite reverse-Z; keep `far` finite for culling and shadow fitting |
| `Camera.exposure` | `1.0` | Linear multiplier in manual mode, or fallback gain before auto-exposure history |
| `Camera.exposureMode` / `compensationEv` / `minBrightness` / `maxBrightness` | `MANUAL` (`0`) / `+1.0` / `-8` / `8` | `MANUAL` (`0`) ignores `compensationEv`; `AUTO` (`1`) or `perspective({ exposure: { kind: 'auto' } })` runs 64-bin Histogram Eye Adaptation (`AUTO_EXPOSURE_MIDDLE_GREY = 0.18`, `AUTO_EXPOSURE_DEFAULT_BIAS_EV = +1.0 EV`, explicit `0` preserved) |
| `Camera.bloom` / `bloomQuality` | `BLOOM_DISABLED` (`0`) / `HIGH` (5 mips) | Boolean switch (`0`/`1`, not a float intensity; non-`0/1` warns and disables) with 3 (`LOW`), 4 (`MEDIUM`), or 5 (`HIGH`) levels |
| `Camera.bloomThreshold` / `bloomIntensity` / `bloomRadius` / `bloomSmoothWidth` | `-1` / `0.09` / `0` / `0.01` | `-1` = physically-based unthresholded bloom (no green-luma cutoff on red/blue emitters); `>= 0` gates via soft knee. `bloomRadius` in `[0, 1]` balances fine (`0–0.45`) vs coarse (`> 0.7`) mips |
| `Camera.bloomGaussianTier` / `temporalUpscalerQuality` | `-1` / `-1` | `-1` inherits; `bloomGaussianTier` `0..3` selects 5–6-level paired Gaussian taps; `temporalUpscalerQuality` `0..3` selects low/med/high/epic |
| `Camera.temperature` / `tint` | `6500` / `0` | White balance in Kelvin (`6500` = D65 neutral; daylight `>= 4000 K`, Planckian below) and green/magenta tint in `[-1, 1]` (`0.05 * tint`) |
| `Camera.colorLut` / `colorLutStrength` | unset / `1` | Optional 3D LUT texture handle and blend weight in `[0, 1]` |
| `Camera.antialias` | `ANTIALIAS_INHERIT` (`-1`) | Inherits active quality tier (`ANTIALIAS_NONE` without a profile) |
| `LensEffects` | optional on `Camera` | `vignetteIntensity`, `vignetteCosineFourth`, `vignetteRadius`, `vignetteSoftness`, `vignetteColor`, `chromaticAberration`, `grainIntensity` |

## Antialiasing modes

| Constant | Val | Pipeline | Settle | Notes |
| --- | --- | --- | --- | --- |
| `ANTIALIAS_INHERIT` | `-1` | Fwd & Def | Tier | `high` -> `TemporalUpscaler`, `medium` -> `MSAA_FXAA` (Fwd) / `FXAA` (Def), `low` -> `NONE` |
| `ANTIALIAS_NONE` | `0` | Fwd & Def | 1f | Raw raster output for deterministic benchmarks |
| `ANTIALIAS_FXAA` | `1` | Fwd & Def | 1f | Single-pass post-tonemap smoothing; lowest cost |
| `ANTIALIAS_TAA` | `2` | Fwd & Def | ~8f | Halton-8 jitter, motion reprojection, TAAU upscaling |
| `ANTIALIAS_MSAA` | `3` | Fwd only | 1f | 4x hardware geometric edge sampling; invalid on Deferred |
| `ANTIALIAS_TEMPORAL_UPSCALER` | `4` | Fwd & Def | ~16f | Temporal super-resolution + specular anti-flicker (falls back to `TAA`) |
| `ANTIALIAS_SMAA` | `5` | Fwd & Def | 1f | 3-pass morphological AA; sharp static edges, no sub-pixel temporal resolve |
| `ANTIALIAS_MSAA_FXAA` | `6` | Fwd only | 1f | 4x hardware MSAA + post-resolve FXAA |

## Ambient occlusion

Standard enables SSAO on desktop `medium`–`cinematic` and mobile `high`+ (`levels: 1`), disabled on desktop `low` and mobile `low`/`medium`. Configure `settings.rendering.ambientOcclusion` (`'ssao'` or `'gtao'`) or override per camera via `AmbientOcclusion` (`enabled: false` disables).

- **Defaults**: `method: 'ssao'`, `intensity: 0.5` (`[0, 1]`), `radius: 2.0`, `bias: 3.0`, `power: 2.0`, `quality: 50`, `fadeDistance: 80`, `fadeRadius: 50`, `mipBlend: 0.6`, `mipScale: 1.7`, `mipThreshold: 0.01`, `gtao.useNormals: false`.
- **Shading**: Diffuse IBL combines material & screen AO via `min(materialAo, screenAo)` + Jimenez `AOMultiBounce(ao, diffuseAlbedo)`; specular keeps Lagarde `standardSpecularOcclusion`. Deferred SSAO/GTAO auto-suppress when SSGI or DynamicGi HWRT GI is active.
- **Execution**: Both SSAO (4-mip furthest HZB, halo rejection, 5×5 depth-aware smooth/upsample into R8) and GTAO (compute raw estimator + 5×5 spatial + temporal reprojection; raster fallback on WebGL2) run at AO tier scale (`0.5x` on Medium, `1.0x` on High+).

## Limits & Diagnostics

- **Separate exposure from linear albedo**: Calibrate material colors in linear RGB (`srgbToLinear(...)`) independently of `compensationEv` and `LocalExposure` rather than darkening exposure or zeroing `Skylight`.
- **Order of operations**: [Directional light-shaft bloom](cascaded-shadows.md) runs before TAA; TAA, TemporalUpscaler, Bloom, and optical `vignetteCosineFourth` run in linear HDR before tonemapping; radial vignette runs post-curve.
- `forgeax dev look` auto-advances settle frames for TAA/TemporalUpscaler (including inherited). Observation cameras (`setActiveCamera(world, observer, gameCam)`) inherit companion post effects from `gameCam`.
- `Camera.outputGamma` applies to standard post-processing output, not direct inline material output. Inspect Grade entry, LUT binding (`standard.filmic-gamma22-lut`), and active extents via RHI Debug.

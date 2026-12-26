# Post-Processing, Bloom & Tone Mapping

## Overview

The Standard pipeline works in scene-linear HDR. The camera applies exposure, white balance
and the Filmic curve. A display-referred color LUT can follow the curve. Output encoding
converts the result to the destination color space.

## Minimal Usage

A camera with no curve override uses `TONEMAP_FILMIC` (`8`). Its fixed film parameters are
slope 0.88, toe 0.55, shoulder 0.26, black clip 0 and white clip 0.04. Bright colors use
gamut expansion 1 and blue correction 0.6. `TONEMAP_NONE` (`0`) bypasses the curve and
manual exposure. The output transfer function still applies.

```ts
import { Camera, perspective } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  {
    component: Camera,
    data: perspective({
      fov: Math.PI / 4,
      aspect: 16 / 9,
      exposure: { kind: 'auto' }, // 64-bin Histogram Eye Adaptation (middle grey 0.18, default +1.0 EV bias)
    }),
  },
);
```

## Parameters & Defaults

| Field | Default | Meaning & Calibration |
| --- | --- | --- |
| `Camera.tonemap` | `TONEMAP_FILMIC` (`8`) | Curve ID. Quality settings and output encoding are independent. |
| `Camera.exposure` | `1.0` | Linear exposure multiplier in manual mode, or fallback gain when auto-exposure has no valid history |
| `Camera.exposureMode` / `compensationEv` | `CAMERA_EXPOSURE_MODE_MANUAL` (`0`) / `0` | Raw `Camera` columns currently default to `CAMERA_EXPOSURE_MODE_MANUAL` (`0`), `compensationEv: 0`, and `rangeEv: [-8, 8]` (distinct from reference new-project Histogram / `+1.0 EV` / `[-10, 20]` defaults; any scene omitting `exposureMode` or `perspective({ exposure: { kind: 'auto', ... } })` therefore runs manual `exposure = 1.0`). Selecting `CAMERA_EXPOSURE_MODE_AUTO` (`1`) enables 64-bin Histogram Eye Adaptation anchored to `AUTO_EXPOSURE_MIDDLE_GREY` (`0.18`). Omitting `compensationEv` in `perspective({ exposure: { kind: 'auto', ... } })` or `enableAutoExposure({ mode: 'auto' })` defaults to `AUTO_EXPOSURE_DEFAULT_BIAS_EV` (`+1.0 EV`); explicit user values are always preserved. |
| `Camera.bloom` / `bloomQuality` | `BLOOM_DISABLED` / `HIGH` (5 mips) | `BLOOM_ENABLED` with 3 (`LOW`), 4 (`MEDIUM`), or 5 (`HIGH`, down to 1/32 res) pyramid levels |
| `Camera.bloomThreshold` | `-1` (physically-based, no hard cut) | Negative values (`-1`) disable hard thresholding so all linear HDR radiance contributes proportionally (avoiding Rec.709 green-weighted luma cutoff on saturated red/blue emitters). Values `>= 0` gate bloom above an exposure-scaled luminance threshold. |
| `Camera.bloomIntensity` | `0.5` | Composite strength multiplier applied when blending the bloom pyramid into scene color |
| `Camera.bloomRadius` | `0` | Pyramid level weight balance in `[0, 1]`: lower values (`0.0–0.45`) keep higher weight on tight fine mips alongside coarse mips; values `> 0.7` invert level weights toward coarse mips and attenuate the fine-mip core. |
| `Camera.bloomSmoothWidth` | `0.01` | Soft-knee transition width when `bloomThreshold >= 0` |
| `Camera.temperature` / `tint` | `6504` / `0` | White-balance color temperature in Kelvin (`6504` = D65 neutral) and green/magenta tint in `[-1, 1]` |
| `Camera.colorLut` / `colorLutStrength` | unset / `1` | Optional 3D LUT texture handle and blend weight in `[0, 1]` |
| `Camera.antialias` | `ANTIALIAS_INHERIT` (`-1`) | Uses the active quality tier. A bare kernel without a quality profile uses `ANTIALIAS_NONE`. |
| `LensEffects` | optional component on `Camera` | `vignetteIntensity`, `vignetteRadius`, `vignetteSoftness`, `vignetteColor`, `chromaticAberration`, `grainIntensity` |

## Antialiasing modes

Explicit methods override the tier. Values 0–5 select individual methods. Value 6 combines hardware and post-process antialiasing on Forward.

| Constant | Value | Pipeline | Convergence | Characteristics |
| --- | --- | --- | --- | --- |
| `ANTIALIAS_INHERIT` | `-1` | Forward & Deferred | Tier-dependent | Default: inherits active quality tier (`high` -> `TSR`, `medium` -> `MSAA_FXAA` Forward / `FXAA` Deferred, `low` -> `NONE`). |
| `ANTIALIAS_NONE` | `0` | Forward & Deferred | 1 frame | Disables antialiasing; raw rasterized output for deterministic benchmarks or external supersampling. |
| `ANTIALIAS_FXAA` | `1` | Forward & Deferred | 1 frame | Single-pass post-tonemap screen-space smoothing; lowest cost, slightly softens fine detail. |
| `ANTIALIAS_TAA` | `2` | Forward & Deferred | ~8 frames | Temporal accumulation with Halton-8 jitter, motion reprojection, and TAAU upscaling at reduced render scale. |
| `ANTIALIAS_MSAA` | `3` | Forward only | 1 frame | 4x hardware geometric coverage sampling on silhouette and thin-geometry edges; not valid on Deferred. |
| `ANTIALIAS_TSR` | `4` | Forward & Deferred | ~16 frames | Temporal super-resolution with opaque guide, specular anti-flicker, and dynamic resolution upscaling (falls back to `TAA` if unsupported). |
| `ANTIALIAS_SMAA` | `5` | Forward & Deferred | 1 frame | 3-pass post-tonemap morphological edge smoothing; preserves static sharpness without temporal history, does not resolve sub-pixel shimmer. |
| `ANTIALIAS_MSAA_FXAA` | `6` | Forward only | 1 frame | 4x hardware MSAA followed by post-resolve FXAA for both geometric edges and shader/specular aliasing. |

## Limits & Diagnostics

- The bloom threshold operates on the exposed scene color. Pixels below the soft knee contribute no bloom.
- `forgeax dev look` advances settle frames for temporal methods, including inherited TAA and TSR.
- TAA, TSR and bloom operate on linear HDR color before tone mapping. Vignette, grain, FXAA and SMAA operate at output resolution after tone mapping.
- [Directional light-shaft bloom](cascaded-shadows.md) runs before TAA. Its per-light controls are independent of the camera bloom pyramid.
- Observation cameras (`setActiveCamera(world, observer, gameCam)`) inherit companion post effects from `gameCam`.

## Ambient occlusion

Standard enables SSAO by default on desktop `medium` through `cinematic` tiers,
and disables it on desktop `low` and mobile `low`/`medium` via the platform
scalability table (`android`/`ios` enable single-level `levels: 1` SSAO from
`high` upward). Set `settings.rendering.ambientOcclusion` on the project, or use the
corresponding Standard profile field. The project selects `ssao` or `gtao`.
Each camera can override `enabled`, intensity, power,
quality, radius, bias and fade range with `AmbientOcclusion`. Omitted numeric
camera fields inherit the project. Set `enabled: false` to disable AO.

Standard Forward and Deferred diffuse IBL combine material and screen AO via
`min(materialAo, screenAo)` (preventing double-darkening on baked AO maps) and
apply the Jimenez (2016) `AOMultiBounce(ao, diffuseAlbedo)` cubic fit, preserving
`ao = 0 -> 0` and `ao = 1 -> 1` while restoring colored indirect bounce in
crevices. Specular IBL retains Lagarde `standardSpecularOcclusion` unchanged.
Deferred SSAO and GTAO are automatically suppressed when SSGI or Lumen HWRT GI
is active (Lumen supplies its own short-range AO).

Default AO parameters match desktop defaults: `method: 'ssao'`, `intensity: 0.5`
(clamped to `[0, 1]`), `radius: 2.0` (scaled by tier `ambientOcclusionRadiusScale`),
`bias: 3.0`, `power: 2.0`, `quality: 50` (shader level `2`), `fadeDistance: 80`,
`fadeRadius: 50`, `mipBlend: 0.6`, `mipScale: 1.7`, `mipThreshold: 0.01`, and
`gtao.useNormals: false`.

| Route | Input and execution | Filtering and output |
| :-- | :-- | :-- |
| Forward SSAO | Single-sample depth, 4-mip furthest HZB (`mipLevelFactor`), 1-2 mip depth pyramid at full scale or 0.5x scaled pass on Medium | Distance-falloff halo rejection, depth-and-normal-aware quad filter, plane-predicted 5x5 depth-aware smooth (`ssao-smooth`) or bilateral upsample (`ssao-upsample`) into R8 / screen shadow mask A channel |
| Forward GTAO | Single-sample depth (depth-derived normals), furthest HZB, compute raw estimator on storage devices (raster fallback on WebGL2) | Plane-predicted 5x5 spatial filter, motion-reprojected temporal filter, 1:1 copy at full-res or depth-aware 4-tap bilateral upsample when downsampled |
| Deferred SSAO | GBuffer normals and depth, 4-mip furthest HZB, 1-3 resolution levels (`levels`) | Distance-falloff halo rejection, depth-and-normal-weighted coarse-to-fine reconstruction + plane-predicted 5x5 smooth into full-size R8 visibility |
| Deferred GTAO | Furthest HZB, depth-derived normals by default (`gtao.useNormals: true` opts into GBuffer normals), native compute raw estimator on storage devices | Plane-predicted 5x5 spatial filter, velocity-reprojected per-view temporal history, 1:1 copy at full-res or depth-aware 4-tap bilateral upsample when downsampled |

Forward evaluates SSAO at the AO group's resolution scale relative to the
already sized scene. A scale of 0.5 on a 1608 by 720 scene evaluates 804 by
360 samples. The depth-aware resolve restores full-size visibility before
lighting. The scene depth, directional shadows and UI keep their own sizes.
A full-size request skips the temporary target and resolve.

Standard SSAO shares a reduced furthest HZB and uses a fixed 4x4 rotation
pattern with view-temporal phase. Forward reconstructs depth normals.
At a reduced AO budget, it selects the matching scene-depth texel for each
sample. The intermediate RGBA8 target stores visibility in R and the top 24
bits of positive view distance in GBA. A four-tap depth-aware resolve restores
an R8 lighting input. Inline SSR shares its device-depth pyramid with the AO
estimator. Other Forward routes read linear view distance. Full-size views
skip the reduced pass programs and the intermediate texture.

## Explicit curve IDs and compatibility

Existing camera data keeps its numeric curve IDs. The additional selectors are extended Reinhard (1),
linear with exposure (2), Cineon (3), the ACES filmic approximation (4), AgX (5), Neutral (6)
and Reinhard (7). The Three.js adapter translates renderer constants separately.

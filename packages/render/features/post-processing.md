# Post-Processing, Bloom & Tone Mapping

## Overview

The Standard output stage applies linear-HDR 5-level Karis-weighted Bloom, optional `LensEffects` (vignette, chromatic aberration, grain), `Camera` white-balance / 3D LUT color grading, tone mapping (`TONEMAP_UE_FILMIC`, `TONEMAP_AGX`, `TONEMAP_ACES_FILMIC`, `TONEMAP_NEUTRAL`, etc.), and antialiasing (`FXAA`, `SMAA`, `TAA`, `TSR`).

## Minimal Usage

```ts
import {
  ANTIALIAS_SMAA,
  BLOOM_ENABLED,
  BLOOM_QUALITY_HIGH,
  Camera,
  LensEffects,
  TONEMAP_UE_FILMIC,
  perspective,
} from '@forgeax/engine/render';

world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  {
    component: Camera,
    data: {
      ...perspective({ fov: Math.PI / 4, near: 0.1, far: 300 }),
      tonemap: TONEMAP_UE_FILMIC,   // UE 5.9 Filmic ACES (or TONEMAP_AGX for smooth path-to-white)
      exposure: 1.0,
      antialias: ANTIALIAS_SMAA,
      bloom: BLOOM_ENABLED,
      bloomQuality: BLOOM_QUALITY_HIGH,
      bloomThreshold: -1.0,         // physically-based optical bloom (no hard luminance cutoff)
      bloomIntensity: 0.45,
      bloomRadius: 0.35,            // [0, 1]: pyramid weight balance between fine and coarse mips
      temperature: 6504,            // Kelvin white-balance (6504 = D65 neutral; lower warms, higher cools)
      tint: 0.0,                    // [-1, 1] green/magenta shift
    },
  },
  {
    component: LensEffects,
    data: { vignetteIntensity: 0.18, vignetteRadius: 0.78, vignetteSoftness: 0.5 },
  },
);
```

## Parameters & Defaults

| Field | Default | Meaning & Calibration |
| --- | --- | --- |
| `Camera.tonemap` | `TONEMAP_NONE` (`0`) | Tone-mapping operator applied during output resolve: `TONEMAP_UE_FILMIC` (UE Filmic ACES with `toe = 0.55`), `TONEMAP_ACES_FILMIC` (ACES approximation), `TONEMAP_AGX` (hue-preserving highlight desaturation), `TONEMAP_NEUTRAL` (low-distortion), `TONEMAP_REINHARD`, `TONEMAP_REINHARD_EXTENDED`, `TONEMAP_CINEON`, `TONEMAP_LINEAR`, or `TONEMAP_NONE` (no tone curve; ignores `exposure`). |
| `Camera.exposure` | `1.0` | Linear exposure multiplier (or enable auto-exposure on `Camera`) |
| `Camera.bloom` / `bloomQuality` | `BLOOM_DISABLED` / `HIGH` (5 mips) | `BLOOM_ENABLED` with 3 (`LOW`), 4 (`MEDIUM`), or 5 (`HIGH`, down to 1/32 res) pyramid levels |
| `Camera.bloomThreshold` | `-1` (physically-based, no hard cut) | Negative values (`-1`) disable hard thresholding so all linear HDR radiance contributes proportionally (avoiding Rec.709 green-weighted luma cutoff on saturated red/blue emitters). Values `>= 0` gate bloom above an exposure-scaled luminance threshold. |
| `Camera.bloomIntensity` | `0.5` | Composite strength multiplier applied when blending the bloom pyramid into scene color |
| `Camera.bloomRadius` | `0` | Pyramid level weight balance in `[0, 1]`: lower values (`0.0–0.45`) keep higher weight on tight fine mips alongside coarse mips; values `> 0.7` invert level weights toward coarse mips and attenuate the fine-mip core. |
| `Camera.bloomSmoothWidth` | `0.01` | Soft-knee transition width when `bloomThreshold >= 0` |
| `Camera.temperature` / `tint` | `6504` / `0` | White-balance color temperature in Kelvin (`6504` = D65 neutral) and green/magenta tint in `[-1, 1]` |
| `Camera.colorLut` / `colorLutStrength` | unset / `1` | Optional 3D LUT texture handle and blend weight in `[0, 1]` |
| `Camera.antialias` | `ANTIALIAS_NONE` (`0`) | `NONE`, `FXAA`, `SMAA`, `TAA`, `TSR`, `MSAA`, `MSAA_FXAA` |
| `LensEffects` | optional component on `Camera` | `vignetteIntensity`, `vignetteRadius`, `vignetteSoftness`, `vignetteColor`, `chromaticAberration`, `grainIntensity` |

## Limits & Diagnostics

- **Why Bloom looks invisible**: If `bloomThreshold` is set above `1.0` while emissive materials use SDR-scale `emissiveIntensity <= 1.0`, almost no pixels cross threshold. Also note threshold uses Rec.709 luminance (`0.2126 R + 0.7152 G + 0.0722 B`), so saturated pure-red or pure-blue emissives need higher `emissiveIntensity` (`3.5–6.0`) or lower `bloomThreshold` (`-1` physical bloom or `0.5–0.7`) to produce strong colored halation. Verify scene-linear luminance ranges with `pnpm exec forgeax dev look --view luminance --json`.
- **Single-frame screenshots vs temporal AA**: `ANTIALIAS_SMAA` gives crisp edges immediately on static single-frame captures; `TAA`/`TSR` require multiple warm-up frames to converge.
- **Post-effect ordering**: Bloom runs in linear HDR before tone mapping and color grading; `LensEffects` vignette/grain and `FXAA`/`SMAA` run at output resolution.
- Observation cameras (`setActiveCamera(world, observer, gameCam)`) inherit companion post effects from `gameCam`.

## Ambient occlusion

Standard enables SSAO by default except on Android and iOS Forward browser
and native hosts. Those hosts leave it off when the game omits the setting.
Set `settings.rendering.ambientOcclusion` on the project, or use the
corresponding Standard profile field. The project selects `ssao` or `gtao`.
Each camera can override `enabled`, intensity, power,
quality, radius, bias and fade range with `AmbientOcclusion`. Omitted numeric
camera fields inherit the project. Set `enabled: false` to disable AO.

| Route | Input and execution | Filtering and output |
| :-- | :-- | :-- |
| Forward SSAO | Single-sample depth, HZB, one raster estimator | In-pass normal-aware quad filter in quality permutations 1 and 2. Full-size visibility uses R8 or the screen shadow mask A channel. |
| Deferred SSAO | GBuffer normals and depth, one to three resolution levels, R16G16B16A16 setup where needed | Depth and normal weighted coarse-to-fine reconstruction, full-size R8 visibility |
| Deferred GTAO | Furthest HZB, default depth reconstruction, native compute raw estimator on storage devices | 5x5 spatial filter, independent per-view history, four-sample full-resolution resolve |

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

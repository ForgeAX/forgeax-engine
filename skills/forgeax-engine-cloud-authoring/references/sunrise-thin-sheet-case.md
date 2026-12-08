# Worked example — Sunrise Thin-Sheet Clouds (`nubis-dawn`)

The target was a low-coverage, translucent sunrise sky with irregular wind-swept diagonal cirrus/altostratus ribbons, feathered shredded edges, and wide open blue sky. All comparisons were locked to **`viewSampleCountScale = 1`**, **`viewBlueNoise = false`**, **`selfShadow = true`**, **`shadowMode = 0`**, and `backlit` (`sunElevation = 8°`) on Apple Metal WebGPU so texture quality could not be masked by extra view samples or dithering.

Decoding `sample-ue` (`T_Profile_08` and the body volume), `shape` (Generated Clouds), and the baseline `nubis-dawn` exposed two coupled root causes behind the baseline's parallel horizontal stripes (`bandAnisotropy = 6.90`) and plastic featureless edges (`detailRmsGx = 0.00672`):

1. **Steep height-profile cliff**: Baseline `height-profile` peaked at `0.794` (`vertical = +0.294`) and dropped to `0` at `maxStepH = 0.0256` per texel—11.6× steeper than UE `T_Profile_08` (`peak = 0.525..0.625`, `maxStepH = 0.0022`)—creating harsh fixed-step terraces and opaque black cores (`coreT p05 = 0.000`).
2. **Over-blurred volume and weak R-warp**: Baseline ran a 7-pass box blur on `body.g`, attenuated `body.r` warp (`grad rms = 0.0158` vs UE `0.0248`), and placed sheets low (`h ≈ 0.15`), suppressing `medium.wgsl`'s lateral R-warp (`heightScale = 0.05 + h * 0.95`). Enabling `useDetail = true` collapsed translucency to `45.8%`.

## What changed

| Role | Rework on `vc-sunrise` (`7e69458f51`) |
| :--- | :--- |
| `layout-pattern` | `1024 × 1024 RGBA16F` at true runtime `256 km` tile scale. R/G/B use rotated integer orthogonal periodic bases `(1,2)/(-2,1)`, `(1,3)/(-3,1)`, and `(2,3)/(-3,2)` with multi-scale wind-streamline warps and $C^\infty$ `smoothRidge` filigree (fixing a v1 overhead crease from `1 - abs(x)`). Sub-threshold dust (`<= 0.10`) snaps cleanly to `0`, and coarse cluster terms modulate outer envelopes rather than signal sums (preventing sector flooding). |
| `layout-mask` | `1024 × 1024 BGRA8` (`[B, G, R, A]`) evaluated at UV minus `(0.5, 0.5)`, confined strictly inside pattern support (`<= 0.18`, `0` in sky gaps), verified haze-free at `maskWeight = 1`. |
| `height-profile` | `256 × 256 RGBA16F` three-deck hyperbolic signed-height-distance LUT (R `h ≈ 0.25..0.29` peak `0.568`; G `h ≈ 0.39..0.43` peak `0.562`; B `h ≈ 0.54..0.57` peak `0.556`), keeping `maxStepH <= 0.0052`. Ramping `peak(p)` down to `0.18` *before* `active` fades at `V = 0 / 1` fixed a v2 vertical cutoff seam. |
| `body-noise` | `128 × 128 × 128 BGRA8`, unblurred. R restores crisp horizontal wind warp (`rmsX/Y ≈ 0.028`) amplified by the higher sheet decks; G stretches Perlin + Worley cavities on a curl-bent diagonal basis `(cu + cv, cv - cu)` (`rmsX/Y ≈ 0.040`, `rmsZ ≈ 0.030`); B matches UE-style high-contrast erosion for `useDetail = true`. |

## Measured hardware outcome (`1×`, `viewBlueNoise = false`, `backlit`)

| Texture set | Clear sky | Cloud cov | Translucent (`T > 0.35`) | Core `T` (`p05 / p50`) | `detailRmsGx` ↑ | `bandAnisotropy` ↓ |
|---|---:|---:|---:|---|---:|---:|
| Generated Clouds (`shape`) | 28.7% | 71.3% | 78.4% | 0.090 / 0.671 | 0.00851 | 2.18 |
| UE Original (`sample-ue`) | 52.6% | 47.4% | 82.5% | 0.114 / 0.710 | 0.00849 | 2.15 |
| Baseline `nubis-dawn` (`useDetail=false / true`) | 67.3% / 51.5% | 32.7% / 48.5% | 73.8% / 45.8% | 0.000 / 0.565 | 0.00672 | **6.90 / 3.63** |
| **Reworked `nubis-dawn` (`useDetail=false / true`)** | **75.9% / 81.5%** | **24.1% / 18.5%** | **93.7% / 100.0%** | **0.286 / 0.702** | **0.00872** | **1.67 / 1.68** |

The table records the visual study. For a new build, verify all four production textures against GPU readbacks, then repeat the fixed-step hardware views. See [Cook and rendering checks](preview-and-triage.md).

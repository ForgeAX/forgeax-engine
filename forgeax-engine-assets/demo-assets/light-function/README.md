# Light Function Assets

Shared Light Function media, WGSL evaluation modules, GPU procedural texture
generators, and material packs consumed by `apps/light-function`.

## Contents

| Path | Role |
| :-- | :-- |
| `assets/identity.ts` | Authoritative `LF_PACKAGE_IDS`, sampler/media/texture/material keys and `AssetGuid` refs (exported as `@forgeax-assets/light-function/references`) |
| `assets/lf-textures.pack.ts`, `assets/light-function-textures.ts` | Samplers (`clampLinear`, `repeatLinear`, `curveLut`), 7 GPU-generated LF textures (2D gobo patterns, 6-face `TextureCube`, `256x4` `rgba16float` Curve LUT, `32^3` 3D noise), plus SpotLight IES profile and Cookie mask |
| `assets/lf-materials.pack.ts`, `assets/light-function-materials.ts` | 10 showcase Light Function materials, shared corridor `MaterialChildAsset` MIC, and 10 eviction stress MICs |
| `assets/shaders/lf/*.wgsl`, `assets/shaders/lf-procedural-textures.wgsl`, `assets/shaders/noise-common.wgsl` | 11 authored Light Function WGSL modules (`evaluate_light_function`) and shared GPU procedural texture WGSL shaders |
| `assets/media/` | Runtime projection media (`sanhu-logo.png`, `wall-projection.webm` + `.meta.json` sidecars) |

## Consume

Mount `@forgeax-assets/light-function` in `forge.json#assetLibraries`. The
package declares `forgeax.library.assetRoot: "assets"` so DevKit discovers all
Light Function packs, WGSL modules, and external media sidecars directly. Import
authoritative `AssetGuid` references from `@forgeax-assets/light-function/references`.

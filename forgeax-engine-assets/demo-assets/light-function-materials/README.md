# Light Function Materials

Standalone asset library containing all `domain: 'light-function'` `MaterialRootAsset`
and `MaterialChildAsset` definitions for the Light Function Courtyard showcase.

## Contents

| Path | Role |
| :-- | :-- |
| `assets/identity.ts` | Authoritative `LF_MATERIAL_PACKAGE_ID`, `LF_MATERIAL_KEYS`, `LF_MATERIAL_REFS`, and `LF_STRESS_LIGHT_COUNT` (exported as `@forgeax-assets/light-function-materials/references`) |
| `assets/lf-materials.pack.ts`, `assets/light-function-materials.ts` | 10 showcase `domain: 'light-function'` materials, shared corridor `MaterialChildAsset` MIC, and 10 over-slot eviction stress MICs |

## Dependencies

References Light Function textures, samplers, media assets, and WGSL evaluation
modules (`courtyard::lf_*`) provided by `@forgeax-assets/light-function`.

## Consume

Mount both `@forgeax-assets/light-function` and `@forgeax-assets/light-function-materials`
in `forge.json#assetLibraries`, and import authoritative material `AssetGuid`
references from `@forgeax-assets/light-function-materials/references`.

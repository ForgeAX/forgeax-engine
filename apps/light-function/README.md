# Light Function Courtyard

Deployable ForgeaX authoring showcase demonstrating the **Light Function Atlas**
pipeline across 5 courtyard zones, 15 lights (`15L -> 10S` via shared MIC
deduplication), all 4 Light Function sub-asset classes, Deferred/Forward parity,
and interactive GPU Atlas inspection.

## Shared Assets

| Library | Source in the Engine checkout | Contents |
| :-- | :-- | :-- |
| `@forgeax-assets/light-function` | `forgeax-engine-assets/demo-assets/light-function` | Light Function media projections, WGSL modules (`shaders/lf/`), and procedural textures/IES/Cookie/Cube/CurveLUT/3D noise |
| `@forgeax-assets/light-function-materials` | `forgeax-engine-assets/demo-assets/light-function-materials` | Standalone `domain: 'light-function'` `MaterialRootAsset` and `MaterialChildAsset` packs |

Both `@forgeax-assets/light-function` and `@forgeax-assets/light-function-materials` are mounted through `forge.json#assetLibraries`.
This app retains the architectural courtyard geometry, PBR surface generators,
scene assembly, live RT2D ripple compute feature, runtime controllers, and HUD.

## Run

Initialize the `forgeax-engine-assets` submodule at a revision containing
`demo-assets/light-function`, then from the Engine checkout:

```sh
pnpm install --frozen-lockfile
pnpm --filter @forgeax/app-light-function exec forgeax project engine use-local ../..
pnpm --filter @forgeax/app-light-function check
pnpm --filter @forgeax/app-light-function typecheck
pnpm --filter @forgeax/app-light-function dev --headless false --rhi-capture false
```

## Build & Package

```sh
pnpm --filter @forgeax/app-light-function build
pnpm --filter @forgeax/app-light-function preview
pnpm --filter @forgeax/app-light-function smoke:browser
pnpm --filter @forgeax/app-light-function package --output .forgeax/exports/light-function-web.zip
```

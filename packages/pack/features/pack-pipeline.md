# Scriptable Packs & GUID Asset Loading

## Overview

`@forgeax/engine/pack` defines ForgeAX's authoritative asset package format (`*.pack.ts`, `*.pack.json`), deterministic UUIDv7/derived `AssetGuid` identity, `SCRIPTABLE_PACK_ASSET_KINDS`, and fail-fast Pack scanning and validation.

## Minimal Usage

```ts
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';

const packageId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
export const meshGuid = AssetGuid.format(AssetGuid.derive(packageId, 'mesh/hero-prop'));

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  name: 'hero-pack',
  build: () => ({}),
});
```

## Parameters & Defaults

| Field / Helper | Owner Facade | Purpose |
|:--|:--|:--|
| `packageId` | `@forgeax/engine/pack/source` | Stable UUID (`definePackageId(...)`) namespace for deriving deterministic GUIDs across rebuilds |
| `sourceKey` | Pack `build()` output key | Lowercase kebab-case segments (e.g. `'mesh/stone-bridge'`, `'material/wet-stone'`, `'plugin/engine'`); uppercase or invalid segments fail validation |
| `plugins: true` | `definePack` option | Enables exporting `kind: 'plugin'` outputs bound in `forge.json#roots` (`roots.engine`, `roots.build`, where `plugin/build` can call `ctx.provide('devkitAppOptions', { water: true })`) |
| `sceneComponents: [...]` | `definePack` option | Declares every ECS component serialized inside `SceneAsset` entities |
| `parameters` | `definePack` option | Typed scalar/bool/vec/color/enum array exposing editable Pack parameters without mutating source |
| `gpuTextureOutputs` | `@forgeax/engine/pack/source` | Byte-free GPU texture cooking inside `.pack.ts` |
| `textureFrom` / `normalFromHeight` / `generatePerlinFbm` / `generateWorley` | `@forgeax/engine/modeling/bake` | CPU procedural texture & normal-map generators; pass `colorSpace: 'srgb'` for albedo/emissive and `'linear'` for normal/ORM/height |
| Custom WGSL `surfaceModule` | `assets/**/*.wgsl` + `Materials.standard({ surfaceModule, parameters, values })` | Add `#define_import_path my_game::my_surface`, import `forgeax_material::surface_v1::{SurfaceInput, SurfaceData}`, export `fn evaluate_surface(input: SurfaceInput) -> SurfaceData` reading `material.<param>`, `input.color`, `input.worldPosition`, `input.worldNormal`, `input.uv0`, `input.frameTime` |
| `EngineContent` / `WaterContent` | `@forgeax/engine/content` / `@forgeax/engine/water/content` | Mount via `forge.json#assetLibraries: ["@forgeax/engine/content"]` for built-in meshes, materials, clouds, sounds, and water |

## Limits & Diagnostics

- Keep Pack builds deterministic: no `Date.now()`, `Math.random()`, or network fetches inside `build()`.
- Keep build-time `@forgeax/engine/modeling` mesh-baking packs separate from runtime `kind: 'plugin'` packs (reference baked GUIDs and `import type` only in plugin packs) so runtime code never accidentally retains build-only modeling helpers (unreferenced build-only imports are pruned from plugin projections).
- `MaterialAsset` cook contracts validate root `parameters`, `values`, and `passes[].program.module` before runtime load.
- Derive any Pack asset or plugin GUID directly via `pnpm exec forgeax asset guid <packageId> <sourceKey> --json` and inspect authored plugin GUIDs and `forge.json#roots` bindings via `pnpm exec forgeax asset plugin inspect --json` (no ad-hoc `tsx -e` snippet needed).
- Validate Pack closure and inspect GUIDs with `pnpm exec forgeax asset verify --json`, `asset list --json`, and `asset inspect <guid> --json`.
- See `packages/pack/README.md` and `skills/forgeax-engine-authoring/references/api/core.md`.

# Engine Umbrella & Built-In Content

## Overview

`@forgeax/engine` is the single public npm package for consumer games. It re-exports every supported subsystem through generated `@forgeax/engine/<package-directory>` facades, provides the `forgeax` CLI binary, and ships read-only built-in starter assets under `@forgeax/engine/content`.

## Minimal Usage

Mount the built-in content library in `forge.json` and import stable asset GUIDs or subsystem facades:

```json
{
  "assetLibraries": ["@forgeax/engine/content"]
}
```

```ts
import { EngineContent } from '@forgeax/engine/content';
import { World } from '@forgeax/engine/ecs';
import { Materials } from '@forgeax/engine/render';

const world = new World();
const defaultCubeGuid = EngineContent.meshes.cube;
const defaultMaterial = Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] });
```

## Parameters & Defaults

| Export / Surface | Contents | Notes |
|:--|:--|:--|
| `@forgeax/engine/<dir>` | Public package facades (`ecs`, `render`, `scene`, `app`, `math`, `types`, `assets-runtime`, `geometry`, `pack/source`, `pack/guid`, `modeling`, `modeling/bake`, `physics`, `water`, `ui`, `audio`, `vfx`, `terrain`, `font`, `three`, `devkit`, etc.) | Consumer games must import only `@forgeax/engine` or `@forgeax/engine/<subpath>`, never internal `@forgeax/engine-*` packages |
| `EngineContent.meshes` | `cube`, `sphere`, `cylinder`, `cone`, `torus`, `capsule`, `plane`, `quad`, `nine-slice-quad`, `triangle` | Unit `[-0.5, 0.5]` bounds |
| `EngineContent.materials` / `textures` / `samplers` | `materials.default`, `textures.checker`, `samplers.checker` | Mipmapped checker Standard material with 16x anisotropic repeat sampler |
| `EngineContent.sounds` | `jump`, `land`, `step-1`, `step-2`, `step-3`, `pickup`, `confirm`, `cancel`, `hit`, `error` | Built-in `kind: 'audio'` starter cues |
| `EngineContent.clouds` | `material`, `generators` (`base`, `cirrus`), `textures` (`layoutPattern`, `layoutMask`, `heightProfile`, `bodyNoise`, `layoutCirrus`, `profileCirrus`), presets `cumulus`, `stratocumulus`, `overcast`, `wispy`, plus `VOLUMETRIC_CLOUD_PARAMETERS` | Built-in four-texture procedural GPU [Volume material](../../render/features/volumetric-clouds.md) with zero-byte `gpuTextureOutputs` and instance overrides (including per-slot texture replacement). No custom WGSL required. |
| `WaterContent` (`@forgeax/engine/water/content`) | `materials` (`ocean`, `ocean-surf`, `lake`, `river`, `far`, `water-info`, `underwater`, `*-lod`), `textures`, `sampler` | Built-in Water asset library (auto-enabled by DevKit whenever source or Packs reference `@forgeax/engine/water`) |

## Limits & Diagnostics

- Built-in library assets are read-only; copy a Pack into a project asset root to customize its source.
- Missing or invalid `assetLibraries` bindings fail fast with `project-asset-library-unresolved` or `project-asset-library-invalid`.
- Derive Pack/plugin GUIDs directly with `pnpm exec forgeax asset guid <packageId> <sourceKey> --json` or `pnpm exec forgeax asset plugin inspect --json` instead of ad-hoc inline scripts. When running one-off CLI scripts importing `@forgeax/engine/<subpath>`, prefer ESM mode via `node --input-type=module -e "..."` (`@forgeax/engine` `exports` also expose a `"default"` condition so Node >= 22.12 `require(esm)` callers such as `tsx -e` resolve without `ERR_PACKAGE_PATH_NOT_EXPORTED`).
- Inspect all curated signatures and component fields in `skills/forgeax-engine-authoring/references/api-index.md` (split by domain under `references/api/*.md`).

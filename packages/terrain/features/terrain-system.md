# Terrain & Heightfield Rendering

## Overview

`@forgeax/engine/terrain` renders large outdoor landscapes from chunked LOD heightfields with splat-layer PBR blending, frustum/distance LOD selection, Rapier heightfield collision integration, and deterministic CPU height queries for prop grounding and navigation.

## Minimal Usage

```ts
import { Terrain, terrainSampleHeight, validateTerrain } from '@forgeax/engine/terrain';

// Attach `Terrain` to a world entity backed by a cooked TerrainAsset heightfield,
// then query world Y elevation in meters at any (x, z):
void [Terrain, terrainSampleHeight, validateTerrain];
```

## Parameters & Defaults

| API / Budget | Role & Defaults | Notes |
|:--|:--|:--|
| `Terrain` component | ECS terrain owner | Binds heightfield atlas, world extents, section grid, and PBR splat layers |
| `terrainSampleHeight` | Bilinear CPU height query | Returns exact world Y height in meters matching GPU vertex placement and Rapier collision |
| `validateTerrain` / `terrainDerivedLayoutValid` | Structural contract check | Validates heightfield dimensions, chunk section counts, and asset closure before upload |
| Material channels | Standard PBR splat layers | Supports base color/opacity, tangent normal, metallic, roughness, emissive, and occlusion |
| Closure budgets | `<= 4,194,304` height samples; source textures `<= 1024` per axis; `<= 128 MiB` distinct active source image bytes per Terrain | Oversized heightfields fail validation early |

## Limits & Diagnostics

- Keep heightfield vertex indices aligned between rendering, `terrainSampleHeight`, and Rapier physics (both 16-bit and 32-bit index storage are accepted).
- Inspect LOD crack/seam behavior and shadow receiver bias across steep ridges with `forgeax dev look` and `forgeax rhi summary --passes`.
- See `packages/terrain/README.md` for section layouts, splat authoring, and collision sync details.

# Terrain & Heightfield Rendering

## Overview

`@forgeax/engine/terrain` renders large outdoor landscapes from chunked LOD heightfields with splat-layer PBR blending, frustum/distance LOD selection, Rapier heightfield collision integration, and deterministic CPU height queries for prop grounding and navigation. Default runtime asset decoders include the synchronous terrain cooker, so runtime `assets.create({ kind: 'terrain', ... })` works directly without `.pack.ts` pre-cooking.

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import {
  Terrain,
  terrainSampleHeight,
  terrainWeightsFromSlopeHeight,
} from '@forgeax/engine/terrain';

// 1. Author Standard PBR layer materials (base channels + optional 2D RGBA8 textures <= 1024px)
const grassMat = assets.create(Materials.standard({ baseColor: [0.16, 0.34, 0.12, 1], roughness: 0.85 })).unwrap();
const rockMat = assets.create(Materials.standard({ baseColor: [0.28, 0.27, 0.25, 1], roughness: 0.9 })).unwrap();

// 2. Build a heightfield grid where (columns - 1) and (rows - 1) are multiples of (subsectionVertices - 1)
const subsectionVertices = 32; // power of two in 2..128
const columns = 63; // 2 * (32 - 1) + 1
const rows = 63;
const spacing = 2.0; // metres per sample
const heights = new Float32Array(columns * rows);
for (let z = 0; z < rows; z++) {
  for (let x = 0; x < columns; x++) {
    heights[z * columns + x] = Math.sin(x * 0.15) * Math.cos(z * 0.15) * 6.0;
  }
}

// 3. Derive normalized per-sample layer weights from elevation & slope (1 - normal.y)
const weights = terrainWeightsFromSlopeHeight({
  columns,
  rows,
  spacing,
  heights,
  rules: [
    { maxSlope: 0.22, slopeBlend: 0.08 }, // flat ground -> grassMat
    { minSlope: 0.22, slopeBlend: 0.08 }, // steep slopes -> rockMat
  ],
}).unwrap();

// 4. Create the runtime TerrainAsset and spawn the Terrain entity
const terrainHandle = assets
  .create({
    kind: 'terrain',
    columns,
    rows,
    subsectionVertices,
    spacing,
    heights,
    weights,
    layers: [
      { material: grassMat, blend: 'weight', period: 16 },
      { material: rockMat, blend: 'weight', period: 12 },
    ],
  })
  .unwrap();

world.components.register(Terrain);
world.spawn(
  { component: Transform, data: { pos: [-((columns - 1) * spacing) / 2, 0, -((rows - 1) * spacing) / 2] } },
  { component: Terrain, data: { asset: terrainHandle } },
).unwrap();

// 5. Query exact terrain elevation in local sample coordinates for prop grounding
const terrainAsset = assets.read(terrainHandle).unwrap();
const yAtCenter = terrainSampleHeight(terrainAsset, (columns - 1) / 2, (rows - 1) / 2);
```

## Parameters & Defaults

| API / Budget | Role & Defaults | Notes |
|:--|:--|:--|
| `Terrain` component | ECS terrain owner (`asset`, optional `forcedLod`) | Binds heightfield atlas, world extents, section grid, and PBR splat layers; `Transform` must be translation-only |
| `assets.create({ kind: 'terrain', ... })` | Runtime terrain cooker | Derives height/weight mip atlases, LOD grid meshes, and section materials synchronously; supports live `assets.update` and `assets.writeRange` height patches |
| `terrainWeightsFromSlopeHeight` | Normalized splat weight generator | Maps `heights` + ordered `{ minHeight, maxHeight, heightBlend, minSlope, maxSlope, slopeBlend, weight }` rules to a `Float32Array` summing to `1.0` per sample |
| `terrainSampleHeight` | Bilinear CPU height query | Returns exact terrain Y height in metres matching GPU vertex placement and Rapier collision |
| `validateTerrain` / `terrainDerivedLayoutValid` | Structural contract check | Validates dimensions, `subsectionVertices` (power-of-two `2..128`), finite heights, and normalized weights (`sum == 1` within `1e-5`) |
| Layer contract | Standard PBR base channels | Supports `baseColor`, `metallic`, `roughness`, `emissive`, `emissiveIntensity`, `occlusionStrength`, `normalScale`, and bare 2D `rgba8unorm`/`rgba8unorm-srgb` textures (`<= 1024px` per axis); up to 4 active layers per subsection (`weights`) or up to 32 (`ids`) |
| Closure budgets | `<= 4,194,304` height samples; source textures `<= 1024` per axis; `<= 128 MiB` distinct active source image bytes | Oversized heightfields or non-normalized weights fail validation early |

## Limits & Diagnostics

- Admitted `Terrain` entity transforms are translation-only (no rotation or non-uniform scale); place the terrain origin via `Transform.pos`.
- Terrain layer materials must use default Standard PBR channels (`Materials.standard` without custom `surfaceWgsl` or extended coat/sheen/transmission lobes) and bare texture handles (`baseColorTexture: texHandle`, without custom UV transforms or sampler wrappers).
- Keep heightfield vertex indices aligned between rendering, `terrainSampleHeight`, and Rapier physics (both 16-bit and 32-bit index storage are accepted).
- Inspect LOD crack/seam behavior and shadow receiver bias across steep ridges with `forgeax dev look` and `forgeax rhi summary --passes`.
- See `packages/terrain/README.md` for section layouts, splat authoring, and collision sync details.

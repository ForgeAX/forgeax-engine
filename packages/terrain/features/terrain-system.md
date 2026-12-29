# Terrain & Heightfield Rendering

## Overview

`@forgeax/engine/terrain` renders large outdoor landscapes from chunked LOD heightfields with splat-layer PBR blending, frustum/distance LOD selection, Rapier heightfield collision integration, and deterministic CPU height queries for prop grounding and navigation. Default runtime asset decoders include the synchronous terrain cooker, so runtime `assets.create({ kind: 'terrain', ... })` works directly without `.pack.ts` pre-cooking.

## Minimal Usage

```ts
import { InstanceBatcher } from '@forgeax/engine/geometry';
import { Materials } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import {
  scatterOnTerrain,
  Terrain,
  terrainSampleWorld,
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
      { material: grassMat, blend: 'weight', period: 16, macroPeriod: 64, macroVariation: 0.35 },
      { material: rockMat, blend: 'weight', period: 12, projection: 'triplanar', triplanarSharpness: 6, macroPeriod: 48, macroVariation: 0.4 },
    ],
  })
  .unwrap();

const origin = [-((columns - 1) * spacing) / 2, 0, -((rows - 1) * spacing) / 2] as const;
world.components.register(Terrain);
world.spawn(
  { component: Transform, data: { pos: [...origin] } },
  { component: Terrain, data: { asset: terrainHandle } },
).unwrap();

// 5. Query exact world surface data and scatter grounded instanced props
const terrainAsset = assets.read(terrainHandle).unwrap();
const centerSample = terrainSampleWorld(terrainAsset, 0, 0, origin);
const placements = scatterOnTerrain(terrainAsset, {
  origin,
  spacing: 6,
  seed: 42,
  layerIndex: 0,
  minLayerWeight: 0.4,
  maxSlope: 0.25,
  alignToNormal: 0.3,
  scaleRange: [0.85, 1.25],
}).unwrap();
const batch = new InstanceBatcher();
for (const p of placements) batch.add(p).unwrap();
```

## Parameters & Defaults

| API / Budget | Role & Defaults | Notes |
|:--|:--|:--|
| `Terrain` component | ECS terrain owner (`asset`, `lod0Diameter`, `forcedLod`) | Binds heightfield atlas, crack-free camera-distance section LOD, and PBR splat layers; `Transform` must be translation-only. `lod0Diameter` (default `1`) is a **dimensionless screen threshold** where **smaller keeps LOD 0 farther** (e.g. `0.5` doubles LOD 0 range) and **larger coarsens sooner** — never pass world metres |
| `assets.create({ kind: 'terrain', ... })` | Runtime terrain cooker | Derives height/weight mip atlases, LOD grid meshes, and section materials synchronously; supports live `assets.update` and `assets.writeRange` height patches |
| `terrainWeightsFromSlopeHeight` | Normalized splat weight generator | Maps `heights` + ordered `{ minHeight, maxHeight, heightBlend, minSlope, maxSlope, slopeBlend, weight }` rules to a `Float32Array` summing to `1.0` per sample |
| `terrainSampleWorld` / `terrainHeight` / `terrainNormal` / `terrainSlope` / `terrainLayerWeights` | Deterministic CPU surface queries | Returns exact terrain height, smooth/triangle unit normal, slope (`1 - normal.y`), and bilinear layer weights matching GPU rendering and Rapier collision |
| `scatterOnTerrain` | Deterministic prop/foliage scatter kernel | Jittered-grid placement filtered by layer weight, elevation, slope, bounds, circular exclusions, optional `densityFn(x, z, normal, layerWeight)`, `accept(placement)`, and independent vertical `scaleYRange`; outputs `{ pos, quat, scale, normal, slope, layerWeight }` directly accepted by `InstanceBatcher.add` |
| Layer contract | Standard PBR + optional `projection`, macro anti-tiling & `ids` height/detail blend | Supports `baseColor`, `metallic`, `roughness`, `emissive`, `emissiveIntensity`, `occlusionStrength`, `normalScale`, 2D RGBA8 textures (`<= 1024px`), per-layer `projection: 'triplanar'` (`triplanarSharpness` in `[1, 16]`), rotated-UV `macroPeriod` + `macroVariation` (`[0, 1]`), plus `blend: 'height'` and `weightDetail` on both `weights` and `ids` encodings |
| Custom terrain surface | Optional `surfaceWgsl` & `surfaceParams` on terrain asset | Post-blend WGSL modifier `fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface` receiving `worldPos`, `localPos`, `geomNormal`, `slope`, `viewDir`, `time`, `layerIndices`, `layerWeights`, `dominantLayer`, `params`, plus `terrainLayerWeight(in, idx)` before Standard PBR lighting on WebGPU and WebGL2 |
| Closure budgets | `<= 4,194,304` height samples; source textures `<= 1024` per axis; `<= 128 MiB` distinct active source image bytes | Oversized heightfields or non-normalized weights fail validation early |

## Limits & Diagnostics

- Admitted `Terrain` entity transforms are translation-only (no rotation or non-uniform scale); place the terrain origin via `Transform.pos`.
- Terrain layer materials must use default Standard PBR channels (`Materials.standard` without custom `surfaceWgsl` or extended coat/sheen/transmission lobes) and bare texture handles (`baseColorTexture: texHandle`, without custom UV transforms or sampler wrappers).
- Keep heightfield vertex indices aligned between rendering, `terrainSampleHeight`, and Rapier physics (both 16-bit and 32-bit index storage are accepted).
- Inspect LOD crack/seam behavior and shadow receiver bias across steep ridges with `forgeax dev look` and `forgeax rhi summary --passes`.
- See `packages/terrain/README.md` for section layouts, splat authoring, and collision sync details.

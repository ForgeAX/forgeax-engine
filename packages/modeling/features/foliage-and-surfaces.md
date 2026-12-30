# Zero-WASM Foliage, Branching, Ribbons & Surface Helpers

## Overview

`@forgeax/engine/modeling` re-exports pure-TS, **zero-WASM** procedural modules (`"sideEffects": false` — importing them alone emits `0 B` modeling WASM): hierarchical branching skeletons (`generateBranchSkeleton`, `buildBranchSkeletonGeometry`), curved/crossed ribbons (`createRibbonGeometry`, supporting `pivot: 'base' | 'center' | 'top'`), radial multi-blade grass tufts/tussocks (`createGrassTuftGeometry`), parametric quad grids (`createParametricGridGeometry`), analytic normal transfer and vertex color ramps (`transferLobeFieldNormals`, `transferRadialNormals`, `transferNormalsFromMesh`, `bakeColorRamp`, `withNormals`), Poisson-disk and ellipsoid-lobe scatter (`samplePoissonDisk2D`, `scatterOnMesh`, `scatterOnLobeField`), and placement-frame arrays (`generatePhyllotaxisFrames`, `generatePolylineFrames`), plus `recomputeNormals`, `displaceGeometry`, and `remapBoxFaceUvs`.

## Minimal Usage

```ts
import {
  bakeColorRamp,
  buildBranchSkeletonGeometry,
  createParametricGridGeometry,
  createRibbonGeometry,
  generateBranchSkeleton,
  generatePhyllotaxisFrames,
  generatePolylineFrames,
  scatterOnLobeField,
  transferLobeFieldNormals,
} from '@forgeax/engine/modeling';

const skeleton = generateBranchSkeleton({
  seed: 42,
  levels: [{ length: 3, radiusStart: 0.2, radiusEnd: 0.08, count: 1, pitchRange: [0, 0.08], gnarl: 0.12, segments: 6 }],
}).unwrap();
const trunk = buildBranchSkeletonGeometry(skeleton, { rootFlare: 1.4, collarFlare: 1.2 }).unwrap();

const drape = createRibbonGeometry({ pivot: 'top', length: 1.2, width: 0.25, crossCount: 2, bow: 0.08, writeTipWeightUv1: true }).unwrap();
const canopy = createParametricGridGeometry(8, 6, (u, v) => ({ position: [u - 0.5, 0.15 * Math.cos(u * 3), v - 0.5] })).unwrap();
const lobes = [{ center: [0, 2.5, 0] as const, radii: [1.2, 0.9, 1.2] as const }];
const points = scatterOnLobeField(lobes, { count: 12, seed: 7 }).unwrap();
const shaded = transferLobeFieldNormals(canopy, lobes).unwrap();
const colored = bakeColorRamp(shaded, { axis: 'y', stops: [{ t: 0, color: [0.1, 0.2, 0.08] }, { t: 1, color: [0.4, 0.65, 0.25] }] }).unwrap();
const rosette = generatePhyllotaxisFrames({ count: 8, radiusFn: () => 0.1, heightFn: () => 0 }).unwrap();
const leaflets = generatePolylineFrames([[0, 0, 0], [0, 0.5, 0.3], [0, 0.8, 0.7]], { bilateral: true }).unwrap();
void [trunk, drape, points, colored, rosette, leaflets];
```

## Parameters & Defaults

| Export Group | Contract & Key Options |
|:--|:--|
| `createGrassTuftGeometry` | Deterministic radial multi-blade tussock (default `bladeCount: 20`, `segments: 3`, `heightRange: [0.28, 0.54]`, `leanRange: [0.42, 0.88]`, `baseWidthRange: [0.12, 0.2]`, `normalMode: 'hemisphere'`); optional `baseColor`/`tipColor` (`COLOR_0`) and `writeTipWeightUv1`. Prefer over `createRibbonGeometry` (`crossCount <= 3`) for landscape grass/sedge mounds. |
| `createRibbonGeometry` | Grows along `+Y` for `pivot: 'base' \| 'center'`, or hangs along `-Y` from `[0, 0, 0]` for `pivot: 'top'` (`+Z` front in all modes). `droop` is in radians (`0.8–1.8` rad for arching blades/fronds); `arch`/`fold`/`bow` are in meters; `crossCount: 1 \| 2 \| 3`; `writeTipWeightUv1`. |
| `generateBranchSkeleton` / `buildBranchSkeletonGeometry` | Multi-level branching (`'phyllotaxis' \| 'whorl' \| 'random' \| 'dichotomous' \| 'bilateral'`), `rootPath`, `minY`, Da Vinci radius capping; `rootFlare`/`collarFlare` are multipliers `>= 1` (`< 1` fails). Converters: `branchAnchorToMat4`/`branchAnchorToTrs`. |
| `createParametricGridGeometry` | Evaluates `(u, v) => { position, uv?, color? }`; supports `closedU`, `closedV`, `flipWinding`, `creaseAngleRad`, `computeTangents`. |
| `generatePhyllotaxisFrames` / `generatePolylineFrames` | Deterministic right-handed `PlacementFrame` arrays (`bilateral: true` for mirrored pairs on polyline stations); converters `placementFrameToMat4`/`placementFrameToTrs`. |
| `samplePoissonDisk2D` / `scatterOnMesh` / `scatterOnLobeField` | Bridson 2D Poisson-disk blue noise, area-weighted mesh scatter (`normalOffset?`, `accept?`), and smooth-union ellipsoid outer-hull scatter (`surfaceFrameToMat4`/`surfaceFrameToTrs`). |
| `transferLobeFieldNormals` / `transferRadialNormals` / `transferNormalsFromMesh` / `bakeColorRamp` / `withNormals` | Non-mutating normal reshaping with recomputed tangents; pair transferred normals with `twoSidedNormalFlip: false` on two-sided cutout materials. `bakeColorRamp` writes linear RGBA `COLOR_0`. |
| `recomputeNormals` / `displaceGeometry` / `remapBoxFaceUvs` | Pure-TS normal recomputation (`creaseAngleRad`), callback displacement, and per-face box UV atlas remapping. |

## Limits & Diagnostics

- Close-up flora (`< 3 m`): use compound 3D leaflets (`generatePolylineFrames({ bilateral: true })` + curved `createRibbonGeometry`), roughness `0.35–0.58`.
- Mid/far & weeping canopies: compact crossed cards (`0.5–1.5 m`, `crossCount: 2 | 3`), `createRibbonGeometry({ pivot: 'top' })` anchored directly on `BranchAnchor` positions, `twoSidedNormalFlip: false`, `alphaCoverageThreshold` (`0.38–0.45`), and `>= 35%` transparent negative space on cutout textures.
- All factories return `Result` and stay deterministic via `seed`. Signatures: `pnpm exec forgeax api "createRibbonGeometry,buildBranchSkeletonGeometry,transferLobeFieldNormals,scatterOnLobeField"`.

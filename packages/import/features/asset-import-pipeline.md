# Build-Time Asset Import & DDC Cooking

## Overview

`@forgeax/engine/import` is the build-time/Node asset import and cooking pipeline translating external source files (`.glb`/`.gltf`, `.fbx`, images, audio, fonts, UI, navigation meshes) plus sibling `.meta.json` recipes into content-addressed Derived Data Cache (DDC) and Pack outputs.

## Minimal Usage

```ts
import { bakeNavigationMesh } from '@forgeax/engine/import/navigation-bake';

// Inside a Node build-time *.pack.ts build() function:
void bakeNavigationMesh;
```

## Parameters & Defaults

| Subpath / Recipe | Role | Notes |
|:--|:--|:--|
| `.meta.json` (`external-asset-package`) | Authored import recipe beside source files | Declares `importer` (`gltf`, `fbx`, `image`, `audio`, `font`, `ui`, `shader`), `importSettings`, and deterministic `subAssets[].guid` |
| `importSettings.meshCollision: true` | Cooked collision meshes | Emits convex-hull/trimesh collision data alongside imported glTF/FBX meshes |
| `@forgeax/engine/import/mesh-lod-generator` | Build-time LOD generation | Produces deterministic simplified mesh LOD chains during Pack cooking |
| `@forgeax/engine/import/navigation-bake` | Build-time Recast NavMesh bake | `bakeNavigationMesh({ geometry, settings })` emits `NavigationMeshAsset` POD (`kind: 'navigation-mesh'`) |
| `importSettings.playback: 'stream'` | Long-form audio import | Streams PCM16 WAV assets by byte range instead of decoding full buffers upfront |

### Cluster LOD for open meshes

The default `buildClusterLod(mesh)` protects open edges and budgets about half
the input triangles per replacement group. If the first level fails on the
parent cluster budget, an offline build can opt into one bounded retry.

```ts
import { buildClusterLod } from '@forgeax/engine/import';

const result = buildClusterLod(mesh, { lockOpenBoundary: true, allowPartialReduction: true });
```

`allowPartialReduction` defaults to `false` and requires `lockOpenBoundary`.
The retry produces at most one replacement level. Each replacement must
reduce both cluster and triangle counts and pass the same topology and
material boundary checks. The full coarse cut must save at least 25% of
source triangles, including unchanged regions. Added vertices cannot exceed
the source vertex count. The original fallback indices remain available.

## Limits & Diagnostics

Keep the ordinary mesh on `cluster-lod-non-convergent-hierarchy`.
For a failed first level, `error.detail` counts groups by the limiting check
in `noTriangleReductionGroups`, `noClusterReductionGroups`, `parentBudgetGroups`,
`vertexBudgetGroups` and `boundaryRejectedGroups`. An insufficient total
reduction reports `sourceTriangles`, `savedTriangles` and `minimumSavedTriangles`.

- `@forgeax/engine/import` runs at build/cook time in Node; browser/Worker runtimes consume cooked Pack artifacts via `@forgeax/engine/assets-runtime`, never source importers directly.
- Cook failures surface structured codes with `sourceKey` and `detail`; fix the source file or `.meta.json` and re-run `pnpm exec forgeax asset verify --json`.
- See `packages/import/README.md` for DDC cache invalidation, mesh collision cooking, and importer registries.

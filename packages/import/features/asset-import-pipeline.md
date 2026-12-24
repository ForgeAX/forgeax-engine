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

## Limits & Diagnostics

- `@forgeax/engine/import` runs at build/cook time in Node; browser/Worker runtimes consume cooked Pack artifacts via `@forgeax/engine/assets-runtime`, never source importers directly.
- Cook failures surface structured codes with `sourceKey` and `detail`; fix the source file or `.meta.json` and re-run `pnpm exec forgeax asset verify --json`.
- See `packages/import/README.md` for DDC cache invalidation, mesh collision cooking, and importer registries.

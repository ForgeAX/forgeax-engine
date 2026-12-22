# OBJ, STL & SVG Mesh I/O

## Overview

`@forgeax/engine/mesh-io` provides build-time import for Wavefront `.obj`, `.stl`, and `.svg` vector paths as well as static mesh scene export through ForgeAX's canonical `MeshAsset` and `SceneAsset` contracts.

## Minimal Usage

```ts
import * as meshIo from '@forgeax/engine/mesh-io';

void meshIo;
```

## Parameters & Defaults

| Format | Direction | Notes |
|:--|:--|:--|
| Wavefront `.obj` | Import / Export | Preserves vertex positions, normals, UVs, and material group slots |
| `.stl` (binary & ASCII) | Import / Export | Triangle soup normalized into indexed ForgeAX `MeshAsset` buffers |
| `.svg` | Import | Converts vector paths into clean 2D contours suitable for procedural extrusion in `@forgeax/engine/geometry` or `@forgeax/engine/modeling` |

## Limits & Diagnostics

- Build-time / tooling oriented: cook imported meshes into Pack assets rather than parsing text OBJ/STL/SVG at runtime on every launch.
- For skeletal rigs, PBR material graphs, and animations, prefer `@forgeax/engine/gltf` (`.glb`) or `@forgeax/engine/fbx`.
- See `packages/mesh-io/README.md` for exact parser/exporter function signatures and error codes.

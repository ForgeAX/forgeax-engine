# Procedural Primitives, MeshBuilder & Skinning

## Overview

`@forgeax/engine/geometry` is the single source of truth for procedural mesh primitives (`createBoxGeometry`, `createSphereGeometry`, `createCylinderGeometry`, `createPlaneGeometry`, etc.), indexed `MeshBuilder` sections, vertex attribute layouts, tangent generation, collision cooking (`buildMeshCollision`), and skeletal skinning helpers (`@forgeax/engine/geometry/skinning`).

## Minimal Usage

```ts
import {
  createBoxGeometry,
  createMeshBuilder,
  createSphereGeometry,
  withVertexColor,
} from '@forgeax/engine/geometry';

const box = createBoxGeometry(1, 1, 1).unwrap();
const tintedSphere = withVertexColor(
  createSphereGeometry(0.5, 24, 16).unwrap(),
  [0.9, 0.85, 0.8, 1],
).unwrap();

// Build a multi-submesh MeshAsset (materialSlot matches MeshRenderer.materials[slot]):
const builder = createMeshBuilder();
builder.appendVertices({
  position: new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]),
  uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
}).unwrap();
builder.appendIndices([0, 1, 2]).unwrap();
builder.addSubmesh({ indexOffset: 0, indexCount: 3, materialSlot: 0 }).unwrap();
const tri = builder.build().unwrap();
void [box, tintedSphere, tri];
```

## Parameters & Defaults

| Export / Subpath | Role | Notes |
|:--|:--|:--|
| `createBoxGeometry` / `createSphereGeometry` / `createCylinderGeometry` / `createPlaneGeometry` / `createConeGeometry` / `createTorusGeometry` / `createCapsuleGeometry` | Procedural `MeshAsset` factories | Right-handed Y-up, meters, complete `position`, `normal`, `uv`, and 4-component `tangent` streams |
| `createExtrusionGeometry` / `createRevolutionGeometry` / `createProfileSweepGeometry` / `createSweepGeometry` | Profile & lathe builders | Accept 2D `PolygonShape` / `Vec2Point` or 3D `Vec3Point` paths; return `Result<MeshAsset, GeometryError>` |
| `createMeshBuilder(options?)` | Multi-section / multi-material indexed builder | Use instead of Three.js `mergeGeometries` (not exported here); each section sets `materialSlot` matching `MeshRenderer.materials` |
| `meshFromInterleaved(vertices, opts)` / `meshAttributeWindow(mesh, key)` | Raw interleaved & stream access | `PROCEDURAL_FLOATS_PER_VERTEX` standard layout; `meshAttributeWindow` reads/writes individual attributes (`position`, `normal`, `uv`, `tangent`, `color`) |
| `withVertexColor(mesh, rgba)` / `withVertexColors(mesh, colors)` | Linear RGBA vertex colors | Attaches 4-float-per-vertex `color` stream (consumed by standard & custom WGSL `input.color`) |
| `buildMeshCollision` | Build-time physics collision attachment | Cooks convex-hull or trimesh collision data onto a `MeshAsset` for `@forgeax/engine/physics` |
| `bakeClothSurface` / `createDeformationEvaluator` | Cloth proxy binding & CPU deformation | Bakes single- or multi-influence display-to-control proxy weights (`{ proxy: true \| { maxDistance, influences, influenceRadius } }`) onto a cloth asset |
| `@forgeax/engine/geometry/skinning` | Joint binding & skinning helpers | Canonical 4-joint weight layout, inverse bind matrices, and validation |

## Limits & Diagnostics

- Primitives and builders return `Result<MeshAsset, GeometryError>`—check `.ok` or `.unwrap()` before registering with `assets.create(...)`.
- Standard PBR materials require `normal`, `uv`, and vec4 `tangent` streams; triangle-list factories and `createMeshBuilder` derive omitted ones automatically, while custom topologies (`line-list`, `point-list`) must author them explicitly.
- For editable faces, bevels, booleans, lofting, and UV unwrapping in `.pack.ts`, use `@forgeax/engine/modeling` instead of hand-assembling raw triangles.
- See `packages/geometry/README.md` and `skills/forgeax-engine-authoring/references/api/geometry.md`.

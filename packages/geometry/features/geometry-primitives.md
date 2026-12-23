# Procedural Primitives, MeshBuilder & Skinning

## Overview

> Need walls with arched/window cutouts (`boolean`), recessed coffers/doorways/panels (`inset` + `extrude`), multi-material beveled hero shells (`bevel` + per-face `material`), NURBS/lofting, or auto-UVs? Use `@forgeax/engine/modeling` (feature doc `assets-modeling-procedural.md`, source [procedural-modeling.md](../../modeling/features/procedural-modeling.md), Feature Tree ID `assets.modeling.procedural`).

`@forgeax/engine/geometry` is the sync, zero-WASM source of truth for procedural mesh primitives (`createBoxGeometry`, `createRoundedBoxGeometry`, `createSphereGeometry`, `createCylinderGeometry`, `createPlaneGeometry`, `createRingGeometry`, `createCircleGeometry`, `createTorusGeometry`, `createCapsuleGeometry`), 2D contour building (`createShape2D`), flat filled shapes (`createShapeGeometry`), arc-safe beveled extrusions, elliptical/world-UV Catmull-Rom sweeps, vertex displacement and normal recomputation (`displaceGeometry`, `recomputeNormals`), metric box UV projection (`projectBoxUvs`), per-face box UV remapping (`remapBoxFaceUvs`), mesh transforms and merging (`transformGeometry`, `mergeGeometries`), indexed `MeshBuilder` sections, vertex attribute layouts, tangent generation, collision cooking (`buildMeshCollision`), and skeletal skinning helpers (`@forgeax/engine/geometry/skinning`).

## Minimal Usage

```ts
import {
  createBoxGeometry,
  createExtrusionGeometry,
  createMeshBuilder,
  createRoundedBoxGeometry,
  createShape2D,
  createShapeGeometry,
  createSphereGeometry,
  createSweepGeometry,
  displaceGeometry,
  mergeGeometries,
  projectBoxUvs,
  remapBoxFaceUvs,
  transformGeometry,
  withVertexColor,
} from '@forgeax/engine/geometry';
import { mat4 } from '@forgeax/engine/math';

const crate = remapBoxFaceUvs(createBoxGeometry(1, 1, 1).unwrap(), {
  '+z': [0, 0, 0.5, 0.5],
  '-z': [0.5, 0, 1, 0.5],
}).unwrap();
const rounded = projectBoxUvs(
  createRoundedBoxGeometry(0.24, 3.2, 0.24, 0.02, 2).unwrap(),
  { scale: 0.5, alignAxis: 'longest' },
).unwrap();
const contour = createShape2D()
  .absarc(-0.5, 0, 0.25, Math.PI / 2, (Math.PI * 3) / 2)
  .absarc(0.5, 0, 0.25, -Math.PI / 2, Math.PI / 2)
  .closePath()
  .getPoints(16);
const flatPane = createShapeGeometry(contour, { uvScale: 0.5 }).unwrap();
const extruded = createExtrusionGeometry(contour, 0.4, {
  bevelSize: 0.05,
  bevelThickness: 0.08,
  bevelSegments: 4,
  bevelMode: 'outset',
}).unwrap();
const root = createSweepGeometry(
  [[0, 0, 0], [0.4, 0.2, 0.6], [0.9, 0, 1.4]],
  0.14,
  16,
  { catmullRom: true, crossSectionScale: [1.0, 0.55], uvMode: 'world-length', uvScale: 0.5 },
).unwrap();
const rock = displaceGeometry(
  createSphereGeometry(0.4, 24, 16).unwrap(),
  (p, n) => {
    const bump = 0.05 * Math.sin(p[0] * 6) * Math.cos(p[2] * 6);
    return [p[0] + n[0] * bump, p[1] + n[1] * bump, p[2] + n[2] * bump];
  },
).unwrap();

const shifted = transformGeometry(rock, mat4.fromTranslation(mat4.create(), [0, 0.5, 0])).unwrap();
const merged = mergeGeometries([withVertexColor(rounded, [0.9, 0.85, 0.8, 1]).unwrap(), shifted]).unwrap();

// Multi-submesh MeshAsset (materialSlot matches MeshRenderer.materials[slot]):
const builder = createMeshBuilder();
builder.appendVertices({
  position: new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]),
  uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
}).unwrap();
builder.appendIndices([0, 1, 2]).unwrap();
builder.addSubmesh({ indexOffset: 0, indexCount: 3, materialSlot: 0 }).unwrap();
const tri = builder.build().unwrap();
void [crate, flatPane, extruded, root, merged, tri];
```

## Parameters & Defaults

| Export / Subpath | Role | Notes |
|:--|:--|:--|
| `createBoxGeometry` / `createRoundedBoxGeometry` / `createPlaneGeometry` / `createRingGeometry` / `createCircleGeometry` | Planar & box `MeshAsset` factories | Right-handed Y-up, meters, complete `position`, `normal`, `uv`, and vec4 `tangent` streams; `createRoundedBoxGeometry(w?, h?, d?, radius?, segments?)` produces smooth bevel/corner normals |
| `createSphereGeometry` / `createTorusGeometry` / `createCylinderGeometry` / `createConeGeometry` / `createCapsuleGeometry` | Curved & partial-arc `MeshAsset` factories | `createSphereGeometry` accepts optional `(phiStart, phiLength, thetaStart, thetaLength)` for domes/sectors; `createTorusGeometry` accepts optional `arc` in `(0, 2π]` |
| `createShape2D()` / `Shape2D` | Fluent 2D contour builder | `moveTo`, `lineTo`, `absarc`, `arc`, `quadraticCurveTo`, `bezierCurveTo`, `closePath`, `getPoints(curveSegments?)`, `getTuples(curveSegments?)`; auto-deduplicates near-coincident points (`1e-6`) and closing seam |
| `createShapeGeometry(contour, options?)` | Flat 2D filled triangulated mesh | XY plane (`+Z` normal) with optional `{ holes, uvScale }`, valid tangents & AABB |
| `createExtrusionGeometry` / `createProfileSweepGeometry` / `createSweepGeometry` / `createRevolutionGeometry` | Extrusion, sweep & lathe builders | `createExtrusionGeometry`: arc-safe `'inset' \| 'outset'` bevels, independent `bevelThickness`, `{ bevelSize: 0, bevelSegments: 0 }` allowed, `creaseAngleRad` (default `Math.PI / 4`). `createSweepGeometry`: `{ catmullRom, tubularSegments, radiusFn, radialModulation, crossSectionScale, uvMode, uvScale, closed, capped }` |
| `displaceGeometry(mesh, fn, options?)` / `recomputeNormals(mesh, options?)` | Pure-TS vertex displacement & normal rebuild | Non-mutating; works on indexed and non-indexed meshes; smooth angle-weighted normals by default or optional `creaseAngleRad` with recomputed tangents & AABB |
| `projectBoxUvs(mesh, options?)` | Physical-scale box UV projection | Projects meter-based UVs per triangle (`scale`, `offset`, `alignAxis?: 'none' \| 'longest' \| 'x' \| 'y' \| 'z'`, `origin?: 'origin' \| 'aabb-min'`) with seam-safe vertex splits on bevels and recomputed tangents; eliminates UV stretch on elongated or non-uniformly scaled primitives |
| `remapBoxFaceUvs(mesh, faceRects)` | Per-face box atlas UV remapper | Maps any subset of `'+x' \| '-x' \| '+y' \| '-y' \| '+z' \| '-z'` to `[u0, v0, u1, v1]` sub-rects and recomputes tangents |
| `transformGeometry(mesh, matrix)` / `mergeGeometries(meshes)` | Pure-TS transform & merge utilities | Column-major 4x4 transform (inverse-transpose normals, tangent re-ortho, reflection winding flip, recomputed AABB); `mergeGeometries` combines compatible meshes |
| `createMeshBuilder(options?)` / `meshFromInterleaved` / `meshAttributeWindow` | Multi-submesh builder & stream access | `PROCEDURAL_FLOATS_PER_VERTEX` (12 floats); `meshAttributeWindow` reads/writes `position`, `normal`, `uv`, `tangent`, `color` |
| `withVertexColor` / `withVertexColors` / `buildMeshCollision` / `bakeClothSurface` | Vertex color, collision & cloth helpers | Linear RGBA vertex colors, convex-hull/trimesh physics cooking, and cloth proxy weights |
| `@forgeax/engine/geometry/skinning` | Joint binding & skinning helpers | Canonical 4-joint weight layout, inverse bind matrices, and validation |

## Limits & Diagnostics

- Primitives, transforms, merges, displacement, and builders return `Result<MeshAsset, AssetError>`—check `.ok` or `.unwrap()` before registering with `assets.create(...)`.
- Invalid contours/extrusions report structured `detail.value` fields (`operation`, `contourIndex`, `edgeIndex`, `minEdgeLength`, `bevelSize`, `pointIndex`).
- Standard PBR materials require `normal`, `uv`, and vec4 `tangent` streams; triangle-list factories and `createMeshBuilder` derive omitted ones automatically, while custom topologies (`line-list`, `point-list`) must author them explicitly.
- Use `pnpm exec forgeax api "createShapeGeometry,displaceGeometry,recomputeNormals,projectBoxUvs,remapBoxFaceUvs,createExtrusionGeometry"` for exact signatures.

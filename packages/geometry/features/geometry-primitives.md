# Procedural Primitives, MeshBuilder & Skinning

## Overview

> **Which package?** `@forgeax/engine/geometry` is the sync, zero-WASM library for basic mesh primitives, Platonic polyhedra, TRS/between transforms, `GeometryBatcher`, `InstanceBatcher`, `MeshBuilder`, attribute/triangle reads, collision cooking, and skinning. For composable Rust solids (`bevel`, `inset`, `extrude`, `shell`, `boolean`, `sweep`, `revolve`, `unwrapUvs`), zero-WASM foliage/surface helpers (`createRibbonGeometry` incl. `pivot: 'top'`, `buildBranchSkeletonGeometry`, `createParametricGridGeometry`, `transferLobeFieldNormals`, `scatterOnLobeField`, `generatePhyllotaxisFrames`, `generatePolylineFrames`), or legacy `/edit` (`model`, `sel`, `rig`), use `@forgeax/engine/modeling` ([procedural-modeling.md](../../modeling/features/procedural-modeling.md)).

## Minimal Usage

```ts
import {
  createBoxGeometry,
  createCylinderGeometry,
  createMeshBuilder,
  createPlaneGeometry,
  GeometryBatcher,
  InstanceBatcher,
  meshAttributeWindow,
  orientGeometryBetween,
  readMeshTriangles,
  transformGeometry,
  withVertexColor,
} from '@forgeax/engine/geometry';

// Horizontal ground: createPlaneGeometry lies in XY (+Z normal); rotate -PI/2 around X for XZ ground.
const ground = transformGeometry(createPlaneGeometry(12, 12, 4, 4).unwrap(), {
  euler: [-Math.PI / 2, 0, 0],
}).unwrap();

// Pure-data multi-bucket batching with TRS + point-to-point strut orientation:
const unitBeam = createCylinderGeometry(1, 1, 1, 12).unwrap();
const batcher = new GeometryBatcher<'stone' | 'wood'>();
batcher.addTransformed('stone', createBoxGeometry(0.4, 3.0, 0.4).unwrap(), {
  pos: [-2.1, 1.5, 0],
  euler: [0, Math.PI / 4, 0],
  scale: [1, 1, 1],
}).unwrap();
batcher.addBetween('wood', unitBeam, [-1.5, 2.2, 0], [1.5, 2.8, 0], { radiusScale: 0.06 }).unwrap();
const strut = orientGeometryBetween(unitBeam, [0, 0, 0], [0, 2, 1], { radiusScale: [0.05, 0.08] }).unwrap();
const batchedMeshes = batcher.build().unwrap();

// Repeated copies of one mesh and material:
const beams = new InstanceBatcher();
beams.add({ pos: [0, 1, 0], scale: [0.06, 2, 0.06] }).unwrap();
beams.addBetween([0, 2, 0], [1, 3, 0], { radiusScale: 0.06, color: [1, 0.75, 0.5] }).unwrap();
const instanceData = beams.build();

const posWindow = meshAttributeWindow(strut, 'position');
const faces = readMeshTriangles(strut, 0, 0, 1).unwrap();
const tinted = withVertexColor(strut, [0.9, 0.85, 0.8, 1]).unwrap();
const builder = createMeshBuilder();
builder.appendVertices({
  position: new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]),
  uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
}).unwrap();
builder.appendIndices([0, 1, 2]).unwrap();
builder.addSubmesh({ indexOffset: 0, indexCount: 3, materialSlot: 0 }).unwrap();
const tri = builder.build().unwrap();
void [ground, batchedMeshes, instanceData, posWindow, faces, tinted, tri];
```

## Parameters & Defaults

| Export / Subpath | Role | Orientation / Unit Contract & Notes |
|:--|:--|:--|
| `createPlaneGeometry` | Planar quad grid | Lies in the **XY plane (`+Z` normal)**; rotate `-Math.PI / 2` around X for XZ ground |
| `createBoxGeometry` / `createRingGeometry` / `createCircleGeometry` | Box & disc `MeshAsset` factories | Right-handed Y-up, meters, complete `position`, `normal`, `uv`, vec4 `tangent` |
| `createSphereGeometry` / `createTorusGeometry` / `createCylinderGeometry` / `createConeGeometry` / `createCapsuleGeometry` | Curved & partial-arc factories | `createSphereGeometry` accepts `(phiStart, phiLength, thetaStart, thetaLength)`; `createTorusGeometry` accepts `arc` in `(0, 2π]` |
| `createTetrahedronGeometry` / `createOctahedronGeometry` / `createIcosahedronGeometry` / `createDodecahedronGeometry` | Platonic polyhedra | Zero-WASM; default `'flat'` for detail `0` and `'smooth'` otherwise |
| `transformGeometry` / `orientGeometryBetween` / `composeTrsMatrix` / `composeBetweenMatrix` | Pure-TS transforms | Accepts column-major 4x4 matrix or `{ pos \| position, quat \| rotation \| euler, eulerOrder, scale }` |
| `GeometryBatcher<K>` / `mergeGeometries` | Multi-bucket batching & merge | Plain-constructed `new GeometryBatcher<K>()` (no `.unwrap()` on constructor); returns `Map<K, MeshAsset>` |
| `InstanceBatcher` | Repeated placements of one mesh | Constructor `{ numCustomDataFloats?, randomSeed? }` matches `Instances`; returns Result on `add`/`addBetween` |
| `createMeshBuilder` / `meshFromInterleaved` / `meshAttributeWindow` / `copyMeshAttributeStorage` / `readMeshTriangles` | Indexed builder & stream access | `PROCEDURAL_FLOATS_PER_VERTEX` = 12; `readMeshTriangles` reads triangle-list rows without full expansion |
| `withVertexColor` / `withVertexColors` / `buildMeshCollision` / `bakeClothSurface` / `geometryError` / `geometry/skinning` | Colors, physics, cloth, errors & skinning | Linear RGBA vertex colors, convex-hull/trimesh cooking, cloth proxy weights, and 4-joint skinning helpers |

## Limits & Diagnostics

- Factories, transforms, merges, batcher builds, and builders return `Result<MeshAsset, AssetError>`—check `.ok` or `.unwrap()` before registering with `assets.create(...)`.
- Standard PBR materials require `normal`, `uv`, and vec4 `tangent` streams; triangle-list factories and `createMeshBuilder` derive omitted ones automatically, while custom topologies (`line-list`, `point-list`) must author them explicitly.
- Use `pnpm exec forgeax api "createBoxGeometry,transformGeometry,orientGeometryBetween,GeometryBatcher,InstanceBatcher"` for exact signatures.

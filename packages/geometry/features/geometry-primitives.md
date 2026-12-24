# Procedural Primitives, MeshBuilder & Skinning

## Overview

> Need boolean solids (`boolean`), recessed panels (`inset` + `extrude`), beveled hero shells (`bevel` + per-face `material`), NURBS/lofting, or auto-UVs? Use `@forgeax/engine/modeling` (feature doc `assets-modeling-procedural.md`, source [procedural-modeling.md](../../modeling/features/procedural-modeling.md), Feature Tree ID `assets.modeling.procedural`).

`@forgeax/engine/geometry` is the sync, zero-WASM source of truth for procedural mesh primitives (`createBoxGeometry`, `createRoundedBoxGeometry`, `createSphereGeometry`, `createCylinderGeometry`, `createPlaneGeometry`, `createRingGeometry`, `createCircleGeometry`, `createTorusGeometry`, `createCapsuleGeometry`), 2D contour building (`createShape2D`), flat filled shapes (`createShapeGeometry`), arc-safe beveled extrusions (`createExtrusionGeometry`), parametric quad-grid surfaces (`createParametricGridGeometry`), Catmull-Rom sweeps (`createSweepGeometry`), lathe revolutions (`createRevolutionGeometry`), vertex displacement and normal recomputation (`displaceGeometry`, `recomputeNormals`), metric box UV projection (`projectBoxUvs`), per-face box UV remapping (`remapBoxFaceUvs`), ergonomic TRS and point-to-point transforms (`transformGeometry`, `orientGeometryBetween`), mesh merging by key (`GeometryBatcher`), shared-mesh placements (`InstanceBatcher`), merging (`mergeGeometries`), indexed `MeshBuilder` sections, vertex stream access (`meshAttributeWindow`), collision cooking (`buildMeshCollision`), and skinning (`@forgeax/engine/geometry/skinning`).

## Minimal Usage

```ts
import {
  createBoxGeometry,
  createCylinderGeometry,
  createExtrusionGeometry,
  createMeshBuilder,
  createParametricGridGeometry,
  createPlaneGeometry,
  createRoundedBoxGeometry,
  createShape2D,
  createShapeGeometry,
  createSphereGeometry,
  createSweepGeometry,
  displaceGeometry,
  GeometryBatcher,
  InstanceBatcher,
  meshAttributeWindow,
  readMeshTriangles,
  orientGeometryBetween,
  projectBoxUvs,
  recomputeNormals,
  remapBoxFaceUvs,
  transformGeometry,
  withVertexColor,
} from '@forgeax/engine/geometry';

// Horizontal ground: createPlaneGeometry lies in XY (+Z normal); rotate -PI/2 around X for XZ ground.
const ground = transformGeometry(createPlaneGeometry(12, 12, 4, 4).unwrap(), {
  euler: [-Math.PI / 2, 0, 0],
}).unwrap();

// Flat wall with arched doorway cutout via createExtrusionGeometry ({ holes }, Z-centered [-depth/2, +depth/2]):
const wallOuter = createShape2D()
  .moveTo(-2, 0).lineTo(2, 0).lineTo(2, 3).lineTo(-2, 3).closePath().getPoints();
const archHole = createShape2D()
  .moveTo(-0.7, 0.05).lineTo(0.7, 0.05).lineTo(0.7, 1.5)
  .absarc(0, 1.5, 0.7, 0, Math.PI).closePath().getPoints(16);
const archWall = createExtrusionGeometry(wallOuter, 0.35, { holes: [archHole] }).unwrap();

// Tapered Catmull-Rom sweep: radiusScaleFn is a dimensionless multiplier on radius (radiusFn is absolute meters).
const root = createSweepGeometry(
  [[0, 0, 0], [0.4, 0.2, 0.6], [0.9, 0, 1.4]],
  0.14,
  16,
  { catmullRom: true, radiusScaleFn: (t) => 1 - 0.75 * t, crossSectionScale: [1.0, 0.55], uvMode: 'world-length' },
).unwrap();

// Parametric quad-grid surface (default XZ winding faces +Y; smooth welded normals + tangents + AABB):
const canopy = createParametricGridGeometry(12, 8, (u, v) => {
  const x = (u - 0.5) * 3;
  const z = (v - 0.5) * 2;
  return { position: [x, 0.25 * Math.cos(x) * Math.cos(z), z] };
}).unwrap();

// Pure-data multi-bucket batching with TRS + point-to-point strut orientation:
const unitBeam = createCylinderGeometry(1, 1, 1, 12).unwrap();
const batcher = new GeometryBatcher<'stone' | 'wood'>();
batcher.add('stone', archWall);
batcher.addTransformed('stone', createRoundedBoxGeometry(0.4, 3.0, 0.4, 0.03, 2).unwrap(), {
  pos: [-2.1, 1.5, 0],
  euler: [0, Math.PI / 4, 0],
  scale: [1, 1, 1],
}).unwrap();
batcher.addBetween('wood', unitBeam, [-1.5, 2.2, 0], [1.5, 2.8, 0], { radiusScale: 0.06 }).unwrap();
const strut = orientGeometryBetween(unitBeam, [0, 0, 0], [0, 2, 1], { radiusScale: [0.05, 0.08] }).unwrap();
const batchedMeshes = batcher.build().unwrap();

// For repeated copies of the same unitBeam and material, keep one mesh.
const beams = new InstanceBatcher();
beams.add({ pos: [0, 1, 0], scale: [0.06, 2, 0.06] }).unwrap();
beams.addBetween([0, 2, 0], [1, 3, 0], {
  radiusScale: 0.06,
  color: [1, 0.75, 0.5],
}).unwrap();
const instanceData = beams.build(); // { component: Instances, data: instanceData }

// Direct attribute inspection + displacement + UV helpers + MeshBuilder:
const crate = remapBoxFaceUvs(createBoxGeometry(1, 1, 1).unwrap(), { '+z': [0, 0, 0.5, 0.5] }).unwrap();
const pillar = projectBoxUvs(createBoxGeometry(0.3, 3, 0.3).unwrap(), { scale: 0.5, alignAxis: 'longest' }).unwrap();
const flatPane = createShapeGeometry(wallOuter, { uvScale: 0.5 }).unwrap();
const rock = displaceGeometry(createSphereGeometry(0.4, 24, 16).unwrap(), (p, n) => {
  const b = 0.04 * Math.sin(p[0] * 6) * Math.cos(p[2] * 6);
  return [p[0] + n[0] * b, p[1] + n[1] * b, p[2] + n[2] * b];
}).unwrap();
const creased = recomputeNormals(rock, { creaseAngleRad: Math.PI / 4 }).unwrap();
const posWindow = meshAttributeWindow(rock, 'position');
const faces = readMeshTriangles(rock, 0, 0, 1).unwrap();
const tinted = withVertexColor(rock, [0.9, 0.85, 0.8, 1]).unwrap();
const builder = createMeshBuilder();
builder.appendVertices({
  position: new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]),
  uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
}).unwrap();
builder.appendIndices([0, 1, 2]).unwrap();
builder.addSubmesh({ indexOffset: 0, indexCount: 3, materialSlot: 0 }).unwrap();
const tri = builder.build().unwrap();
void [ground, root, canopy, strut, batchedMeshes, crate, pillar, flatPane, creased, posWindow, faces, tinted, tri];
```

## Parameters & Defaults

| Export / Subpath | Role | Orientation / Unit Contract & Notes |
|:--|:--|:--|
| `createPlaneGeometry` | Planar quad grid | Lies in the **XY plane (`+Z` normal)**; rotate `-Math.PI / 2` around X (`{ euler: [-Math.PI / 2, 0, 0] }`) for horizontal XZ ground |
| `createBoxGeometry` / `createRoundedBoxGeometry` / `createRingGeometry` / `createCircleGeometry` | Box & disc `MeshAsset` factories | Right-handed Y-up, meters, complete `position`, `normal`, `uv`, vec4 `tangent`; `createRoundedBoxGeometry(w?, h?, d?, r?, segs?)` gives smooth bevel normals |
| `createSphereGeometry` / `createTorusGeometry` / `createCylinderGeometry` / `createConeGeometry` / `createCapsuleGeometry` | Curved & partial-arc factories | `createSphereGeometry` accepts `(phiStart, phiLength, thetaStart, thetaLength)`; `createTorusGeometry` accepts `arc` in `(0, 2π]` |
| `createShape2D()` / `createShapeGeometry(contour, opts?)` | 2D contour & flat filled mesh | Auto-deduplicates near-coincident points (`1e-6`); `createShapeGeometry` emits XY plane (`+Z` normal) with optional `{ holes, uvScale }` |
| `createExtrusionGeometry(contour, depth, opts?)` | 2D contour extrusion | **Z-centered `[-depth/2, +depth/2]`**; supports `{ holes }` for flat walls with cutouts, arc-safe `bevelMode: 'inset' \| 'outset'` (default `'inset'`), `bevelThickness`, `creaseAngleRad` (default `Math.PI / 4`). With `bevelMode: 'inset'`, outer walls move inward and hole boundaries move outward by `bevelSize` each, shrinking hole-to-outer and hole-to-hole walls by `2 * bevelSize` (keep `bevelSize < minWallThickness / 2` or use `bevelMode: 'outset'`) |
| `createSweepGeometry(path, radius, segs?, opts?)` | 3D path tube / root / branch | `radius` (number or `(t) => meters`) and `options.radiusFn(t)` are **absolute meters** (`radiusFn` overrides `radius`); `options.radiusScaleFn(t)` is a **dimensionless multiplier** (`>= 0`) on the base radius; `options.radialModulation(t, theta)` is an angular multiplier |
| `createRevolutionGeometry(profile, segs?)` | Lathe / revolved surface | Revolves a 2D `(x = radius, y = height)` profile around **`+Y`** |
| `createParametricGridGeometry(uSegs, vSegs, evalFn, opts?)` | Parametric quad-grid surface | Evaluates `(u, v) => { position, uv?, color? }`; supports `{ closedU, closedV, flipWinding, creaseAngleRad, computeTangents }`, welded normals, tangents, and AABB. The default winding corresponds to ∂P/∂v × ∂P/∂u. `flipWinding: true` reverses it. `transformGeometry` reverses winding and tangent handedness for a negative determinant |
| `transformGeometry(mesh, matrixOrTrs)` / `orientGeometryBetween(mesh, from, to, opts?)` | Pure-TS mesh transforms | Accepts column-major 4x4 matrix OR `{ pos, quat \| euler, eulerOrder, scale }`; `orientGeometryBetween` aligns local `+axis` (default `'y'`) from `from` to `to` with `{ radiusScale }` and midpoint placement |
| `InstanceBatcher` | Repeated placements of one mesh and material | `add({ pos, euler, scale, color })` accepts `quat` in place of `euler`. `addBetween(from, to, { axis, radiusScale, color })` expects a centered mesh of unit length along the selected axis (default Y). Both return a Result and leave the batch unchanged on failure. `build()` returns a snapshot of local column-major `Float32Array` transforms and optional linear RGB colors for `Instances` from `@forgeax/engine/render`. Untinted rows use white in mixed batches. `clear()` resets the batch. |
| `GeometryBatcher<K>` / `mergeGeometries(meshes)` | Multi-bucket batching & merge | Pure-data `add`, `addTransformed`, `addBetween`, `build` (`Map<K, MeshAsset>`, omits empty buckets, returns single-mesh buckets directly, merges multi-mesh buckets), `keys`, `count`, `clear` |
| `displaceGeometry` / `recomputeNormals(mesh, { creaseAngleRad? })` / `projectBoxUvs(mesh, { scale?, offset?, alignAxis?, origin? })` / `remapBoxFaceUvs` | Deformation, normals & UVs | Non-mutating; `recomputeNormals` computes smooth angle-weighted or crease-preserving normals/tangents/AABB; `projectBoxUvs` projects metric box UVs (`scale`, `offset`, `alignAxis`, `origin`); `remapBoxFaceUvs` remaps per-face atlas rects |
| `createMeshBuilder` / `meshFromInterleaved` / `meshAttributeWindow(mesh, key)` | Multi-submesh & stream access | `meshAttributeWindow(mesh, 'position')` reads/modifies vertex streams (`position`, `normal`, `uv`, `tangent`, `color`); `PROCEDURAL_FLOATS_PER_VERTEX` = 12 |
| `withVertexColor` / `withVertexColors` / `buildMeshCollision` / `bakeClothSurface` / `geometry/skinning` | Colors, physics, cloth & skinning | Linear RGBA vertex colors, convex-hull/trimesh cooking, cloth proxy weights, and 4-joint skinning helpers |

`readMeshTriangles(mesh, submeshIndex = 0, firstTriangle = 0, triangleCount?)` returns a `Result` containing rows in draw order. The range is zero-based within a triangle-list submesh and defaults to all remaining triangles. An unsupported topology or out-of-range request returns an asset error. The query reads the selected range from authored, interleaved or static streams without expanding the full mesh.

Each row carries `triangleIndex`, mesh-global vertex `indices`, mesh-local `centroid`, `area` in squared local units, and `normal` from the normalized cross product `(b − a) × (c − a)` (`null` for zero area). `tangentW` holds the three corner handedness values in the same order, including decoded packed tangent frames, or `null` without tangents. Neither the scene transform nor vertex shading normals enter the face calculation.

## Limits & Diagnostics

- Primitives, transforms, merges, batcher builds, displacement, `recomputeNormals`, `projectBoxUvs`, `remapBoxFaceUvs`, and builders return `Result<MeshAsset, AssetError>`—check `.ok` or `.unwrap()` before registering with `assets.create(...)`.
- Invalid contours/extrusions report structured `detail.value` fields (`operation`, `contourIndex`, `otherContourIndex`, `edgeIndex`, `minEdgeLength`, `bevelSize`, `pointIndex`). Default `bevelMode: 'inset'` reduces hole-to-outer and hole-to-hole wall/mullion thickness by `2 * bevelSize`; keep `bevelSize < minWallThickness / 2` or switch to `bevelMode: 'outset'`.
- Standard PBR materials require `normal`, `uv`, and vec4 `tangent` streams; triangle-list factories and `createMeshBuilder` derive omitted ones automatically, while custom topologies (`line-list`, `point-list`) must author them explicitly.
- Use `pnpm exec forgeax api "createSweepGeometry,transformGeometry,orientGeometryBetween,createParametricGridGeometry,GeometryBatcher,InstanceBatcher"` for exact signatures.

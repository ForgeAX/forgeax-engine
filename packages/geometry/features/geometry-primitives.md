# Procedural Primitives, MeshBuilder & Skinning

## Overview

> Need boolean solids (`boolean`), recessed panels (`inset` + `extrude`), beveled hero shells (`bevel` + per-face `material`), NURBS/lofting, or auto-UVs? Use `@forgeax/engine/modeling` (feature doc `assets-modeling-procedural.md`, source [procedural-modeling.md](../../modeling/features/procedural-modeling.md), Feature Tree ID `assets.modeling.procedural`).

`@forgeax/engine/geometry` is the sync, zero-WASM source of truth for procedural mesh primitives (`createBoxGeometry`, `createRoundedBoxGeometry`, `createSphereGeometry`, `createCylinderGeometry`, `createPlaneGeometry`, `createRingGeometry`, `createCircleGeometry`, `createTorusGeometry`, `createCapsuleGeometry`, `createRibbonGeometry`), 2D contour building (`createShape2D`), flat filled shapes (`createShapeGeometry`), arc-safe beveled extrusions (`createExtrusionGeometry`), parametric quad-grid surfaces (`createParametricGridGeometry`), Catmull-Rom sweeps (`createSweepGeometry`), modulated lathe revolutions (`createRevolutionGeometry`), hierarchical branching skeletons (`generateBranchSkeleton`, `buildBranchSkeletonGeometry`), parametric placement-frame arrays (`generatePhyllotaxisFrames`, `generatePolylineFrames`, `placementFrameToMat4`, `placementFrameToTrs`), vertex displacement and normal/color baking (`displaceGeometry`, `recomputeNormals`, `withNormals`, `transferRadialNormals`, `transferLobeFieldNormals`, `transferNormalsFromMesh`, `bakeColorRamp`), metric box UV projection (`projectBoxUvs`), per-face box UV remapping (`remapBoxFaceUvs`), ergonomic TRS and point-to-point transforms (`transformGeometry`, `orientGeometryBetween`), deterministic geometric point distribution (`samplePoissonDisk2D`, `scatterOnMesh`, `scatterOnLobeField`, `surfaceFrameToMat4`, `surfaceFrameToTrs`), mesh merging by key (`GeometryBatcher`), shared-mesh placements (`InstanceBatcher`), merging (`mergeGeometries`), indexed `MeshBuilder` sections, vertex stream access (`meshAttributeWindow`), collision cooking (`buildMeshCollision`), and skinning (`@forgeax/engine/geometry/skinning`).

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
| `createShape2D()` / `createShapeGeometry(contour, opts?)` | 2D contour & filled/subdivided mesh | Auto-deduplicates near-coincident points (`1e-6`); `createShapeGeometry` emits XY plane (`+Z` normal) with optional `{ holes, uvScale, normalizeUvs, maxEdgeLength }`; pass `maxEdgeLength` for watertight interior subdivision so arbitrary silhouettes (lobed/fenestrated leaves, petals, flags) bend smoothly in 3D via `displaceGeometry` |
| `createExtrusionGeometry(contour, depth, opts?)` | 2D contour extrusion | **Z-centered `[-depth/2, +depth/2]`**; `contour` and `holes` take `readonly Vec2Point[]` (`{ x, y }` objects, not `[number, number]` tuples); supports `{ holes }` for flat walls with cutouts, arc-safe `bevelMode: 'inset' \| 'outset'` (default `'inset'`), `bevelThickness`, `creaseAngleRad` (default `Math.PI / 4`). With `bevelMode: 'inset'`, outer walls move inward and hole boundaries move outward by `bevelSize` each, shrinking hole-to-outer and hole-to-hole walls by `2 * bevelSize` (keep `bevelSize < minWallThickness / 2` or use `bevelMode: 'outset'`) |
| `createSweepGeometry(path, radius, segs?, opts?)` | 3D path tube / root / branch | `radius` (number or `(t) => meters`) and `options.radiusFn(t)` are **absolute meters** (`radiusFn` overrides `radius`); `options.radiusScaleFn(t)` is a **dimensionless multiplier** (`>= 0`) on the base radius; `options.radialModulation(t, theta)` is an angular multiplier |
| `createRevolutionGeometry(profile, segs?, opts?)` | Lathe / revolved surface | Revolves a 2D `(x = radius, y = height)` profile around **`+Y`**; optional `{ modulate(theta, v), creaseAngleRad, outwardWinding, uvScale }` |
| `createParametricGridGeometry(uSegs, vSegs, evalFn, opts?)` | Parametric quad-grid surface | Evaluates `(u, v) => { position, uv?, color? }`; supports `{ closedU, closedV, flipWinding, creaseAngleRad, computeTangents }`, welded normals, tangents, and AABB. The default winding corresponds to ∂P/∂v × ∂P/∂u. `flipWinding: true` reverses it. `transformGeometry` reverses winding and tangent handedness for a negative determinant |
| `createRibbonGeometry(opts?)` | Tapered / curved ribbon or crossed card | Grows along `+Y` (`+Z` front face; `droop` is in **radians**, use `0.8–1.8` rad for natural arching blades/fronds—negative with `generatePhyllotaxisFrames`; `arch` parabolic cup, `fold` linear midrib V-keel, and `bow` mid-span S-arch are in meters) with `{ length, width, widthFn, arch, fold, bow, droop, twist, uSegments, vSegments, crossCount: 1 \| 2 \| 3, pivot: 'base' \| 'center', writeTipWeightUv1 }` |
| `generateBranchSkeleton(spec)` / `buildBranchSkeletonGeometry(skeleton, opts?)` / `branchAnchorToMat4` / `branchAnchorToTrs` | Deterministic branching skeleton, anchor transforms & sweep mesh | Multi-level branching polylines with optional authored `rootPath`, `minY` floor clamping, Da Vinci radius capping, `lengthScaleFn(parentT)`, `pitchRangeFn(parentT)`, `'phyllotaxis' \| 'whorl' \| 'random' \| 'dichotomous' \| 'bilateral'` roll (`whorlSize`), `tropism`, `gnarl`, and orthonormal `BranchAnchor` frames; `branchAnchorToMat4` / `branchAnchorToTrs` support `{ scale, alignAxis, upHint, rollRad }`; `buildBranchSkeletonGeometry` supports `{ tubularSegments(level, controlSegs), flatBase, rootFlare, collarFlare, radialModulation(t, theta, level) }` where **`rootFlare` and `collarFlare` are radius multipliers `>= 1`** (`1.0` = no flare, e.g. `1.3–1.6`; values `< 1` fail validation) |
| `generatePhyllotaxisFrames(opts)` / `generatePolylineFrames(points, opts)` / `placementFrameToMat4` / `placementFrameToTrs` | Parametric placement-frame arrays | Deterministic right-handed `PlacementFrame` arrays via golden-angle spirals or discrete whorls (`radiusFn`, `heightFn`, `pitchFn`, `scaleFn`, `jitter`), or parallel-transport 3D polyline stations (boolean `bilateral: true` for mirrored `-1`/`+1` pairs—there is no `mode` property—plus `pitchFn`, `yawFn`, `rollFn`, `scaleFn`, `upHint`); transform converters multiply `frame.scale` by `options.scale` (`alignAxis: 'y' \| 'z'`, `rollRad`, `upHint`) |
| `transformGeometry(mesh, matrixOrTrs)` / `orientGeometryBetween(mesh, from, to, opts?)` | Pure-TS mesh transforms | Accepts column-major 4x4 matrix OR `{ pos \| position, quat \| rotation \| euler, eulerOrder, scale }` (directly accepts `*ToTrs` outputs without field renaming); `orientGeometryBetween` aligns local `+axis` (default `'y'`) from `from` to `to` with `{ radiusScale }` and midpoint placement |
| `InstanceBatcher` | Repeated placements of one mesh and material | Optional constructor `{ numCustomDataFloats?, randomSeed? }` matches `Instances` from `@forgeax/engine/render` 1-to-1. `add({ pos, euler, scale, color, customData })` accepts `quat` in place of `euler`; `addBetween(from, to, { axis, radiusScale, color, customData })` aligns a centered unit mesh along the selected axis (default Y). Returns a Result and leaves the batch unchanged on failure. `build()` returns an independent snapshot (`transforms`, optional `colors`, optional `numCustomDataFloats`/`customData`, optional `randomSeed`); `clear()` resets counts and tints. |
| `GeometryBatcher<K>` / `mergeGeometries(meshes)` | Multi-bucket batching & merge | Plain-constructed `new GeometryBatcher<K>()` (no `.unwrap()` on constructor); pure-data `add`, `addTransformed`, `addBetween`, `build` (`Map<K, MeshAsset>`, omits empty buckets, returns single-mesh buckets directly, merges multi-mesh buckets), `keys`, `count`, `clear` |
| `displaceGeometry` / `recomputeNormals` / `withNormals` / `transferRadialNormals` / `transferLobeFieldNormals` / `transferNormalsFromMesh` / `bakeColorRamp` | Deformation, normal reshaping & spatial color | Non-mutating; `withNormals`, `transferRadialNormals`, `transferLobeFieldNormals` (analytic polynomial `smin` ellipsoid SDF gradient), and `transferNormalsFromMesh` recompute orthogonal vec4 tangents; `bakeColorRamp` (multi-stop + radial/vertical/directional axis + 3D noise or `colorFn`) writes linear RGBA into `COLOR_0` (`multiplyExisting?`) |
| `samplePoissonDisk2D(opts)` / `scatterOnMesh(surface, opts)` / `scatterOnLobeField(lobes, opts)` / `surfaceFrameToMat4` / `surfaceFrameToTrs` | Geometric point distribution & surface frames | Deterministic Bridson 2D Poisson-disk blue noise, area-weighted triangle-surface scatter (`normalOffset?`, `accept?`), and smooth-union ellipsoid outer-hull scatter (`SDF(p) == 0`, rejecting buried interiors); `surfaceFrameToMat4` / `surfaceFrameToTrs` produce right-handed transforms (`alignAxis: 'z' \| 'y'`, `rollRad`, `upHint`) with pole-singularity guard |
| `projectBoxUvs(mesh, opts?)` / `remapBoxFaceUvs` | UV projection & remapping | `projectBoxUvs` projects metric box UVs (`scale`, `offset`, `alignAxis`, `origin`); `remapBoxFaceUvs` remaps per-face atlas rects |
| `createMeshBuilder` / `meshFromInterleaved` / `meshAttributeWindow(mesh, key)` | Multi-submesh & stream access | `meshAttributeWindow(mesh, 'position')` reads/modifies vertex streams (`position`, `normal`, `uv`, `tangent`, `color`); `PROCEDURAL_FLOATS_PER_VERTEX` = 12 |
| `withVertexColor` / `withVertexColors` / `buildMeshCollision` / `bakeClothSurface` / `geometry/skinning` | Colors, physics, cloth & skinning | Linear RGBA vertex colors, convex-hull/trimesh cooking, cloth proxy weights, and 4-joint skinning helpers |

`readMeshTriangles(mesh, submeshIndex = 0, firstTriangle = 0, triangleCount?)` returns a `Result` containing rows in draw order. The range is zero-based within a triangle-list submesh and defaults to all remaining triangles. An unsupported topology or out-of-range request returns an asset error. The query reads the selected range from authored, interleaved or static streams without expanding the full mesh.

Each row carries `triangleIndex`, mesh-global vertex `indices`, mesh-local `centroid`, `area` in squared local units, and `normal` from the normalized cross product `(b − a) × (c − a)` (`null` for zero area). `tangentW` holds the three corner handedness values in the same order, including decoded packed tangent frames, or `null` without tangents. Neither the scene transform nor vertex shading normals enter the face calculation.

## Close-Up vs Canopy Foliage Craftsmanship

- **Close-up hero flora (< 3 m from camera)**: never rely on a single flat low-res alpha-cutout card. Build compound pinnate fronds (ferns, palms, cycads) as real 3D leaflets via `generatePolylineFrames(points, { bilateral: true })` + curved `createRibbonGeometry` (`fold` + `bow` + `droop` in `0.8–1.8 rad`). Build lobed, forked, or fenestrated hero leaves as real curved 3D geometry via `createShapeGeometry(contour, { holes, maxEdgeLength, normalizeUvs: true })` + `displaceGeometry`. Keep close-up leaf `roughness` in `0.35–0.58` (avoid plastic `0.2` mirror highlights). For small tabletop/potted close-up foliage (maidenhair ferns, culinary herbs), layer 2–3 tiered frond rings (`12–24+` leaflets/fronds) rather than 2 sparse ribbons so close-up crops stay lush.
- **Mid/far tree & shrub canopies**: keep crossed cluster cards compact (**`0.5–1.5 m`**, never `3 m+` giant flat billboards). Use curved crossed cards (`createRibbonGeometry({ crossCount: 2 \| 3, arch })`) + `scatterOnLobeField` + `transferLobeFieldNormals` + `bakeColorRamp` (darker interior AO to bright sunlit tips) + `twoSidedNormalFlip: false`.
- **Cutout texture hygiene**: when painting procedural alpha leaf cards, leave `>= 35%` transparent negative space between adjacent leaflets/pinnae (never draw leaflets wider than their spacing so they fuse into a solid green board), and dilate opaque edge RGB into `alpha == 0` pixels for clean mipmaps.

## Limits & Diagnostics

- Primitives, transforms, merges, batcher builds, displacement, `recomputeNormals`, `projectBoxUvs`, `remapBoxFaceUvs`, and builders return `Result<MeshAsset, AssetError>`—check `.ok` or `.unwrap()` before registering with `assets.create(...)`.
- Invalid contours/extrusions report structured `detail.value` fields (`operation`, `contourIndex`, `otherContourIndex`, `edgeIndex`, `minEdgeLength`, `bevelSize`, `pointIndex`). Default `bevelMode: 'inset'` reduces hole-to-outer and hole-to-hole wall/mullion thickness by `2 * bevelSize`; keep `bevelSize < minWallThickness / 2` or switch to `bevelMode: 'outset'`.
- Standard PBR materials require `normal`, `uv`, and vec4 `tangent` streams; triangle-list factories and `createMeshBuilder` derive omitted ones automatically, while custom topologies (`line-list`, `point-list`) must author them explicitly.
- Use `pnpm exec forgeax api "createSweepGeometry,transformGeometry,orientGeometryBetween,createParametricGridGeometry,GeometryBatcher,InstanceBatcher"` for exact signatures.

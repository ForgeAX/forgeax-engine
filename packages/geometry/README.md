# @forgeax/engine-geometry

Pure-function procedural mesh geometry factories + the vertex-attribute-layout SSOT for
forgeax-engine. A **leaf** package: depends on `@forgeax/engine-ecs` (`Result`),
`@forgeax/engine-math` (AABB derivation), and `@forgeax/engine-types` (`MeshAsset` /
`AssetError` / `VertexAttributeMap`), and never imports the renderer or RHI.

## 30-second self-introduction

- **Surface**: reusable 3D procedural factories
  (`createBoxGeometry` / `createCapsuleGeometry` / `createConeGeometry` /
  `createCylinderGeometry` / `createPlaneGeometry` / `createSphereGeometry` /
  `createTorusGeometry` / `createIcosahedronGeometry` /
  `createDodecahedronGeometry` / `createOctahedronGeometry` /
  `createTetrahedronGeometry` / `createExtrusionGeometry` / `createSweepGeometry` /
  `createRevolutionGeometry` / `createProfileSweepGeometry`),
  each returning `Result<MeshAsset, AssetError>`; the vertex-attribute-layout
  SSOT (`deriveVertexBufferLayout` / `buildMeshAttributeMapForUvSets` /
  `GpuVertexBufferLayoutEntry`); and the tangent + interleave helpers
  (`computeTangentVec4` / `meshFromInterleaved` /
  `PROCEDURAL_FLOATS_PER_VERTEX`). A single entry-point
  `import { ... } from '@forgeax/engine-geometry'`.
- **Edge conversion**: `createWireframeGeometry(source)` keeps every unique
  triangle edge, while `createEdgesGeometry(source, thresholdAngleDegrees?)`
  keeps boundary, non-manifold, and threshold-surviving surface edges. Both
  return the same `Result<MeshAsset, AssetError>` shape from the public barrel.
- **2D primitives**: `create2dGeometry` turns the twelve Bevy `2d_shapes` primitive
  definitions into triangle-list or line-list `MeshAsset` values, while
  `create2dRingGeometry` builds the reusable ring variants used by the same gallery.
- **Style**: pure functions -- no classes, no mutation, no side effects. Every
  factory returns `Result<MeshAsset, AssetError>` (charter P3 explicit failure).
  Caller owns the returned `MeshAsset`; the package never touches GPU or ECS.
- **Errors**: degenerate parameters (`dim <= 0`, `segments < minimum`, etc.)
  fail-fast with `AssetError({ code: 'asset-parse-failed' })` carrying a
  structured `.detail.field/.value/.reason`. No silent fallback, no `console.warn`,
  no `null` return (charter P3).

The canonical vertex layout is interned by its finite attribute-presence mask.
Mesh maps and packed masks resolve to the same deeply frozen projection; changing
an authoring map's attributes derives a different mask without retaining the map
or its buffers. Layout offsets, formats, and digests still derive from the one
canonical attribute schema.

Runtime Mesh decoding uses the same canonical preparation for JSON and binary
bodies; a symbolic geometry token is not a Mesh payload and fails as
`asset-package-invalid`. A binary body excludes duplicate JSON geometry.
Empty meshes retain zero vertices and finite zero bounds; an empty index array
on a nonempty mesh selects vertex-only geometry.

Authoring Mesh inputs without `attributeStorage` supply complete finite channels matching their packed vertices. Managed runtime assets and the Mesh decoder retain only canonical `vertices`, with `attributeStorage: 'interleaved'` and empty typed layout declarations in `attributes`. Both forms use the same layout, bounds, section and finite-lane validation; integer skin lanes are never interpreted as floats. Zero-vertex geometry still declares a valid submesh and material slot.

Use `meshAttributeWindow(mesh, key)` once outside a CPU loop, then read `data[offset + vertex * stride + component]`. It is a zero-copy view, including mixed uint16 skin channels and nonzero byte offsets. Take vertex cardinality from its `count` or `deriveVertexCount`, never from an empty runtime declaration. GPU raster uploads use `vertices` directly. `copyMeshAttribute(mesh, key, output?)` explicitly copies one contiguous channel when an algorithm needs it; `meshAttributeChannels(mesh)` is an uncached cold conversion for authoring algorithms. Retaining either result explicitly retains a second representation. No Proxy or lazy getter participates in numeric access.

Skin weights accept `Float32Array` or normalized `Uint8Array` and `Uint16Array`.
Vertex fetch delivers the integer lanes as float weights at location 5
(`unorm8x4` or `unorm16x4`). This uses 4 or 8 bytes per vertex for weights,
compared with 16 bytes for Float32. Mesh binary v8 stores these packed lanes.
The raw window and authoring channels preserve the encoded integers.
`copyMeshAttribute(mesh, 'skinWeight')` gives an explicit decoded Float32 copy.

`ReadonlyMeshAttributeWindow` carries the same numeric addressing contract over
read-only array-like storage. Immutable dependency consumers derive offsets from
`deriveVertexLayoutProjection`, which reads attribute presence independently of
the backing storage representation.

`packMeshTangentFrame32(validatedMesh)` optionally replaces the normal and tangent channels with one `uint32` at location 14: oct11x2 normal, diamond9 tangent and one orientation bit. A position/UV0/UV1 terrain vertex is 32 bytes instead of 56. Remaining attributes, indices and metadata keep their bits; no expanded direction mirror is retained. Standard rigid, skin, temporal and shadow entries decode on the GPU before transforms. Custom vertex programs must provide their own matching `_packed` entry. `meshAttributeWindow` exposes the physical `tangentFrame` words; use `copyMeshAttribute` for explicit decoded normal/tangent outputs. Mesh binary v6 carries this format; ordinary meshes keep v5 output and v4/v5 remain readable.

`interleavedMesh(validatedMesh)` drops authored channel storage without copying packed rows; `meshAttributeLayout(attributes)` produces canonical empty declarations with one zero-byte backing per mesh. Empty views over nonempty backing storage are rejected; transferring one mesh cannot detach another mesh's declarations. A producer that already owns packed rows can construct the marked form directly and let ordinary asset admission validate it, without first unpacking. Prefer `createMeshBuilder` for authored geometry.

`unpackInterleavedVertexAttributes` copies the complete attribute set into one
owned backing buffer with nonoverlapping typed views. Respect each view's byte
offset and length. Transferring that buffer transfers every lane together;
separate decodes and the original packed vertices keep independent storage.
Retaining one lane retains its sibling storage for that decoded mesh.

## MeshBuilder

Use `createMeshBuilder` to construct a `MeshAsset` from custom vertex data.
Independent triangle batches use section-local indices. Already assembled data
and incremental callers use mesh-global indices. Both derive the packed vertex
layout, index width and AABB and return `Result<MeshAsset, AssetError>`.

### Independent triangle sections

```ts
import { createMeshBuilder } from '@forgeax/engine/geometry';

const mesh = createMeshBuilder({
  materialSlots: [{ slotName: 'wall' }, { slotName: 'trim' }],
  sections: [
    { materialSlot: 0, attributes: wallAttributes, indices: [0, 1, 2] },
    { materialSlot: 1, attributes: trimAttributes, indices: [0, 1, 2] },
  ],
}).build();
```

Each section contributes one indexed triangle-list draw. Indices address that
section's own vertex data. The builder checks them before rebasing, packs the
sections into one vertex and index stream, and derives submesh ranges in input
order. Every geometry section must provide the same attribute channels and
storage formats. At least one section must contain geometry. Use
`{ materialSlot }` to reserve a zero-count range when a producer needs to keep
section order stable across LODs.

> [!IMPORTANT]
> Pass either `sections` or mesh-global `attributes`, `indices`, and
> `submeshes`. A section builder snapshots the input at creation and exposes
> `build()`. For vertex sharing across submeshes, use the mesh-global form.

### Mesh-global buffers

All indexed submeshes address the same accumulated vertex stream.
`appendIndices` retains raw values; appending vertices does not rebase them.
For two separate three-vertex batches, indices `[0, 1, 2]` select the first
batch and `[3, 4, 5]` select the second. Reusing `[0, 1, 2]` intentionally
shares the first batch. `indexOffset` selects a range in the index buffer;
it is not a vertex base, and `vertexCount` does not move that base.

When the mesh has `triangle-list` or `triangle-strip` submeshes, `build()` also
completes the surface stream that stock materials read; line and point
submeshes share the completed stream, and point/line-only meshes are left as
authored. A fully authored normal/uv/tangent stream is returned untouched.

- An omitted `normal` becomes area-weighted vertex normals, smooth across
  shared indices. glTF asks for flat normals when they are missing; here flat
  shading comes from not sharing vertices between faces, so the builder never
  changes the authored vertex or index count.
- An omitted `uv` becomes zeros. A textured material on such a mesh samples
  texel (0, 0) everywhere; author UVs when the surface is textured.
- An omitted `tangent` is derived from the UV basis (`computeTangentVec4`)
  using normalized authored normals, per vertex; a vertex with a zero normal
  (unused, or on a degenerate triangle) takes its face normal, and vertices
  without a UV basis take a normal-plane frame with `w = 1`. Completion never
  fails the build. Authored attributes are published verbatim.

Shader UV sets a mesh lacks are aliased inside its uploaded vertex: to the last
present UV set, or to `position.xy` for a raw UV-less `MeshAsset` (the vertex
stride never grows, so direct and GPU-driven draws read the same bytes).

Invalid cardinality, attributes, indices or ranges return a structured
`asset-invalid-value` from builder validation. A failed section build reports
the offending field in `error.detail`. Fix the input and create a new builder.

## Edge conversion factories

Import both operations from the package barrel:

```ts
import {
  createEdgesGeometry,
  createWireframeGeometry,
} from '@forgeax/engine-geometry';

const wireframe = createWireframeGeometry(source);
const edges = createEdgesGeometry(source, 30);
if (!wireframe.ok || !edges.ok) {
  // Branch on the structured AssetError; do not parse error.message.
  const failure = !wireframe.ok ? wireframe.error : edges.error;
  if (failure.code === 'asset-parse-failed') {
    console.error(failure.detail?.field, failure.detail?.reason);
  }
  return;
}
```

| Factory | Edge rule | Default | Input contract |
|:--|:--|:--|:--|
| `createWireframeGeometry(source)` | Every unique triangle edge, including coplanar diagonals and subdivided-grid edges; exact normalized-f32 endpoint keys are sorted lexicographically. | N/A | Indexed triangle-list submeshes or exactly one complete non-indexed triangle-list submesh. |
| `createEdgesGeometry(source, thresholdAngleDegrees?)` | Fixed `1e-4` position weld; the minimum exact-f32 representative is selected for each welded endpoint. Boundary and non-manifold edges are kept; two-face edges use `dot(n0, n1) <= cos(thresholdAngleDegrees * pi / 180)`. | `1` degree | The same MeshAsset contract, plus finite `thresholdAngleDegrees` in `[0, 180]`. |

Both factories preflight `attributes.position` as finite `Float32Array` data or a
4-byte-aligned `ArrayBuffer`, validate triangle cardinality, submesh ranges,
index storage and index bounds, and skip zero-area faces. Invalid input returns
`AssetError` with `code === 'asset-parse-failed'` and
`detail.field/value/reason`; threshold values are rejected rather than clamped.

Successful output is one non-indexed `line-list` submesh with the `Default`
material slot. `attributes.position` contains the emitted endpoints; `normal`,
`uv`, and `tangent` are zero fillers with matching cardinality. The existing
`packInterleavedVertexAttributes` layout owner produces `vertices`, and
`box3.fromPositions` derives the output AABB from those emitted positions. An
empty semantic result is valid and carries the inverted-empty AABB.

The operations are pure CPU transformations: they do not mutate or retain the
source MeshAsset, register handles, or import Render/RHI policy. Canonical edge
ordering makes repeated calls, default versus explicit threshold `1`, equivalent
indexed versus non-indexed triangle soups, and triangle/submesh permutations
produce byte-stable output.

## Vertex color contract

`MeshAsset.attributes.color` is the optional geometry-owned vertex color: a
linear RGBA `Float32Array`, with exactly four finite values per vertex. It is
not an sRGB input and does not add a material flag. Procedural authors can set
the field directly; glTF `COLOR_0` is normalized into this same field at the
import boundary. Missing color is a real absence and keeps the color stream
out of the packed bytes.

Use `deriveVertexLayoutProjection` and
`packInterleavedVertexAttributes(attributes, vertexCount)` for layout and
packing. The packer returns a `Result`; callers branch on `ok` before
publishing vertex bytes. The immutable projection owns canonical offsets, stride, mask and
digest; color is host `@location(13)` (`float32x4`, 16 bytes), while existing
locations `0..12` remain unchanged. Render and asset consumers carry this
projection instead of calculating offsets or a parallel stride. See
[`VertexAttributeMap`](../types/src/index.ts) for the public POD shape.

`withVertexColor(mesh, rgbaLinear)` adds or replaces the canonical `color`
attribute with one constant linear RGBA value and repacks the interleaved
vertices; index, tangent, bounds and submesh facts are preserved. Engine Content
uses it to give its meshes a white vertex color.

`withVertexColors(mesh, colors, { space })` sets per-vertex colours (RGB or RGBA floats
per vertex, linear by default, `space: 'srgb'` decodes RGB) and repacks the
interleaved vertices, so no `packInterleavedVertexAttributes` call is needed.

### 30s hands-on example

```ts
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';

// 1. Build a unit box (6 faces, 1 segment per edge)
const box = createBoxGeometry(1, 1, 1);
if (!box.ok) return; // box.error.code === 'asset-parse-failed'
console.log(box.value.submeshes[0]?.vertexCount); // 24 (4 vertices * 6 faces); MeshAsset has no top-level vertexCount

// 2. Build a UV sphere and hand the MeshAsset to the AssetRegistry for a handle
const sphere = createSphereGeometry(1, 32, 24);
// ---- ⬆ the factory returns an unregistered MeshAsset POD ----
// To spawn an entity: register via renderer.assets.register(sphere.value).unwrap(),
// then hand the resulting Handle<MeshAsset> to MeshFilter.assetHandle.
```

The primitive factories cover the common built-in shapes. For reusable authored
geometry, `createExtrusionGeometry` triangulates a concave contour with holes,
adds caps and outward walls, and optionally bevels both rims.
`createProfileSweepGeometry` transports a polygon section along a sampled 3D
path; `createSweepGeometry` provides smooth-shaded circular profiles, and
`createRevolutionGeometry` turns a `(radius, height)` profile around Y. Each operation validates finite input before
allocating a MeshAsset and returns through the same tangent, layout, and AABB
owners. For an imported
glTF mesh, use `@forgeax/engine-gltf`; FBX follows the same source-plus-Meta
route through `@forgeax/engine-fbx`. Runtime consumption is
`@forgeax/engine-assets-runtime` after the owning importer has cooked the asset.

### Polygon extrusion and profile sweep

```ts
import { createExtrusionGeometry, createProfileSweepGeometry } from '@forgeax/engine/geometry';

const contour = [{ x: -2, y: -2 }, { x: 2, y: -2 }, { x: 2, y: 2 }, { x: -2, y: 2 }];
const holes = [[{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }]];
const frame = createExtrusionGeometry(contour, 2, { holes, bevelSize: 0.25, bevelSegments: 6 });
const rail = createProfileSweepGeometry(
  { contour, holes },
  [[0, 0, 0], [0, 0, 4], [1, 0, 8]],
  { capped: true, up: [1, 0, 0] },
);
```

| Input | Contract |
|:--|:--|
| Contours | Copies inputs; either winding accepted; duplicate closing point accepted. Simple nonzero-area outer loop, strictly internal disjoint holes. Touching, crossing and nested hole boundaries fail. At most 4096 total contour points. |
| Bevel | `bevelSize` defaults to zero. Inset and axial radius in source units; positive size must be less than half depth. `bevelSegments` 1–64, default 1: chamfer; more segments approximate a quarter-circle. Offset-edge collapse or changed domain topology fails. Bounds stay inside the original extrusion. |
| Sweep | Receives 2–4096 sampled 3D points; sampling density belongs to the author. Minimal-rotation frames avoid independent-reference-axis flips. `up` selects the initial cross-section X axis; it must not be parallel to the initial tangent. `capped` defaults to true. `closed: true` requires a duplicate endpoint, distributes closure twist and omits caps. Consecutive duplicate points and 180-degree reversals fail. |
| Mesh | At most 262144 ring vertices, checked before ring allocation; canonical normal/UV/tangent/AABB production. Triangles that collapse or overflow after f32 conversion fail. Per-triangle wall normals retain polygon corners and beveled facets. |

> [!NOTE]
> Bevel operates on extrusion rims, including hole rims. It does not edit selected
> edges of an arbitrary imported mesh. Sweep joins use bisector frames rather than
> UE's optional miter expansion, and do not perform global self-collision clipping.
> Large profiles on tightly bent paths can overlap; use adequate curve sampling
> and a profile that fits the path. These are authoring factories, with no runtime
> curve evaluator, editor tool or renderer dependency.

The cap triangulator is the pinned MIT Earcut dependency also used by Three.js.
Geometry retains domain admission and offset checks instead of relying on a
triangulator's partial output. Source comparison, CPU benchmarks and production
Renderer/RHI Debug evidence are in the modeling report.

### 2D primitive geometry

`Shape2d` is the closed input union for circles, sectors, segments, ellipses,
annuli, capsules, rhombi, rectangles, regular polygons, triangles, segments, and
polylines. `create2dGeometry(shape)` returns a filled mesh for closed shapes and a
`line-list` mesh for `segment` / `polyline`. `create2dRingGeometry(shape, thickness)`
returns the ring form for closed non-annulus shapes; ellipse and sector rings follow
the same visual approximation as Bevy's source example. `compute2dBounds(shape, pose)`
derives the transformed AABB and bounding circle from that same shape contract.
Curve bounds are analytic and independent of tessellation resolution: circles,
annuli, ellipses, capsules and circular sectors/segments need no mesh allocation.
Polygonal and open shapes retain their exact vertex extrema. Invalid authored
resolution still fails the shared shape admission.

```ts
import { create2dGeometry, create2dRingGeometry } from '@forgeax/engine-geometry';

const filled = create2dGeometry({ kind: 'circle', radius: 50 });
const ring = create2dRingGeometry({ kind: 'rectangle', width: 50, height: 100 }, 5);
const arc = create2dGeometry(
  { kind: 'circular-sector', radius: 40, angle: Math.PI / 2 },
  { uv: { kind: 'circular-mask', angle: -Math.PI / 4 } },
);
if (!filled.ok || !ring.ok) return;
```

## API surface

### Procedural geometry factories

Each returns `Result<MeshAsset, AssetError>`. Interleaved vertex layout:
position (3xf32) + normal (3xf32) + uv (2xf32) = 8 floats/vertex at creation
time; expanded to the 12-float runtime layout (adds tangent vec4) by
`meshFromInterleaved`.

| Factory | Signature | Minimum segments |
|:--|:--|:--|
| `createBoxGeometry` | `(w, h, d, wSeg?, hSeg?, dSeg?)` | 1 / dim |
| `createCapsuleGeometry` | `(radius, length, capSeg?, radSeg?)` | capSeg >= 1, radSeg >= 3; total height = length + 2*radius (Bevy `Capsule3d` convention) |
| `createConeGeometry` | `(radius, height, radSeg?, hSeg?, openEnded?)` | radSeg=16; delegates to cylinder with top=0 |
| `createCylinderGeometry` | `(rTop, rBottom, h, radSeg?, hSeg?, openEnded?)` | radSeg=16; at least one radius > 0; `openEnded` (Three.js) omits both caps |
| `createPlaneGeometry` | `(w, h, wSeg?, hSeg?)` | 1 / dim; XY plane, +Z normal |
| `createSphereGeometry` | `(radius, wSeg?, hSeg?)` | wSeg >= 3, hSeg >= 2 |
| `createTorusGeometry` | `(radius, tube, radSeg?, tubSeg?)` | radSeg >= 3, tubSeg >= 3 |
| `createIcosahedronGeometry`, `createDodecahedronGeometry`, `createOctahedronGeometry`, `createTetrahedronGeometry` | `(radius = 1, detail = 0, { normals? })` | integer detail in [0, 64]; Three.js `PolyhedronGeometry`: each face splits into (detail + 1)^2 unshared triangles on the sphere, flat normals at detail 0 and sphere normals above unless `normals` is `'flat'` or `'smooth'` |
| `createExtrusionGeometry` | `(contour, depth, options?)` | Simple outer contour with disjoint interior holes; depth > 0 |
| `createProfileSweepGeometry` | `(shape, path, options?)` | Simple polygon section (including holes), sampled 3D path; bounded transport frames |
| `createSweepGeometry` | `(path, radius, radialSeg?, { capped? })` | 2+ distinct finite 3D points, radius > 0, radialSeg >= 3; open paths capped by default |
| `createRevolutionGeometry` | `(profile, radialSeg?)` | 2+ finite non-negative-radius points spanning height, radialSeg >= 3 |

All factories populate `position` / `normal` / `uv` attributes with lowercase
Three.js-r184 key naming. `VertexAttributeMap` also accepts optional `color`
linear RGBA data; see
the [attribute layout](#vertex-attribute-layout-ssot) section.

### Tangent and interleave helpers

| Symbol | Kind | Purpose |
|:--|:--|:--|
| `computeTangentVec4(positions, normals, uvs, indices?)` | fn | Preflights attribute cardinality, triangle topology, and index range, then returns `Result<Float32Array, AssetError>`. Success is the per-vertex tangent (vec4): face-area-weighted average + Gram-Schmidt orthogonalise + handedness sign packed into `.w`. |
| `writeNormalPlaneTangent(out, offset, nx, ny, nz)` | fn | Writes a finite unit tangent into three consecutive output elements, preserving handedness and other elements. Returns `false` without writing for an undefined normal plane or an incomplete, negative, or noninteger output range. |
| `meshFromInterleaved(vertices, indices)` | fn | Preflights the 8-float interleaved stride and triangle index topology before slicing or allocating output, then returns `Result<MeshAsset, AssetError>` with the 12-float runtime layout. |
| `PROCEDURAL_FLOATS_PER_VERTEX` | const | `12` -- the runtime interleaved stride: position (3) + normal (3) + uv (2) + tangent (4). |

Both helpers return the existing `AssetError` vocabulary with
`error.code === 'asset-parse-failed'` for malformed input. The error detail
identifies the rejected `field`, observed `value`, and `reason`; no tangent,
mesh, or working buffer is allocated before this preflight completes. The
helpers are stateless, so corrected arrays can be passed to the next call and
produce the normal vec4 or mesh result.

| Preflight | Rejected input |
|:--|:--|
| Attribute cardinality | `positions.length` not divisible by 3, or `normals` / `uvs` not matching the derived vertex count |
| Triangle cardinality | Non-indexed vertex count or indexed index count not divisible by 3 |
| Index range | Any index that is not an integer in `[0, vertexCount)` |

### Vertex attribute layout SSOT

| Symbol | Kind | Purpose |
|:--|:--|:--|
| `deriveVertexBufferLayout(map, opts?)` | fn | Derives a fixed-order `GpuVertexBufferLayoutEntry[]` from a `VertexAttributeMap`. The canonical 14-key order (position / normal / uv / tangent / skinIndex / skinWeight / uv1..uv7 / color) assigns `@location(N)` per key. Absent keys reserve no space; `opts.shaderUvSetCount` enables clamp-to-last alias for UV sets. |
| `deriveVertexLayoutProjection(map)` | fn | Creates the immutable canonical projection (`schemaVersion`, attributes, mask, stride, digest). `color` is fixed at host location 13 and `float32x4`. |
| `packInterleavedVertexAttributes(map, vertexCount)` | fn | Packs attribute arrays using that projection and returns `Result<{ projection, vertices }, VertexAttributePackError>`; closed detail reasons identify storage, cardinality, vertex-count, or non-finite failures. |
| `DEFAULT_VERTEX_ATTRIBUTE_MAP` / `SKIN_VERTEX_ATTRIBUTE_MAP` | const | Canonical presence maps for ordinary and skinned interleaved meshes. Render, recovery, and feature assembly use these maps instead of spelling a fallback layout locally. |
| `deriveVertexCount(vertices, projection)` | fn | Validates `vertices.byteLength % projection.arrayStride === 0` and derives the integer vertex count shared by upload, LOD, update, morph, and draw-range consumers. |
| `deriveVertexLayoutProjectionFromMask(mask)` | fn | Reconstructs a wire projection through the same canonical key owner; returns a typed error for empty or unknown mask bits. |
| `buildMeshAttributeMapForUvSets(uvSetCount)` | fn | Synthesise a `VertexAttributeMap` with empty `Float32Array(0)` placeholders for `uv` + `uv1..uvN-1`. Used by the forward record stage to pre-declare UV-set slots before interleaving. |
| `GpuVertexBufferLayoutEntry` | type | `{ shaderLocation: number; offset: number; format: GPUVertexFormat }` -- one GPU vertex buffer layout entry. |

```ts
import { deriveVertexBufferLayout, type GpuVertexBufferLayoutEntry } from '@forgeax/engine-geometry';

// Given a MeshAsset.attributes map, derive the GPU vertex buffer layout
const layout: GpuVertexBufferLayoutEntry[] = deriveVertexBufferLayout(mesh.attributes, {
  shaderUvSetCount: 2, // shader expects uv + uv1; if mesh only has uv, uv1 clamps to uv
});
// layout[n].shaderLocation matches WGSL @location(N) declarations.
```

The canonical key order and per-key `GPUVertexFormat` mapping is the SSOT in
`packages/geometry/src/vertex-attribute-layout.ts` (`ATTRIBUTE_FORMAT_MAP`).
Shader `@location(N)` declarations and naga reflection deep-equal tests keep
them in sync.

> [!IMPORTANT]
> Keep vertex bytes and `VertexLayoutProjection` together across every GPU
> owner. Derive the count with `deriveVertexCount`; a non-divisible payload is
> rejected before GPU resource construction instead of being truncated into a
> fractional draw range.

## Three.js r184 mental alignment

The seven primitive factory signatures mirror Three.js `BufferGeometry` constructors
byte-for-byte: parameter order, attribute key lowercasing (`position` / `normal`
/ `uv`), and segment-count defaults. AI users migrating from Three.js can swap
the import path and the return-shape check:

```ts
// Three.js:
//   const geo = new THREE.BoxGeometry(1, 1, 1, 2, 2, 2);
//   const pos = geo.getAttribute('position');

// forgeax:
import { createBoxGeometry } from '@forgeax/engine-geometry';
const res = createBoxGeometry(1, 1, 1, 2, 2, 2);
if (!res.ok) return;
const pos = res.value.attributes.position; // Float32Array, same data
```

Key differences from Three.js:

| Aspect | Three.js r184 | @forgeax/engine-geometry |
|:--|:--|:--|
| Return shape | mutable `BufferGeometry` instance | `Result<MeshAsset, AssetError>` (immutable POD) |
| Tangent population | `computeTangents()` (separate call) | `meshFromInterleaved` bakes tangent into the interleaved buffer |
| Index buffer | `Uint16Array` by default | `Uint32Array` when vertex count > 65535, `Uint16Array` otherwise |
| Error on degenerate | `console.warn` + best-effort | `Result.err(AssetError)` fail-fast |

## Non-goals

| Not doing | Why |
|:--|:--|
| Loading external mesh formats (glTF, FBX, OBJ) | glTF and FBX are owned by `@forgeax/engine-gltf` / `@forgeax/engine-fbx`; runtime consumption uses `@forgeax/engine-assets-runtime` after the source-plus-Meta sidecar pipeline |
| GPU upload / handle minting | Geometry is pure-function CPU POD; registration and GPU residency are `AssetRegistry` + `GpuResourceStore` in `@forgeax/engine-runtime` |
| Procedural mesh editing (extrude, inset, mirror; later bevel and CSG) | Owned by [`@forgeax/engine/modeling`](../modeling/README.md); Geometry stays the leaf factory and layout owner |
| Non-procedural mesh data (skinned vertices, morph targets) | Skin data lives on the `MeshAsset` POD after import; this package only populates position / normal / uv |
| `Result.unwrap()` convenience | Caller calls `.unwrap()` from `@forgeax/engine-ecs`; this package only produces `Result` |

## Route map

| Task | Package / skill |
|:--|:--|
| "I want a box / sphere / plane / cylinder / cone / torus from code" | `@forgeax/engine-geometry` (this package) |
| "I want to register the mesh and get a handle" | `@forgeax/engine-runtime` (`renderer.assets.register(meshAsset)`) |
| "I want to spawn an entity with this mesh" | `@forgeax/engine-runtime` (`MeshFilter` + `MeshRenderer` + `MaterialAsset`) -- see `forgeax-engine-material` skill |
| "I want to load a glTF file" | `@forgeax/engine-gltf` importer, then `@forgeax/engine-assets-runtime` (`assets.load(guid, 'mesh')`) |
| "I want to read the world-space position / forward / up from a spawned entity" | `@forgeax/engine-math` (`mat4.getTranslation` / `getForward` / `getUp`) |

## Knowledge-base references

Cross-vendor reading for contributors:

- [`../math/README.md`](../math/README.md) -- leaf-package README paradigm (progressive disclosure)
- [`../runtime/README.md`](../runtime/README.md) -- MeshFilter / MeshRenderer / AssetRegistry API
  SSOT
- [`../types/src/index.ts`](../types/src/index.ts) -- `MeshAsset` / `AssetError` / `VertexAttributeMap`
  type definitions

## License

Same as workspace root.

## Mesh decals

`createDecalGeometry(source, { transform, normalThreshold? })` clips receiver
triangles against a unit box and returns `Result<MeshAsset | null, AssetError>`.
`transform` maps `[-0.5, 0.5]` into **receiver-local space**. Projector +Z faces
the receiver normal. `normalThreshold` is a cosine in `[-1, 1]`, default `0`.
The output retains local positions, interpolates normals, computes tangents and
bounds, and maps projector X/Y to UV `(x + 0.5, 0.5 - y)`. No intersecting
projectable triangles returns `null`; malformed geometry or a singular box is
an error. Input attributes are never modified.

This is a one-time CPU operation, usable inside a Pack generator/cooker or for
occasional runtime placement. Store the ordinary MeshAsset using the existing
asset path. Render it with MeshFilter/MeshRenderer and the receiver's transform
(or an identity ChildOf the receiver); rigid movement then requires no clipping.
Skin/morph deformation is not copied. Regenerate a pose snapshot explicitly if
needed. The caller selects receiver meshes; this function does not raycast a
scene or hide a full-scene triangle scan.

Use an ordinary overlay material with depth testing, disabled depth writes,
alpha blending and negative `depthBias` / `depthBiasSlopeScale`. Start with
`-2` for both and tune for the camera's depth precision and surface slope.
Give a painted marking `ShadowParticipation { cast: false }` and choose its queue/order
explicitly. A bias is a raster state, not a displacement of every vertex along
its normal. Excessive bias can show through nearby surfaces.

Reference: Three.js r184 `DecalGeometry` six-plane clipping and the official
`webgl_decals` example's polygon offset. ForgeAX keeps output receiver-local
and applies its canonical MeshAsset tangent/layout contract. The alternative
[GPU projected decal](../render/README.md#projected-decals) reads visible depth.

## Canonical Mesh preparation

`prepareMeshData` owns typed attribute cardinality, scalar storage, finite values,
morph streams and mesh-binary metadata validation. `packMeshBin` uses that contract
for ordinary v5 bytes. The shared preparation also checks interleaved vertex
bytes against the canonical attributes with `validateMeshInterleaving`; contradictory
CPU and GPU geometry is rejected. `withMeshAabb` derives bounds while preserving
producer-specified deformation bounds. These pure kernels own no Registry or GPU.

On little-endian hosts, Cook copies the validated interleaved vertex subview into
the binary body instead of rebuilding the same lanes. The output owns its bytes;
attribute consistency, non-finite rejection, and v5 wire bytes are unchanged.

## Derived mesh distance fields

`buildMeshDistanceField(positions, indices, { resolution, twoSided })` builds a
bounded local field, computed densely for its geometric sign checks and published
as shared 4-cubed bricks. Resolution defaults to 24 and accepts 8–64 along the
longest axis. The default signed-solid policy welds position seams, checks closed
outward topology and sampled winding, and rejects unresolved thin solids. It
allows 1,024 triangles and 32 million voxel/triangle sign evaluations.

Explicit `twoSided: true` stores unsigned distance to the actual triangles. It
admits open/zero-thickness and disconnected surfaces up to 65,536 triangles;
negative samples and invented interior coverage are invalid. Both policies allow
1,048,576 source vertices and use a shared closest-point spatial index. Each
sample receives `floor(32,000,000 / sampleCount)` primitive tests; exhaustion
returns `distance-field-limit` rather than publishing a partial nearest distance.
This bounds primitive work, not wall-clock bake duration or BVH node visits.
The shared spatial index uses a deterministic 12-bin surface-area split and
at most two primitives per leaf. Closest-point traversal visits the nearer
child bound first to avoid spending the sample budget on distant geometry. It still returns `distance-field-limit`
if the remaining candidates cannot be excluded within that budget; exact output
samples and the deterministic ray-hit primitive tie rule remain unchanged. Ray slab pruning is widened by
floating-point roundoff so an equal-distance candidate cannot be skipped;
triangle tests retain the caller's exact interval. The corrected primitive choice
can change sidedness votes, so derived-data producer fingerprints advance;
artifact wire formats do not change.

`policy.errorBound` covers trilinear interpolation plus sample rounding in local units.
For two-sided fields this bounds **unsigned surface distance**, not thickness,
material opacity or the sign of a solid. It can over-occlude subvoxel gaps within
the query's reported band. The signed profile's triangle-centroid check remains
a diagnostic, not proof of all subvoxel features or self-intersections. Skinned,
displaced and MASK coverage are not qualified by these geometric policies.
Never change sidedness automatically to admit a rejected source.

The geometry digest covers canonical f32 positions/u32 topology independently
of material and transform. `encodeMeshDistanceField` / `decodeMeshDistanceField`
carry version-4 metadata, the explicit `policy` union, a little-endian u32 brick
address table and exact f32 payloads, followed by a whole-artifact digest. Older
artifacts require producer rebuild. `bricks` addresses 64-sample payloads in
`values`; identical payloads share offsets, and edge padding repeats the last
valid lattice coordinate. `distanceFieldTexel(field, x, y, z)` reads this storage;
`sampleMeshDistanceField` retains trilinear semantics. Decode validates expected
geometry, bounds, addresses, padding, finite values, all referenced payloads, the
combined 32 MiB table/payload budget and logical `quality.negativeSamples`.
Physical payload length is not the logical voxel count.
The NativeCooker in `engine-import` fingerprints geometry, resolution, sidedness
and producer version. These derived bytes create no authored asset kind and are
never built during an ordinary frame.

Ordinary Mesh publications distinguish geometric fields with
`MESH_GEOMETRIC_DISTANCE_FIELD_CODEC`, derived from the encoded field policy.
The attachment validator checks the geometry digest and homogeneous section
sidedness against the signed-solid/two-sided policy; a sampled-visibility
artifact cannot be relabeled as geometric. Both codecs carry the existing
version-4 artifact under the same Mesh identity.

### Approximate sampled visibility

`buildVisibilityDistanceField(positions, indices, { voxelSize, triangleSidedness })`
prepares open or mixed-sided geometry explicitly. It returns
`policy.kind: 'sampled-visibility'`, with a separate source digest including each
triangle's 0/1 sidedness, trace bounds, finite distance band and mostly-two-sided
hint. It never claims a geometric error bound or a proved solid interior.

| Rule | Contract |
|:--|:--|
| Sampling | Closest-point magnitude capped at `4 * sqrt(3) * voxelSize`; 98 deterministic directions, negative only when more than one quarter hit a one-sided backface. Stop voting once the remaining directions cannot change that predicate. This follows UE's visibility construction, with independent sampling and BVH code. |
| Sparse generation | Visit fixed 4-cubed bricks. A nearest-distance bound at the brick center, its enclosing radius and an outward rounding guard prove when all samples lie outside the band; only then fill the positive band without sample queries. Retained samples use the original f32 coordinates and sign predicate. Exact full-payload comparisons resolve hash collisions. Geometric predicates, work budgets and the lattice do not change. |
| Geometry | Explicit source-unit voxel size; at most 1,048,576 vertices/triangles. Exact zero-area triangles are excluded from queries; original topology and flags remain in source identity. All-degenerate geometry is refused. No automatic alpha or material-ID partitioning. |
| Bounds | Positive plane extent, mostly-two-sided expansion, then a separate one-voxel gradient border. At most 514 samples per axis; distinct finite f32 centers and the existing lattice origin rule remain required. The combined brick table and exact f32 payloads must fit 32 MiB; virtual volume size does not require a dense allocation. Producer and artifact admission share these limits. Sampled visibility packs as SNORM16 into the query's unchanged 16 MiB aggregate budget; multiple fields still compete for that budget. |
| Work | Per-cook `closestPointBudget` and `signRayBudget` default to 134,217,728 and 1,073,741,824 primitive tests. Explicit budgets must be positive integers at most 16 times their default. Exhaustion refuses the entire result and names the budget or voxel-size recovery. These are work bounds, not a wall-clock promise. |
| Difference from UE | Exact f32 shared bricks, rather than UE UNORM8 mip/streaming data; a separate RNG; exact-zero degeneracy instead of UE's tolerance; no stochastic transparency or streaming. Unsigned thin sheets can have an interpolation floor; consumers must expose approximation errors. |

`mostlyTwoSided` uses the original triangle count and a 25% threshold. It is a
trace/coverage hint, not a claim that every surface is two-sided. The sign query
uses retained primitive flags after degenerate filtering. Saturated nearest-query
results skip sign rays: their pulled-back segment cannot reach geometry outside
the distance band. Zero negative samples
are valid. Cooked data and its policy must travel together; geometric-only
consumers must reject this policy rather than infer a distance guarantee.

## Derived mesh card layouts

`buildMeshCardLayout(positions, indices, { resolution, maxCards, triangleSidedness })`
prepares local orthographic cards from indexed geometry. It shares a build-time
triangle spatial index with the SDF closest-point pass. Defaults are resolution
16 and 24 cards; admitted limits are resolution 8–32, 1–64 cards and 1,048,576
vertices/triangles. Thirty-two deterministic samples per cell discover multiple
depth layers; eight hemisphere visibility queries per compacted surfel guide
coverage weighting. Inside rejection, projection density and a global card
budget can leave surfaces uncovered. `sampling` reports that evidence; card
count alone does not establish coverage.

Inner Card projections retain their fitted near plane, with only the existing
query precision margin. The half-voxel enclosure must not extend into the
preceding occupied cell and recapture its occluder; the far depth enclosure and
outer Card padding remain unchanged.

When a near-plane projection fails the density test, fitting considers its
eight-connected occupied-cell islands separately. Empty space between islands
does not count as surface area. Islands share a projection when their combined
weight and density meet the original thresholds. All directions share the same `maxCards` budget. A
valid combined projection keeps its existing fit. Simplified outer fitting can
retain multiple islands at the outer plane without admitting inner near planes.

`triangleSidedness` carries one 0/1 value per source triangle (omission means all
single-sided). Hit orientation and interior votes use that triangle's value,
including after degenerate-triangle removal. At least one quarter two-sided
triangles selects simplified outer fitting, following UE's mostly-two-sided hint;
it does not turn the remaining triangles double-sided. Ordinary meshes search
inner near planes even when no outer card is valid. A distinct oriented hit in
the next depth cell remains a candidate; stepping past an occupied cell does
not require an additional empty cell. Clustering still constrains its near
plane by prior hits, and visibility and the global budget still apply. Geometry and sidedness have
separate digests; material values do not change either. Material/texture evaluation
belongs to the raster capture
consumer. `encodeMeshCardLayout` / `decodeMeshCardLayout` validate version 2 (version 1 is rejected),
geometry identity, finite orthographic frames and sampling bounds. Pack/DDC
retains responsibility for byte integrity. `createMeshCardCooker` in Import
is a standalone derived-data adapter. The ordinary glTF importer instead stores
`MeshAsset.cardLayout` for the whole mesh directly in the existing mesh-bin metadata, without another
GUID or artifact registry. Both mesh decoders validate and preserve it; geometry
identity is checked by the capture consumer before GPU allocation. This preparation API
has CPU/codec/cooker tests; representative GPU capture and residency acceptance
belongs to the ongoing software-representation iteration.

Measured examples, pinned source references and RHI replay evidence: advanced modeling report.

### Mesh publication boundary

`MeshDistanceField` is shared POD in Types; Geometry owns its builders, identity
and codec. `meshDistanceFieldSource` validates the complete static triangle
partition and expands source section sidedness. `decodeMeshDistanceFieldAttachment` checks
an ordinary Mesh publication against the encoded field and returns the complete
validated field. The Mesh decoder owns the no-attachment path and composes the
field with its geometry.
Artifact version 5 publishes exact samples and `MeshDistanceFieldSurface` flat
source triangles, strict sidedness and a complete BVH; older artifacts require
source recooking. Sampled fields carry `unsignedSampleError` for capped source
magnitudes, without asserting signed interiors, GPU arithmetic or raster-surface
identity. Samples and surface share the existing 32 MiB artifact budget.
The codec version derives from `MESH_DISTANCE_FIELD_ARTIFACT_VERSION`; its builder
profile and cook fingerprint derive separately from `MESH_DISTANCE_FIELD_GENERATION_VERSION`.

`packMeshBin` only encodes geometry and rejects a decoded `distanceField` rather
than dropping it. Use Import's complete Mesh output producer for export; it
validates and emits the existing field artifact alongside either binary or JSON
geometry. `normalizeMeshPayload` likewise requires complete publication handling
when a distance-field attachment is present.

### Circular sweep frames and caps

`createSweepGeometry` carries each ring's X axis from the previous ring by
projection onto the new cross-section plane, so rings do not flip when the path
tangent crosses a world-axis threshold. The seam column shares exact positions
with column zero. `capped` (default `true`, the profile sweep option) closes both
open ends with fans whose normals are the outward end tangents; cap rings copy
the tube ring positions bit-for-bit, so the position-welded result is a closed,
consistently oriented 2-manifold. Cap UVs are planar, mapping the unit disc into
`[0, 1]^2`. A closed path (repeated endpoint) never receives caps.

### Profile sweep UV and degeneracy

Wall U follows profile perimeter; wall V follows cumulative sampled path length,
normalized to `[0, 1]`. Uneven point spacing therefore does not stretch textures
by point ordinal. Closed paths duplicate the first ring exactly at V=1 and
omit caps; transport closure distributes twist by distance. Hard triangle
normals agree with actual f32 winding. Adjacent duplicates, reversals,
parallel/invalid initial axes and f32-collapsed triangles return structured
`asset-parse-failed` errors. Acute turns may self-intersect if the profile is too
wide; the factory guarantees finite oriented triangles, not solid CSG repair.

## Mesh collision products

`buildMeshCollision(mesh)` returns `Result<MeshCollision, AssetError>` with owned
`Float32Array` positions and `Uint32Array` triangles. It exact-welds position
seams, includes authored triangle sections, and omits degenerate triangles.
Static triangle-list sources are bounded to 1,048,576 vertices and triangles;
skinning, morph targets, nonfinite positions, invalid/overlapping section ranges
and empty nondegenerate coverage are rejected.

Attach the result as `MeshAsset.collision`. Mesh-bin metadata and JSON admission
preserve the typed payload and validate it against source geometry using
`validateMeshCollisionAttachment`; stale or malformed products are errors,
not implicit recooks. This pure producer owns no native hull or physics state.

`unpackInterleavedVertexAttributes(vertices, projection)` copies Geometry-projected bytes into independent typed attributes, including uint16 skin indices. It derives vertex count from stride, rejects incomplete vertices, and preserves byte offsets. The shared `unpackMeshBin` decoder owns finite-value validation, metadata admission and `MeshBinAssetError` projection. Both Geometry decoding and the Assets Runtime mesh loader consume that result; malformed binary tables cannot bypass validation through a second parser.

Mesh material slot projection lives in `mesh-material-slots`: runtime/sidecar
conversion and accepted reimport application share default GUID decoding.
Removed slots stay unbound, and submesh indices follow the reconciled mapping.

Fixed-cardinality primitive factories (box, plane, sphere, cylinder/cone,
capsule, torus, teapot and terrain grids) write canonical position, normal
and UV arrays directly. Their shared finalizer computes tangents, packed
vertices and bounds. The public interleaved input adapter retains its stride
and index preflight, then enters that same finalizer.

MeshBuilder captures canonical input fields once at admission and retains
validated private copies. Each build derives packing and bounds from that
accepted storage; returned attribute arrays are independent of later builds.

`decodeMeshDistanceFieldAttachment(mesh, descriptor, bytes)` returns a complete
Mesh distance-field attachment. The mesh decoder keeps its ordinary no-attachment
route; successful attachment decode cannot mean an absent field. Source geometry
admission and hashing run once, artifact decode owns field structural validation,
and the direct attachment validator shares only the source-identity policy.

Surface-edge ordering reads the weld identities of its selected endpoints.
Changing an exact representative within a weld group preserves that identity;
the same endpoint records feed final line packing.

See the [skinning entry](src/skinning/README.md) for `@forgeax/engine/geometry/skinning`.

## Tile cell encoding

| Symbol | Kind | Notes |
|:--|:--|:--|
| `encodeTileBits(tileId, flipH, flipV, flipDiagonal, ...)` | function | packs a tile cell into a `u32` |
| `decodeTileBits(packed)` | function | `{ tileId, flipH, flipV, flipDiagonal }` |

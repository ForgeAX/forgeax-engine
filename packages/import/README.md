# `@forgeax/engine-import`

Unified offline/build-time asset import pipeline bridging source formats (glTF/GLB, FBX, textures, audio, fonts, navigation, physics colliders, mesh LODs) into Pack-cooked ForgeAX assets.

## Feature Documentation

- [glTF & FBX Scene Import](../gltf/features/gltf-import.md) (`assets.gltf`)
- [Scriptable Packs & GUID Asset Loading](../pack/features/pack-pipeline.md) (`assets.pack`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Package Responsibility

- Orchestrates format-specific source importers into normalized Pack sub-assets (`mesh`, `material`, `texture`, `audio`, `font`, `scene`, `animation`, `skin`, `navmesh`, `collider`, `plugin`).
- Enforces dependency inversion: runtime packages consume cooked GUID assets and never pull offline importers into player runtime bundles.

## The import/load split

- **Import (build/cook time)**: Parses source files (`.glb`, `.fbx`, `.png`, `.wav`, `.ttf`), computes tangents/LODs/collision/navigation/distance fields, and emits deterministic Pack artifacts + `AssetEvidence`.
- **Load (runtime)**: Resolves stable GUIDs from the cooked Pack index into `AssetRegistry` with minimal CPU work and zero source-format parsing.

## Optional mesh distance field cooking

- Static meshes can opt into offline mesh-card layout cooking and geometric distance-field cooking (for VFX particle collision and water queries) during import.

## Verification

- `pnpm --filter @forgeax/engine-import test`

## Multi-material cluster import

Keep the source submeshes in one mesh when adjacent surfaces share a material boundary. The cluster builder protects those edges during simplification and emits per-cluster index ranges with their slot indices. Preserve the ordinary mesh on a rejected topology. [The multi-material test](src/__tests__/cluster-lod-multimaterial.unit.test.ts) compares the seam and validates the encoded ranges.

[Cluster LOD and streaming](../render/features/cluster-lod.md)

## Connected scan cluster import

For one connected, single-material static surface, use
`await buildScanClusterLod(mesh, sourceKey)` from `@forgeax/engine/import`.
It locks both endpoints of every open edge. Use
`buildClosedScanClusterLod(mesh, sourceKey)` to require a closed shell.
The offline builder loads meshoptimizer WASM on demand for meshlet partitioning. It matches reverse edges
by exact float32 position and keeps the source vertex rows and fallback indices.
It locks both sides of sharp finite folds, split attribute edges and mirrored UV
boundaries. The open scan path accepts a shared edge with multiple faces
in each direction only when their counts balance and the incident fans
connect through reverse edges. All faces incident to these junctions remain
unchanged as resident roots, including an attached reverse pair with distinct
attribute rows at identical positions. Each junction must also have noncoincident host faces. No source
face is removed or rewound. A cut can therefore retain source non-manifold
edges. The closed and general builders retain their strict manifold checks.
By default, disconnected surfaces, repeated same-winding faces, isolated coincident sheets,
unbalanced junctions, disconnected fans and
degenerate triangles return a refusal with `keepOrdinaryMesh`. The connectivity
check does not certify absence of self-intersections. Keep using `buildClusterLod`
for multi-material or general inputs.

For a connected body with additional isolated triangles, explicitly pass
`'keep-isolated'` as the third argument to `buildScanClusterLod` or use
`--allow-open --keep-isolated` in the CLI. Each such triangle must have
three unmatched position edges after vertex fan and edge validation.
It stays in the resident roots, with the original winding and vertex rows,
and contributes to every cut. This costs resident memory and triangles even
at the coarsest level. A scan consisting solely of isolated triangles or
containing a second edge-connected surface still fails admission.
This mode does not test for spatial intersections between disjoint faces.

The scan path builds 124–128 triangle meshlets where possible, groups 8–32
clusters and simplifies group-local positions, normals and UVs. It uses original
vertex endpoints. For each possible collapse the scan builder projects the
retained endpoint onto the incident triangles and compares its actual normal
and UV with the extrapolated attributes of the connected vertex row. Split
rows stay distinct. A source with a split position or a group boundary cannot
move. The builder checks the common neighbours in position space across all
destination rows and rejects a collapse that would invert a face, flatten or
reverse a nonzero UV chart, or flatten a tetrahedron onto its opposite face.

The local error uses area-weighted plane and attribute residuals after a
power-of-two change of units based on triangle size. The affected wedge area
bounds the squared cost. A degree penalty orders candidates only. The group
publishes the largest accepted square-root error in mesh units or the largest
child error, whichever is greater. This appearance metric does not bound
pointwise distance. Rebuild derived scan assets to use the new builder digest.
Existing binary readers and ordinary mesh imports keep their contracts.

Each accepted replacement reduces both triangles and clusters
and preserves directed position and vertex-index boundaries, the pairing of
open vertex fan ends and the Euler characteristic. A new internal edge
must not coincide with a position pair already used outside the replacement.
The builder retains earlier pairs until the cook ends, including pairs in cuts
that might never coexist. This conservative check can leave more triangles in
the roots. For a repeated directed edge or a conflicting diagonal, the builder
pins the original triangles incident to either endpoint and retries from the
unchanged children at the same target. These additional locks are group-local.
A failed batch can regroup with new neighbours after a successful level.
From the first split, each scan group graph estimates the number of parts
by rounding the cluster count divided by the midpoint of the group size
range (20 by default). Each side gets a proportional share, with an odd
part assigned to the right. The deterministic local solver refines the cut
at that size. Weak spatial links only connect distinct shared-edge islands.
If a whole level stalls, the builder retains the roots or refuses the scan
when no level has succeeded. General mesh grouping and leaf partitioning
keep their existing sizing and spatial links.
The existing cluster binary, decoder and
runtime selection contract apply. Rebuild when the source or builder changes.

After `pnpm build:engine`, run the [offline CLI](scripts/cook-closed-scan.mjs)
from the checkout with fresh output paths outside the repository.

```sh
node --max-old-space-size=3072 packages/import/scripts/cook-closed-scan.mjs \
  --allow-open "$INPUT_GLB" "$CLUSTER_MESH" "$ORDINARY_MESH"
```

Place `--raster-bounds` immediately before the input path to include the optional
[static raster bounds](../pack/README.md#static-raster-bounds). Pack derives 28 bytes per
cluster from the final indexed geometry. The summary adds `rasterBoundsBytes`.
Pass `{ rasterBounds: true }` as the fourth argument of `buildScanClusterLod`, the third
argument of `buildClosedScanClusterLod`, or in the options of `buildClusterLod`.
The option changes the builder digest. Omitting it preserves the original bytes.
It does not enable software rasterization or change selection.

Omit `--allow-open` to require a closed shell. Run large cooks serially.
The Node heap limit excludes typed arrays and WASM memory. The last path is optional. Use `-` for the cluster path to verify in memory.
The CLI takes a single indexed GLB triangle primitive with tightly packed
float32 POSITION, NORMAL and TEXCOORD_0 and uint16 or uint32 indices. It uses
those channels only, centers X/Z, grounds Y and generates tangents. It ignores
scene transforms and materials. It never pre-simplifies. A refusal exits nonzero
without substituting an ordinary asset. JSON includes SHA-256, bytes, wall time,
peak RSS, exact oriented leaf coverage, CPU cut counts, return selection hashes
and capacity fallback. These checks do not validate GPU output.

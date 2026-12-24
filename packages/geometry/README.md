# `@forgeax/engine-geometry`

Pure TypeScript procedural geometry generators, mesh attribute builders, indexed triangle utilities, tangent/normal computation, and decal/section helpers producing `MeshAsset` payloads.

## Feature Documentation

- [Geometry primitives and batching](features/geometry-primitives.md) covers merging different meshes with `GeometryBatcher` and placing one shared mesh with `InstanceBatcher`.
- [Procedural & Hard-Surface Modeling](../modeling/features/procedural-modeling.md) (`assets.modeling`)
- Consumer guide: [Modeling Skill](../modeling/features/procedural-modeling.md)

## Package Responsibility

- Provides zero-DOM geometry builders (`createBoxGeometry`, `createPlaneGeometry`, `createSphereGeometry`, `createCylinderGeometry`, `createExtrusionGeometry`, `createMeshBuilder`) with explicit vertex layouts, UVs, normals, tangents, and AABB bounds.
- Works identically in Node Pack cookers, engine workers, and browser runtimes.

## Independent triangle sections

- Multi-material `MeshAsset` instances declare non-overlapping submesh index ranges (`sections`) paired with `materialSlotIndex`, allowing one vertex/index buffer to draw multiple material slots without splitting buffers or duplicating vertices.
- `readMeshTriangles` reads a range in one triangle-list submesh. Each record contains global vertex indices, a local centroid, area, a geometric face normal and per-corner tangent W values.

## Mesh decals

- Decal geometry projection clips target triangles against an oriented decal box with surface normal offset and UV projection, producing static decal `MeshAsset` geometry compatible with Standard PBR materials.

## Verification

- `pnpm --filter @forgeax/engine-geometry test`

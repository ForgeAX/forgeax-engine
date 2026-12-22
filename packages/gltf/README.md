# `@forgeax/engine-gltf`

glTF 2.0 / GLB decoder and Pack producer bridging meshes, PBR material extensions, textures, skins, animation clips, and scene hierarchies into ForgeAX assets.

## Feature Documentation

- [glTF & FBX Scene Import](features/gltf-import.md) (`assets.gltf`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Package Responsibility

- Parses glTF 2.0 / GLB containers (including Draco geometry and KTX2 textures) into typed IR and Pack sub-assets (meshes, materials, textures, samplers, skins, animation clips, scenes).
- Validates extensions against `EXTENSION_ALLOWLIST` and reports closed-union import errors instead of silently degrading unsupported assets.
- Preserves glTF right-handed Y-up meter coordinates, linear vs. sRGB texture roles, `COLOR_0` vertex colors, multi-primitive splits, optional LODs, and mesh cards.

## Public Entry Points

- `@forgeax/engine/gltf`: `checkExtensions`, `EXTENSION_ALLOWLIST`, `decodeAccessor`, `decodeColorAccessor`, `createDracoDecoder`, glTF bridge helpers.

## Material & Geometry Contracts

- Maps core metallic-roughness PBR plus `KHR_materials_*` extensions (`clearcoat`, `sheen`, `transmission`, `ior`, `volume`, `anisotropy`, `iridescence`, `specular`, `unlit`, `emissive_strength`, `diffuse_transmission`).
- Generates fallback tangents when authored tangent frames are omitted on normal-mapped meshes.
- Produces content-identified textures so identical images deduplicate cleanly across scenes.

## Verification

- `pnpm --filter @forgeax/engine-gltf test`

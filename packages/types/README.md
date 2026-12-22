# `@forgeax/engine-types`

Shared closed-union contracts, `Result<T, E>` primitives, `AssetHandle`, `MaterialAsset`, `MeshAsset`, `TextureAsset`, `PackIndexEntry`, and cross-package error vocabularies.

## Feature Documentation

- [Scriptable Packs & GUID Asset Loading](../pack/features/pack-pipeline.md) (`assets.pack`)
- [PBR Materials & Surface Extensions](../render/features/pbr-materials.md) (`rendering.materials`)

## Package Responsibility

- Defines zero-runtime-overhead TypeScript contracts and schema constants shared across ECS, Pack, Shader, Render, Physics, Audio, and DevKit without introducing circular package dependencies.
- Owns `ok`, `err`, `Result`, opaque `AssetHandle`, `MATERIAL_PARAM_TYPES`, `PackIndexEntry`, `AssetEvidence`, and closed error-code unions (`PhysicsErrorCode`, `PackErrorCode`, etc.).

## MaterialAsset route

- `MaterialAsset` is the single canonical material contract from Pack authoring through shader compilation and runtime rendering.
- Covers `standard`, `unlit`, `lambert`, and `single-layer-medium` models, typed parameter schemas, physical material root projections (`clearcoat`, `sheen`, `transmission`, `anisotropy`, `iridescence`), stochastic alpha coverage, MRT outputs, and `texture_2d` / `texture_2d_array` / `texture_3d` / `texture_external` bindings.

## Key Cross-Package Contracts

- **Mesh & LOD**: `MeshAsset` declares typed vertex attributes, non-overlapping `sections` with `materialSlotIndex`, optional `COLOR_0` vertex colors, and LOD chain metadata.
- **Textures & Mips**: Explicit color-space (`srgb` vs. `linear`), layout validation, runtime GPU texture declarations, and opt-in `textureMipSkip` residency hints.
- **Structured recovery**: Expected failures return typed `Result` errors with closed error codes and actionable hints rather than untyped exceptions.

## Verification

- `pnpm --filter @forgeax/engine-types test`

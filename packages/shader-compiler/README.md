# `@forgeax/engine-shader-compiler`

Portable WGSL shader composer (`naga_oil` / `#import` / `#define_import_path`), static parameter reflection, variant baking, and cross-file HMR dependency tracking.

## Feature Documentation

- [Custom WGSL Surface & Material Shaders](../shader/features/custom-surface-shaders.md) (`rendering.shaders`)
- Consumer guide: [Shader Skill](../shader/features/custom-surface-shaders.md)

## Package Responsibility

- Resolves Bevy-style module identifiers (`#define_import_path ns::mod` and `#import`), composes Standard surface modules (`surface_v1`), validates WGSL bindings/parameters via reflection, and compiles material/compute shader variants.
- Owns closed `ShaderErrorCode` diagnostics with source spans and structured failure details for missing modules, bad bindings, or unbaked dynamic variants.
- Tracks cross-file shader import graphs consumed by `@forgeax/engine-vite-plugin-shader` for deterministic HMR invalidation.

## Compiler Boundaries

- **Canonical `MaterialAsset` path**: Authoring shorthands and custom `surfaceModule` hooks compile through one shared composition/reflection pipeline covering opaque, transparent, MRT, terrain, ray-query, and texture-generator programs.
- **No silent fallback**: Unbaked or invalid material shader variants report explicit compiler/admission errors early rather than falling back to a silent default shader.

## Verification

- `pnpm --filter @forgeax/engine-shader-compiler test`

# `@forgeax/engine-assets-runtime`

Runtime `AssetRegistry` owning GUID resolution, reference-counted `AssetHandle` lifecycles, typed asset decoders, change observation, and dynamic runtime asset creation/mutation.

## Feature Documentation

- [Scriptable Packs & GUID Asset Loading](../pack/features/pack-pipeline.md) (`assets.pack`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Package Responsibility

- Stores decoded runtime assets (`mesh`, `material`, `texture`, `sampler`, `shader`, `audio`, `font`, `scene`, `ui`, `water`, `terrain`, `vfx`) behind opaque ref-counted `AssetHandle`s.
- Emits deterministic mutation batches (`assets.observe()`) consumed by render publication and worker residency sync.
- Enforces explicit ownership: every `assets.create(...)` or `assets.retain(...)` pairs with `assets.release(...)`.

## Content created during play

- Games can create procedural meshes, textures, or materials at runtime via `assets.create(...)` and update dynamic vertex/buffer slices via `assets.writeRange(...)`.
- Runtime-created assets participate in the exact same handle lifecycle, change observation, and render publication pipeline as Pack-cooked GUID assets, and must be released inside plugin `ctx.effect` teardown.

## GPU mip generation

- Textures declaring `mips: { kind: 'generate' }` (or runtime targets with `generateMipmaps: true`) schedule GPU mip-chain generation after level-0 upload or capture before any receiver samples the mip chain.

## Verification

- `pnpm --filter @forgeax/engine-assets-runtime test`

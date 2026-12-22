# `@forgeax/engine-pack`

Declarative `*.pack.ts` asset cooking, GUID identity assignment, `PackIndexEntry` manifest emission, material program wire encoding, and cluster-LOD streaming pack contracts.

## Feature Documentation

- [Scriptable Packs & GUID Asset Loading](features/pack-pipeline.md) (`assets.pack`)
- Consumer guide: [Assets Skill](features/pack-pipeline.md)

## Package Responsibility

- Executes `*.pack.ts` modules in deterministic build/cook contexts, validates artifact paths and sub-asset schemas, assigns stable GUIDs, and emits `AssetEvidence` receipts.
- Encodes/decodes material program wire payloads (`encodeMaterialProgramWire`, `decodeMaterialProgramWire`) shared between build tools and runtime hosts.

## ScriptablePack in 30 seconds

- Export a Pack definition in `*.pack.ts` mapping stable string keys (`mesh/...`, `material/...`, `texture/...`, `plugin/...`) to cooked asset outputs.
- Reference Pack outputs in `forge.json` or other Packs by key/GUID; `forgeax project check` validates every reference and shader/material variant before runtime.

## Producer output

- Every Pack output declares an explicit asset `kind` from `SCRIPTABLE_PACK_ASSET_KINDS` (`mesh`, `material`, `texture`, `sampler`, `shader`, `scene`, `audio`, `font`, `ui`, `plugin`, etc.) along with `sourceKey`, `refs`, `artifacts`, `mediaType`, and `programFingerprint`.
- Consumers load cooked outputs via `assets.load(guid, kind)` and inspect decoded payloads via `assets.read(handle)`. Progressive recovery separates Host capability checks from Catalog LKG fallback when authoring validation fails.

## Canonical MaterialAsset path

- All authored materials (`Materials.standard`, `unlit`, `lambert`, custom `surfaceModule`) serialize through the canonical `MaterialAsset` contract without parallel legacy sidecars.

## MaterialAsset cook contract

- Cooking validates texture color-space roles (`srgb` vs. `linear`), uniform parameter schemas, and required WGSL shader modules so invalid combinations fail at build time.

## Shared material program transport

- Material shader program metadata and baked variant references travel via `encodeMaterialProgramWire` / `decodeMaterialProgramWire` across worker and bundle boundaries.

## Runtime GPU texture declarations

- Procedural or runtime-generated GPU textures declare dimensions, format, color space, mip policy, and usage flags explicitly in Pack metadata so admission checks run before draw time.

## Verification

- `pnpm --filter @forgeax/engine-pack test`

## Cluster geometry packages

[The binary contract](src/cluster-lod-contract.ts) accepts single-material v1 and v2 with per-cluster material ranges. A slot selects the material bound by an instance. Only ranges in the active cut produce draws. [The streaming packer](src/cluster-lod-streaming-pack.ts) separates the root fallback and directory (FXCR) from individually checked detail pages (FXCP). A group can require several pages. A detail page alone cannot authorize a partial replacement.

### Static raster bounds

An FXCL producer can set `CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS` in `encodeClusterLodBin` after the final triangles are known. For an existing static builder result, use its decoded `asset` and publish the returned bytes as `MeshAsset.clusterLod`. Include the choice in the producer's cache key.

```ts
const clusterLod = encodeClusterLodBin({
  ...asset,
  ...asset.header,
  flags: asset.header.flags | CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  forceVersion2: asset.header.version === 2,
}).unwrap();
```

The optional span starts at byte 304. Each cluster adds 28 little-endian bytes before section alignment, with three float32 center components, binary16 LOD error and signed longest edge, then three float32 half-extents. Existing section offsets still locate the 32-byte group and cluster records. A finest cluster uses its own sphere and a negative edge, even when it is also a root. Other clusters use the producing group's sphere and error. Decoding checks the span and recomputes the records from the final indexed geometry once. Static mesh upload passes the validated bytes through with the original cluster IDs.

`readClusterLodRasterBounds(tables, id)` and `classifyClusterLodRaster(tables, id, view)` accept either the decoded asset or its expanded static tables. The CPU reference classifies an already selected rigid cluster in a standard perspective or orthographic view. It keeps near/far plane contact and edges above 32 projected pixels on hardware. A software candidate still requires a compatible device and confirmed derivative-free shader. Missing data, including streaming tables without this extension, stays on hardware. The flag does not change device features, GPU buffers or pass scheduling.

[Cluster LOD and streaming](../render/features/cluster-lod.md)

# Result, Error Codes & POD Primitives

## Overview

`@forgeax/engine/types` is the single source of truth for structured `Result<T, E>` error handling, `DomainError` guidance metadata, canonical JSON/SHA-256 helpers, `AssetHandle` contracts, and cross-realm POD types shared across all ForgeAX packages.

## Minimal Usage

```ts
import { err, ok, type Result } from '@forgeax/engine/types';

function parsePositive(value: number): Result<number, { code: 'invalid-value'; hint: string }> {
  return value > 0 ? ok(value) : err({ code: 'invalid-value', hint: 'Pass a number > 0.' });
}

const res = parsePositive(4);
if (res.ok) {
  const n = res.value;
  void n;
}
```

## Parameters & Defaults

| Export / Type | Key Fields / Contract | Purpose |
|:--|:--|:--|
| `ok(value)` / `err(error)` / `Result<T, E>` | `{ ok: true, value }` \| `{ ok: false, error }` | Expected failures return structured values rather than throwing untyped exceptions |
| `DomainError` | `{ code, expected, hint, detail? }` | Machine-readable error payload for deterministic branching |
| `TextureAsset` | `{ kind: 'texture', shape: { viewDimension: '2d'\|'2d-array'\|'cube'\|'3d', extent }, format, data: Uint8Array, colorSpace: 'srgb'\|'linear', mips: { kind: 'none'\|'generate'\|'packed', levelCount? }, encoding?: 'basis'\|'ktx2' }` | Supported formats include `'rgba8unorm'`, `'rgba8unorm-srgb'`, `'rgba16float'`, `'rgba32float'`; use `'srgb'` for albedo/emissive and `'linear'` for normal/ORM/height |
| `SamplerAsset` | `{ kind: 'sampler', magFilter?, minFilter?, mipmapFilter?, addressModeU?, addressModeV?, addressModeW?, maxAnisotropy? }` | GPU sampler descriptor bound alongside `texture` in `MaterialTextureRef` |
| `EquirectAsset` | `{ kind: 'equirect', width, height, format, data: Uint8Array \| Uint8ClampedArray, colorSpace: 'linear'\|'srgb' }` | Lat-long HDR (`'rgba16float'`/`'rgba32float'`, `'linear'`) or LDR environment map for `SkyboxBackground` and `Skylight.equirect` |
| `MeshAsset` / `Submesh` | `MeshAsset: { kind: 'mesh', vertices: Float32Array, indices?: Uint16Array\|Uint32Array, attributes: VertexAttributeMap, aabb?, submeshes }`; `Submesh: { indexOffset, indexCount, vertexCount, topology, materialSlot }` | `topology` includes `'triangle-list'`, `'line-list'`, `'point-list'`; `materialSlot` indexes `MeshRenderer.materials` |
| `VertexAttributeMap` | `{ position?, normal?, uv?, tangent?, color?, uv1?..uv7?, skinIndex?, skinWeight?, tangentFrame? }` | `color` is 4 linear `f32` per vertex (`Float32Array`); `tangent` is 4 `f32` (`xyz` + handedness `w`) |
| `AssetHandle` / `builtinAssetKinds` | Opaque numeric handle | Stable handle shapes and built-in runtime asset kind names (`mesh`, `material`, `texture`, `sampler`, `equirect`, `scene`, `audio`, `font`, `ui`, etc.) |
| `canonicalJson` / `sha256` | Deterministic serialization & digest | Content digests for cook/cache keys |

## Limits & Diagnostics

- Always branch on `error.code` and inspect `error.detail` / `error.hint`; never parse human-readable `.message` strings for control flow.
- Cross-realm data (Worker messages, Pack outputs, `AssetEvidence`) must stay structured-cloneable POD; never embed class instances, closures, or live GPU handles.
- See `packages/types/README.md` and `skills/forgeax-engine-authoring/references/api/core.md`.

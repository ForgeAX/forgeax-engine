# Image & HDR Texture Decoding

## Overview

`@forgeax/engine/image` handles disk-to-memory image parsing, decoding, procedural height-to-normal generation, PNG/HDR/KTX2 encoding, and color-space-validated `TextureAsset` production for ForgeAX Packs and runtime loaders.

## Minimal Usage

```ts
import { parseImage } from '@forgeax/engine/image/parse-image';

void parseImage;
```

## Parameters & Defaults

| Subpath / Helper | Role | Color Space & Format Rules |
|:--|:--|:--|
| `@forgeax/engine/image/parse-image` | Runtime-safe header & payload parsing | Validates PNG, JPEG, WebP, HDR, and KTX2 containers |
| `@forgeax/engine/image/hdr-decoder` | Radiance `.hdr` decoding | Produces linear float RGB/RGBA suitable for `Skylight.equirect` and `SkyboxBackground` |
| `@forgeax/engine/image/ktx2-encode` | Build-time KTX2 / Basis compression | Encodes GPU-compressed BC7/ASTC/ETC2-transcodable textures during Pack cooking |
| `colorSpace` | `'srgb'` vs `'linear'` | Always `'srgb'` for `baseColorTexture` and `emissiveTexture`; always `'linear'` for `normalTexture`, `metallicRoughnessTexture`, `occlusionTexture`, and height/mask maps |
| Mipmaps (`mips: true`) | Recommended for all 3D world textures | Prevents moire/sparkle aliasing and enables anisotropic filtering |

## Limits & Diagnostics

- Build-time encoding subpaths (`ktx2-encode`, `encode-pool`, `image-importer`) are Node-only; never import them into browser/Worker runtime bundles.
- Assigning an `'srgb'` texture to a linear normal/ORM slot (or vice versa) causes washed-out lighting or inverted shading; verify formats via `forgeax asset inspect <guid> --json`.
- See `packages/image/README.md` for `AssetEvidence` and image pipeline isolation rules.

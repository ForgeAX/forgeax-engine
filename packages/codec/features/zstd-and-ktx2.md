# Binary Compression & KTX2 Codecs

## Overview

`@forgeax/engine/codec` is an internal runtime/build codec package providing WebAssembly-backed zstd decompression, KTX2 container parsing, Basis Universal GPU texture transcoding (runtime-safe main entry), and Node build-time zstd/Basis encoding (`/encode` subpath).

## Minimal Usage

```ts
import * as codec from '@forgeax/engine/codec';

void codec;
```

## Parameters & Defaults

| Subpath | Audience / Realm | Responsibility |
|:--|:--|:--|
| `@forgeax/engine/codec` (main entry) | Runtime-safe (Browser, Worker, WeChat, Native) | zstd decode, KTX2 container parse, Basis Universal transcoding to device-supported GPU block formats (BC7, ASTC, ETC2, RGBA8 fallback) |
| `@forgeax/engine/codec/encode` | Build-time Node only | zstd compression and Basis Universal encoding during Pack cooking |
| `@forgeax/engine/codec/basis-factory` | Runtime transcoder initialization | Instantiates the checked-in `basis_transcoder.wasm` lazily after host initialization |

## Limits & Diagnostics

- Runtime code must never import `@forgeax/engine/codec/encode`; enforced in CI by `check-image-pipeline-isolation.mjs`.
- Texture block-size math belongs to `@forgeax/engine/types`, not this package.
- Verify transcoder WASM provenance with `node packages/codec/scripts/verify-transcoder.mjs` and see `packages/codec/README.md`.

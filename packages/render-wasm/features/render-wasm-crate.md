# Merged wgpu + naga WASM Runtime

## Overview

`@forgeax/engine/render-wasm` is the internal `wasm-bindgen` crate bundling `wgpu 30` and `naga 30` with the ForgeAX Rust render kernel into a single deterministic WebAssembly artifact (`render_wasm_bg.wasm`) consumed by browser and Worker hosts.

## Minimal Usage

Internal runtime artifact loaded automatically by `@forgeax/engine/render-kernel` and `@forgeax/engine/runtime`:

```ts
import type * as renderWasm from '@forgeax/engine/render-wasm';

type WasmSurface = typeof renderWasm;
void (undefined as unknown as WasmSurface);
```

## Parameters & Defaults

| Artifact / Script | Role | Verification |
|:--|:--|:--|
| `packages/render-wasm/pkg/render_wasm_bg.wasm` | Prebuilt `wgpu + naga` render kernel WASM | Checked against `provenance.json` source key |
| `pnpm -F @forgeax/engine-render-wasm fetch-wasm` | Refreshes checked-in WASM binary from matching release artifact | Run when Rust crate inputs change upstream |
| `node packages/render-wasm/scripts/verify-current.mjs` | Verifies WASM binary matches current Rust source key | Enforced by CI and `pack-engine.mjs` |

## Limits & Diagnostics

- Never edit files inside `packages/render-wasm/pkg/` by hand; rebuild or fetch via package scripts so `provenance.json` stays valid.
- Hardware Ray Query (`lumen-hwrt`) and native OpenXR features compile out under `target_arch = "wasm32"` with zero WASM byte overhead.
- See `packages/render-wasm/README.md` for native vs WASM build instructions.

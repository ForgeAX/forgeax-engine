# Rust/WASM Modeling Kernel

## Overview

`@forgeax/modeling-kernel` is the internal engine-agnostic Rust/WASM and native-extension geometry kernel backing `@forgeax/engine/modeling` (editable meshes, booleans, NURBS, quad remeshing, UV unwrapping, BVH queries, procedural PBR texture generation, and texture baking).

## Minimal Usage

Consumer games author meshes through `@forgeax/engine/modeling` rather than invoking low-level protocol RPCs directly:

```ts
import { model } from '@forgeax/engine/modeling/edit';

const m = model();
void m;
```

## Parameters & Defaults

| Component / Crate | Role | Target |
|:--|:--|:--|
| `crates/kernel-core` (`forgeax-modeling-kernel`) | Pure Rust geometry, mesh editing, NURBS, remesh, UV, and bake algorithms | Shared core with composable Cargo feature profiles |
| `crates/kernel-protocol` | Retained generational arenas (`meshes`, `tri_bvhs`, `bake_sessions`), `FXM1`/`FXP1` binary batches, `surface.generate_pbr` | Transport-neutral RPC protocol |
| `crates/kernel-wasm` | Zero-copy C-ABI WASM carrier (`modeling_kernel.wasm`, `modeling_kernel_poly.wasm`) | Browser and Node WASM runtimes |
| `crates/kernel-native-ext` (`forgeax_modeling_ext`) | `forgeax_ext_abi.h` native extension for `packages/native-runtime` | Native desktop/mobile hosts |

## Limits & Diagnostics

- Verify checked-in WASM provenance with `node packages/modeling-kernel/scripts/ensure-dist-wasm.mjs`.
- See `packages/modeling-kernel/README.md` for Cargo profiles, RPC routes, and build commands.

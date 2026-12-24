# Unified Rust Native Aggregation Runtime

## Overview

`@forgeax/engine/native-runtime` is the internal Layer 1 unified Rust native aggregation runtime (`cdylib`/`staticlib`, zero `v8.h` coupling) providing single-source C-ABI bindings (`schema/native-abi.schema.json`), batched `FXC2` Canvas2D / `FXU1` UiDocument binary streams, native OpenXR 1.1 + `XR_KHR_vulkan_enable2` frame driving, and native HRTF audio mixing.

## Minimal Usage

Internal Layer 1 binary runtime consumed by `@forgeax/engine/platform-native` and native desktop/mobile/XR players:

```ts
import type * as nativeRuntime from '@forgeax/engine/native-runtime';

type NativeRuntimeSurface = typeof nativeRuntime;
void (undefined as unknown as NativeRuntimeSurface);
```

## Parameters & Defaults

| Surface / Feature | Role | Notes |
|:--|:--|:--|
| `schema/native-abi.schema.json` | Single-source ABI generator | Emits Rust `abi_generated.rs`, C `include/forgeax_native.h`, Layer 2 V8 bindings, and TS contracts with compile-time `FORGEAX_NATIVE_ABI_HASH` |
| `@forgeax/engine/native-runtime/batch` | `FXC2` Canvas2D & `FXU1` UI binary mutation encoders | Eliminates per-node FFI chatter on native hosts |
| Cargo profiles | `--no-default-features --features c-abi-only` (static/iOS/V8) or `io,openxr-vulkan` (Android ARM64 XR) | `c-abi-only` strips dev capture overhead for zero release cost |

## Limits & Diagnostics

- Run native runtime tests with `cargo test --manifest-path packages/native-runtime/rust/Cargo.toml --no-default-features --features io`.
- Keep external mesh vertex buffers alive until their last draw submission and clear overrides (`0`) before retiring them.
- See `packages/native-runtime/README.md` for ABI generation and Android OpenXR APK build scripts.

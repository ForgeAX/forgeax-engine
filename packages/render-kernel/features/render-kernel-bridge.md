# Unified Rust Render Kernel

## Overview

`@forgeax/engine/render-kernel` is the internal unified Rust (`wgpu` / `naga`) rendering kernel shared across WebAssembly browser targets and native desktop/mobile/XR hosts. It ingests binary `SceneDelta` frames, executes compiled render graphs, manages temporal history and GPU residency, and provides native `.rhitape` capture/replay.

## Minimal Usage

Consumer games drive rendering through `@forgeax/engine/render` and `@forgeax/engine/app`; engine maintainers access kernel internals via package exports:

```ts
import type * as renderKernel from '@forgeax/engine/render-kernel';

type KernelSurface = typeof renderKernel;
void (undefined as unknown as KernelSurface);
```

## Parameters & Defaults

| Subpath / Layer | Responsibility | Notes |
|:--|:--|:--|
| `@forgeax/engine/render-kernel` | Binary `SceneDelta` encoder/decoder & frame execution host | Single Rust rendering kernel across WASM and native targets |
| `@forgeax/engine/render-kernel/native` | Native desktop/XR host & `openNativeRhiReplaySession` | Supports hardware Ray Query (`BLAS`/`TLAS`) capture and replay |
| `@forgeax/engine/render-kernel/native-cabi` | Deadlock-free C-ABI bindings (`kernel_arm_rhi_capture`, `kernel_take_rhi_capture`) | Enabled in dev/desktop builds; zero overhead in `c-abi-only` release builds |

## Limits & Diagnostics

- Run Rust GPU unit tests with `cargo test --manifest-path packages/render-kernel/rust/Cargo.toml`.
- Keep per-view temporal history isolated across multi-camera and XR stereo views.
- See `packages/render-kernel/README.md` for `SceneDelta` framing, flat shadow selection cache, and C-ABI contracts.

# `@forgeax/engine-render-kernel`

Unified Rust (WASM / native) rendering kernel implementing the
ForgeAX RenderKernel V1 binary ABI:

- 32-bit generational handles (`generation:12 | slot:20`, `0` invalid sentinel).
- Binary `SceneDelta` (`FXK1`) incremental scene, transform, skin, light, material
  parameter, and `DynamicTextureId` revision synchronization.
- Fixed 4-BGL layout contract (`[view, material, mesh-array, instances]`) with
  128-bit integer `PsoKey` lookup.
- Synchronous `cull()` returning a frame-scoped `CullId` and lightweight summary.
- Zero-allocation imperative `FrameRecorder` writing a compact `Uint32Array`
  command stream with two-pass linear transient RT pooling, conflict detection,
  compatible raster pass batching, `CMD_DRAW_RENDERERS` sorting/instancing, and
  shared-handle RHI passthrough.
- `wgpu` as the sole RHI execution authority:
  - Browser, Worker, and WeChat Mini Game execute through the unified WASM
    `kernel-wgpu` backend (`packages/render-wasm`: WebGPU via `web-sys` `GPUDevice`,
    WebGL2 via `wgpu-core` + `glow`).
  - Native Desktop, Mobile, XR, and V8 Player execute directly on Rust
    `rust/crates/kernel-wgpu` (Metal / DX12 / Vulkan / GLES + hardware Ray Query),
    with window and device services supplied by `@forgeax/engine-native-runtime`
    (and `@forgeax/engine-render-kernel/native-cabi` for the standalone V8 Host).
- Frame capture & native replay via `@forgeax/engine-rhi-debug`:
  - WASM WebGPU / Node Dawn attaches `attachGpuDeviceRecorder` through `gpuDeviceObserver` (with a headless WebGPU Twin on WebGL2 hosts with WebGPU, or an `FXKJ` kernel call journal on WebGL2 hosts without WebGPU).
  - Native Rust `NativeRenderKernel.captureRhiFrame(options)` (`packages/render-kernel/src/desktop/core.ts`) captures direct `kernel-wgpu` frames—including hardware Ray Query (`BLAS` / `TLAS`)—into v7 `.rhitape` via `rust/crates/rhi-tape-recorder` (`#![cfg(not(target_arch = "wasm32"))]`, `+0` WASM bytes) and the deadlock-free two-phase C-ABI (`kernel_arm_rhi_capture` / `kernel_take_rhi_capture` across Node-API and V8 C-ABI).
  - Native Rust `openNativeRhiReplaySession` (`@forgeax/engine-render-kernel/native`, backed by `rust/crates/rhi-tape-replayer` over C-ABI) replays v7 `.rhitape` artifacts—including hardware Ray Query acceleration structures (`BLAS` / `TLAS`)—directly on native `wgpu`, while `rust/crates/wgpu-ray-query` owns native Ray Query conformance and reference verification.

For a muted native video backdrop, `openNativeVideo` accepts a local
single-track AVC MP4. It decodes on a worker with bounded frame read-ahead.
Start a `NativeVideoLayer` with the decoder, install its feature before the
UI overlay and call `update` on the host frame clock. Stop the layer when its
owner retires or switches the clip. Playback uses decoded 8-bit RGBA frames.

## SDK & Native Binary Distribution Contract

Published `@forgeax/engine` npm tarballs are single-package, cross-platform archives (capped at 64 MB) and ship the portable WebGPU/WASM RenderKernel (`@forgeax/engine/render-kernel`). Platform-specific desktop Node-API addons (`forgeax-native.<platform>-<arch>.node`) are **not** bundled inside the npm tarball:

- **Browser & portable WebGPU/WebGL2 runtime**: Use `@forgeax/engine` / `@forgeax/engine/render-kernel` (included in all npm releases).
- **Packaged Native Player (V8 Host)**: Use `forgeax project build --target native --player`, which binds `@forgeax/engine/render-kernel/native-cabi` against `globalThis.__forgeaxNative`.
- **Node.js desktop verification (`@forgeax/engine/render-kernel/native`)**: `isNativeRenderKernelAvailable()` returns `true` inside an `forgeax-engine` workspace after `pnpm --filter @forgeax/engine-native-runtime build:native`, or in a standalone project when pointing to a prebuilt `forgeax-native.<platform>-<arch>.node` via `FORGEAX_NATIVE_ADDON_PATH` or `addonPath`. Call `getNativeRenderKernelAvailability()` to inspect the resolved path and remediation hint when unavailable.

## Native RHI Frame Capture (`NativeRenderKernel.captureRhiFrame`)

- **API (`packages/render-kernel/src/desktop/core.ts`)**: `await kernel.captureRhiFrame(options)` arms a native `.rhitape` v7 capture on the dedicated Rust `wgpu` render thread and resolves once the target frame(s) complete submission:
  - `{ frames?: number, maxResourceBytes?: number, byteBudget?: number, compression?: 'auto' | 'gzip' | 'none' }` returns `{ kind: 'bytes', digest, bytes }`.
  - Adding `{ outputPath }` writes the `.rhitape` atomically on the native worker and returns `{ kind: 'rhi-tape', digest, path, bytes }` without copying raw tape bytes into JS.
  - Pre-capture snapshots use a two-phase Read-Before-Write (RBW) strategy: potentially GPU-writable resources are snapshotted Smallest-First at frame begin (prioritizing storage & single-mip targets ahead of mipmapped static PBR textures), write-before-read and unreferenced seeds are pruned at frame end, and referenced read-only static assets are read back at frame end. Resources exceeding `maxResourceBytes` (default 128 MiB) or `byteBudget` (default 2 GiB) are recorded in `unseededResources` (`omitted: true`) and begin replay at zero.
- **Two-phase C-ABI & Cargo feature gating**: Both `@forgeax/engine-render-kernel/native` (Node-API) and `@forgeax/engine-render-kernel/native-cabi` (V8 Host) drive `kernel_arm_rhi_capture` / `kernel_take_rhi_capture`. `forgeax-render-kernel-wgpu/rhi-debug` is enabled in `forgeax-native-runtime`'s `default` dev/desktop feature set and disabled in `c-abi-only` static release builds for zero release overhead.
- **HWRT & CLI replay**: Hardware Ray Query (`BLAS` / `TLAS`) frames captured via `captureRhiFrame` inspect and replay through `forgeax rhi` (`rhi.summary`, `rhi.inspect`, `rhi.read`, `rhi.timing`) backed by native Rust `.rhitape` v7 replay. See compiled coverage in `packages/render-kernel/src/__tests__/native-rhi-capture.unit.test.ts` and `packages/devkit/src/__tests__/rhi-debug-native-capture.integration.test.ts`.

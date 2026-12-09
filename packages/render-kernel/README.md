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
- Linear physical command replay onto any `@forgeax/engine-rhi` device (WebGPU,
  Dawn, `RhiNull`, and `@forgeax/engine-rhi-debug` capture/replay).
- Native `wgpu` execution (`rust/crates/kernel-wgpu`) with window and
  device services supplied by `@forgeax/engine-native-runtime`. The standalone
  V8 Host uses the `@forgeax/engine-render-kernel/native-cabi` entry.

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

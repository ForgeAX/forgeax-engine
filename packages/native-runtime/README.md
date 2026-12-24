# @forgeax/engine-native-runtime

ForgeAX Layer 1 unified Rust native aggregation runtime (`packages/native-runtime`).

## Architecture

- **Single-source ABI schema**: `schema/native-abi.schema.json` generates Rust `abi_generated.rs`, C header `include/forgeax_native.h`, Layer 2 Multi-Isolate-Safe C++ `v8-host/src/binding_v8_generated.{h,cc}`, and TypeScript contracts with a compile-time `FORGEAX_NATIVE_ABI_HASH`.
- **Zero `v8.h` in Layer 1**: `rust/` builds as a pure C-ABI `cdylib`/`staticlib` (`--no-default-features --features c-abi-only`) for Layer 2 V8 Host and iOS static linking, or with transitional `napi-binding` for Phase 1 Node-API consumers.
- **Batched hot paths**: `FXC2` Canvas2D binary command stream (`Canvas2DBatchEncoder`) and `FXU1` UiDocument binary mutation stream (`UiMutationBatchEncoder`).

## Display frame receipts

`kernel_enqueue_frame` copies the cull, command and uniform byte ranges into
one render-thread submission. Each kernel retains at most one pending reply.
`kernel_finish_frame_json` with `wait=false` returns an empty string while
that reply is pending. With `wait=true` it joins the worker. A successful
call that consumes the reply returns the same receipt JSON as synchronous
submission. An execution failure consumes the reply and reports the error.
Regenerate the bindings and rebuild the native library and host together
after changing the ABI schema.

## Mesh deformation

The native asset port sends `kernel_set_mesh_external_vertex_buffer(kernel, mesh, buffer)` to the owning render thread in draw submission order. A nonzero buffer overrides vertex slot 0 for that mesh. Passing zero clears the override. Keep the buffer alive until its last draw, then clear the override before retiring it. The Node-API handle uses the same command.

After changing the schema, regenerate the bindings and rebuild the Player, native library and V8 host together. The host and Player check the generated ABI hash at startup.

## Commands

- `pnpm --filter @forgeax/engine-native-runtime codegen`
- `pnpm --filter @forgeax/engine-native-runtime codegen:check`
- `pnpm --filter @forgeax/engine-native-runtime build:native --target host`
- `pnpm --filter @forgeax/engine-native-runtime build:native --target android-arm64`

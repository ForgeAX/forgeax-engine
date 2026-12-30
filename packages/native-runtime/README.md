# @forgeax/engine-native-runtime

ForgeAX Layer 1 unified Rust native aggregation runtime (`packages/native-runtime`).

## Architecture

- **Single-source ABI schema**: `schema/native-abi.schema.json` generates Rust `abi_generated.rs`, C header `include/forgeax_native.h`, Layer 2 Multi-Isolate-Safe C++ `v8-host/src/binding_v8_generated.{h,cc}`, and TypeScript contracts with a compile-time `FORGEAX_NATIVE_ABI_HASH`.
- **Zero `v8.h` in Layer 1**: `rust/` builds as a pure C-ABI `cdylib`/`staticlib` (`--no-default-features --features c-abi-only`) for Layer 2 V8 Host and iOS static linking, or with transitional `napi-binding` for Phase 1 Node-API consumers.
- **Batched hot paths**: `FXC2` Canvas2D binary command stream (`Canvas2DBatchEncoder`) and `FXU1` UiDocument binary mutation stream (`UiMutationBatchEncoder`).

## V8 native buffer ownership

Generated and asynchronous byte results pass their release context directly
to the V8 backing store. V8 charges the attached ArrayBuffer and releases
that charge on detach or collection. The last backing store reference frees
the native bytes, even if the creating host has already exited. Legacy pump
trace fields `extMem` and `sumExtMemMs` stay at zero. The desktop CMake target
`forgeax-v8-host-owned-bytes-test` checks memory pressure through both asset
read paths, including a surviving subview and release.

## Android V8 scheduling

When an Android game thread with elevated priority initializes V8, a
short-lived thread creates the default platform at background priority
(nice +10). Its worker pool inherits that priority. If that request fails,
the creator tries normal priority (nice 0). It joins before V8 initialization.
Hosts already at normal or lower priority and hosts unable to create or
reprioritize the creator use the direct path. Game and render thread policy,
CPU affinity, V8 pool size and JavaScript Worker limits stay unchanged.

Animation callbacks use the same deadline to dispatch a frame and to wait for
one. Before the first OS signal, the host supplies a 60 Hz fallback. After the
first signal, a pending animation waits for the OS, including while the surface
is paused. Timers and posted tasks still wake the event loop independently.

## Display frame receipts

`kernel_enqueue_frame` copies the optional scene delta, culls, commands and uniforms
into one render-thread submission. Empty delta bytes keep the current scene.
Each kernel retains at most one pending reply.
`kernel_finish_frame_json` with `wait=false` returns an empty string while
that reply is pending. With `wait=true` it joins the worker. A successful
call that consumes the reply returns the same receipt JSON as synchronous
submission. A rejected delta returns a `rejectedSceneDelta` code in place of
the receipt, so the publisher can retry that revision. An execution failure
after scene acceptance consumes the reply and reports the error. Replaying
the delta in that case would apply an already accepted revision twice.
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

# @forgeax/engine-native-runtime

ForgeAX Layer 1 unified Rust native aggregation runtime (`packages/native-runtime`).

## Architecture

- **Single-source ABI schema**: `schema/native-abi.schema.json` generates Rust `abi_generated.rs`, C header `include/forgeax_native.h`, Layer 2 Multi-Isolate-Safe C++ `v8-host/src/binding_v8_generated.{h,cc}`, and TypeScript contracts with a compile-time `FORGEAX_NATIVE_ABI_HASH`.
- **Zero `v8.h` in Layer 1**: `rust/` builds as a pure C-ABI `cdylib`/`staticlib` (`--no-default-features --features c-abi-only`) for Layer 2 V8 Host and iOS static linking, or with transitional `napi-binding` for Phase 1 Node-API consumers.
- **Batched hot paths**: `FXC2` Canvas2D binary command stream (`Canvas2DBatchEncoder`) and `FXU1` UiDocument binary mutation stream (`UiMutationBatchEncoder`).

## Commands

- `pnpm --filter @forgeax/engine-native-runtime codegen`
- `pnpm --filter @forgeax/engine-native-runtime codegen:check`
- `pnpm --filter @forgeax/engine-native-runtime build:native --target host`
- `pnpm --filter @forgeax/engine-native-runtime build:native --target android-arm64`

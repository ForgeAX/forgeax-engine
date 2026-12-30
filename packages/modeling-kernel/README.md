# `@forgeax/modeling-kernel`

Engine-agnostic Rust procedural geometry, editable mesh modeling, NURBS/freeform surface, standalone mesh quad remeshing, UV, surface, silhouette IoU, analysis, and texture baking kernel with TypeScript bindings.

## Layout

- `rust/Cargo.toml` — Rust workspace owning:
  - `crates/kernel-core` (`forgeax-modeling-kernel`) — pure geometry/modeling kernel with composable feature profiles (`quad` depends only on `mesh-core`, with exact CAD B-Rep and font outlines removed).
  - `crates/kernel-protocol` (`forgeax-modeling-kernel-protocol`) — unified `ProtocolRuntime` owning retained generational handle arenas (`meshes`, `nurbs_locators`, `tri_bvhs`, `part_sets`, `bake_sessions`), stateless standalone `FXM1` binary command batches (`session_handle == 0`), `FXP1` deterministic parallel batch executor, procedural PBR texture RPC (`surface.generate_pbr`), compiled feature/RPC route reporting (`info.compiledFeatures`, `info.rpcRoutes`), and all 19 transport-neutral domain RPC modules (`rpc/*`).
- `crates/kernel-wasm` (`forgeax-modeling-kernel-wasm`) — zero-copy C-ABI WebAssembly carrier compiling one unified runtime (`KernelRuntime` + `ProtocolRuntime` + `Solid` C-ABI, sharing one `Arena<EditMesh>`, scratch buffer, error/op-report state, and `BuiltMesh` metadata) into two same-source builds (`pnpm --filter @forgeax/modeling-kernel build:wasm`): `modeling_kernel.wasm` (`full`, default carrier loaded into the single `cachedExports` slot) and `modeling_kernel_poly.wasm` (`--no-default-features --features runtime-poly`, retained solely for the published `./wasm/poly` / `./poly` / `loadModelingKernelPoly()` contract).
- `crates/kernel-native-ext` (`forgeax_modeling_ext`) — `forgeax_ext_abi.h` (`"forgeax.modeling"`) dynamic/static carrier for `packages/native-runtime`'s `NativeExtensionRegistry`.
- `src/` — TypeScript bindings, Zero-Node native extension auto-detection (`native-host.ts`), unified `ModelingProtocolClient` / `invokeModelingRpc` / `invokeModelingRpcRaw` / `decodeFmexRenderMesh` / `generateProceduralPbrSurface` (`protocol.ts`), FFI codec, pure `solid-abi.ts` helpers, and zero-copy WASM SoA `RustEditMesh` wrappers (`./geometry`, `.`, `./wasm`, `./wasm/poly`, and `./wasm/auto` subpaths).
- `scripts/build-native-ext.mjs` — builds `libforgeax_modeling_ext.{dylib,so,dll}` (`pnpm --filter @forgeax/modeling-kernel build:native -- --profile runtime-poly --strip`).

## Rust Feature Profiles (`crates/kernel-core`, `crates/kernel-protocol` & `crates/kernel-wasm`)

| Feature / Profile | Included modules | Typical target |
|:--|:--|:--|
| `geometry` | `arena`, `dmath`, `error`, `geometry` | Minimal runtime mesh-builder / tangent helpers |
| `mesh-core` | `geometry` + `mesh`, `selector`, `ops`, `uv`, `solve`, `skin`, `query` | Polygon editing, UV, boolean, remesh, voxel, BVH/motion queries |
| `runtime-poly` | `geometry`, `mesh-core`, `surface` (`FXM1` + `FXP1` + `surface.generate_pbr` + unified `Solid` C-ABI) | Slim runtime contract without NURBS / freeform / quad / bake / drawing (`modeling_kernel_poly.wasm`, retained for published `./wasm/poly` and `loadModelingKernelPoly()` consumers) |
| `runtime-cad` | `runtime-poly` + `rpc-mesh`, `nurbs`, `freeform`, `quad`, `bake` | Authoring NURBS/freeform, standalone mesh quad remeshing, UV/analysis/baking RPC profile |
| `full` / `default` | `runtime-cad` + `drawing` | Unified default carrier for composable `Solid`, legacy `/edit`, authoring, silhouette/perspective IoU, and offline pack builds (`modeling_kernel.wasm`, single `cachedExports` slot) |

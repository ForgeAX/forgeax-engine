# `@forgeax/modeling-kernel`

Engine-agnostic Rust procedural geometry, editable mesh modeling, exact B-Rep/NURBS CAD, quad remeshing, UV, surface, drawing, analysis, and texture baking kernel with TypeScript bindings.

## Layout

- `rust/Cargo.toml` — Rust workspace owning:
  - `crates/kernel-core` (`forgeax-modeling-kernel`) — pure geometry/modeling kernel with composable feature profiles.
  - `crates/kernel-protocol` (`forgeax-modeling-kernel-protocol`) — unified `ProtocolRuntime` owning all retained generational handle arenas (`sessions`, `meshes`, `nurbs_locators`, `brep_shapes`, `tri_bvhs`, `part_sets`, `bake_sessions`), platform-independent `FXM1` binary command batch, `FXP1` deterministic parallel batch executor, procedural PBR texture RPC (`surface.generate_pbr`), and all 24 transport-neutral domain RPC modules (`rpc/*`).
  - `crates/kernel-wasm` (`forgeax-modeling-kernel-wasm`) — zero-copy C-ABI WebAssembly carrier (`pnpm --filter @forgeax/modeling-kernel build:wasm`).
  - `crates/kernel-native-ext` (`forgeax_modeling_ext`) — `forgeax_ext_abi.h` (`"forgeax.modeling"`) dynamic/static carrier for `packages/native-runtime`'s `NativeExtensionRegistry`.
- `src/` — TypeScript bindings, Zero-Node native extension auto-detection (`native-host.ts`), unified `ModelingProtocolClient` / `invokeModelingRpc` / `invokeModelingRpcRaw` / `decodeFmexRenderMesh` / `generateProceduralPbrSurface` (`protocol.ts`), FFI codec, and zero-copy WASM SoA `RustEditMesh` wrappers (`./geometry`, `.`, and `./wasm` subpaths).
- `scripts/build-native-ext.mjs` — builds `libforgeax_modeling_ext.{dylib,so,dll}` (`pnpm --filter @forgeax/modeling-kernel build:native -- --profile runtime-poly --strip`).

## Rust Feature Profiles (`crates/kernel-core` & `crates/kernel-protocol`)

| Feature / Profile | Included modules | Typical target |
|:--|:--|:--|
| `geometry` | `arena`, `dmath`, `error`, `geometry` | Minimal runtime mesh-builder / tangent helpers |
| `mesh-core` | `geometry` + `mesh`, `selector`, `ops`, `uv`, `solve`, `skin`, `query` | Polygon editing, UV, boolean, remesh, voxel, BVH/motion queries |
| `runtime-poly` | `geometry`, `mesh-core`, `surface` (`FXM1` + `FXP1` + `surface.generate_pbr`) | Slim runtime procedural modeling (~1.39 MB native `.dylib`, ~0.66 MB gzip) without CAD / B-Rep / NURBS / Quad / drawing / font |
| `runtime-cad` | `runtime-poly` + `rpc-mesh`, `nurbs`, `freeform`, `brep`, `quad`, `bake` | Full CAD + mesh/UV/analysis/baking RPC runtime profile |
| `full` / `default` | `runtime-cad` + `drawing`, `font` | Full authoring, HLR/drawing, font & offline pack builds |

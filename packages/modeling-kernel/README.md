# `@forgeax/modeling-kernel`

Engine-agnostic Rust procedural geometry, editable mesh modeling, UV, surface, and baking kernel with TypeScript bindings.

## Layout

- `rust/Cargo.toml` — Rust workspace owning:
  - `crates/kernel-core` (`forgeax-modeling-kernel`) — pure geometry/modeling kernel with composable feature profiles.
  - `crates/kernel-protocol` (`forgeax-modeling-kernel-protocol`) — platform-independent `FXM1` binary command batch, `FXP1` deterministic parallel batch executor, procedural PBR texture RPC (`surface.generate_pbr`), and transport-neutral domain RPCs (`rpc/{font,freeform_eval,freeform_blend,nurbs}`).
  - `crates/kernel-native-ext` (`forgeax_modeling_ext`) — `forgeax_ext_abi.h` (`"forgeax.modeling"`) dynamic/static carrier for `packages/native-runtime`'s `NativeExtensionRegistry`.
- `src/` — TypeScript bindings, Zero-Node native extension auto-detection (`native-host.ts`), unified `ModelingProtocolClient` / `invokeModelingRpc` / `decodeFmexRenderMesh` / `generateProceduralPbrSurface` (`protocol.ts`), FFI codec, and retained `RustEditMeshStore` / `RustTriangleBvh` wrappers over `@forgeax/modeling-kernel-wasm`.
- `scripts/build-native-ext.mjs` — builds `libforgeax_modeling_ext.{dylib,so,dll}` (`pnpm --filter @forgeax/modeling-kernel build:native -- --profile runtime-poly --strip`).

## Rust Feature Profiles (`crates/kernel-core`)

| Feature / Profile | Included modules | Typical target |
|:--|:--|:--|
| `geometry` | `arena`, `dmath`, `error`, `geometry` | Minimal runtime mesh-builder / tangent helpers |
| `mesh-core` | `geometry` + `mesh`, `selector`, `ops`, `uv`, `solve`, `skin`, `query` | Polygon editing, UV, boolean, remesh, voxel, BVH/motion queries |
| `runtime-poly` | `geometry`, `mesh-core`, `surface` | Slim runtime procedural modeling without CAD / B-rep / NURBS / Quad / drawing / font |
| `runtime-cad` | `runtime-poly` + `nurbs`, `freeform`, `brep`, `quad`, `bake` | Full CAD + texture baking runtime profile |
| `default` | `geometry`, `modeling` (`mesh-core` + `nurbs`, `freeform`, `brep`, `quad`, `drawing`, `font`), `surface`, `bake` | Full authoring & offline pack builds |
